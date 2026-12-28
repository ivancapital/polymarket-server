import { OrderSide, OrderType } from "@polymarket/client";
import { logger } from "../monitor/logger";
import type { Market } from "../models/trade";
import type { ChainlinkTwapWindow, CryptoPriceTick } from "../services/polymarket";
import { PolyMarketClient } from "../services/polymarket";
import { delay, getFullSlugName, getTimeframeSeconds } from "../utils/utilsHelper";
import { BaseStrategyOptions, BaseTradeStrategy } from "./base-trade";
import type { PricePoint } from "./oracle-market-maker";
import { calculateSweepableNotional, describeAsks } from "./settlement-sweep";

export type ResolutionLockOptions = BaseStrategyOptions & {
  twapWindowSeconds: ChainlinkTwapWindow;
  minSettlementMarginBps: number;
  maxReferenceAgeMs: number;
  sweepIntervalMs: number;
  minEntryPrice: number;
  minOrderUsdcSize: number;
  maxMarketUsdcSize: number;
  maxOpenUsdcExposure: number;
  postCloseStartSeconds: number;
  postCloseEndSeconds: number;
  postCloseMaxEntryPrice: number;
  enablePreCloseLock: boolean;
  preCloseStartSeconds: number;
  preCloseMaxEntryPrice: number;
  preCloseLockSigmas: number;
  adverseMoveBpsPerSqrtSecond: Record<string, number>;
  basisEwmaAlpha: number;
  enableConsensusEntry: boolean;
  consensusStartSeconds: number;
  consensusMinPrice: number;
  consensusMaxPrice: number;
};

export type LockedOutcome = {
  direction: "Up" | "Down";
  baseline: number;
  terminalTwap: number;
  marginBps: number;
  /** How the winner was established, which is what separates risk-free from predicted entries. */
  basis: "settled" | "locked" | "consensus";
};

export type TerminalTwapBounds = {
  low: number;
  high: number;
  expected: number;
};

type MarketState = {
  slug: string;
  prefix: string;
  asset: string;
  symbol: string;
  start: number;
  end: number;
  baseline: number | null;
  outcome: LockedOutcome | null;
  phase: "watching" | "entering" | "done";
  spent: number;
  shares: number;
  fills: number;
  attempts: number;
  lastSkipLogMs: number;
  market: Market | null;
  books: Map<string, { book: any; receivedAtMs: number }>;
  closeBookFeed: (() => Promise<void>) | null;
};

type FeedState = {
  twap: PricePoint[];
  chainlink: PricePoint[];
  binance: PricePoint[];
  basisRatio: number | null;
};

const ASSET_BY_PREFIX: Record<string, string> = {
  btc: "btc",
  eth: "eth",
  sol: "sol",
  xrp: "xrp",
  doge: "doge",
  bnb: "bnb",
  hype: "hype",
  ltc: "ltc",
  ada: "ada",
};

/**
 * Bounds on how far spot may move against a locked direction, in basis points per square-root
 * second. Only the pre-close phase consults these; the post-close phase needs no forecast at all.
 *
 * Calibrated from Binance one-second closes: for each asset these are the 99th percentile absolute
 * moves over 5, 10, 20 and 30 second horizons, divided by the square root of the horizon and
 * rounded up. `preCloseLockSigmas` then multiplies whichever value applies, so its default of 4 asks
 * for roughly three times the worst move seen over a full sampling run before it will trade.
 * HYPE has no Binance pair here, so it keeps a deliberately wide placeholder.
 */
