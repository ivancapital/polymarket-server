import { OrderSide, OrderType } from "@polymarket/client";
import { logger } from "../monitor/logger";
import type { Market } from "../models/trade";
import type { CryptoPriceTick, CryptoReferenceSource } from "../services/polymarket";
import { PolyMarketClient } from "../services/polymarket";
import { delay, getFullSlugName, getTimeframeSeconds } from "../utils/utilsHelper";
import { BaseStrategyOptions, BaseTradeStrategy } from "./base-trade";
import {
  calculateHybridForecastSpot,
  calculateProjectedTerminalTwap,
  calculateTimeWeightedAverage,
} from "./oracle-market-maker";
import type { PricePoint } from "./oracle-market-maker";

export type SettlementSweepOptions = BaseStrategyOptions & {
  twapWindowSeconds: number;
  minSettlementMarginBps: number;
  maxReferenceAgeMs: number;
  sweepStartSeconds: number;
  sweepEndSeconds: number;
  sweepIntervalMs: number;
  minEntryPrice: number;
  maxEntryPrice: number;
  minOrderUsdcSize: number;
  maxMarketUsdcSize: number;
  maxOpenUsdcExposure: number;
  enablePreCloseEntry: boolean;
  preCloseStartSeconds: number;
  preCloseMaxEntryPrice: number;
  preCloseLockSigmas: number;
  hybridBinanceWeight: number;
  basisEwmaAlpha: number;
  volatilityBpsPerSqrtSecond: Record<string, number>;
};

export type SettlementOutcome = {
  direction: "Up" | "Down";
  baseline: number;
  terminalTwap: number;
  marginBps: number;
};

type MarketState = {
  slug: string;
  prefix: string;
  symbol: string;
  start: number;
  end: number;
  baseline: number | null;
  outcome: SettlementOutcome | null;
  phase: "watching" | "sweeping" | "done";
  spent: number;
  shares: number;
  fills: number;
  sweepAttempts: number;
  lastPreCloseLogMs: number;
  market: Market | null;
  books: Map<string, { book: any; receivedAtMs: number }>;
  closeBookFeed: (() => Promise<void>) | null;
};

