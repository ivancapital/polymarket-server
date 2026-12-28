import axios from "axios";
import { createPublicClient, OrderSide } from "@polymarket/client";
import type { FetchPricesRequest } from "@polymarket/client/actions";
import { Market } from "../models/trade";
import { logger } from "../monitor/logger";
import { delay } from "../utils/utilsHelper";
import { getDesiredMarketSlugs } from "./market-slugs";

const UPDATE_PRICE_INTERVAL_MS = 500;
const UPDATE_MARKET_INTERVAL_SECONDS = 5 * 60;
const MAX_CACHED_MARKETS = 2000;

export class SharedMarketDataService {
  private readonly client = createPublicClient();
  private readonly subscriptions = new Map<symbol, Set<string>>();
  private readonly marketsBySlug = new Map<string, Market>();
  private readonly marketsByAssetId = new Map<string, Market>();
  private prices: Record<string, Record<string, string | number>> = {};
  private tokenIdParams: FetchPricesRequest = [];
  private priceRequestId = 0;
  private latestAppliedPriceRequestId = 0;
  private running = false;
  private runVersion = 0;
  private refreshChain: Promise<void> = Promise.resolve();

  async subscribe(subscriptionId: symbol, slugPrefixes: string[]): Promise<void> {
    const prefixes = new Set(slugPrefixes.map(prefix => prefix.trim()).filter(Boolean));
    if (prefixes.size === 0)
      throw new Error("At least one market slug prefix is required.");

    const previousPrefixes = this.subscriptions.get(subscriptionId);
    this.subscriptions.set(subscriptionId, prefixes);
    const shouldStart = !this.running;
    if (shouldStart) {
      this.running = true;
      this.runVersion++;
      void this.runTick(this.runVersion);
    }

    try {
      await this.queueMarketRefresh();
      await this.refreshPrices();
    } catch (error) {
      if (previousPrefixes)
        this.subscriptions.set(subscriptionId, previousPrefixes);
      else
        this.subscriptions.delete(subscriptionId);

      if (this.subscriptions.size === 0) {
        this.running = false;
        this.runVersion++;
        this.tokenIdParams = [];
      } else {
        void this.queueMarketRefresh().catch(refreshError =>
          logger.error("[SharedMarketData] rollback refresh failed", refreshError));
      }
      throw error;
    }
  }

  unsubscribe(subscriptionId: symbol): void {
    if (!this.subscriptions.delete(subscriptionId))
      return;

    if (this.subscriptions.size === 0) {
      this.running = false;
      this.runVersion++;
      this.tokenIdParams = [];
      return;
    }

    void this.queueMarketRefresh().catch(error =>
      logger.error("[SharedMarketData] refresh after unsubscribe failed", error));
  }

  /**
   * Raw value from Polymarket's price feed, which returns the best BID for `BUY` and the best ASK
   * for `SELL`. Read quotes through `getBestBid` / `getBestAsk` in `utils/quotes`.
   */
  getPriceByAssetId(assetId: string, side: string): number {
    const value = this.prices[assetId]?.[side];
    const price = Number(value);
    return Number.isFinite(price) ? price : -1;
  }

  async getMarketByAssetId(assetId: string, fetch: boolean = false): Promise<Market> {
    const cached = this.marketsByAssetId.get(assetId);
    if (cached)
      return cached;
    if (!fetch)
      return null;

    const response = await axios.get("https://gamma-api.polymarket.com/markets", {
      params: { clob_token_ids: assetId },
    });
    if (!response.data?.length)
      return null;

    return this.cacheMarket(this.parseMarket(response.data[0]));
  }

  async getMarketBySlug(slug: string): Promise<Market> {
    const cached = this.marketsBySlug.get(slug);
    if (cached)
      return cached;

    try {
      const response = await axios.get(`https://gamma-api.polymarket.com/markets/slug/${slug}`);
      return this.cacheMarket(this.parseMarket(response.data));
    } catch (error: any) {
      logger.error(`[SharedMarketData] getMarketBySlug error slug=${slug}`, error.cause ?? error);
      throw error;
    }
  }

