import { OrderSide, OrderType } from "@polymarket/client";
import { logger } from "../monitor/logger";
import type { Market } from "../models/trade";
import { PolyMarketClient } from "../services/polymarket";
import { delay, getFullSlugName, getTimeframeSeconds } from "../utils/utilsHelper";
import { getBestAsk, getBestBid } from "../utils/quotes";
import { BaseTradeStrategy, BaseStrategyOptions } from "./base-trade";

export type PairedExecutionMode = "maker" | "taker";

export type PairedArbitrageOptions = BaseStrategyOptions & {
  executionMode: PairedExecutionMode;
  maxPairUsdcSize: number;
  maxUnpairedUsdcSize: number;
  minProfitBps: number;
  takerFeeRate: number;
  pollIntervalMs: number;
  makerOrderTtlSeconds: number;
  entryStartSeconds: number;
  entryEndSeconds: number;
  maxAttemptsPerMarket: number;
};

export type PairCost = {
  upPrice: number;
  downPrice: number;
  upFeePerShare: number;
  downFeePerShare: number;
  allInCostPerPair: number;
  profitPerPair: number;
  profitBps: number;
};

type ActiveMakerPair = {
  slug: string;
  orderIds: string[];
};

const positiveNumber = (value: unknown, name: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0)
    throw new Error(`${name} must be positive.`);
  return parsed;
};

const nonNegativeNumber = (value: unknown, name: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0)
    throw new Error(`${name} must be zero or positive.`);
  return parsed;
};

const booleanValue = (value: unknown, fallback: boolean): boolean => {
  if (value == null)
    return fallback;
  if (typeof value === "boolean")
    return value;
  if (typeof value === "string" && ["true", "false"].includes(value.toLowerCase()))
    return value.toLowerCase() === "true";
  throw new Error("dryRun must be a boolean.");
};

const parseSlugPrefixes = (value: any): string[] => {
  const prefixes = value?.slugPrefixes ?? value?.followingSlugPrefixes;
  if (!Array.isArray(prefixes) || prefixes.length === 0)
    throw new Error("slugPrefixes must contain at least one market slug prefix.");
  const parsed = prefixes.map((prefix: unknown) => String(prefix).trim()).filter(Boolean);
  if (parsed.length === 0 || parsed.some(prefix => getTimeframeSeconds(prefix) <= 0))
    throw new Error("slugPrefixes contains an unsupported market slug prefix.");
  return [...new Set(parsed)];
};

export const getDefaultPairedArbitrageOptions = (): PairedArbitrageOptions => ({
  executionMode: "maker",
  slugPrefixes: ["btc-updown-5m"],
  maxPairUsdcSize: 20,
  maxUnpairedUsdcSize: 10,
  minProfitBps: 100,
  takerFeeRate: 0.07,
  pollIntervalMs: 500,
  makerOrderTtlSeconds: 5,
  entryStartSeconds: 5,
  entryEndSeconds: 240,
  maxAttemptsPerMarket: 1,
  claimSeconds: 300,
  dryRun: true,
});

export const parsePairedArbitrageOptions = (value: any): PairedArbitrageOptions => {
  if (!value || typeof value !== "object")
    throw new Error("tradeOptions parameter is required.");

  const defaults = getDefaultPairedArbitrageOptions();
  const executionMode = String(value.executionMode ?? defaults.executionMode).trim().toLowerCase();
  if (executionMode !== "maker" && executionMode !== "taker")
    throw new Error("executionMode must be either maker or taker.");

  const options: PairedArbitrageOptions = {
    executionMode,
    slugPrefixes: parseSlugPrefixes(value),
    maxPairUsdcSize: positiveNumber(value.maxPairUsdcSize ?? defaults.maxPairUsdcSize, "maxPairUsdcSize"),
    maxUnpairedUsdcSize: positiveNumber(
      value.maxUnpairedUsdcSize ?? defaults.maxUnpairedUsdcSize,
      "maxUnpairedUsdcSize",
    ),
    minProfitBps: positiveNumber(value.minProfitBps ?? defaults.minProfitBps, "minProfitBps"),
    takerFeeRate: nonNegativeNumber(value.takerFeeRate ?? defaults.takerFeeRate, "takerFeeRate"),
    pollIntervalMs: positiveNumber(value.pollIntervalMs ?? defaults.pollIntervalMs, "pollIntervalMs"),
    makerOrderTtlSeconds: positiveNumber(
      value.makerOrderTtlSeconds ?? defaults.makerOrderTtlSeconds,
      "makerOrderTtlSeconds",
    ),
    entryStartSeconds: nonNegativeNumber(
      value.entryStartSeconds ?? defaults.entryStartSeconds,
      "entryStartSeconds",
    ),
    entryEndSeconds: positiveNumber(value.entryEndSeconds ?? defaults.entryEndSeconds, "entryEndSeconds"),
    maxAttemptsPerMarket: positiveNumber(
      value.maxAttemptsPerMarket ?? defaults.maxAttemptsPerMarket,
      "maxAttemptsPerMarket",
    ),
    claimSeconds: positiveNumber(value.claimSeconds ?? defaults.claimSeconds, "claimSeconds"),
    dryRun: booleanValue(value.dryRun, defaults.dryRun),
  };

  options.maxAttemptsPerMarket = Math.floor(options.maxAttemptsPerMarket);
  if (options.entryEndSeconds <= options.entryStartSeconds)
    throw new Error("entryEndSeconds must be greater than entryStartSeconds.");
  if (options.minProfitBps >= 10_000)
    throw new Error("minProfitBps must be less than 10000.");
  return options;
};