type FeedState = {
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

const DEFAULT_VOLATILITY_BPS: Record<string, number> = {
  btc: 0.45,
  eth: 0.7,
  sol: 1.1,
  xrp: 1.2,
  doge: 1.4,
  bnb: 0.8,
  hype: 1.8,
  ltc: 1.1,
  ada: 1.3,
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

const parseVolatility = (
  value: unknown,
  defaults: Record<string, number>,
): Record<string, number> => {
  if (value == null)
    return { ...defaults };
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("volatilityBpsPerSqrtSecond must be an object keyed by asset.");
  const merged = { ...defaults };
  for (const [asset, bps] of Object.entries(value as Record<string, unknown>))
    merged[asset.trim().toLowerCase()] = positiveNumber(bps, `volatilityBpsPerSqrtSecond.${asset}`);
  return merged;
};

export const getDefaultSettlementSweepOptions = (): SettlementSweepOptions => ({
  slugPrefixes: ["btc-updown-5m", "eth-updown-5m"],
  twapWindowSeconds: 60,
  minSettlementMarginBps: 0.5,
  maxReferenceAgeMs: 6000,
  sweepStartSeconds: 0,
  sweepEndSeconds: 12,
  sweepIntervalMs: 100,
  minEntryPrice: 0.01,
  maxEntryPrice: 0.97,
  minOrderUsdcSize: 5,
  maxMarketUsdcSize: 50,
  maxOpenUsdcExposure: 200,
  enablePreCloseEntry: true,
  preCloseStartSeconds: 15,
  preCloseMaxEntryPrice: 0.95,
  preCloseLockSigmas: 5,
  hybridBinanceWeight: 0.7,
  basisEwmaAlpha: 0.05,
  volatilityBpsPerSqrtSecond: { ...DEFAULT_VOLATILITY_BPS },
  claimSeconds: 300,
  dryRun: true,
});

export const parseSettlementSweepOptions = (value: any): SettlementSweepOptions => {
  if (!value || typeof value !== "object")
    throw new Error("tradeOptions parameter is required.");

  const defaults = getDefaultSettlementSweepOptions();
  const options: SettlementSweepOptions = {
    slugPrefixes: parseSlugPrefixes(value),
    twapWindowSeconds: positiveNumber(value.twapWindowSeconds ?? defaults.twapWindowSeconds, "twapWindowSeconds"),
    minSettlementMarginBps: nonNegativeNumber(
      value.minSettlementMarginBps ?? defaults.minSettlementMarginBps,
      "minSettlementMarginBps",
    ),
    maxReferenceAgeMs: positiveNumber(value.maxReferenceAgeMs ?? defaults.maxReferenceAgeMs, "maxReferenceAgeMs"),
    sweepStartSeconds: nonNegativeNumber(value.sweepStartSeconds ?? defaults.sweepStartSeconds, "sweepStartSeconds"),
    sweepEndSeconds: positiveNumber(value.sweepEndSeconds ?? defaults.sweepEndSeconds, "sweepEndSeconds"),
    sweepIntervalMs: positiveNumber(value.sweepIntervalMs ?? defaults.sweepIntervalMs, "sweepIntervalMs"),
    minEntryPrice: probability(value.minEntryPrice ?? defaults.minEntryPrice, "minEntryPrice"),
    maxEntryPrice: probability(value.maxEntryPrice ?? defaults.maxEntryPrice, "maxEntryPrice"),
    minOrderUsdcSize: positiveNumber(value.minOrderUsdcSize ?? defaults.minOrderUsdcSize, "minOrderUsdcSize"),
    maxMarketUsdcSize: positiveNumber(value.maxMarketUsdcSize ?? defaults.maxMarketUsdcSize, "maxMarketUsdcSize"),
    maxOpenUsdcExposure: positiveNumber(
      value.maxOpenUsdcExposure ?? defaults.maxOpenUsdcExposure,
      "maxOpenUsdcExposure",
    ),
    enablePreCloseEntry: booleanValue(value.enablePreCloseEntry, defaults.enablePreCloseEntry, "enablePreCloseEntry"),
    preCloseStartSeconds: positiveNumber(
      value.preCloseStartSeconds ?? defaults.preCloseStartSeconds,
      "preCloseStartSeconds",
    ),
    preCloseMaxEntryPrice: probability(
      value.preCloseMaxEntryPrice ?? defaults.preCloseMaxEntryPrice,
      "preCloseMaxEntryPrice",
    ),
    preCloseLockSigmas: positiveNumber(value.preCloseLockSigmas ?? defaults.preCloseLockSigmas, "preCloseLockSigmas"),
    hybridBinanceWeight: nonNegativeNumber(
      value.hybridBinanceWeight ?? defaults.hybridBinanceWeight,
      "hybridBinanceWeight",
    ),
    basisEwmaAlpha: positiveNumber(value.basisEwmaAlpha ?? defaults.basisEwmaAlpha, "basisEwmaAlpha"),
    volatilityBpsPerSqrtSecond: parseVolatility(value.volatilityBpsPerSqrtSecond, defaults.volatilityBpsPerSqrtSecond),
    claimSeconds: positiveNumber(value.claimSeconds ?? defaults.claimSeconds, "claimSeconds"),
    dryRun: booleanValue(value.dryRun, defaults.dryRun, "dryRun"),
  };

  if (options.minEntryPrice >= options.maxEntryPrice)
    throw new Error("maxEntryPrice must be greater than minEntryPrice.");
  if (options.sweepEndSeconds <= options.sweepStartSeconds)
    throw new Error("sweepEndSeconds must be greater than sweepStartSeconds.");
  if (options.maxMarketUsdcSize > options.maxOpenUsdcExposure)
    throw new Error("maxOpenUsdcExposure must be greater than or equal to maxMarketUsdcSize.");
  if (options.hybridBinanceWeight > 1)
    throw new Error("hybridBinanceWeight must be between 0 and 1.");
  if (options.basisEwmaAlpha > 1)
    throw new Error("basisEwmaAlpha must be greater than 0 and at most 1.");
  if (options.enablePreCloseEntry && options.preCloseMaxEntryPrice > options.maxEntryPrice)
    throw new Error("preCloseMaxEntryPrice must not exceed maxEntryPrice.");
  for (const prefix of options.slugPrefixes) {
    const timeframe = getTimeframeSeconds(prefix);
    if (options.twapWindowSeconds >= timeframe)
      throw new Error(`twapWindowSeconds must be shorter than the ${timeframe}-second timeframe for ${prefix}.`);
    if (options.enablePreCloseEntry && options.preCloseStartSeconds >= timeframe)
      throw new Error(`preCloseStartSeconds must be shorter than the ${timeframe}-second timeframe for ${prefix}.`);
    getReferenceSymbol(prefix, "chainlink");
  }
  return options;
};

export const settlementSweepOptionsRequireRestart = (
  current: SettlementSweepOptions,
  next: SettlementSweepOptions,
): boolean => {
  if (current.enablePreCloseEntry !== next.enablePreCloseEntry)
    return true;
  const currentPrefixes = [...current.slugPrefixes].sort();
  const nextPrefixes = [...next.slugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};

/**
 * Crypto up/down markets resolve against Chainlink's trailing TWAP. The RTDS Chainlink topic used
 * by this service supplies reference-price samples, so we reconstruct the boundary TWAP from those
 * samples instead of treating the last RTDS tick as the resolution value.
 */
export const calculateSettlementOutcome = (
  baseline: number,
  terminalTwap: number,
  minMarginBps: number,
): SettlementOutcome | null => {
  if (![baseline, terminalTwap].every(value => Number.isFinite(value) && value > 0))
    throw new Error("Settlement prices must be positive numbers.");
  if (!Number.isFinite(minMarginBps) || minMarginBps < 0)
    throw new Error("minMarginBps must be zero or positive.");

  const marginBps = ((terminalTwap - baseline) / baseline) * 10_000;
  if (Math.abs(marginBps) < minMarginBps)
    return null;
  return {
    direction: marginBps >= 0 ? "Up" : "Down",
    baseline,
    terminalTwap,
    marginBps,
  };
};

/**
 * Worst-case projection used by the optional pre-close mode: assumes the reference price moves
 * `lockSigmas` standard deviations against the current direction for the remainder of the window
 * and only enters when the settlement still cannot flip.
 */
export const calculateLockedOutcome = (
  chainlinkPoints: PricePoint[],
  baseline: number,
  forecastSpot: number,
  nowMs: number,
  settlementMs: number,
  twapWindowSeconds: number,
  volatilityBpsPerSqrtSecond: number,
  lockSigmas: number,
  minMarginBps: number,
): SettlementOutcome | null => {
  if (![baseline, forecastSpot].every(value => Number.isFinite(value) && value > 0))
    throw new Error("Locked outcome prices must be positive numbers.");
  if (!Number.isFinite(volatilityBpsPerSqrtSecond) || volatilityBpsPerSqrtSecond <= 0)
    throw new Error("volatilityBpsPerSqrtSecond must be positive.");
  if (!Number.isFinite(lockSigmas) || lockSigmas <= 0)
    throw new Error("lockSigmas must be positive.");

  const remainingSeconds = Math.max(0, (settlementMs - nowMs) / 1000);
  const adverseFraction =
    (volatilityBpsPerSqrtSecond * Math.sqrt(remainingSeconds) * lockSigmas) / 10_000;
  if (adverseFraction >= 1)
    return null;

  const expected = calculateProjectedTerminalTwap(
    chainlinkPoints,
    nowMs,
    settlementMs,
    twapWindowSeconds,
    forecastSpot,
  );
  if (expected == null)
    return null;

  const direction: "Up" | "Down" = expected >= baseline ? "Up" : "Down";
  const adverseSpot = direction === "Up"
    ? forecastSpot * (1 - adverseFraction)
    : forecastSpot * (1 + adverseFraction);
  const worstTerminal = calculateProjectedTerminalTwap(
    chainlinkPoints,
    nowMs,
    settlementMs,
    twapWindowSeconds,
    adverseSpot,
  );
  if (worstTerminal == null)
    return null;

  const outcome = calculateSettlementOutcome(baseline, worstTerminal, minMarginBps);
  return outcome && outcome.direction === direction ? outcome : null;
};

export const calculateSweepableNotional = (
  book: any,
  minPrice: number,
  maxPrice: number,
): { notional: number; shares: number; worstPrice: number } => {
  const asks = (book?.asks ?? []) as Array<{ price: string | number; size: string | number }>;
  let notional = 0;
  let shares = 0;
  let worstPrice = 0;
  for (const level of asks) {
    const price = Number(level.price);
    const size = Number(level.size);
    if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0)
      continue;
    if (price < minPrice || price > maxPrice)
      continue;
    notional += price * size;
    shares += size;
    worstPrice = Math.max(worstPrice, price);
  }
  return { notional, shares, worstPrice };
};

/** Compact ask-side summary so a rejected sweep can be diagnosed from the log alone. */
export const describeAsks = (book: any, levels: number = 3): string => {
  const asks = (book?.asks ?? []) as Array<{ price: string | number; size: string | number }>;
  if (asks.length === 0)
    return "asks=empty";
  const sorted = [...asks]
    .map(level => ({ price: Number(level.price), size: Number(level.size) }))
    .filter(level => Number.isFinite(level.price) && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => a.price - b.price);
  if (sorted.length === 0)
    return `asks=${asks.length}/unusable`;
  const total = sorted.reduce((sum, level) => sum + level.price * level.size, 0);
  const top = sorted
    .slice(0, levels)
    .map(level => `${level.price.toFixed(4)}x${level.size.toFixed(2)}`)
    .join(",");
  return `askLevels=${sorted.length} bestAsk=${sorted[0].price.toFixed(4)} ` +
    `askNotional=${total.toFixed(2)} top=[${top}]`;
};

export class SettlementSweepTrade extends BaseTradeStrategy<SettlementSweepOptions> {
  private feeds = new Map<string, FeedState>();
  private markets = new Map<string, MarketState>();
  private closeChainlinkFeed: (() => Promise<void>) | null = null;
  private closeBinanceFeed: (() => Promise<void>) | null = null;
  private settlementsSeen = 0;
  private marketsSwept = 0;
  private ordersSubmitted = 0;
  private preCloseEntries = 0;
  private baselinesCaptured = 0;
  private skippedNoDepth = 0;
  private skippedStaleFeed = 0;
  private skippedNoBaseline = 0;
  private skippedLateSettlement = 0;
  private totalSpent = 0;
  private totalShares = 0;
  private lastSettlement: Record<string, unknown> = {};

  getStrategyType(): "settlement-sweep" {
    return "settlement-sweep";
  }

  getStatus(): Record<string, unknown> {
    return {
      settlementsSeen: this.settlementsSeen,
      marketsSwept: this.marketsSwept,
      ordersSubmitted: this.ordersSubmitted,
      preCloseEntries: this.preCloseEntries,
      baselinesCaptured: this.baselinesCaptured,
      skippedNoDepth: this.skippedNoDepth,
      skippedStaleFeed: this.skippedStaleFeed,
      skippedNoBaseline: this.skippedNoBaseline,
      skippedLateSettlement: this.skippedLateSettlement,
      totalSpent: Number(this.totalSpent.toFixed(2)),
      totalShares: Number(this.totalShares.toFixed(2)),
      openExposure: Number(this.getOpenExposure().toFixed(2)),
      trackedMarkets: this.markets.size,
      lastSettlement: this.lastSettlement,
    };
  }

  protected async onStart(version: number): Promise<void> {
    const chainlinkSymbols = [...new Set(this.options.slugPrefixes.map(prefix =>
      getReferenceSymbol(prefix, "chainlink")))];
    this.closeChainlinkFeed = await this.client.subscribeCryptoPrices(
      "chainlink",
      chainlinkSymbols,
      tick => this.onChainlinkTick(tick, version),
    );

    if (!this.options.enablePreCloseEntry)
      return;
    const binanceSymbols = [...new Set(this.options.slugPrefixes.map(prefix =>
      getReferenceSymbol(prefix, "binance")))];
    this.closeBinanceFeed = await this.client.subscribeCryptoPrices(
      "binance",
      binanceSymbols,
      tick => this.onBinanceTick(tick, version),
    );
  }

  protected async onStop(): Promise<void> {
    const closeChainlink = this.closeChainlinkFeed;
    const closeBinance = this.closeBinanceFeed;
    this.closeChainlinkFeed = null;
    this.closeBinanceFeed = null;
    await closeChainlink?.();
    await closeBinance?.();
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
      feed = { chainlink: [], binance: [], basisRatio: null };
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

  private async onBinanceTick(tick: CryptoPriceTick, version: number): Promise<void> {
    if (!this.running || version !== this.runVersion)
      return;
    const asset = tick.symbol.toLowerCase().replace(/usdt$/, "");
    const feed = this.getFeed(`${asset}/usd`);
    const timestampMs = SettlementSweepTrade.toMs(tick.timestamp);
    feed.binance.push({ timestampMs, value: tick.value });
    this.trimPoints(feed.binance, timestampMs);
  }

  private async onChainlinkTick(tick: CryptoPriceTick, version: number): Promise<void> {
    if (!this.running || version !== this.runVersion)
      return;

    const symbol = tick.symbol.toLowerCase();
    const feed = this.getFeed(symbol);
    const timestampMs = SettlementSweepTrade.toMs(tick.timestamp);
    feed.chainlink.push({ timestampMs, value: tick.value });
    this.trimPoints(feed.chainlink, timestampMs);

    const latestBinance = feed.binance[feed.binance.length - 1];
    if (latestBinance && latestBinance.value > 0) {
      const ratio = tick.value / latestBinance.value;
      feed.basisRatio = feed.basisRatio == null
        ? ratio
        : feed.basisRatio * (1 - this.options.basisEwmaAlpha) + ratio * this.options.basisEwmaAlpha;
    }

    for (const prefix of this.options.slugPrefixes) {
      if (getReferenceSymbol(prefix, "chainlink") !== symbol)
        continue;
      try {
        await this.evaluate(prefix, symbol, timestampMs, version);
      } catch (error) {
        logger.error(`[SettlementSweep] evaluation failed prefix=${prefix}`, error);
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

    // `nowMs` always falls inside the current window, so windows that have already closed are only
    // reachable from an earlier entry in the map. Settle those first: their terminal TWAP is fully
    // observed by the tick we are handling, which is what makes the winner risk-free to buy.
    for (const closed of [...this.markets.values()]) {
      if (closed.prefix !== prefix || closed.phase !== "watching" || nowMs < closed.end * 1000)
        continue;
      if (nowMs > (closed.end + this.options.sweepEndSeconds) * 1000) {
        closed.phase = "done";
        this.skippedLateSettlement++;
        logger.info(
          `[SettlementSweep] skip slug=${closed.slug} reason=late-settlement ` +
          `end=${closed.end} nowMs=${nowMs} lateBy=${((nowMs / 1000) - closed.end).toFixed(1)}s ` +
          `sweepEndSeconds=${this.options.sweepEndSeconds}`,
        );
        continue;
      }
      await this.settleWindow(closed, symbol, version);
    }

    const slug = getFullSlugName(prefix, start);
    let state = this.markets.get(slug);
    if (!state) {
      state = {
        slug,
        prefix,
        symbol,
        start,
        end: start + timeframe,
        baseline: null,
        outcome: null,
        phase: "watching",
        spent: 0,
        shares: 0,
        fills: 0,
        sweepAttempts: 0,
        lastPreCloseLogMs: 0,
        market: null,
        books: new Map(),
        closeBookFeed: null,
      };
      this.markets.set(slug, state);
      void this.prepareMarket(state, version);
      logger.info(
        `[SettlementSweep] window open slug=${slug} start=${start} end=${state.end} ` +
        `chainlinkPoints=${this.getFeed(symbol).chainlink.length} ` +
        `binancePoints=${this.getFeed(symbol).binance.length} tracked=${this.markets.size}`,
      );
    }
    if (state.phase !== "watching")
      return;

    const feed = this.getFeed(symbol);
    if (!this.captureBaseline(state))
      return;

    if (!this.options.enablePreCloseEntry)
      return;
    const remainingSeconds = state.end - nowMs / 1000;
    if (remainingSeconds > this.options.preCloseStartSeconds)
      return;

    // Throttled so the last `preCloseStartSeconds` of every window produce a readable trace
    // instead of one line per tick.
    const shouldLogPreClose = nowMs - state.lastPreCloseLogMs >= 1000;
    if (shouldLogPreClose)
      state.lastPreCloseLogMs = nowMs;

    const latestChainlink = feed.chainlink[feed.chainlink.length - 1];
    if (!latestChainlink || nowMs - latestChainlink.timestampMs > this.options.maxReferenceAgeMs) {
      this.skippedStaleFeed++;
      if (shouldLogPreClose)
        logger.info(
          `[SettlementSweep] pre-close skip slug=${slug} reason=stale-chainlink ` +
          `ageMs=${latestChainlink ? nowMs - latestChainlink.timestampMs : "none"} ` +
          `maxReferenceAgeMs=${this.options.maxReferenceAgeMs} remaining=${remainingSeconds.toFixed(1)}s`,
        );
      return;
    }

    const latestBinance = feed.binance[feed.binance.length - 1];
    const useBinance = latestBinance != null &&
      feed.basisRatio != null &&
      nowMs - latestBinance.timestampMs <= this.options.maxReferenceAgeMs;
    const forecastSpot = useBinance
      ? calculateHybridForecastSpot(
          latestChainlink.value,
          latestBinance!.value,
          feed.basisRatio!,
          this.options.hybridBinanceWeight,
        )
      : latestChainlink.value;

    const asset = getAsset(prefix)!;
    const locked = calculateLockedOutcome(
      feed.chainlink,
      state.baseline,
      forecastSpot,
      nowMs,
      state.end * 1000,
      this.options.twapWindowSeconds,
      this.options.volatilityBpsPerSqrtSecond[asset] ?? DEFAULT_VOLATILITY_BPS.btc,
      this.options.preCloseLockSigmas,
      this.options.minSettlementMarginBps,
    );
    if (!locked) {
      if (shouldLogPreClose)
        logger.info(
          `[SettlementSweep] pre-close skip slug=${slug} reason=not-locked ` +
          `baseline=${state.baseline!.toFixed(6)} chainlink=${latestChainlink.value.toFixed(6)} ` +
          `forecastSpot=${forecastSpot.toFixed(6)} useBinance=${useBinance} ` +
          `basisRatio=${feed.basisRatio?.toFixed(6) ?? "none"} sigmas=${this.options.preCloseLockSigmas} ` +
          `volBps=${this.options.volatilityBpsPerSqrtSecond[asset] ?? DEFAULT_VOLATILITY_BPS.btc} ` +
          `remaining=${remainingSeconds.toFixed(1)}s`,
        );
      return;
    }

    state.outcome = locked;
    state.phase = "sweeping";
    this.settlementsSeen++;
    this.preCloseEntries++;
    logger.info(
      `[SettlementSweep] pre-close lock slug=${slug} direction=${locked.direction} ` +
      `marginBps=${locked.marginBps.toFixed(3)} remaining=${remainingSeconds.toFixed(1)}s`,
    );
    void this.runSweep(state, this.options.preCloseMaxEntryPrice, version);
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
      logger.info(`[SettlementSweep] market prepared slug=${state.slug} tokens=${market.clobTokenIds.length}`);
    } catch (error) {
      logger.warn(`[SettlementSweep] market preparation failed slug=${state.slug}; using REST books`, error);
    }
  }

  /** Reconstructs and caches the trailing Chainlink TWAP at the opening boundary. */
  private captureBaseline(state: MarketState): boolean {
    if (state.baseline != null)
      return true;
    const baseline = calculateTimeWeightedAverage(
      this.getFeed(state.symbol).chainlink,
      (state.start - this.options.twapWindowSeconds) * 1000,
      state.start * 1000,
    );
    if (baseline == null)
      return false;
    state.baseline = baseline;
    this.baselinesCaptured++;
    logger.info(`[SettlementSweep] baseline slug=${state.slug} baseline=${baseline.toFixed(6)}`);
    return true;
  }

  private async settleWindow(state: MarketState, symbol: string, version: number): Promise<void> {
    if (!this.captureBaseline(state)) {
      state.phase = "done";
      this.skippedNoBaseline++;
      logger.info(`[SettlementSweep] skip slug=${state.slug} reason=no-baseline`);
      return;
    }

    const terminalTwap = calculateTimeWeightedAverage(
      this.getFeed(symbol).chainlink,
      (state.end - this.options.twapWindowSeconds) * 1000,
      state.end * 1000,
    );
    if (terminalTwap == null) {
      state.phase = "done";
      this.skippedStaleFeed++;
      logger.info(`[SettlementSweep] skip slug=${state.slug} reason=no-terminal-twap`);
      return;
    }

    const outcome = calculateSettlementOutcome(
      state.baseline!,
      terminalTwap,
      this.options.minSettlementMarginBps,
    );
    if (!outcome) {
      state.phase = "done";
      logger.info(`[SettlementSweep] skip slug=${state.slug} reason=settlement-too-close`);
      return;
    }

    state.outcome = outcome;
    state.phase = "sweeping";
    this.settlementsSeen++;
    void this.runSweep(state, this.options.maxEntryPrice, version);
  }

  private async runSweep(state: MarketState, maxEntryPrice: number, version: number): Promise<void> {
    try {
      await this.sweepMarket(state, maxEntryPrice, version);
    } catch (error) {
      logger.error(`[SettlementSweep] sweep failed slug=${state.slug}`, error);
    } finally {
      state.phase = "done";
      const closeBookFeed = state.closeBookFeed;
      state.closeBookFeed = null;
      await closeBookFeed?.().catch(error =>
        logger.warn(`[SettlementSweep] order-book stream close failed slug=${state.slug}`, error));
    }
  }

  private async sweepMarket(state: MarketState, maxEntryPrice: number, version: number): Promise<void> {
    const outcome = state.outcome!;
    const market = state.market ?? await this.client.getMarketBySlug(state.slug);
    const outcomeIndex = this.getOutcomeIndex(market, outcome.direction);
    if (outcomeIndex < 0) {
      logger.warn(
        `[SettlementSweep] no ${outcome.direction} outcome slug=${state.slug} ` +
        `outcomes=[${(market?.outcomes ?? []).join("|")}]`,
      );
      return;
    }
    const tokenId = market.clobTokenIds[outcomeIndex];

    this.lastSettlement = {
      slug: state.slug,
      direction: outcome.direction,
      baseline: outcome.baseline,
      terminalTwap: outcome.terminalTwap,
      marginBps: outcome.marginBps,
      maxEntryPrice,
      dryRun: this.options.dryRun,
    };
    logger.info(
      `[SettlementSweep] settled slug=${state.slug} direction=${outcome.direction} ` +
      `baseline=${outcome.baseline.toFixed(6)} terminal=${outcome.terminalTwap.toFixed(6)} ` +
      `marginBps=${outcome.marginBps.toFixed(3)} dryRun=${this.options.dryRun}`,
    );

    const sweepStartMs = (state.end + this.options.sweepStartSeconds) * 1000;
    const sweepEndMs = (state.end + this.options.sweepEndSeconds) * 1000;
    const waitMs = sweepStartMs - Date.now();
    if (waitMs > 0)
      await delay(waitMs);

    let swept = false;
    while (this.running && version === this.runVersion && Date.now() < sweepEndMs) {
      state.sweepAttempts++;
      const budget = Math.min(
        this.options.maxMarketUsdcSize - state.spent,
        this.options.maxOpenUsdcExposure - this.getOpenExposure(),
      );
      if (budget < this.options.minOrderUsdcSize)
        break;

      // Avoid a critical-path network round trip on the first attempt. Later attempts use REST
      // because a FAK order can consume or invalidate the pushed snapshot.
      const pushed = state.sweepAttempts === 1 ? state.books.get(tokenId) : null;
      const cached = pushed && Date.now() - pushed.receivedAtMs <= this.options.maxReferenceAgeMs
        ? pushed
        : null;
      const book = cached?.book ?? await this.client.getOrderBook(tokenId);
      const { notional, shares, worstPrice } = calculateSweepableNotional(
        book,
        this.options.minEntryPrice,
        maxEntryPrice,
      );
      if (notional < this.options.minOrderUsdcSize) {
        this.skippedNoDepth++;
        if (state.sweepAttempts === 1)
          logger.info(
            `[SettlementSweep] sweep waiting slug=${state.slug} direction=${outcome.direction} ` +
            `reason=no-eligible-depth minPrice=${this.options.minEntryPrice} ` +
            `maxPrice=${maxEntryPrice} ${describeAsks(book)}`,
          );
        await delay(this.options.sweepIntervalMs);
        continue;
      }

      const amount = Math.min(notional, budget);
      logger.info(
        `[SettlementSweep] sweeping slug=${state.slug} token=${tokenId} amount=${amount.toFixed(2)} ` +
        `depth=${notional.toFixed(2)} shares=${shares.toFixed(2)} worstAsk=${worstPrice.toFixed(4)}`,
      );

      if (this.options.dryRun) {
        const averagePrice = shares > 0 ? notional / shares : worstPrice;
        state.spent += amount;
        state.shares += averagePrice > 0 ? amount / averagePrice : 0;
        swept = true;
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
        logger.error(`[SettlementSweep] order failed slug=${state.slug}`, response);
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
      swept = true;
      logger.info(`[SettlementSweep] order filled slug=${state.slug} spent=${state.spent.toFixed(2)}`, response);
      await delay(this.options.sweepIntervalMs);
    }

    if (swept)
      this.marketsSwept++;
    else
      logger.info(
        `[SettlementSweep] sweep missed slug=${state.slug} direction=${outcome.direction} ` +
        `attempts=${state.sweepAttempts} window=${this.options.sweepStartSeconds}-${this.options.sweepEndSeconds}s`,
      );
  }

  private getOutcomeIndex(market: Market, direction: "Up" | "Down"): number {
    return market.outcomes.findIndex(outcome => outcome.trim().toLowerCase() === direction.toLowerCase());
  }

  private pruneBefore(timestamp: number): void {
    for (const [slug, state] of this.markets) {
      if (state.end < timestamp && state.phase !== "sweeping") {
        const closeBookFeed = state.closeBookFeed;
        state.closeBookFeed = null;
        void closeBookFeed?.().catch(error =>
          logger.warn(`[SettlementSweep] pruned stream close failed slug=${slug}`, error));
        this.markets.delete(slug);
      }
    }
  }
}
