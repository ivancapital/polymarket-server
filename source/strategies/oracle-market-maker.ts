import { OrderSide, OrderType } from "@polymarket/client";
import { logger } from "../monitor/logger";
import type { Market } from "../models/trade";
import type { CryptoPriceTick, CryptoReferenceSource } from "../services/polymarket";
import { PolyMarketClient } from "../services/polymarket";
import { delay, getFullSlugName, getTimeframeSeconds, normalizePriceToTick } from "../utils/utilsHelper";
import { BaseStrategyOptions, BaseTradeStrategy } from "./base-trade";

type Asset = "btc" | "eth";
export type OracleReferenceSource = CryptoReferenceSource | "hybrid";

export type PricePoint = {
  timestampMs: number;
  value: number;
};

export type OracleMarketMakerOptions = BaseStrategyOptions & {
  referenceSource: OracleReferenceSource;
  quoteRefreshMs: number;
  maxReferenceAgeMs: number;
  maxBinanceAgeMs: number;
  twapWindowSeconds: number;
  hybridBinanceWeight: number;
  basisEwmaAlpha: number;
  maxBasisDivergenceBps: number;
  divergenceGraceSeconds: number;
  fastRequoteBps: number;
  fastRequoteMinIntervalMs: number;
  orderTtlSeconds: number;
  preOpenSeconds: number;
  baselineCaptureSeconds: number;
  entryEndSeconds: number;
  quoteSizeShares: number;
  quoteLayers: number;
  quoteImprovementTicks: number;
  makerEdge: number;
  inventorySkew: number;
  maxMarketUsdcSize: number;
  maxOutcomeShares: number;
  volatilityBpsPerSqrtSecond: Record<Asset, number>;
  enableTakerCorrections: boolean;
  minTakerEdge: number;
  takerOrderUsdcSize: number;
  takerCooldownMs: number;
  takerFeeRate: number;
};

type BookLevel = { price: string | number; size: string | number };

type BookSnapshot = {
  bestBid: number;
  bestAsk: number;
};

type TrackedOrder = {
  key: string;
  orderId: string;
  outcomeIndex: number;
  price: number;
  size: number;
  matched: number;
  submittedAt: number;
};

type MarketState = {
  slug: string;
  prefix: string;
  asset: Asset;
  start: number;
  market: Market | null;
  baselinePrice: number | null;
  baselineCapturedAt: number | null;
  shares: [number, number];
  cost: [number, number];
  takerSpend: number;
  lastTakerAt: number;
  orders: Map<string, TrackedOrder>;
};

type AssetFeedState = {
  chainlink: PricePoint[];
  binance: PricePoint[];
  basisRatio: number | null;
  basisSamples: number;
  divergenceSinceMs: number | null;
  lastFastWakeAtMs: number;
};

type ReferenceSnapshot = {
  chainlinkSpot: number | null;
  binanceSpot: number | null;
  normalizedBinance: number | null;
  forecastSpot: number;
  currentTwap: number | null;
  basisRatio: number | null;
  basisDivergenceBps: number | null;
};

export type MakerBidInput = {
  fairProbability: number;
  bestBid: number;
  bestAsk: number;
  tickSize: number;
  makerEdge: number;
  improvementTicks: number;
  maxPrice?: number;
};