const DEFAULT_ADVERSE_MOVE_BPS: Record<string, number> = {
  btc: 1.15,
  eth: 1.5,
  sol: 2.3,
  xrp: 2.7,
  doge: 2.8,
  bnb: 1.3,
  hype: 4,
  ltc: 2.8,
  ada: 4.6,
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

const booleanValue = (value: unknown, fallback: boolean, name: string): boolean => {
  if (value == null)
    return fallback;
  if (typeof value === "boolean")
    return value;
  if (typeof value === "string" && ["true", "false"].includes(value.toLowerCase()))
    return value.toLowerCase() === "true";
  throw new Error(`${name} must be a boolean.`);
};

const twapWindow = (value: unknown, name: string): ChainlinkTwapWindow => {
  const parsed = Number(value);
  if (parsed !== 30 && parsed !== 60)
    throw new Error(`${name} must be either 30 or 60, matching Chainlink's published TWAP streams.`);
  return parsed;
};

const getAsset = (slugPrefix: string): string | null => {
  const asset = slugPrefix.trim().toLowerCase().split("-")[0];
  return ASSET_BY_PREFIX[asset] ?? null;
};

const getChainlinkSymbol = (slugPrefix: string): string => {
  const asset = getAsset(slugPrefix);
  if (!asset)
    throw new Error(`No crypto reference symbol is configured for ${slugPrefix}.`);
  return `${asset}/usd`;
};

const getBinanceSymbol = (slugPrefix: string): string => {
  const asset = getAsset(slugPrefix);
  if (!asset)
    throw new Error(`No crypto reference symbol is configured for ${slugPrefix}.`);
  return `${asset}usdt`;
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

const parseAdverseMove = (value: unknown, defaults: Record<string, number>): Record<string, number> => {
  if (value == null)
    return { ...defaults };
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("adverseMoveBpsPerSqrtSecond must be an object keyed by asset.");
  const merged = { ...defaults };
  for (const [asset, bps] of Object.entries(value as Record<string, unknown>))
    merged[asset.trim().toLowerCase()] = positiveNumber(bps, `adverseMoveBpsPerSqrtSecond.${asset}`);
  return merged;
};

export const getDefaultResolutionLockOptions = (): ResolutionLockOptions => ({
  slugPrefixes: ["btc-updown-5m", "eth-updown-5m"],
  twapWindowSeconds: 60,
  minSettlementMarginBps: 0.2,
  maxReferenceAgeMs: 4000,
  sweepIntervalMs: 150,
  minEntryPrice: 0.5,
  minOrderUsdcSize: 5,
  maxMarketUsdcSize: 200,
  maxOpenUsdcExposure: 600,
  postCloseStartSeconds: 1,
  postCloseEndSeconds: 15,
  postCloseMaxEntryPrice: 0.995,
  enablePreCloseLock: false,
  preCloseStartSeconds: 20,
  preCloseMaxEntryPrice: 0.98,
  preCloseLockSigmas: 4,
  adverseMoveBpsPerSqrtSecond: { ...DEFAULT_ADVERSE_MOVE_BPS },
  basisEwmaAlpha: 0.05,
  enableConsensusEntry: false,
  consensusStartSeconds: 120,
  consensusMinPrice: 0.99,
  consensusMaxPrice: 0.995,
  claimSeconds: 300,
  dryRun: true,
});

export const parseResolutionLockOptions = (value: any): ResolutionLockOptions => {
  if (!value || typeof value !== "object")
    throw new Error("tradeOptions parameter is required.");

  const defaults = getDefaultResolutionLockOptions();
  const options: ResolutionLockOptions = {
    slugPrefixes: parseSlugPrefixes(value),
    twapWindowSeconds: twapWindow(value.twapWindowSeconds ?? defaults.twapWindowSeconds, "twapWindowSeconds"),
    minSettlementMarginBps: nonNegativeNumber(
      value.minSettlementMarginBps ?? defaults.minSettlementMarginBps,
      "minSettlementMarginBps",
    ),
    maxReferenceAgeMs: positiveNumber(value.maxReferenceAgeMs ?? defaults.maxReferenceAgeMs, "maxReferenceAgeMs"),
    sweepIntervalMs: positiveNumber(value.sweepIntervalMs ?? defaults.sweepIntervalMs, "sweepIntervalMs"),
    minEntryPrice: probability(value.minEntryPrice ?? defaults.minEntryPrice, "minEntryPrice"),
    minOrderUsdcSize: positiveNumber(value.minOrderUsdcSize ?? defaults.minOrderUsdcSize, "minOrderUsdcSize"),
    maxMarketUsdcSize: positiveNumber(value.maxMarketUsdcSize ?? defaults.maxMarketUsdcSize, "maxMarketUsdcSize"),
    maxOpenUsdcExposure: positiveNumber(
      value.maxOpenUsdcExposure ?? defaults.maxOpenUsdcExposure,
      "maxOpenUsdcExposure",
    ),
    postCloseStartSeconds: nonNegativeNumber(
      value.postCloseStartSeconds ?? defaults.postCloseStartSeconds,
      "postCloseStartSeconds",
    ),
    postCloseEndSeconds: positiveNumber(
      value.postCloseEndSeconds ?? defaults.postCloseEndSeconds,
      "postCloseEndSeconds",
    ),
    postCloseMaxEntryPrice: probability(
      value.postCloseMaxEntryPrice ?? defaults.postCloseMaxEntryPrice,
      "postCloseMaxEntryPrice",
    ),
    enablePreCloseLock: booleanValue(value.enablePreCloseLock, defaults.enablePreCloseLock, "enablePreCloseLock"),
    preCloseStartSeconds: positiveNumber(
      value.preCloseStartSeconds ?? defaults.preCloseStartSeconds,
      "preCloseStartSeconds",
    ),
    preCloseMaxEntryPrice: probability(
      value.preCloseMaxEntryPrice ?? defaults.preCloseMaxEntryPrice,
      "preCloseMaxEntryPrice",
    ),
    preCloseLockSigmas: positiveNumber(value.preCloseLockSigmas ?? defaults.preCloseLockSigmas, "preCloseLockSigmas"),
    adverseMoveBpsPerSqrtSecond: parseAdverseMove(
      value.adverseMoveBpsPerSqrtSecond,
      defaults.adverseMoveBpsPerSqrtSecond,
    ),
    basisEwmaAlpha: positiveNumber(value.basisEwmaAlpha ?? defaults.basisEwmaAlpha, "basisEwmaAlpha"),
    enableConsensusEntry: booleanValue(
      value.enableConsensusEntry,
      defaults.enableConsensusEntry,
      "enableConsensusEntry",
    ),
    consensusStartSeconds: positiveNumber(
      value.consensusStartSeconds ?? defaults.consensusStartSeconds,
      "consensusStartSeconds",
    ),
    consensusMinPrice: probability(value.consensusMinPrice ?? defaults.consensusMinPrice, "consensusMinPrice"),
    consensusMaxPrice: probability(value.consensusMaxPrice ?? defaults.consensusMaxPrice, "consensusMaxPrice"),
    claimSeconds: positiveNumber(value.claimSeconds ?? defaults.claimSeconds, "claimSeconds"),
    dryRun: booleanValue(value.dryRun, defaults.dryRun, "dryRun"),
  };

  if (options.postCloseEndSeconds <= options.postCloseStartSeconds)
    throw new Error("postCloseEndSeconds must be greater than postCloseStartSeconds.");
  if (options.minEntryPrice >= options.postCloseMaxEntryPrice)
    throw new Error("postCloseMaxEntryPrice must be greater than minEntryPrice.");
  if (options.maxMarketUsdcSize > options.maxOpenUsdcExposure)
    throw new Error("maxOpenUsdcExposure must be greater than or equal to maxMarketUsdcSize.");
  if (options.basisEwmaAlpha > 1)
    throw new Error("basisEwmaAlpha must be greater than 0 and at most 1.");
  if (options.enableConsensusEntry && options.consensusMinPrice > options.consensusMaxPrice)
    throw new Error("consensusMaxPrice must be greater than or equal to consensusMinPrice.");
  for (const prefix of options.slugPrefixes) {
    const timeframe = getTimeframeSeconds(prefix);
    if (options.twapWindowSeconds >= timeframe)
      throw new Error(`twapWindowSeconds must be shorter than the ${timeframe}-second timeframe for ${prefix}.`);
    if (options.enablePreCloseLock && options.preCloseStartSeconds >= options.twapWindowSeconds)
      throw new Error(
        "preCloseStartSeconds must be shorter than twapWindowSeconds; beyond that none of the " +
        "terminal TWAP is observed yet and the bound carries no information.",
      );
    if (options.enableConsensusEntry && options.consensusStartSeconds >= timeframe)
      throw new Error(`consensusStartSeconds must be shorter than the ${timeframe}-second timeframe for ${prefix}.`);
    getChainlinkSymbol(prefix);
  }
  return options;
};

export const resolutionLockOptionsRequireRestart = (
  current: ResolutionLockOptions,
  next: ResolutionLockOptions,
): boolean => {
  if (current.twapWindowSeconds !== next.twapWindowSeconds)
    return true;
  if (current.enablePreCloseLock !== next.enablePreCloseLock)
    return true;
  if (current.enableConsensusEntry !== next.enableConsensusEntry)
    return true;
  const currentPrefixes = [...current.slugPrefixes].sort();
  const nextPrefixes = [...next.slugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};

/** Latest sample at or before `atMs`, or null when the feed has no fresh enough value there. */
export const sampleAt = (points: PricePoint[], atMs: number, maxAgeMs: number): PricePoint | null => {
  let latest: PricePoint | null = null;
  for (const point of points) {
    if (point.timestampMs > atMs)
      break;
    latest = point;
  }
  return latest && atMs - latest.timestampMs <= maxAgeMs ? latest : null;
};

/** Arithmetic mean of the samples inside `[fromMs, toMs]`, which must already be observed. */
export const meanBetween = (points: PricePoint[], fromMs: number, toMs: number): number | null => {
  if (toMs <= fromMs)
    throw new Error("meanBetween requires an interval with a positive width.");
  let total = 0;
  let count = 0;
  for (const point of points) {
    if (point.timestampMs < fromMs)
      continue;
    if (point.timestampMs > toMs)
      break;
    total += point.value;
    count++;
  }
  return count === 0 ? null : total / count;
};

/**
 * Bounds the Chainlink TWAP that will be published at settlement.
 *
 * The resolution stream is itself a trailing mean over `windowSeconds`, so its value at settlement
 * differs from its value now only by the spot rolling into the window against the spot rolling out:
 *
 *   TWAP(end) = TWAP(now)
 *             + (remaining / window) * (mean spot over [now, end] - mean spot over [now - window, end - window])
 *
 * The roll-out term lies entirely in the past and is therefore exact. Only the roll-in term is
 * unknown, it is diluted by `remaining / window`, and it is bounded by an adverse move away from the
 * spot Binance is already showing. That is what lets a winner be declared before the market closes.
 */
export const calculateTerminalTwapBounds = (
  twapNow: number,
  rollOutMean: number,
  spotNow: number,
  remainingSeconds: number,
  windowSeconds: number,
  adverseMoveBps: number,
): TerminalTwapBounds => {
  if (![twapNow, rollOutMean, spotNow].every(value => Number.isFinite(value) && value > 0))
    throw new Error("Terminal TWAP inputs must be positive numbers.");
  if (!Number.isFinite(remainingSeconds) || remainingSeconds < 0)
    throw new Error("remainingSeconds must be zero or positive.");
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0)
    throw new Error("windowSeconds must be positive.");
  if (!Number.isFinite(adverseMoveBps) || adverseMoveBps < 0)
    throw new Error("adverseMoveBps must be zero or positive.");
  if (remainingSeconds > windowSeconds)
    throw new Error("remainingSeconds must not exceed windowSeconds.");

  const weight = remainingSeconds / windowSeconds;
  const adverse = adverseMoveBps / 10_000;
  return {
    low: twapNow + weight * (spotNow * (1 - adverse) - rollOutMean),
    high: twapNow + weight * (spotNow * (1 + adverse) - rollOutMean),
    expected: twapNow + weight * (spotNow - rollOutMean),
  };
};

/**
 * Declares a winner only when the whole bound sits on one side of the opening TWAP. Up/down markets
 * resolve "Up" on ties, so an exact match is a win for Up rather than a coin flip.
 */
export const calculateBoundedOutcome = (
  baseline: number,
  bounds: TerminalTwapBounds,
  minMarginBps: number,
  basis: LockedOutcome["basis"],
): LockedOutcome | null => {
  if (!Number.isFinite(baseline) || baseline <= 0)
    throw new Error("baseline must be a positive number.");
  if (!Number.isFinite(minMarginBps) || minMarginBps < 0)
    throw new Error("minMarginBps must be zero or positive.");

  const toBps = (value: number) => ((value - baseline) / baseline) * 10_000;
  const lowBps = toBps(bounds.low);
  const highBps = toBps(bounds.high);
  if (lowBps >= minMarginBps)
    return { direction: "Up", baseline, terminalTwap: bounds.expected, marginBps: lowBps, basis };
  if (highBps <= -minMarginBps)
    return { direction: "Down", baseline, terminalTwap: bounds.expected, marginBps: highBps, basis };
  return null;
};

/** Best ask across the book, used by the consensus phase to read the market's own confidence. */
export const getBestAsk = (book: any): number | null => {
  const asks = (book?.asks ?? []) as Array<{ price: string | number; size: string | number }>;
  let best: number | null = null;
  for (const level of asks) {
    const price = Number(level.price);
    const size = Number(level.size);
    if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0)
      continue;
    if (best == null || price < best)
      best = price;
  }
  return best;
};

export class ResolutionLockTrade extends BaseTradeStrategy<ResolutionLockOptions> {
  private feeds = new Map<string, FeedState>();
  private markets = new Map<string, MarketState>();
  private closeTwapFeed: (() => Promise<void>) | null = null;
  private closeChainlinkFeed: (() => Promise<void>) | null = null;
  private closeBinanceFeed: (() => Promise<void>) | null = null;
  private baselinesCaptured = 0;
  private settledEntries = 0;
  private lockedEntries = 0;
  private consensusEntries = 0;
  private marketsEntered = 0;
  private ordersSubmitted = 0;
  private skippedNoBaseline = 0;
  private skippedNoDepth = 0;
  private skippedStaleFeed = 0;
  private skippedLateSettlement = 0;
  private totalSpent = 0;
  private totalShares = 0;
  private lastEntry: Record<string, unknown> = {};

  getStrategyType(): "resolution-lock" {
    return "resolution-lock";
  }

  getStatus(): Record<string, unknown> {
    return {
      baselinesCaptured: this.baselinesCaptured,
      settledEntries: this.settledEntries,
      lockedEntries: this.lockedEntries,
      consensusEntries: this.consensusEntries,
      marketsEntered: this.marketsEntered,
      ordersSubmitted: this.ordersSubmitted,
      skippedNoBaseline: this.skippedNoBaseline,
      skippedNoDepth: this.skippedNoDepth,
      skippedStaleFeed: this.skippedStaleFeed,
      skippedLateSettlement: this.skippedLateSettlement,
      totalSpent: Number(this.totalSpent.toFixed(2)),
      totalShares: Number(this.totalShares.toFixed(2)),
      averageEntryPrice: this.totalShares > 0 ? Number((this.totalSpent / this.totalShares).toFixed(4)) : null,
      openExposure: Number(this.getOpenExposure().toFixed(2)),
      trackedMarkets: this.markets.size,
      lastEntry: this.lastEntry,
    };
  }

  protected async onStart(version: number): Promise<void> {
    const chainlinkSymbols = [...new Set(this.options.slugPrefixes.map(getChainlinkSymbol))];
    this.closeTwapFeed = await this.client.subscribeChainlinkTwap(
      this.options.twapWindowSeconds,
      chainlinkSymbols,
      tick => this.onTwapTick(tick, version),
    );

    // Spot feeds only matter to the phases that act before the resolution value exists.
    if (!this.options.enablePreCloseLock && !this.options.enableConsensusEntry)
      return;

    this.closeChainlinkFeed = await this.client.subscribeCryptoPrices(
      "chainlink",
      chainlinkSymbols,
      tick => this.onChainlinkTick(tick, version),
    );
    const binanceSymbols = [...new Set(this.options.slugPrefixes.map(getBinanceSymbol))];
    this.closeBinanceFeed = await this.client.subscribeCryptoPrices(
      "binance",
      binanceSymbols,
      tick => this.onBinanceTick(tick, version),
    );
  }

  protected async onStop(): Promise<void> {
    const closers = [this.closeTwapFeed, this.closeChainlinkFeed, this.closeBinanceFeed];
    this.closeTwapFeed = null;
    this.closeChainlinkFeed = null;
    this.closeBinanceFeed = null;
    for (const close of closers)
      await close?.();
    await Promise.all([...this.markets.values()].map(async state => {
      const closeBookFeed = state.closeBookFeed;
      state.closeBookFeed = null;
      await closeBookFeed?.();
    }));
    this.markets.clear();
    this.feeds.clear();
  }

  private getOpenExposure(): number {
    let exposure = 0;
    for (const state of this.markets.values())
      exposure += state.spent;
    return exposure;
  }

  private getFeed(symbol: string): FeedState {
    let feed = this.feeds.get(symbol);
    if (!feed) {
      feed = { twap: [], chainlink: [], binance: [], basisRatio: null };
      this.feeds.set(symbol, feed);
    }
    return feed;
  }

  private static toMs(timestamp: number): number {
    return timestamp > 10_000_000_000 ? Math.floor(timestamp) : Math.floor(timestamp * 1000);
  }

  private trimPoints(points: PricePoint[], nowMs: number): void {
    const keepAfter = nowMs - Math.max(600, this.options.twapWindowSeconds * 6) * 1000;
    while (points.length > 1 && points[1].timestampMs < keepAfter)
      points.shift();
  }

  private onBinanceTick(tick: CryptoPriceTick, version: number): void {
    if (!this.running || version !== this.runVersion)
      return;
    const asset = tick.symbol.toLowerCase().replace(/usdt$/, "");
    const feed = this.getFeed(`${asset}/usd`);
    const timestampMs = ResolutionLockTrade.toMs(tick.timestamp);
    feed.binance.push({ timestampMs, value: tick.value });
    this.trimPoints(feed.binance, timestampMs);
  }

  private onChainlinkTick(tick: CryptoPriceTick, version: number): void {
    if (!this.running || version !== this.runVersion)
      return;
    const feed = this.getFeed(tick.symbol.toLowerCase());
    const timestampMs = ResolutionLockTrade.toMs(tick.timestamp);
    feed.chainlink.push({ timestampMs, value: tick.value });
    this.trimPoints(feed.chainlink, timestampMs);

    const latestBinance = feed.binance[feed.binance.length - 1];
    if (latestBinance && latestBinance.value > 0) {
      const ratio = tick.value / latestBinance.value;
      feed.basisRatio = feed.basisRatio == null
        ? ratio
        : feed.basisRatio * (1 - this.options.basisEwmaAlpha) + ratio * this.options.basisEwmaAlpha;
    }
  }

  /**
   * The TWAP stream is the resolution source, so it drives the state machine: every tick both
   * settles windows whose boundary sample has now been published and re-tests the open window.
   */
  private async onTwapTick(tick: CryptoPriceTick, version: number): Promise<void> {
    if (!this.running || version !== this.runVersion)
      return;

    const symbol = tick.symbol.toLowerCase();
    const feed = this.getFeed(symbol);
    const timestampMs = ResolutionLockTrade.toMs(tick.timestamp);
    feed.twap.push({ timestampMs, value: tick.value });
    this.trimPoints(feed.twap, timestampMs);

    for (const prefix of this.options.slugPrefixes) {
      if (getChainlinkSymbol(prefix) !== symbol)
        continue;
      try {
        await this.evaluate(prefix, symbol, timestampMs, version);
      } catch (error) {
        logger.error(`[ResolutionLock] evaluation failed prefix=${prefix}`, error);
      }
    }
  }

  private async evaluate(prefix: string, symbol: string, nowMs: number, version: number): Promise<void> {
    const timeframe = getTimeframeSeconds(prefix);
    const nowSeconds = Math.floor(nowMs / 1000);
    const start = prefix.includes("-4h")
      ? nowSeconds - ((nowSeconds - 3600) % timeframe)
      : nowSeconds - (nowSeconds % timeframe);
    this.pruneBefore(nowSeconds - timeframe * 3);

    // A closed window is only reachable from an earlier map entry, and by the time this tick lands
    // its boundary TWAP sample is published, so the winner is a fact rather than a forecast.
    for (const closed of [...this.markets.values()]) {
      if (closed.prefix !== prefix || closed.phase !== "watching" || nowMs < closed.end * 1000)
        continue;
      if (nowMs > (closed.end + this.options.postCloseEndSeconds) * 1000) {
        closed.phase = "done";
        this.skippedLateSettlement++;
        logger.info(
          `[ResolutionLock] skip slug=${closed.slug} reason=late-settlement ` +
          `lateBy=${((nowMs / 1000) - closed.end).toFixed(1)}s ` +
          `postCloseEndSeconds=${this.options.postCloseEndSeconds}`,
        );
        continue;
      }
      await this.settleWindow(closed, version);
    }

    const slug = getFullSlugName(prefix, start);
    let state = this.markets.get(slug);
    if (!state) {
      state = {
        slug,
        prefix,
        asset: getAsset(prefix)!,
        symbol,
        start,
        end: start + timeframe,
        baseline: null,
        outcome: null,
        phase: "watching",
        spent: 0,
        shares: 0,
        fills: 0,
        attempts: 0,
        lastSkipLogMs: 0,
        market: null,
        books: new Map(),
        closeBookFeed: null,
      };
      this.markets.set(slug, state);
      void this.prepareMarket(state, version);
      logger.info(
        `[ResolutionLock] window open slug=${slug} start=${start} end=${state.end} ` +
        `twapPoints=${this.getFeed(symbol).twap.length} tracked=${this.markets.size}`,
      );
    }
    if (state.phase !== "watching" || !this.captureBaseline(state))
      return;

    const remainingSeconds = state.end - nowMs / 1000;
    if (this.options.enablePreCloseLock && remainingSeconds <= this.options.preCloseStartSeconds) {
      if (await this.tryPreCloseLock(state, nowMs, remainingSeconds, version))
        return;
    }
    if (this.options.enableConsensusEntry && remainingSeconds <= this.options.consensusStartSeconds)
      await this.tryConsensusEntry(state, nowMs, remainingSeconds, version);
  }

  /**
   * The opening TWAP is read straight off the resolution stream rather than reconstructed from spot,
   * so a market is only skipped when the feed genuinely had no sample at its boundary.
   */
  private captureBaseline(state: MarketState): boolean {
    if (state.baseline != null)
      return true;
    const feed = this.getFeed(state.symbol);
    const sample = sampleAt(feed.twap, state.start * 1000, this.options.maxReferenceAgeMs);
    if (!sample)
      return false;
    state.baseline = sample.value;
    this.baselinesCaptured++;
    logger.info(
      `[ResolutionLock] baseline slug=${state.slug} baseline=${sample.value.toFixed(6)} ` +
      `sampleAgeMs=${state.start * 1000 - sample.timestampMs}`,
    );
    return true;
  }

  private async settleWindow(state: MarketState, version: number): Promise<void> {
    const feed = this.getFeed(state.symbol);
    if (!this.captureBaseline(state)) {
      state.phase = "done";
      this.skippedNoBaseline++;
      logger.info(`[ResolutionLock] skip slug=${state.slug} reason=no-baseline`);
      return;
    }

    const terminal = sampleAt(feed.twap, state.end * 1000, this.options.maxReferenceAgeMs);
    if (!terminal) {
      state.phase = "done";
      this.skippedStaleFeed++;
      logger.info(`[ResolutionLock] skip slug=${state.slug} reason=no-terminal-twap`);
      return;
    }

    const marginBps = ((terminal.value - state.baseline!) / state.baseline!) * 10_000;
    state.outcome = {
      direction: terminal.value >= state.baseline! ? "Up" : "Down",
      baseline: state.baseline!,
      terminalTwap: terminal.value,
      marginBps,
      basis: "settled",
    };
    state.phase = "entering";
    this.settledEntries++;
    logger.info(
      `[ResolutionLock] settled slug=${state.slug} direction=${state.outcome.direction} ` +
      `baseline=${state.baseline!.toFixed(6)} terminal=${terminal.value.toFixed(6)} ` +
      `marginBps=${marginBps.toFixed(3)} dryRun=${this.options.dryRun}`,
    );
    void this.runEntry(
      state,
      this.options.postCloseMaxEntryPrice,
      state.end + this.options.postCloseStartSeconds,
      state.end + this.options.postCloseEndSeconds,
      version,
    );
  }

  private async tryPreCloseLock(
    state: MarketState,
    nowMs: number,
    remainingSeconds: number,
    version: number,
  ): Promise<boolean> {
    const feed = this.getFeed(state.symbol);
    // Throttled so the closing seconds of every window leave a readable trace instead of one line
    // per tick.
    const shouldLog = nowMs - state.lastSkipLogMs >= 1000;
    if (shouldLog)
      state.lastSkipLogMs = nowMs;

    const twapNow = feed.twap[feed.twap.length - 1];
    const binanceNow = feed.binance[feed.binance.length - 1];
    if (!twapNow || !binanceNow ||
        nowMs - twapNow.timestampMs > this.options.maxReferenceAgeMs ||
        nowMs - binanceNow.timestampMs > this.options.maxReferenceAgeMs) {
      this.skippedStaleFeed++;
      if (shouldLog)
        logger.info(
          `[ResolutionLock] pre-close skip slug=${state.slug} reason=stale-feed ` +
          `twapAgeMs=${twapNow ? nowMs - twapNow.timestampMs : "none"} ` +
          `binanceAgeMs=${binanceNow ? nowMs - binanceNow.timestampMs : "none"}`,
        );
      return false;
    }

    // Spot leaving the trailing window over the remaining seconds. Chainlink spot is used here
    // because that stretch is already observed, which keeps basis error out of the known term.
    const windowMs = this.options.twapWindowSeconds * 1000;
    const rollOutMean = meanBetween(feed.chainlink, nowMs - windowMs, state.end * 1000 - windowMs);
    if (rollOutMean == null) {
      this.skippedStaleFeed++;
      if (shouldLog)
        logger.info(`[ResolutionLock] pre-close skip slug=${state.slug} reason=no-rolloff-samples`);
      return false;
    }

    const basisRatio = feed.basisRatio ?? 1;
    const spotNow = binanceNow.value * basisRatio;
    const adverseMoveBps = (this.options.adverseMoveBpsPerSqrtSecond[state.asset] ?? DEFAULT_ADVERSE_MOVE_BPS.btc) *
      Math.sqrt(Math.max(0, remainingSeconds)) * this.options.preCloseLockSigmas;
    const bounds = calculateTerminalTwapBounds(
      twapNow.value,
      rollOutMean,
      spotNow,
      Math.max(0, Math.min(remainingSeconds, this.options.twapWindowSeconds)),
      this.options.twapWindowSeconds,
      adverseMoveBps,
    );
    const outcome = calculateBoundedOutcome(state.baseline!, bounds, this.options.minSettlementMarginBps, "locked");
    if (!outcome) {
      if (shouldLog)
        logger.info(
          `[ResolutionLock] pre-close skip slug=${state.slug} reason=not-locked ` +
          `baseline=${state.baseline!.toFixed(6)} twapNow=${twapNow.value.toFixed(6)} ` +
          `rollOut=${rollOutMean.toFixed(6)} spot=${spotNow.toFixed(6)} ` +
          `bounds=[${bounds.low.toFixed(6)},${bounds.high.toFixed(6)}] ` +
          `adverseBps=${adverseMoveBps.toFixed(2)} remaining=${remainingSeconds.toFixed(1)}s`,
        );
      return false;
    }

    state.outcome = outcome;
    state.phase = "entering";
    this.lockedEntries++;
    logger.info(
      `[ResolutionLock] pre-close lock slug=${state.slug} direction=${outcome.direction} ` +
      `marginBps=${outcome.marginBps.toFixed(3)} adverseBps=${adverseMoveBps.toFixed(2)} ` +
      `remaining=${remainingSeconds.toFixed(1)}s`,
    );
    // Entry stays open through the post-close window so a lock that finds no depth before the close
    // can still be filled once losing holders start dumping.
    void this.runEntry(
      state,
      this.options.preCloseMaxEntryPrice,
      0,
      state.end + this.options.postCloseEndSeconds,
      version,
    );
    return true;
  }

  /**
   * Reproduces the observed habit of paying up to ~0.99 for an outcome the book already treats as
   * settled. The oracle direction still has to agree, which costs nothing and blocks the case where
   * the book is confidently wrong.
   */
  private async tryConsensusEntry(
    state: MarketState,
    nowMs: number,
    remainingSeconds: number,
    version: number,
  ): Promise<void> {
    const feed = this.getFeed(state.symbol);
    const twapNow = feed.twap[feed.twap.length - 1];
    if (!twapNow || nowMs - twapNow.timestampMs > this.options.maxReferenceAgeMs || !state.market)
      return;

    const direction: "Up" | "Down" = twapNow.value >= state.baseline! ? "Up" : "Down";
    const outcomeIndex = this.getOutcomeIndex(state.market, direction);
    if (outcomeIndex < 0)
      return;
    const tokenId = state.market.clobTokenIds[outcomeIndex];
    const cached = state.books.get(tokenId);
    if (!cached || Date.now() - cached.receivedAtMs > this.options.maxReferenceAgeMs)
      return;
    const bestAsk = getBestAsk(cached.book);
    if (bestAsk == null || bestAsk < this.options.consensusMinPrice || bestAsk > this.options.consensusMaxPrice)
      return;

    state.outcome = {
      direction,
      baseline: state.baseline!,
      terminalTwap: twapNow.value,
      marginBps: ((twapNow.value - state.baseline!) / state.baseline!) * 10_000,
      basis: "consensus",
    };
    state.phase = "entering";
    this.consensusEntries++;
    logger.info(
      `[ResolutionLock] consensus entry slug=${state.slug} direction=${direction} ` +
      `bestAsk=${bestAsk.toFixed(4)} remaining=${remainingSeconds.toFixed(1)}s`,
    );
    void this.runEntry(
      state,
      this.options.consensusMaxPrice,
      0,
      state.end + this.options.postCloseEndSeconds,
      version,
    );
  }

  private async prepareMarket(state: MarketState, version: number): Promise<void> {
    try {
      const market = await this.client.getMarketBySlug(state.slug);
      if (!this.running || version !== this.runVersion || state.phase === "done")
        return;
      state.market = market;
      state.closeBookFeed = await this.client.subscribeOrderBooks(
        market.clobTokenIds,
        (tokenId, book, receivedAtMs) => {
          state.books.set(tokenId, { book, receivedAtMs });
        },
      );
      logger.info(`[ResolutionLock] market prepared slug=${state.slug} tokens=${market.clobTokenIds.length}`);
    } catch (error) {
      logger.warn(`[ResolutionLock] market preparation failed slug=${state.slug}; using REST books`, error);
    }
  }

  private async runEntry(
    state: MarketState,
    maxEntryPrice: number,
    startSeconds: number,
    endSeconds: number,
    version: number,
  ): Promise<void> {
    try {
      await this.enterMarket(state, maxEntryPrice, startSeconds, endSeconds, version);
    } catch (error) {
      logger.error(`[ResolutionLock] entry failed slug=${state.slug}`, error);
    } finally {
      state.phase = "done";
      const closeBookFeed = state.closeBookFeed;
      state.closeBookFeed = null;
      await closeBookFeed?.().catch(error =>
        logger.warn(`[ResolutionLock] order-book stream close failed slug=${state.slug}`, error));
    }
  }

  private async enterMarket(
    state: MarketState,
    maxEntryPrice: number,
    startSeconds: number,
    endSeconds: number,
    version: number,
  ): Promise<void> {
    const outcome = state.outcome!;
    const market = state.market ?? await this.client.getMarketBySlug(state.slug);
    const outcomeIndex = this.getOutcomeIndex(market, outcome.direction);
    if (outcomeIndex < 0) {
      logger.warn(
        `[ResolutionLock] no ${outcome.direction} outcome slug=${state.slug} ` +
        `outcomes=[${(market?.outcomes ?? []).join("|")}]`,
      );
      return;
    }
    const tokenId = market.clobTokenIds[outcomeIndex];

    this.lastEntry = {
      slug: state.slug,
      direction: outcome.direction,
      basis: outcome.basis,
      baseline: outcome.baseline,
      terminalTwap: outcome.terminalTwap,
      marginBps: outcome.marginBps,
      maxEntryPrice,
      dryRun: this.options.dryRun,
    };

    const waitMs = startSeconds * 1000 - Date.now();
    if (waitMs > 0)
      await delay(waitMs);

    let entered = false;
    const deadlineMs = endSeconds * 1000;
    while (this.running && version === this.runVersion && Date.now() < deadlineMs) {
      state.attempts++;
      const budget = Math.min(
        this.options.maxMarketUsdcSize - state.spent,
        this.options.maxOpenUsdcExposure - this.getOpenExposure(),
      );
      if (budget < this.options.minOrderUsdcSize)
        break;

      // Only the first attempt trusts the pushed snapshot; a FAK order can consume or invalidate it.
      const pushed = state.attempts === 1 ? state.books.get(tokenId) : null;
      const cached = pushed && Date.now() - pushed.receivedAtMs <= this.options.maxReferenceAgeMs ? pushed : null;
      const book = cached?.book ?? await this.client.getOrderBook(tokenId);
      const { notional, shares, worstPrice } = calculateSweepableNotional(
        book,
        this.options.minEntryPrice,
        maxEntryPrice,
      );
      if (notional < this.options.minOrderUsdcSize) {
        this.skippedNoDepth++;
        if (state.attempts === 1)
          logger.info(
            `[ResolutionLock] waiting slug=${state.slug} direction=${outcome.direction} ` +
            `reason=no-eligible-depth minPrice=${this.options.minEntryPrice} ` +
            `maxPrice=${maxEntryPrice} ${describeAsks(book)}`,
          );
        await delay(this.options.sweepIntervalMs);
        continue;
      }

      const amount = Math.min(notional, budget);
      logger.info(
        `[ResolutionLock] sweeping slug=${state.slug} basis=${outcome.basis} token=${tokenId} ` +
        `amount=${amount.toFixed(2)} depth=${notional.toFixed(2)} shares=${shares.toFixed(2)} ` +
        `worstAsk=${worstPrice.toFixed(4)}`,
      );

      if (this.options.dryRun) {
        // Dry runs still accumulate into the totals so a paper session reports the average entry
        // price it would have paid, which is the number worth judging before going live.
        const averagePrice = shares > 0 ? notional / shares : worstPrice;
        const filledShares = averagePrice > 0 ? amount / averagePrice : 0;
        state.spent += amount;
        state.shares += filledShares;
        state.fills++;
        this.totalSpent += amount;
        this.totalShares += filledShares;
        entered = true;
        break;
      }

      const response = await this.client.executeMarketOrder({
        tokenId,
        amount,
        maxSpend: amount,
        maxPrice: maxEntryPrice,
        side: OrderSide.BUY,
        orderType: OrderType.FAK,
      });
      this.ordersSubmitted++;
      if (!response?.ok) {
        logger.error(`[ResolutionLock] order failed slug=${state.slug}`, response);
        await delay(this.options.sweepIntervalMs);
        continue;
      }

      // On a BUY the maker asset is USDC and the taker asset is the outcome token.
      const accepted = response as { makingAmount?: string; takingAmount?: string };
      const filledUsdc = Number(accepted.makingAmount ?? 0) || amount;
      const filledShares = Number(accepted.takingAmount ?? 0) || 0;
      state.spent += filledUsdc;
      state.shares += filledShares;
      state.fills++;
      this.totalSpent += filledUsdc;
      this.totalShares += filledShares;
      entered = true;
      logger.info(`[ResolutionLock] order filled slug=${state.slug} spent=${state.spent.toFixed(2)}`, response);
      await delay(this.options.sweepIntervalMs);
    }

    if (entered)
      this.marketsEntered++;
    else
      logger.info(
        `[ResolutionLock] entry missed slug=${state.slug} direction=${outcome.direction} ` +
        `basis=${outcome.basis} attempts=${state.attempts}`,
      );
  }

  private getOutcomeIndex(market: Market, direction: "Up" | "Down"): number {
    return market.outcomes.findIndex(outcome => outcome.trim().toLowerCase() === direction.toLowerCase());
  }

  private pruneBefore(timestamp: number): void {
    for (const [slug, state] of this.markets) {
      if (state.end < timestamp && state.phase !== "entering") {
        const closeBookFeed = state.closeBookFeed;
        state.closeBookFeed = null;
        void closeBookFeed?.().catch(error =>
          logger.warn(`[ResolutionLock] pruned stream close failed slug=${slug}`, error));
        this.markets.delete(slug);
      }
    }
  }
}