export const pairedArbitrageOptionsRequireRestart = (
  current: PairedArbitrageOptions,
  next: PairedArbitrageOptions,
): boolean => {
  if (current.executionMode !== next.executionMode)
    return true;
  const currentPrefixes = [...current.slugPrefixes].sort();
  const nextPrefixes = [...next.slugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};

export const calculatePairCost = (
  upPrice: number,
  downPrice: number,
  takerFeeRate: number = 0,
): PairCost => {
  if (![upPrice, downPrice].every(price => Number.isFinite(price) && price > 0 && price < 1))
    throw new Error(`Invalid pair prices. up=${upPrice} down=${downPrice}`);
  if (!Number.isFinite(takerFeeRate) || takerFeeRate < 0)
    throw new Error(`Invalid takerFeeRate: ${takerFeeRate}`);

  const upFeePerShare = takerFeeRate * upPrice * (1 - upPrice);
  const downFeePerShare = takerFeeRate * downPrice * (1 - downPrice);
  const allInCostPerPair = upPrice + downPrice + upFeePerShare + downFeePerShare;
  const profitPerPair = 1 - allInCostPerPair;
  return {
    upPrice,
    downPrice,
    upFeePerShare,
    downFeePerShare,
    allInCostPerPair,
    profitPerPair,
    profitBps: profitPerPair * 10_000,
  };
};

export class PairedArbitrageTrade extends BaseTradeStrategy<PairedArbitrageOptions> {
  private attemptsByMarket = new Map<string, number>();
  private activeMakerPairs = new Map<string, ActiveMakerPair>();
  private opportunitiesSeen = 0;
  private ordersSubmitted = 0;
  private lastOpportunity: Record<string, unknown> = {};

  constructor(client: PolyMarketClient, options: PairedArbitrageOptions) {
    super(client, options);
  }

  getStrategyType(): "paired-arbitrage" {
    return "paired-arbitrage";
  }

  getStatus(): Record<string, unknown> {
    return {
      opportunitiesSeen: this.opportunitiesSeen,
      ordersSubmitted: this.ordersSubmitted,
      activeMakerPairs: this.activeMakerPairs.size,
      lastOpportunity: this.lastOpportunity,
    };
  }

  protected async onStart(version: number): Promise<void> {
    void this.runLoop(version);
  }

  protected async onStop(reason: string): Promise<void> {
    const pairs = [...this.activeMakerPairs.values()];
    const unresolved: ActiveMakerPair[] = [];
    for (const pair of pairs) {
      const unresolvedOrderIds: string[] = [];
      for (const orderId of pair.orderIds) {
        if (!await this.cancelMakerOrder(orderId, reason))
          unresolvedOrderIds.push(orderId);
      }
      if (unresolvedOrderIds.length > 0)
        unresolved.push({ slug: pair.slug, orderIds: unresolvedOrderIds });
      else
        this.activeMakerPairs.delete(pair.slug);
    }
    for (const pair of unresolved)
      this.activeMakerPairs.set(pair.slug, pair);
    if (unresolved.length > 0) {
      throw new Error(
        `Unable to confirm cancellation of ${unresolved.reduce((count, pair) => count + pair.orderIds.length, 0)} ` +
        `paired-arbitrage maker order(s).`,
      );
    }
  }

  private async runLoop(version: number): Promise<void> {
    while (this.running && version === this.runVersion) {
      for (const prefix of this.options.slugPrefixes) {
        if (!this.running || version !== this.runVersion)
          break;
        try {
          await this.evaluatePrefix(prefix, version);
        } catch (error) {
          logger.error(`[PairedArbitrage] evaluate error prefix=${prefix}`, error);
        }
      }
      await delay(this.options.pollIntervalMs);
    }
  }

  private async evaluatePrefix(prefix: string, version: number): Promise<void> {
    const timeframe = getTimeframeSeconds(prefix);
    const now = Math.floor(Date.now() / 1000);
    const start = prefix.includes("-4h")
      ? now - ((now - 3600) % timeframe)
      : now - (now % timeframe);
    const elapsed = now - start;
    if (elapsed < this.options.entryStartSeconds || elapsed > Math.min(this.options.entryEndSeconds, timeframe - 1))
      return;

    const slug = getFullSlugName(prefix, start);
    const attempts = this.attemptsByMarket.get(slug) ?? 0;
    if (attempts >= this.options.maxAttemptsPerMarket || this.activeMakerPairs.has(slug))
      return;

    const market = await this.client.getMarketBySlug(slug);
    const outcomeIndexes = this.getOutcomeIndexes(market);
    if (!outcomeIndexes)
      return;

    const { upIndex, downIndex } = outcomeIndexes;
    // A taker pair buys both legs from the asks. A maker pair joins the bids with post-only buys.
    // Reading the feed's sides backwards priced taker legs at the bids, where they could not fill
    // and a pair looked cheaper than it was, and posted maker legs at the asks, where they crossed
    // the book and were rejected.
    const quote = this.options.executionMode === "maker" ? getBestBid : getBestAsk;
    const upPrice = quote(this.client, market.clobTokenIds[upIndex]);
    const downPrice = quote(this.client, market.clobTokenIds[downIndex]);
    if (upPrice <= 0 || downPrice <= 0)
      return;

    const cost = calculatePairCost(
      upPrice,
      downPrice,
      this.options.executionMode === "taker" ? this.options.takerFeeRate : 0,
    );
    if (cost.profitBps + 1e-9 < this.options.minProfitBps)
      return;

    this.attemptsByMarket.set(slug, attempts + 1);
    this.opportunitiesSeen++;
    const pairSharesByBudget = this.options.maxPairUsdcSize / cost.allInCostPerPair;
    const pairSharesByUnpairedLimit = this.options.maxUnpairedUsdcSize > 0
      ? this.options.maxUnpairedUsdcSize / Math.max(upPrice, downPrice)
      : 0;
    const pairShares = Math.min(pairSharesByBudget, pairSharesByUnpairedLimit);
    if (pairShares < market.orderMinSize)
      return;
    this.lastOpportunity = {
      slug,
      elapsed,
      pairShares,
      ...cost,
      executionMode: this.options.executionMode,
      dryRun: this.options.dryRun,
    };
    logger.info(
      `[PairedArbitrage] opportunity slug=${slug} mode=${this.options.executionMode} ` +
      `up=${upPrice.toFixed(4)} down=${downPrice.toFixed(4)} ` +
      `allIn=${cost.allInCostPerPair.toFixed(4)} edgeBps=${cost.profitBps.toFixed(1)} ` +
      `shares=${pairShares.toFixed(2)} dryRun=${this.options.dryRun}`,
    );

    if (this.options.dryRun || !this.running || version !== this.runVersion)
      return;

    if (this.options.executionMode === "maker")
      await this.executeMakerPair(slug, market, upIndex, downIndex, pairShares, upPrice, downPrice, version);
    else
      await this.executeTakerPair(slug, market, upIndex, downIndex, pairShares, cost);
  }

  private async executeTakerPair(
    slug: string,
    market: Market,
    upIndex: number,
    downIndex: number,
    pairShares: number,
    cost: PairCost,
  ): Promise<void> {
    const requests = [
      { index: upIndex, price: cost.upPrice, fee: cost.upFeePerShare },
      { index: downIndex, price: cost.downPrice, fee: cost.downFeePerShare },
    ];
    const responses = await Promise.all(requests.map(({ index, price, fee }) =>
      this.client.executeMarketOrder({
        tokenId: market.clobTokenIds[index],
        amount: pairShares * price,
        maxSpend: pairShares * (price + fee),
        maxPrice: price,
        side: OrderSide.BUY,
        orderType: OrderType.FOK,
      })));
    this.ordersSubmitted += responses.length;

    const failures = responses.filter(response => !response?.ok);
    if (failures.length > 0) {
      logger.error(
        `[PairedArbitrage] non-atomic pair warning slug=${slug}; ` +
        `${failures.length}/${responses.length} legs failed`,
        responses,
      );
    } else {
      logger.info(`[PairedArbitrage] taker pair submitted slug=${slug}`, responses);
    }
  }

  private async executeMakerPair(
    slug: string,
    market: Market,
    upIndex: number,
    downIndex: number,
    pairShares: number,
    upPrice: number,
    downPrice: number,
    version: number,
  ): Promise<void> {
    const settled = await Promise.allSettled([
      { index: upIndex, price: upPrice },
      { index: downIndex, price: downPrice },
    ].map(({ index, price }) => this.client.executeOrder({
      tokenId: market.clobTokenIds[index],
      price,
      side: OrderSide.BUY,
      size: pairShares,
      tickSize: market.orderPriceMinTickSize,
      postOnly: true,
    })));
    const responses = settled.map(result => result.status === "fulfilled"
      ? result.value
      : ({ ok: false as const, error: result.reason }));
    this.ordersSubmitted += settled.filter(result => result.status === "fulfilled").length;

    const orderIds = responses.flatMap(response =>
      response?.ok && "orderId" in response ? [response.orderId] : []);
    if (orderIds.length === 0)
      return;
    if (orderIds.length !== 2)
      logger.warn(`[PairedArbitrage] only one maker leg was accepted slug=${slug}; cancelling at TTL`, responses);
    this.activeMakerPairs.set(slug, { slug, orderIds });

    void (async () => {
      await delay(this.options.makerOrderTtlSeconds * 1000);
      const pair = this.activeMakerPairs.get(slug);
      if (!pair)
        return;
      const unresolvedOrderIds: string[] = [];
      for (const orderId of pair.orderIds) {
        if (!await this.cancelMakerOrder(orderId, `maker TTL expired slug=${slug}`))
          unresolvedOrderIds.push(orderId);
      }
      if (unresolvedOrderIds.length > 0) {
        pair.orderIds = unresolvedOrderIds;
        logger.error(
          `[PairedArbitrage] maker TTL cancellation unresolved slug=${slug} ` +
          `orders=${unresolvedOrderIds.join(",")}`,
        );
      } else {
        this.activeMakerPairs.delete(slug);
      }
      if (this.running && version === this.runVersion)
        await this.reportMakerPairFills(slug, responses, upPrice, downPrice);
    })();
  }

  private async reportMakerPairFills(
    slug: string,
    responses: any[],
    upPrice: number,
    downPrice: number,
  ): Promise<void> {
    const matched: number[] = [];
    for (const response of responses) {
      if (!response?.ok) {
        matched.push(0);
        continue;
      }
      try {
        const order: any = await this.client.getOrder(response.orderId);
        matched.push(Number(order?.sizeMatched ?? order?.size_matched ?? 0));
      } catch {
        matched.push(Number(response?.takingAmount ?? 0));
      }
    }

    const unpairedShares = Math.abs((matched[0] ?? 0) - (matched[1] ?? 0));
    const unpairedUsdc = unpairedShares * Math.max(upPrice, downPrice);
    const message =
      `[PairedArbitrage] maker pair completed slug=${slug} ` +
      `upMatched=${(matched[0] ?? 0).toFixed(4)} downMatched=${(matched[1] ?? 0).toFixed(4)} ` +
      `unpairedUsdc=${unpairedUsdc.toFixed(2)} max=${this.options.maxUnpairedUsdcSize.toFixed(2)}`;
    if (unpairedUsdc > this.options.maxUnpairedUsdcSize)
      logger.error(message);
    else
      logger.info(message);
  }

  private getOutcomeIndexes(market: Market): { upIndex: number; downIndex: number } | null {
    const normalized = market.outcomes.map(outcome => outcome.trim().toLowerCase());
    const upIndex = normalized.indexOf("up");
    const downIndex = normalized.indexOf("down");
    return upIndex >= 0 && downIndex >= 0 ? { upIndex, downIndex } : null;
  }

  private async cancelMakerOrder(orderId: string, reason: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response: any = await this.client.cancelOrder(orderId);
        if (response?.canceled?.some?.((id: unknown) => String(id) === orderId))
          return true;
        const order: any = await this.client.getOrder(orderId);
        const status = String(order?.status ?? "").toUpperCase();
        if (status && status !== "LIVE" && status !== "ORDER_STATUS_LIVE")
          return true;
      } catch (error) {
        try {
          const order: any = await this.client.getOrder(orderId);
          const status = String(order?.status ?? "").toUpperCase();
          if (status && status !== "LIVE" && status !== "ORDER_STATUS_LIVE")
            return true;
        } catch {
          // A failed status lookup is not proof that the order is closed.
        }
        logger.warn(
          `[PairedArbitrage] cancellation failed order=${orderId} reason=${reason} ` +
          `attempt=${attempt}/3`,
          error,
        );
        if (attempt < 3)
          await delay(250 * attempt);
      }
    }
    return false;
  }
}