const ASSET_BY_PREFIX: Record<string, Asset | undefined> = {
  btc: "btc",
  eth: "eth",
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

const integer = (value: unknown, name: string, minimum: number): number => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum)
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}.`);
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

const getAsset = (prefix: string): Asset | null =>
  ASSET_BY_PREFIX[prefix.trim().toLowerCase().split("-")[0]] ?? null;

const getReferenceSymbol = (asset: Asset, source: CryptoReferenceSource): string =>
  source === "chainlink" ? `${asset}/usd` : `${asset}usdt`;

const probabilityOrZero = (value: unknown, name: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1)
    throw new Error(`${name} must be between 0 and 1.`);
  return parsed;
};

const parseSlugPrefixes = (value: any): string[] => {
  const prefixes = value?.slugPrefixes ?? value?.followingSlugPrefixes;
  if (!Array.isArray(prefixes) || prefixes.length === 0)
    throw new Error("slugPrefixes must contain at least one market slug prefix.");
  const parsed = [...new Set(prefixes.map((prefix: unknown) => String(prefix).trim()).filter(Boolean))];
  if (parsed.some(prefix => getTimeframeSeconds(prefix) !== 300 || !getAsset(prefix)))
    throw new Error("oracle-market-maker supports only BTC/ETH 5-minute up/down prefixes.");
  return parsed;
};

const parseVolatility = (
  value: unknown,
  defaults: Record<Asset, number>,
): Record<Asset, number> => {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    btc: positiveNumber(input.btc ?? defaults.btc, "volatilityBpsPerSqrtSecond.btc"),
    eth: positiveNumber(input.eth ?? defaults.eth, "volatilityBpsPerSqrtSecond.eth"),
  };
};

export const getDefaultOracleMarketMakerOptions = (): OracleMarketMakerOptions => ({
  referenceSource: "hybrid",
  slugPrefixes: ["btc-updown-5m", "eth-updown-5m"],
  quoteRefreshMs: 500,
  maxReferenceAgeMs: 3000,
  maxBinanceAgeMs: 1500,
  twapWindowSeconds: 60,
  hybridBinanceWeight: 0.7,
  basisEwmaAlpha: 0.05,
  maxBasisDivergenceBps: 5,
  divergenceGraceSeconds: 5,
  fastRequoteBps: 1.5,
  fastRequoteMinIntervalMs: 250,
  orderTtlSeconds: 20,
  preOpenSeconds: 30,
  baselineCaptureSeconds: 5,
  entryEndSeconds: 299,
  quoteSizeShares: 20,
  quoteLayers: 2,
  quoteImprovementTicks: 1,
  makerEdge: 0.005,
  inventorySkew: 0.04,
  maxMarketUsdcSize: 250,
  maxOutcomeShares: 500,
  volatilityBpsPerSqrtSecond: { btc: 0.45, eth: 0.7 },
  enableTakerCorrections: true,
  minTakerEdge: 0.015,
  takerOrderUsdcSize: 10,
  takerCooldownMs: 5000,
  takerFeeRate: 0.07,
  claimSeconds: 300,
  dryRun: true,
});

export const parseOracleMarketMakerOptions = (value: any): OracleMarketMakerOptions => {
  if (!value || typeof value !== "object")
    throw new Error("tradeOptions parameter is required.");
  const defaults = getDefaultOracleMarketMakerOptions();
  const referenceSource = String(value.referenceSource ?? defaults.referenceSource).trim().toLowerCase();
  if (referenceSource !== "chainlink" && referenceSource !== "binance" && referenceSource !== "hybrid")
    throw new Error("referenceSource must be chainlink, binance, or hybrid.");

  const options: OracleMarketMakerOptions = {
    referenceSource,
    slugPrefixes: parseSlugPrefixes(value),
    quoteRefreshMs: positiveNumber(value.quoteRefreshMs ?? defaults.quoteRefreshMs, "quoteRefreshMs"),
    maxReferenceAgeMs: positiveNumber(
      value.maxReferenceAgeMs ?? defaults.maxReferenceAgeMs,
      "maxReferenceAgeMs",
    ),
    maxBinanceAgeMs: positiveNumber(value.maxBinanceAgeMs ?? defaults.maxBinanceAgeMs, "maxBinanceAgeMs"),
    twapWindowSeconds: positiveNumber(
      value.twapWindowSeconds ?? defaults.twapWindowSeconds,
      "twapWindowSeconds",
    ),
    hybridBinanceWeight: probabilityOrZero(
      value.hybridBinanceWeight ?? defaults.hybridBinanceWeight,
      "hybridBinanceWeight",
    ),
    basisEwmaAlpha: probabilityOrZero(value.basisEwmaAlpha ?? defaults.basisEwmaAlpha, "basisEwmaAlpha"),
    maxBasisDivergenceBps: positiveNumber(
      value.maxBasisDivergenceBps ?? defaults.maxBasisDivergenceBps,
      "maxBasisDivergenceBps",
    ),
    divergenceGraceSeconds: nonNegativeNumber(
      value.divergenceGraceSeconds ?? defaults.divergenceGraceSeconds,
      "divergenceGraceSeconds",
    ),
    fastRequoteBps: positiveNumber(value.fastRequoteBps ?? defaults.fastRequoteBps, "fastRequoteBps"),
    fastRequoteMinIntervalMs: positiveNumber(
      value.fastRequoteMinIntervalMs ?? defaults.fastRequoteMinIntervalMs,
      "fastRequoteMinIntervalMs",
    ),
    orderTtlSeconds: positiveNumber(value.orderTtlSeconds ?? defaults.orderTtlSeconds, "orderTtlSeconds"),
    preOpenSeconds: nonNegativeNumber(value.preOpenSeconds ?? defaults.preOpenSeconds, "preOpenSeconds"),
    baselineCaptureSeconds: nonNegativeNumber(
      value.baselineCaptureSeconds ?? defaults.baselineCaptureSeconds,
      "baselineCaptureSeconds",
    ),
    entryEndSeconds: positiveNumber(value.entryEndSeconds ?? defaults.entryEndSeconds, "entryEndSeconds"),
    quoteSizeShares: positiveNumber(value.quoteSizeShares ?? defaults.quoteSizeShares, "quoteSizeShares"),
    quoteLayers: integer(value.quoteLayers ?? defaults.quoteLayers, "quoteLayers", 1),
    quoteImprovementTicks: integer(
      value.quoteImprovementTicks ?? defaults.quoteImprovementTicks,
      "quoteImprovementTicks",
      0,
    ),
    makerEdge: positiveNumber(value.makerEdge ?? defaults.makerEdge, "makerEdge"),
    inventorySkew: nonNegativeNumber(value.inventorySkew ?? defaults.inventorySkew, "inventorySkew"),
    maxMarketUsdcSize: positiveNumber(
      value.maxMarketUsdcSize ?? defaults.maxMarketUsdcSize,
      "maxMarketUsdcSize",
    ),
    maxOutcomeShares: positiveNumber(value.maxOutcomeShares ?? defaults.maxOutcomeShares, "maxOutcomeShares"),
    volatilityBpsPerSqrtSecond: parseVolatility(
      value.volatilityBpsPerSqrtSecond,
      defaults.volatilityBpsPerSqrtSecond,
    ),
    enableTakerCorrections: booleanValue(
      value.enableTakerCorrections,
      defaults.enableTakerCorrections,
      "enableTakerCorrections",
    ),
    minTakerEdge: positiveNumber(value.minTakerEdge ?? defaults.minTakerEdge, "minTakerEdge"),
    takerOrderUsdcSize: positiveNumber(
      value.takerOrderUsdcSize ?? defaults.takerOrderUsdcSize,
      "takerOrderUsdcSize",
    ),
    takerCooldownMs: positiveNumber(value.takerCooldownMs ?? defaults.takerCooldownMs, "takerCooldownMs"),
    takerFeeRate: nonNegativeNumber(value.takerFeeRate ?? defaults.takerFeeRate, "takerFeeRate"),
    claimSeconds: positiveNumber(value.claimSeconds ?? defaults.claimSeconds, "claimSeconds"),
    dryRun: booleanValue(value.dryRun, defaults.dryRun, "dryRun"),
  };

  if (options.preOpenSeconds > 60)
    throw new Error("preOpenSeconds must not exceed 60 seconds.");
  if (options.baselineCaptureSeconds > 30)
    throw new Error("baselineCaptureSeconds must not exceed 30 seconds.");
  if (options.entryEndSeconds >= 300)
    throw new Error("entryEndSeconds must be less than 300 seconds.");
  if (options.makerEdge >= 0.25 || options.minTakerEdge >= 0.25)
    throw new Error("makerEdge and minTakerEdge must be less than 0.25.");
  if (options.quoteLayers > 10)
    throw new Error("quoteLayers must not exceed 10.");
  if (options.twapWindowSeconds > 300)
    throw new Error("twapWindowSeconds must not exceed 300 seconds.");
  if (options.basisEwmaAlpha === 0)
    throw new Error("basisEwmaAlpha must be greater than zero.");
  return options;
};

export const oracleMarketMakerOptionsRequireRestart = (
  current: OracleMarketMakerOptions,
  next: OracleMarketMakerOptions,
): boolean => {
  if (current.referenceSource !== next.referenceSource)
    return true;
  const currentPrefixes = [...current.slugPrefixes].sort();
  const nextPrefixes = [...next.slugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};

const erf = (value: number): number => {
  const sign = value < 0 ? -1 : 1;
  const x = Math.abs(value);
  const t = 1 / (1 + 0.3275911 * x);
  const polynomial = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - polynomial * Math.exp(-x * x));
};

export const calculateTimeWeightedAverage = (
  points: PricePoint[],
  startMs: number,
  endMs: number,
): number | null => {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs)
    throw new Error("TWAP interval must have a finite end after its start.");
  if (points.length === 0)
    return null;

  let active: PricePoint | null = null;
  for (const point of points) {
    if (point.timestampMs <= startMs)
      active = point;
    else
      break;
  }
  if (!active)
    return null;

  let cursor = startMs;
  let weightedTotal = 0;
  for (const point of points) {
    if (point.timestampMs <= startMs)
      continue;
    if (point.timestampMs >= endMs)
      break;
    weightedTotal += active.value * (point.timestampMs - cursor);
    cursor = point.timestampMs;
    active = point;
  }
  weightedTotal += active.value * (endMs - cursor);
  return weightedTotal / (endMs - startMs);
};

export const calculateProjectedTerminalTwap = (
  chainlinkPoints: PricePoint[],
  nowMs: number,
  settlementMs: number,
  windowSeconds: number,
  forecastSpot: number,
): number | null => {
  if (![nowMs, settlementMs, windowSeconds, forecastSpot].every(Number.isFinite) ||
      windowSeconds <= 0 || forecastSpot <= 0)
    throw new Error("Invalid projected TWAP inputs.");
  const windowStartMs = settlementMs - windowSeconds * 1000;
  if (nowMs <= windowStartMs)
    return forecastSpot;
  const observedEndMs = Math.min(nowMs, settlementMs);
  const observedTwap = calculateTimeWeightedAverage(chainlinkPoints, windowStartMs, observedEndMs);
  if (observedTwap == null)
    return null;
  const observedDuration = observedEndMs - windowStartMs;
  const futureDuration = settlementMs - observedEndMs;
  return (
    observedTwap * observedDuration + forecastSpot * Math.max(0, futureDuration)
  ) / (windowSeconds * 1000);
};

export const calculateHybridForecastSpot = (
  chainlinkSpot: number,
  binanceSpot: number,
  basisRatio: number,
  binanceWeight: number,
): number => {
  if (![chainlinkSpot, binanceSpot, basisRatio].every(value => Number.isFinite(value) && value > 0))
    throw new Error("Hybrid price inputs must be positive numbers.");
  if (!Number.isFinite(binanceWeight) || binanceWeight < 0 || binanceWeight > 1)
    throw new Error("binanceWeight must be between 0 and 1.");
  const normalizedBinance = binanceSpot * basisRatio;
  return chainlinkSpot * (1 - binanceWeight) + normalizedBinance * binanceWeight;
};

export const calculateOracleUpProbability = (
  openingPrice: number,
  currentPrice: number,
  remainingSeconds: number,
  volatilityBpsPerSqrtSecond: number,
): number => {
  if (![openingPrice, currentPrice, volatilityBpsPerSqrtSecond].every(value => Number.isFinite(value) && value > 0))
    throw new Error("Oracle probability inputs must be positive numbers.");
  if (!Number.isFinite(remainingSeconds) || remainingSeconds < 0)
    throw new Error("remainingSeconds must be zero or positive.");
  if (remainingSeconds === 0)
    return currentPrice >= openingPrice ? 0.999 : 0.001;
  const logReturn = Math.log(currentPrice / openingPrice);
  const standardDeviation = (volatilityBpsPerSqrtSecond / 10_000) * Math.sqrt(remainingSeconds);
  const zScore = logReturn / standardDeviation;
  const probability = 0.5 * (1 + erf(zScore / Math.sqrt(2)));
  return Math.min(0.999, Math.max(0.001, probability));
};

export const calculateMakerBid = ({
  fairProbability,
  bestBid,
  bestAsk,
  tickSize,
  makerEdge,
  improvementTicks,
  maxPrice = 0.99,
}: MakerBidInput): number | null => {
  if (![fairProbability, tickSize, makerEdge].every(Number.isFinite) || tickSize <= 0 || makerEdge < 0)
    throw new Error("Invalid maker bid inputs.");
  const ceiling = Math.min(maxPrice, fairProbability - makerEdge);
  const passiveCeiling = bestAsk > 0 ? Math.min(ceiling, bestAsk - tickSize) : ceiling;
  if (passiveCeiling < tickSize - 1e-9)
    return null;
  const competitive = bestBid > 0
    ? Math.min(passiveCeiling, bestBid + improvementTicks * tickSize)
    : passiveCeiling;
  const normalized = normalizePriceToTick(competitive, tickSize, OrderSide.SELL);
  return normalized >= tickSize && normalized <= maxPrice ? normalized : null;
};

const getBestPrices = (book: any): BookSnapshot => {
  const bids = (book?.bids ?? []) as BookLevel[];
  const asks = (book?.asks ?? []) as BookLevel[];
  const bidPrices = bids.map(level => Number(level.price)).filter(price => Number.isFinite(price) && price > 0);
  const askPrices = asks.map(level => Number(level.price)).filter(price => Number.isFinite(price) && price > 0);
  return {
    bestBid: bidPrices.length > 0 ? Math.max(...bidPrices) : -1,
    bestAsk: askPrices.length > 0 ? Math.min(...askPrices) : -1,
  };
};

const isLiveStatus = (status: unknown): boolean => {
  const normalized = String(status ?? "").toUpperCase();
  return normalized === "LIVE" || normalized === "ORDER_STATUS_LIVE";
};

export class OracleMarketMakerTrade extends BaseTradeStrategy<OracleMarketMakerOptions> {
  private feeds = new Map<Asset, AssetFeedState>();
  private states = new Map<string, MarketState>();
  private closeReferenceFeeds: Array<() => Promise<void>> = [];
  private wakeQuoteLoop: (() => void) | null = null;
  private ordersSubmitted = 0;
  private ordersCanceled = 0;
  private takerOrdersSubmitted = 0;
  private makerFilledShares = 0;
  private staleFeedGuards = 0;
  private divergenceGuards = 0;
  private lastQuote: Record<string, unknown> = {};

  getStrategyType(): "oracle-market-maker" {
    return "oracle-market-maker";
  }

  getStatus(): Record<string, unknown> {
    const nowMs = Date.now();
    const states = [...this.states.values()].map(state => ({
      slug: state.slug,
      baselinePrice: state.baselinePrice,
      baselineCapturedAt: state.baselineCapturedAt,
      shares: state.shares,
      cost: state.cost,
      takerSpend: state.takerSpend,
      activeOrders: state.orders.size,
    }));
    return {
      ordersSubmitted: this.ordersSubmitted,
      ordersCanceled: this.ordersCanceled,
      takerOrdersSubmitted: this.takerOrdersSubmitted,
      makerFilledShares: this.makerFilledShares,
      staleFeedGuards: this.staleFeedGuards,
      divergenceGuards: this.divergenceGuards,
      feeds: Object.fromEntries([...this.feeds].map(([asset, feed]) => [asset, {
        chainlinkAgeMs: feed.chainlink.length > 0 ? nowMs - feed.chainlink.at(-1)!.timestampMs : null,
        binanceAgeMs: feed.binance.length > 0 ? nowMs - feed.binance.at(-1)!.timestampMs : null,
        chainlinkHistorySeconds: feed.chainlink.length > 1
          ? (feed.chainlink.at(-1)!.timestampMs - feed.chainlink[0].timestampMs) / 1000
          : 0,
        basisRatio: feed.basisRatio,
        basisSamples: feed.basisSamples,
        divergenceSinceMs: feed.divergenceSinceMs,
      }])),
      activeMarkets: states.length,
      activeOrders: states.reduce((total, state) => total + state.activeOrders, 0),
      states,
      lastQuote: this.lastQuote,
    };
  }

  protected async onStart(version: number): Promise<void> {
    const assets = [...new Set(this.options.slugPrefixes.map(prefix => getAsset(prefix)!))];
    for (const asset of assets)
      this.getOrCreateFeed(asset);
    const sources: CryptoReferenceSource[] = this.options.referenceSource === "hybrid"
      ? ["chainlink", "binance"]
      : [this.options.referenceSource];
    for (const source of sources) {
      const close = await this.client.subscribeCryptoPrices(
        source,
        assets.map(asset => getReferenceSymbol(asset, source)),
        tick => this.onPriceTick(source, tick, version),
      );
      this.closeReferenceFeeds.push(close);
    }
    void this.runLoop(version);
  }

  protected async onStop(reason: string): Promise<void> {
    const closes = this.closeReferenceFeeds.splice(0);
    await Promise.allSettled(closes.map(close => close()));
    this.wakeQuoteLoop?.();
    this.wakeQuoteLoop = null;
    const states = [...this.states.values()];
    const failures: string[] = [];
    for (const state of states) {
      for (const order of [...state.orders.values()]) {
        if (!await this.cancelTrackedOrder(state, order, reason))
          failures.push(order.orderId);
      }
    }
    if (failures.length > 0)
      throw new Error(`Unable to confirm cancellation of ${failures.length} oracle-market-maker order(s).`);
  }

  private onPriceTick(source: CryptoReferenceSource, tick: CryptoPriceTick, version: number): void {
    if (!this.running || version !== this.runVersion)
      return;
    const asset = this.assetForSymbol(source, tick.symbol);
    if (!asset)
      return;
    const timestampMs = tick.timestamp > 10_000_000_000
      ? Math.floor(tick.timestamp)
      : Math.floor(tick.timestamp * 1000);
    const feed = this.getOrCreateFeed(asset);
    const history = feed[source];
    const previous = history.at(-1);
    if (previous && timestampMs < previous.timestampMs)
      return;
    if (previous && timestampMs === previous.timestampMs)
      history[history.length - 1] = { timestampMs, value: tick.value };
    else
      history.push({ timestampMs, value: tick.value });
    const keepAfter = timestampMs - Math.max(180, this.options.twapWindowSeconds * 3) * 1000;
    while (history.length > 1 && history[1].timestampMs < keepAfter)
      history.shift();
    this.updateBasis(feed, timestampMs);

    if (source === "binance" && previous) {
      const movementBps = Math.abs(Math.log(tick.value / previous.value)) * 10_000;
      const nowMs = Date.now();
      if (movementBps >= this.options.fastRequoteBps &&
          nowMs - feed.lastFastWakeAtMs >= this.options.fastRequoteMinIntervalMs) {
        feed.lastFastWakeAtMs = nowMs;
        this.wakeQuoteLoop?.();
      }
    }
  }

  private async runLoop(version: number): Promise<void> {
    while (this.running && version === this.runVersion) {
      const cycleStarted = Date.now();
      try {
        await this.refreshStates(version);
      } catch (error) {
        logger.error("[OracleMarketMaker] quote cycle failed", error);
      }
      const remainingDelay = Math.max(10, this.options.quoteRefreshMs - (Date.now() - cycleStarted));
      await this.waitForQuoteCycle(remainingDelay);
    }
  }

  private async refreshStates(version: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const desired = new Map<string, { prefix: string; asset: Asset; start: number }>();
    for (const prefix of this.options.slugPrefixes) {
      const asset = getAsset(prefix)!;
      const timeframe = getTimeframeSeconds(prefix);
      const currentStart = now - (now % timeframe);
      desired.set(getFullSlugName(prefix, currentStart), { prefix, asset, start: currentStart });
      const nextStart = currentStart + timeframe;
      if (nextStart - now <= this.options.preOpenSeconds)
        desired.set(getFullSlugName(prefix, nextStart), { prefix, asset, start: nextStart });
    }

    for (const [slug, definition] of desired) {
      if (!this.states.has(slug)) {
        this.states.set(slug, {
          slug,
          ...definition,
          market: null,
          baselinePrice: null,
          baselineCapturedAt: null,
          shares: [0, 0],
          cost: [0, 0],
          takerSpend: 0,
          lastTakerAt: 0,
          orders: new Map(),
        });
      }
    }

    for (const [slug, state] of [...this.states]) {
      if (!desired.has(slug) || now > state.start + this.options.entryEndSeconds) {
        await this.cancelStateOrders(state, `market quote window ended slug=${slug}`);
        if (state.orders.size === 0)
          this.states.delete(slug);
        else
          logger.error(`[OracleMarketMaker] retaining state with unresolved live orders slug=${slug}`);
      }
    }

    for (const state of this.states.values()) {
      if (!this.running || version !== this.runVersion)
        return;
      await this.evaluateState(state, now, version);
    }
  }

  private async evaluateState(state: MarketState, now: number, version: number): Promise<void> {
    const elapsed = now - state.start;
    if (elapsed < -this.options.preOpenSeconds || elapsed > this.options.entryEndSeconds)
      return;
    if (!state.market)
      state.market = await this.client.getMarketBySlug(state.slug);
    const indexes = this.getOutcomeIndexes(state.market);
    if (!indexes)
      return;
    const nowMs = Date.now();
    const reference = this.getReferenceSnapshot(state.asset, nowMs);
    if (!reference) {
      this.staleFeedGuards++;
      await this.cancelStateOrders(state, `reference feed unavailable or stale slug=${state.slug}`);
      return;
    }
    const feed = this.getOrCreateFeed(state.asset);
    if (this.isPersistentDivergence(feed, nowMs)) {
      this.divergenceGuards++;
      await this.cancelStateOrders(state, `persistent Binance/Chainlink divergence slug=${state.slug}`);
      return;
    }

    if (elapsed < 0 && this.options.referenceSource !== "binance") {
      const warmTwap = calculateTimeWeightedAverage(
        feed.chainlink,
        nowMs - this.options.twapWindowSeconds * 1000,
        nowMs,
      );
      if (warmTwap == null)
        return;
    }
    if (elapsed >= 0 && state.baselinePrice == null) {
      if (this.options.referenceSource === "binance") {
        const openingPoint = this.getPointAtOrBefore(feed.binance, state.start * 1000);
        if (openingPoint)
          state.baselinePrice = openingPoint.value;
      } else {
        state.baselinePrice = calculateTimeWeightedAverage(
          feed.chainlink,
          (state.start - this.options.twapWindowSeconds) * 1000,
          state.start * 1000,
        );
      }
      if (state.baselinePrice != null) {
        state.baselineCapturedAt = state.start;
        logger.info(
          `[OracleMarketMaker] settlement baseline slug=${state.slug} ` +
          `price=${state.baselinePrice.toFixed(6)} source=${this.options.referenceSource}`,
        );
      } else {
        return;
      }
    }

    const remainingSeconds = Math.max(0, 300 - Math.max(0, elapsed));
    const settlementMs = (state.start + 300) * 1000;
    const projectedTerminalTwap = this.options.referenceSource === "binance"
      ? reference.forecastSpot
      : calculateProjectedTerminalTwap(
          feed.chainlink,
          nowMs,
          settlementMs,
          this.options.twapWindowSeconds,
          reference.forecastSpot,
        );
    if (elapsed >= 0 && projectedTerminalTwap == null)
      return;
    const lockedFraction = remainingSeconds < this.options.twapWindowSeconds
      ? remainingSeconds / this.options.twapWindowSeconds
      : 1;
    const effectiveRemainingSeconds = remainingSeconds * lockedFraction * lockedFraction;
    const rawUpFair = elapsed < 0
      ? 0.5
      : calculateOracleUpProbability(
          state.baselinePrice!,
          projectedTerminalTwap!,
          effectiveRemainingSeconds,
          this.options.volatilityBpsPerSqrtSecond[state.asset],
        );
    const imbalance = state.shares[indexes.upIndex] - state.shares[indexes.downIndex];
    const uncertainty = 4 * rawUpFair * (1 - rawUpFair);
    const skew = this.options.inventorySkew * uncertainty *
      Math.max(-1, Math.min(1, imbalance / this.options.maxOutcomeShares));
    const fairByIndex: [number, number] = [0, 0];
    fairByIndex[indexes.upIndex] = Math.min(0.999, Math.max(0.001, rawUpFair - skew));
    fairByIndex[indexes.downIndex] = Math.min(0.999, Math.max(0.001, 1 - rawUpFair + skew));

    const books = await Promise.all(state.market.clobTokenIds.map(tokenId => this.client.getOrderBook(tokenId)));
    const snapshots = books.map(getBestPrices);
    await this.reconcileMakerQuotes(state, fairByIndex, snapshots, now, version);
    await this.maybeTake(state, fairByIndex, snapshots, now, version);
    this.lastQuote = {
      slug: state.slug,
      elapsed,
      referenceSource: this.options.referenceSource,
      chainlinkSpot: reference.chainlinkSpot,
      binanceSpot: reference.binanceSpot,
      normalizedBinance: reference.normalizedBinance,
      forecastSpot: reference.forecastSpot,
      currentTwap: reference.currentTwap,
      projectedTerminalTwap,
      basisRatio: reference.basisRatio,
      basisDivergenceBps: reference.basisDivergenceBps,
      baselinePrice: state.baselinePrice,
      rawUpFair,
      adjustedFair: fairByIndex,
      books: snapshots,
      shares: state.shares,
      cost: state.cost,
      dryRun: this.options.dryRun,
    };
  }

  private async reconcileMakerQuotes(
    state: MarketState,
    fairByIndex: [number, number],
    books: BookSnapshot[],
    now: number,
    version: number,
  ): Promise<void> {
    const market = state.market!;
    const totalCommitted = state.cost[0] + state.cost[1] +
      [...state.orders.values()].reduce((total, order) => total + (order.size - order.matched) * order.price, 0);
    const availableBudget = Math.max(0, this.options.maxMarketUsdcSize - totalCommitted);
    const desired = new Map<string, { outcomeIndex: number; price: number; size: number }>();
    let remainingBudget = availableBudget;

    for (let outcomeIndex = 0; outcomeIndex < 2; outcomeIndex++) {
      if (state.shares[outcomeIndex] >= this.options.maxOutcomeShares)
        continue;
      let remainingOutcomeShares = this.options.maxOutcomeShares - state.shares[outcomeIndex];
      const baseBid = calculateMakerBid({
        fairProbability: fairByIndex[outcomeIndex],
        ...books[outcomeIndex],
        tickSize: market.orderPriceMinTickSize,
        makerEdge: this.options.makerEdge,
        improvementTicks: this.options.quoteImprovementTicks,
      });
      if (baseBid == null)
        continue;
      for (let layer = 0; layer < this.options.quoteLayers; layer++) {
        const price = normalizePriceToTick(
          baseBid - layer * market.orderPriceMinTickSize,
          market.orderPriceMinTickSize,
          OrderSide.SELL,
        );
        if (price <= 0)
          continue;
        const size = Math.min(this.options.quoteSizeShares, remainingOutcomeShares, remainingBudget / price);
        if (size + 1e-9 < market.orderMinSize)
          continue;
        const key = `${outcomeIndex}:${layer}`;
        desired.set(key, { outcomeIndex, price, size });
        remainingBudget -= size * price;
        remainingOutcomeShares -= size;
      }
    }

    for (const [key, order] of [...state.orders]) {
      const target = desired.get(key);
      await this.refreshTrackedOrder(state, order);
      if (!state.orders.has(key))
        continue;
      const expired = now - order.submittedAt >= this.options.orderTtlSeconds;
      const changed = !target || Math.abs(target.price - order.price) > market.orderPriceMinTickSize / 2;
      if (expired || changed) {
        await this.cancelTrackedOrder(state, order, expired ? "quote TTL" : "quote changed");
        if (state.orders.has(key))
          desired.delete(key);
      } else {
        desired.delete(key);
      }
    }

    if (this.options.dryRun || !this.running || version !== this.runVersion)
      return;
    for (const [key, target] of desired) {
      try {
        const response: any = await this.client.executeOrder({
          tokenId: market.clobTokenIds[target.outcomeIndex],
          price: target.price,
          side: OrderSide.BUY,
          size: target.size,
          tickSize: market.orderPriceMinTickSize,
          postOnly: true,
        });
        this.ordersSubmitted++;
        if (response?.ok && response.orderId) {
          state.orders.set(key, {
            key,
            orderId: response.orderId,
            outcomeIndex: target.outcomeIndex,
            price: target.price,
            size: target.size,
            matched: 0,
            submittedAt: now,
          });
        }
      } catch (error) {
        logger.info(
          `[OracleMarketMaker] passive quote skipped slug=${state.slug} ` +
          `outcome=${target.outcomeIndex} price=${target.price}`,
          error,
        );
      }
    }
  }

  private async maybeTake(
    state: MarketState,
    fairByIndex: [number, number],
    books: BookSnapshot[],
    now: number,
    version: number,
  ): Promise<void> {
    if (!this.options.enableTakerCorrections || now * 1000 - state.lastTakerAt < this.options.takerCooldownMs)
      return;
    const outstandingOrders = [...state.orders.values()];
    const outstandingSpend = outstandingOrders.reduce(
      (total, order) => total + Math.max(0, order.size - order.matched) * order.price,
      0,
    );
    const spent = state.cost[0] + state.cost[1];
    const remainingBudget = this.options.maxMarketUsdcSize - spent - outstandingSpend;
    if (remainingBudget < 1)
      return;

    let best: { outcomeIndex: number; ask: number; edge: number; feePerShare: number } | null = null;
    for (let outcomeIndex = 0; outcomeIndex < 2; outcomeIndex++) {
      const ask = books[outcomeIndex].bestAsk;
      if (ask <= 0 || ask >= 1 || state.shares[outcomeIndex] >= this.options.maxOutcomeShares)
        continue;
      const feePerShare = this.options.takerFeeRate * ask * (1 - ask);
      const edge = fairByIndex[outcomeIndex] - ask - feePerShare;
      if (edge >= this.options.minTakerEdge && (!best || edge > best.edge))
        best = { outcomeIndex, ask, edge, feePerShare };
    }
    if (!best)
      return;

    const outstandingOutcomeShares = outstandingOrders
      .filter(order => order.outcomeIndex === best.outcomeIndex)
      .reduce((total, order) => total + Math.max(0, order.size - order.matched), 0);
    const remainingOutcomeShares = this.options.maxOutcomeShares -
      state.shares[best.outcomeIndex] - outstandingOutcomeShares;
    const amount = Math.min(
      this.options.takerOrderUsdcSize,
      remainingBudget,
      remainingOutcomeShares * (best.ask + best.feePerShare),
    );
    if (amount < 1)
      return;
    state.lastTakerAt = now * 1000;
    logger.info(
      `[OracleMarketMaker] taker correction slug=${state.slug} outcome=${best.outcomeIndex} ` +
      `ask=${best.ask.toFixed(4)} fair=${fairByIndex[best.outcomeIndex].toFixed(4)} ` +
      `edge=${best.edge.toFixed(4)} amount=${amount.toFixed(2)} dryRun=${this.options.dryRun}`,
    );
    if (this.options.dryRun || !this.running || version !== this.runVersion)
      return;

    const response: any = await this.client.executeMarketOrder({
      tokenId: state.market!.clobTokenIds[best.outcomeIndex],
      amount,
      maxSpend: amount,
      maxPrice: best.ask,
      side: OrderSide.BUY,
      orderType: OrderType.FOK,
    });
    this.takerOrdersSubmitted++;
    if (response?.ok) {
      state.takerSpend += amount;
      const estimatedShares = amount / (best.ask + best.feePerShare);
      state.shares[best.outcomeIndex] += estimatedShares;
      state.cost[best.outcomeIndex] += amount;
    } else {
      logger.warn(`[OracleMarketMaker] taker correction failed slug=${state.slug}`, response);
    }
  }

  private async refreshTrackedOrder(state: MarketState, order: TrackedOrder): Promise<void> {
    try {
      const latest: any = await this.client.getOrder(order.orderId);
      this.recordMatched(state, order, Number(latest?.sizeMatched ?? latest?.size_matched ?? 0));
      if (!isLiveStatus(latest?.status))
        state.orders.delete(order.key);
    } catch (error) {
      logger.warn(`[OracleMarketMaker] order refresh failed order=${order.orderId}`, error);
    }
  }

  private recordMatched(state: MarketState, order: TrackedOrder, matched: number): void {
    if (!Number.isFinite(matched) || matched <= order.matched)
      return;
    const delta = Math.min(order.size, matched) - order.matched;
    order.matched += delta;
    state.shares[order.outcomeIndex] += delta;
    state.cost[order.outcomeIndex] += delta * order.price;
    this.makerFilledShares += delta;
  }

  private async cancelTrackedOrder(state: MarketState, order: TrackedOrder, reason: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.client.cancelOrder(order.orderId);
        this.ordersCanceled++;
        const latest: any = await this.client.getOrder(order.orderId);
        this.recordMatched(state, order, Number(latest?.sizeMatched ?? latest?.size_matched ?? 0));
        if (!isLiveStatus(latest?.status)) {
          state.orders.delete(order.key);
          return true;
        }
      } catch (error) {
        try {
          const latest: any = await this.client.getOrder(order.orderId);
          this.recordMatched(state, order, Number(latest?.sizeMatched ?? latest?.size_matched ?? 0));
          if (!isLiveStatus(latest?.status)) {
            state.orders.delete(order.key);
            return true;
          }
        } catch {
          // A failed lookup is not confirmation that an order is closed.
        }
        logger.warn(
          `[OracleMarketMaker] cancellation failed order=${order.orderId} reason=${reason} attempt=${attempt}/3`,
          error,
        );
        if (attempt < 3)
          await delay(250 * attempt);
      }
    }
    return false;
  }

  private async cancelStateOrders(state: MarketState, reason: string): Promise<void> {
    for (const order of [...state.orders.values()])
      await this.cancelTrackedOrder(state, order, reason);
  }

  private getOrCreateFeed(asset: Asset): AssetFeedState {
    let feed = this.feeds.get(asset);
    if (!feed) {
      feed = {
        chainlink: [],
        binance: [],
        basisRatio: null,
        basisSamples: 0,
        divergenceSinceMs: null,
        lastFastWakeAtMs: 0,
      };
      this.feeds.set(asset, feed);
    }
    return feed;
  }

  private updateBasis(feed: AssetFeedState, timestampMs: number): void {
    const chainlink = feed.chainlink.at(-1);
    const binance = feed.binance.at(-1);
    if (!chainlink || !binance)
      return;
    if (timestampMs - chainlink.timestampMs > this.options.maxReferenceAgeMs ||
        timestampMs - binance.timestampMs > this.options.maxBinanceAgeMs)
      return;

    const observedRatio = chainlink.value / binance.value;
    if (feed.basisRatio == null) {
      feed.basisRatio = observedRatio;
      feed.basisSamples = 1;
      return;
    }
    const divergenceBps = Math.abs(observedRatio / feed.basisRatio - 1) * 10_000;
    if (feed.basisSamples < 5 || divergenceBps <= this.options.maxBasisDivergenceBps) {
      feed.basisRatio = feed.basisRatio * (1 - this.options.basisEwmaAlpha) +
        observedRatio * this.options.basisEwmaAlpha;
      feed.basisSamples++;
      feed.divergenceSinceMs = null;
    } else if (feed.divergenceSinceMs == null) {
      feed.divergenceSinceMs = timestampMs;
    }
  }

  private getReferenceSnapshot(asset: Asset, nowMs: number): ReferenceSnapshot | null {
    const feed = this.getOrCreateFeed(asset);
    const chainlink = feed.chainlink.at(-1);
    const binance = feed.binance.at(-1);
    const chainlinkFresh = !!chainlink && nowMs - chainlink.timestampMs <= this.options.maxReferenceAgeMs;
    const binanceFresh = !!binance && nowMs - binance.timestampMs <= this.options.maxBinanceAgeMs;
    const currentTwap = chainlinkFresh
      ? calculateTimeWeightedAverage(
          feed.chainlink,
          nowMs - this.options.twapWindowSeconds * 1000,
          nowMs,
        )
      : null;

    if (this.options.referenceSource === "chainlink") {
      if (!chainlinkFresh)
        return null;
      return {
        chainlinkSpot: chainlink!.value,
        binanceSpot: binanceFresh ? binance!.value : null,
        normalizedBinance: null,
        forecastSpot: chainlink!.value,
        currentTwap,
        basisRatio: feed.basisRatio,
        basisDivergenceBps: null,
      };
    }
    if (this.options.referenceSource === "binance") {
      if (!binanceFresh)
        return null;
      return {
        chainlinkSpot: chainlinkFresh ? chainlink!.value : null,
        binanceSpot: binance!.value,
        normalizedBinance: null,
        forecastSpot: binance!.value,
        currentTwap,
        basisRatio: feed.basisRatio,
        basisDivergenceBps: null,
      };
    }
    if (!chainlinkFresh || !binanceFresh || feed.basisRatio == null || feed.basisSamples < 5)
      return null;

    const normalizedBinance = binance!.value * feed.basisRatio;
    const basisDivergenceBps = Math.abs(normalizedBinance / chainlink!.value - 1) * 10_000;
    return {
      chainlinkSpot: chainlink!.value,
      binanceSpot: binance!.value,
      normalizedBinance,
      forecastSpot: calculateHybridForecastSpot(
        chainlink!.value,
        binance!.value,
        feed.basisRatio,
        this.options.hybridBinanceWeight,
      ),
      currentTwap,
      basisRatio: feed.basisRatio,
      basisDivergenceBps,
    };
  }

  private isPersistentDivergence(feed: AssetFeedState, nowMs: number): boolean {
    return this.options.referenceSource === "hybrid" &&
      feed.divergenceSinceMs != null &&
      nowMs - feed.divergenceSinceMs >= this.options.divergenceGraceSeconds * 1000;
  }

  private getPointAtOrBefore(points: PricePoint[], timestampMs: number): PricePoint | null {
    let match: PricePoint | null = null;
    for (const point of points) {
      if (point.timestampMs > timestampMs)
        break;
      match = point;
    }
    return match;
  }

  private waitForQuoteCycle(delayMs: number): Promise<void> {
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled)
          return;
        settled = true;
        clearTimeout(timer);
        if (this.wakeQuoteLoop === finish)
          this.wakeQuoteLoop = null;
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      this.wakeQuoteLoop = finish;
    });
  }

  private getOutcomeIndexes(market: Market): { upIndex: number; downIndex: number } | null {
    const outcomes = market.outcomes.map(outcome => outcome.trim().toLowerCase());
    const upIndex = outcomes.indexOf("up");
    const downIndex = outcomes.indexOf("down");
    return upIndex >= 0 && downIndex >= 0 ? { upIndex, downIndex } : null;
  }

  private assetForSymbol(source: CryptoReferenceSource, symbol: string): Asset | null {
    const normalized = symbol.trim().toLowerCase();
    for (const asset of ["btc", "eth"] as const) {
      if (normalized === getReferenceSymbol(asset, source))
        return asset;
    }
    return null;
  }
}
