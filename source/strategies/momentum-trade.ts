import { OrderSide, OrderType } from "@polymarket/client";
import { logger } from "../monitor/logger";
import type { Market } from "../models/trade";
import type { CryptoPriceTick, CryptoReferenceSource } from "../services/polymarket";
import { PolyMarketClient } from "../services/polymarket";
import { getFullSlugName, getTimeframeSeconds } from "../utils/utilsHelper";
import { getBestAsk } from "../utils/quotes";
import { BaseStrategyOptions, BaseTradeStrategy } from "./base-trade";

export type MomentumTradeOptions = BaseStrategyOptions & {
  referenceSource: CryptoReferenceSource;
  minSignalBps: number;
  baselineCaptureSeconds: number;
  entryStartSeconds: number;
  entryEndSeconds: number;
  maxTradeUsdcSize: number;
  minEntryPrice: number;
  maxEntryPrice: number;
  maxSlippage: number;
};

export type MomentumSignal = {
  direction: "Up" | "Down";
  movementBps: number;
};

type MarketBaseline = {
  price: number;
  capturedAt: number;
};

const ASSET_BY_PREFIX: Record<string, string> = {
  btc: "btc",
  eth: "eth",
  sol: "sol",
  xrp: "xrp",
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

const probability = (value: unknown, name: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1)
    throw new Error(`${name} must be greater than 0 and less than 1.`);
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

const getAsset = (slugPrefix: string): string | null => {
  const asset = slugPrefix.trim().toLowerCase().split("-")[0];
  return ASSET_BY_PREFIX[asset] ?? null;
};

const getReferenceSymbol = (slugPrefix: string, source: CryptoReferenceSource): string => {
  const asset = getAsset(slugPrefix);
  if (!asset)
    throw new Error(`No crypto reference symbol is configured for ${slugPrefix}.`);
  return source === "chainlink" ? `${asset}/usd` : `${asset}usdt`;
};

const parseSlugPrefixes = (value: any): string[] => {
  const prefixes = value?.slugPrefixes ?? value?.followingSlugPrefixes;
  if (!Array.isArray(prefixes) || prefixes.length === 0)
    throw new Error("slugPrefixes must contain at least one market slug prefix.");
  const parsed = prefixes.map((prefix: unknown) => String(prefix).trim()).filter(Boolean);
  if (parsed.length === 0 || parsed.some(prefix => getTimeframeSeconds(prefix) <= 0 || !getAsset(prefix)))
    throw new Error("slugPrefixes contains an unsupported crypto market slug prefix.");
  return [...new Set(parsed)];
};

export const getDefaultMomentumTradeOptions = (): MomentumTradeOptions => ({
  referenceSource: "chainlink",
  slugPrefixes: ["btc-updown-5m"],
  minSignalBps: 8,
  baselineCaptureSeconds: 15,
  entryStartSeconds: 30,
  entryEndSeconds: 240,
  maxTradeUsdcSize: 20,
  minEntryPrice: 0.35,
  maxEntryPrice: 0.75,
  maxSlippage: 0.02,
  claimSeconds: 300,
  dryRun: true,
});

export const parseMomentumTradeOptions = (value: any): MomentumTradeOptions => {
  if (!value || typeof value !== "object")
    throw new Error("tradeOptions parameter is required.");

  const defaults = getDefaultMomentumTradeOptions();
  const referenceSource = String(value.referenceSource ?? defaults.referenceSource).trim().toLowerCase();
  if (referenceSource !== "chainlink" && referenceSource !== "binance")
    throw new Error("referenceSource must be either chainlink or binance.");

  const options: MomentumTradeOptions = {
    referenceSource,
    slugPrefixes: parseSlugPrefixes(value),
    minSignalBps: positiveNumber(value.minSignalBps ?? defaults.minSignalBps, "minSignalBps"),
    baselineCaptureSeconds: nonNegativeNumber(
      value.baselineCaptureSeconds ?? defaults.baselineCaptureSeconds,
      "baselineCaptureSeconds",
    ),
    entryStartSeconds: nonNegativeNumber(value.entryStartSeconds ?? defaults.entryStartSeconds, "entryStartSeconds"),
    entryEndSeconds: positiveNumber(value.entryEndSeconds ?? defaults.entryEndSeconds, "entryEndSeconds"),
    maxTradeUsdcSize: positiveNumber(value.maxTradeUsdcSize ?? defaults.maxTradeUsdcSize, "maxTradeUsdcSize"),
    minEntryPrice: probability(value.minEntryPrice ?? defaults.minEntryPrice, "minEntryPrice"),
    maxEntryPrice: probability(value.maxEntryPrice ?? defaults.maxEntryPrice, "maxEntryPrice"),
    maxSlippage: nonNegativeNumber(value.maxSlippage ?? defaults.maxSlippage, "maxSlippage"),
    claimSeconds: positiveNumber(value.claimSeconds ?? defaults.claimSeconds, "claimSeconds"),
    dryRun: booleanValue(value.dryRun, defaults.dryRun),
  };

  if (options.entryEndSeconds <= options.entryStartSeconds)
    throw new Error("entryEndSeconds must be greater than entryStartSeconds.");
  if (options.minEntryPrice >= options.maxEntryPrice)
    throw new Error("maxEntryPrice must be greater than minEntryPrice.");
  if (options.maxEntryPrice + options.maxSlippage >= 1)
    throw new Error("maxEntryPrice plus maxSlippage must be less than 1.");
  for (const prefix of options.slugPrefixes) {
    const timeframe = getTimeframeSeconds(prefix);
    if (options.entryEndSeconds >= timeframe)
      throw new Error(`entryEndSeconds must be less than the ${timeframe}-second timeframe for ${prefix}.`);
    getReferenceSymbol(prefix, referenceSource);
  }
  return options;
};

export const momentumTradeOptionsRequireRestart = (
  current: MomentumTradeOptions,
  next: MomentumTradeOptions,
): boolean => {
  if (current.referenceSource !== next.referenceSource)
    return true;
  const currentPrefixes = [...current.slugPrefixes].sort();
  const nextPrefixes = [...next.slugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};

export const calculateMomentumSignal = (
  baselinePrice: number,
  currentPrice: number,
  minSignalBps: number,
): MomentumSignal | null => {
  if (!Number.isFinite(baselinePrice) || baselinePrice <= 0 || !Number.isFinite(currentPrice) || currentPrice <= 0)
    throw new Error("Momentum prices must be positive numbers.");
  const movementBps = ((currentPrice - baselinePrice) / baselinePrice) * 10_000;
  if (Math.abs(movementBps) < minSignalBps)
    return null;
  return { direction: movementBps > 0 ? "Up" : "Down", movementBps };
};

export class MomentumTrade extends BaseTradeStrategy<MomentumTradeOptions> {
  private baselines = new Map<string, MarketBaseline>();
  private attemptedMarkets = new Set<string>();
  private executingMarkets = new Set<string>();
  private closeReferenceFeed: (() => Promise<void>) | null = null;
  private signalsSeen = 0;
  private ordersSubmitted = 0;
  private skippedWithoutBaseline = 0;
  private lastSignal: Record<string, unknown> = {};

  getStrategyType(): "momentum" {
    return "momentum";
  }

  getStatus(): Record<string, unknown> {
    return {
      signalsSeen: this.signalsSeen,
      ordersSubmitted: this.ordersSubmitted,
      skippedWithoutBaseline: this.skippedWithoutBaseline,
      trackedBaselines: this.baselines.size,
      lastSignal: this.lastSignal,
    };
  }

  protected async onStart(version: number): Promise<void> {
    const symbols = [...new Set(this.options.slugPrefixes.map(prefix =>
      getReferenceSymbol(prefix, this.options.referenceSource)))];
    this.closeReferenceFeed = await this.client.subscribeCryptoPrices(
      this.options.referenceSource,
      symbols,
      tick => this.onPriceTick(tick, version),
    );
  }

  protected async onStop(): Promise<void> {
    const close = this.closeReferenceFeed;
    await close?.();
    this.closeReferenceFeed = null;
    this.executingMarkets.clear();
  }

  private async onPriceTick(tick: CryptoPriceTick, version: number): Promise<void> {
    if (!this.running || version !== this.runVersion)
      return;

    const tickSymbol = tick.symbol.toLowerCase();
    const timestamp = tick.timestamp > 10_000_000_000 ? Math.floor(tick.timestamp / 1000) : Math.floor(tick.timestamp);
    for (const prefix of this.options.slugPrefixes) {
      if (getReferenceSymbol(prefix, this.options.referenceSource) !== tickSymbol)
        continue;
      try {
        await this.evaluateTick(prefix, tick.value, timestamp, version);
      } catch (error) {
        logger.error(`[MomentumTrade] tick evaluation failed prefix=${prefix}`, error);
      }
    }
  }

  private async evaluateTick(prefix: string, referencePrice: number, timestamp: number, version: number): Promise<void> {
    const timeframe = getTimeframeSeconds(prefix);
    const start = prefix.includes("-4h")
      ? timestamp - ((timestamp - 3600) % timeframe)
      : timestamp - (timestamp % timeframe);
    const elapsed = timestamp - start;
    const slug = getFullSlugName(prefix, start);
    this.pruneBefore(start - timeframe);

    let baseline = this.baselines.get(slug);
    if (!baseline && elapsed <= this.options.baselineCaptureSeconds) {
      baseline = { price: referencePrice, capturedAt: timestamp };
      this.baselines.set(slug, baseline);
      logger.info(`[MomentumTrade] baseline slug=${slug} price=${referencePrice} elapsed=${elapsed}s`);
    }
    if (!baseline) {
      if (elapsed >= this.options.entryStartSeconds && elapsed <= this.options.entryEndSeconds)
        this.skippedWithoutBaseline++;
      return;
    }
    if (elapsed < this.options.entryStartSeconds || elapsed > this.options.entryEndSeconds)
      return;
    if (this.attemptedMarkets.has(slug) || this.executingMarkets.has(slug))
      return;

    const signal = calculateMomentumSignal(baseline.price, referencePrice, this.options.minSignalBps);
    if (!signal)
      return;

    this.executingMarkets.add(slug);
    try {
      await this.executeSignal(slug, signal, referencePrice, elapsed, version);
    } finally {
      this.executingMarkets.delete(slug);
    }
  }

  private async executeSignal(
    slug: string,
    signal: MomentumSignal,
    referencePrice: number,
    elapsed: number,
    version: number,
  ): Promise<void> {
    const market = await this.client.getMarketBySlug(slug);
    const outcomeIndex = this.getOutcomeIndex(market, signal.direction);
    if (outcomeIndex < 0)
      return;
    const tokenId = market.clobTokenIds[outcomeIndex];
    // The real ask. The feed's `BUY` value is the bid, which put the entry range and the order's
    // max price below the book, so entries were filtered on the wrong price and could not fill.
    const askPrice = getBestAsk(this.client, tokenId);
    if (askPrice < this.options.minEntryPrice || askPrice > this.options.maxEntryPrice)
      return;

    this.attemptedMarkets.add(slug);
    this.signalsSeen++;
    this.lastSignal = {
      slug,
      direction: signal.direction,
      movementBps: signal.movementBps,
      referencePrice,
      askPrice,
      elapsed,
      dryRun: this.options.dryRun,
    };
    logger.info(
      `[MomentumTrade] signal slug=${slug} direction=${signal.direction} ` +
      `movementBps=${signal.movementBps.toFixed(2)} ask=${askPrice.toFixed(4)} ` +
      `elapsed=${elapsed}s dryRun=${this.options.dryRun}`,
    );

    if (this.options.dryRun || !this.running || version !== this.runVersion)
      return;

    const response = await this.client.executeMarketOrder({
      tokenId,
      amount: this.options.maxTradeUsdcSize,
      maxSpend: this.options.maxTradeUsdcSize,
      maxPrice: Math.min(0.99, askPrice + this.options.maxSlippage),
      side: OrderSide.BUY,
      orderType: OrderType.FOK,
    });
    this.ordersSubmitted++;
    if (!response?.ok)
      logger.error(`[MomentumTrade] order failed slug=${slug}`, response);
    else
      logger.info(`[MomentumTrade] order submitted slug=${slug}`, response);
  }

  private getOutcomeIndex(market: Market, direction: "Up" | "Down"): number {
    return market.outcomes.findIndex(outcome => outcome.trim().toLowerCase() === direction.toLowerCase());
  }

  private pruneBefore(timestamp: number): void {
    for (const [slug, baseline] of this.baselines) {
      if (baseline.capturedAt < timestamp) {
        this.baselines.delete(slug);
        this.attemptedMarkets.delete(slug);
      }
    }
  }
}