  private async runTick(version: number): Promise<void> {
    let lastMarketUpdate = Math.floor(Date.now() / 1000);
    let transientErrorCount = 0;

    while (this.running && version === this.runVersion) {
      let nextDelayMs = UPDATE_PRICE_INTERVAL_MS;
      try {
        const now = Math.floor(Date.now() / 1000);
        if (now - lastMarketUpdate >= UPDATE_MARKET_INTERVAL_SECONDS) {
          await this.queueMarketRefresh();
          lastMarketUpdate = now;
        }

        await this.refreshPrices();
        transientErrorCount = 0;
      } catch (error: any) {
        transientErrorCount++;
        const retryAfterSeconds = Number(error?.retryAfter);
        nextDelayMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1000
          : Math.min(30_000, 1000 * Math.pow(2, Math.min(transientErrorCount - 1, 5)));
        logger.warn(
          `[SharedMarketData] temporary update error (${error?.status || error?.name || "unknown"}); ` +
          `keeping cached prices and retrying in ${nextDelayMs / 1000}s`,
        );
      }

      await delay(nextDelayMs);
    }
  }

  private queueMarketRefresh(): Promise<void> {
    const refresh = this.refreshChain.then(() => this.updateMarketData());
    this.refreshChain = refresh.catch(() => undefined);
    return refresh;
  }

  private async updateMarketData(): Promise<void> {
    const prefixes = this.getActivePrefixes();
    const now = Math.floor(Date.now() / 1000);
    const desiredSlugs = getDesiredMarketSlugs(prefixes, now);

    const markets = await Promise.all([...desiredSlugs].map(slug => this.getMarketBySlug(slug)));
    const params: FetchPricesRequest = [];
    const seenParams = new Set<string>();
    for (const market of markets) {
      for (const tokenId of market.clobTokenIds) {
        for (const side of [OrderSide.BUY, OrderSide.SELL]) {
          const key = `${tokenId}:${side}`;
          if (seenParams.has(key))
            continue;
          seenParams.add(key);
          params.push({ tokenId, side });
        }
      }
    }

    this.tokenIdParams = params;
    logger.info(
      `[SharedMarketData] markets updated prefixes=${prefixes.length} markets=${markets.length} assets=${seenParams.size / 2}`,
    );
  }

  private async refreshPrices(): Promise<void> {
    if (this.tokenIdParams.length === 0)
      return;

    const requestId = ++this.priceRequestId;
    const params = [...this.tokenIdParams] as FetchPricesRequest;
    const prices = await this.client.fetchPrices(params) as Record<string, Record<string, string | number>>;
    if (requestId < this.latestAppliedPriceRequestId)
      return;

    this.latestAppliedPriceRequestId = requestId;
    this.prices = prices;
  }

  private getActivePrefixes(): string[] {
    const prefixes = new Set<string>();
    for (const subscription of this.subscriptions.values())
      subscription.forEach(prefix => prefixes.add(prefix));
    return [...prefixes];
  }

  private cacheMarket(market: Market): Market {
    this.marketsBySlug.delete(market.slug);
    this.marketsBySlug.set(market.slug, market);
    market.clobTokenIds.forEach(assetId => this.marketsByAssetId.set(assetId, market));

    while (this.marketsBySlug.size > MAX_CACHED_MARKETS) {
      const oldestSlug = this.marketsBySlug.keys().next().value as string;
      const oldestMarket = this.marketsBySlug.get(oldestSlug);
      this.marketsBySlug.delete(oldestSlug);
      oldestMarket?.clobTokenIds.forEach(assetId => {
        if (this.marketsByAssetId.get(assetId) === oldestMarket)
          this.marketsByAssetId.delete(assetId);
      });
    }
    return market;
  }

  private parseMarket(data: any): Market {
    const parseArray = (value: unknown): string[] =>
      Array.isArray(value) ? value as string[] : JSON.parse(String(value));

    return {
      id: data.id,
      question: data.question,
      conditionId: data.conditionId,
      slug: data.slug,
      startTime: data.eventStartTime,
      endTime: data.endDate,
      outcomes: parseArray(data.outcomes),
      outcomePrices: parseArray(data.outcomePrices),
      clobTokenIds: parseArray(data.clobTokenIds),
      orderPriceMinTickSize: Number(data.orderPriceMinTickSize),
      // Only definite values count; a missing field must not silently stop all quoting.
      acceptingOrders: data.acceptingOrders === false ? false : true,
      closed: data.closed === true ? true : false,
      active: data.active === false ? false : true,
      enableOrderBook: data.enableOrderBook === false ? false : true,
      orderMinSize: Number(data.orderMinSize),
    };
  }
}

export const sharedMarketData = new SharedMarketDataService();
