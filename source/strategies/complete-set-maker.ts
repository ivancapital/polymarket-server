import { OrderSide, OrderType } from "@polymarket/client";
import { logger } from "../monitor/logger";
import type { Market } from "../models/trade";
import type { CryptoPriceTick, CryptoReferenceSource } from "../services/polymarket";
import { PolyMarketClient } from "../services/polymarket";
import { delay, getFullSlugName, getTimeframeSeconds, normalizePriceToTick } from "../utils/utilsHelper";
import { normalizeTokenId } from "../utils/positionResolution";
import { sendTelegramMessage } from "../monitor/notify";
import { BaseStrategyOptions, BaseTradeStrategy } from "./base-trade";
import { isPostOnlyCrossError } from "./copy-trade";
import {
  calculateHybridForecastSpot,
  calculateOracleUpProbability,
  calculateProjectedTerminalTwap,
  calculateTimeWeightedAverage,
} from "./oracle-market-maker";
import type { PricePoint } from "./oracle-market-maker";

type Asset = "btc" | "eth";
export type CompleteSetReferenceSource = CryptoReferenceSource | "hybrid";

export type CompleteSetMakerOptions = BaseStrategyOptions & {
  referenceSource: CompleteSetReferenceSource;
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
  entryEndSeconds: number;
  targetPairEdge: number;
  entryEdge: number;
  /**
   * Discount below fair when completing a pair. Deliberately smaller than `entryEdge`: completing
   * removes directional risk rather than taking it on, so the strategy should be more willing to
   * pay up for it than an opening quote would.
   */
  completionEdge: number;
  quoteSizeShares: number;
  minOrderUsdcSize: number;
  quoteLayers: number;
  quoteLayerStepTicks: number;
  quoteImprovementTicks: number;
  /**
   * How many ticks a resting quote may sit BELOW the price the strategy would post now before it is
   * cancelled and replaced. Quoting too low costs nothing but a missed fill; replacing the order
   * costs queue priority, which is what actually decides whether a maker gets filled at all. There
   * is no matching tolerance in the other direction - a quote resting too high is repriced at once.
   */
  requoteToleranceTicks: number;
  /**
   * Dollars of drawdown that end the run. When equity has fallen this far below where it started,
   * every order is cancelled and the strategy stops for good; a human has to restart it.
   *
   * Equity is measured only from sources the strategy cannot corrupt - the wallet's collateral
   * balance and its on-chain outcome-share balances - because the failure this exists to catch is
   * precisely one where the internal tally reads zero while real money drains away. A limit that
   * consulted `state.shares` would have read "no position, no loss" throughout the incident that
   * motivated it.
   *
   * 0 disables the limit. Never disable it on a live run.
   */
  maxLossUsdc: number;
  /**
   * Spacing of the equity check. Every pass costs one balance read and one batched share read, so
   * it is cheap enough to run far more often than the loss it is bounding can develop.
   */
  riskCheckMs: number;
  /** Dollars of equity movement worth a log line, so the drawdown path is reconstructable. */
  equityLogStep: number;
  /**
   * Hard ceiling on orders sent to the exchange per market window, counted from submissions rather
   * than from tracked state. Every other limit is derived from inventory or open-order notional,
   * so a bug that corrupts those numbers disables all of them at once - which is exactly what
   * happened in a live run that placed 165 orders into a single market and escrowed the whole
   * account. This counter cannot be reset by bad accounting, so it is the last line of defence.
   */
  maxOrdersPerMarket: number;
  /**
   * How long the CLOB may fail to acknowledge a just-placed order before the strategy treats the
   * silence as meaningful. `getOrder` returns null for a second or two after a successful
   * placement, and reading that as "the order is gone" is what caused the runaway.
   */
  orderConfirmGraceMs: number;
  /**
   * Spacing of the reconciliation pass that cancels live orders this strategy is not tracking.
   * Cheap relative to the quote loop and the only thing that can recover collateral escrowed
   * against an order whose id was lost.
   */
  orphanSweepMs: number;
  /**
   * How long to stop quoting after the exchange rejects an order with "trading is disabled".
   * Nothing announces when the venue reopens, so the pause expires and the strategy retries; a
   * further rejection simply re-arms it.
   */
  tradingDisabledBackoffMs: number;
  /**
   * How long the reference feed may be stale before resting quotes are cancelled. New quoting stops
   * the moment it goes stale regardless; this only governs whether the existing book is torn down.
   * Brief gaps are common and cancelling on every one of them is expensive churn that also costs
   * queue priority.
   */
  staleFeedGraceMs: number;
  /**
   * Dollars of directional residual a market may carry. This is the binding constraint;
   * `maxUnpairedShares` is only a backstop for prices so low that the dollar budget would allow an
   * absurd share count. A residual costs what was paid for it, so the risk budget belongs in the
   * unit the loss arrives in. 0 disables it and falls back to the share cap alone.
   */
  maxUnpairedUsdc: number;
  maxUnpairedShares: number;
  /**
   * Fraction of `maxUnpairedShares` still permitted at `entryEndSeconds`; the cap decays linearly
   * to it from the window open. An imbalance opened early has most of the window left in which the
   * other leg can fill and turn it into a redeemable set, while one opened late is close to a pure
   * coin flip on the settlement price. Only the leg that is *ahead* is constrained - the lagging
   * leg's room is `cap - imbalance` with a negative imbalance, so pair completion is never blocked.
   */
  minUnpairedFraction: number;
  maxOutcomeShares: number;
  maxMarketUsdcSize: number;
  maxOpenUsdcExposure: number;
  volatilityBpsPerSqrtSecond: Record<Asset, number>;
  enablePairCompletionTakes: boolean;
  minTakerPairEdge: number;
  /**
   * Seconds into the window before a residual may be completed by crossing the spread. Crossing
   * always costs the spread and the fee relative to holding, so it is only worth doing once the
   * passive completion quote has run out of time to do the same job for free. Late is also when it
   * is cheapest: the taker fee is `rate x p x (1 - p)`, a tenth of its mid-market size at 0.98.
   */
  completionTakeAfterSeconds: number;
  /**
   * Cents per share the strategy will pay above fair to cross out of a directional residual. This
   * buys certainty, not edge: completion is slightly negative on expectation by the spread and the
   * fee, and worth paying because the alternative resolves to zero or one. The taker fee is
   * `rate x p x (1 - p)`, so crossing is cheapest exactly when prices are extreme - which is when
   * the residual has become a near-certain loser and is most worth escaping.
   */
  maxCompletionCostPerShare: number;
  enableValueTakes: boolean;
  minTakerValueEdge: number;
  takerOrderUsdcSize: number;
  takerCooldownMs: number;
  takerFeeRate: number;
  /**
   * Heartbeat spacing for the per-market quote-plan line. Material changes (a fill, a leg turning
   * its quote on or off) always log regardless; this only bounds how often an unchanged plan
   * repeats itself. 0 drops the heartbeat entirely and logs changes only.
   */
  planLogSeconds: number;
};

export type PairState = {
  pairedShares: number;
  unpairedShares: number;
  /** Outcome index holding the residual, or -1 when the book is balanced. */
  unpairedIndex: number;
  avgPrice: [number, number];
  /** avgPrice[0] + avgPrice[1]; below 1.00 means every paired share redeems at a profit. */
  combinedCost: number;
  lockedEdge: number;
};

export type CompleteSetBidInput = {
  fairProbability: number;
  /**
   * Average price already paid on the other leg when a residual is held there, else null.
   * Non-null switches the quote from "open a position" to "complete a pair".
   */
  completionReference: number | null;
  pairBudget: number;
  entryEdge: number;
  /**
   * Discount below fair used when completing a pair rather than opening one. Smaller than
   * `entryEdge` because completion removes risk instead of taking it on: it converts a directional
   * residual into a set that redeems for exactly 1.00.
   */
  completionEdge: number;
  bestBid: number;
  bestAsk: number;
  tickSize: number;
  improvementTicks: number;
  maxPrice?: number;
};

export type PairCompletionInput = {
  unpairedShares: number;
  unpairedAveragePrice: number;
  completionAsk: number;
  takerFeeRate: number;
  /** Retained for reporting `allInPairCost`; it no longer gates the decision. */
  pairBudget: number;
  /** Fair value of the leg being bought. The benchmark the crossing cost is measured against. */
  completionFair: number;
  /**
   * Most that may be paid above fair, per share, to convert a directional residual into a set that
   * redeems for exactly 1.00. This is the price of certainty, not an edge requirement - completing
   * is mildly negative on expectation by the spread and fee, and worth it because it removes a
   * position that otherwise resolves to zero or one.
   */
  maxCompletionCostPerShare: number;
  maxShares: number;
};

export type PairCompletion = {
  shares: number;
  price: number;
  feePerShare: number;
  allInPairCost: number;
  edgePerPair: number;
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
  /**
   * Epoch seconds when the CLOB first failed to acknowledge this order, or 0 while it is
   * acknowledged. A newly placed order is routinely invisible to `getOrder` for a second or two;
   * only a sustained absence is evidence of anything.
   */
  missingSince: number;
};

type MarketState = {
  slug: string;
  prefix: string;
  asset: Asset;
  start: number;
  market: Market | null;
  baselinePrice: number | null;
  baselineFailed: boolean;
  shares: [number, number];
  cost: [number, number];
  takerSpend: number;
  lastTakerAt: number;
  lastPlanLogMs: number;
  /** Material part of the last logged plan; an unchanged signature suppresses the repeat. */
  lastPlanSignature: string;
  /** Orders sent to the exchange for this market, ever. Only counts up; never reset by a refresh. */
  ordersPlaced: number;
  orderCapLogged: boolean;
  /** Epoch ms when the reference feed first went stale for this market, or 0 while it is fresh. */
  staleSince: number;
  /**
   * Shares and notional on orders that were dropped without a confirmed final fill size, per leg.
   * Their average price is the best available estimate of what an unrecorded fill cost, and is used
   * to price inventory that on-chain reconciliation later discovers.
   */
  unconfirmedShares: [number, number];
  unconfirmedCost: [number, number];
  /** Per leg: a local-over-chain discrepancy seen once and awaiting a second confirmation. */
  excessConfirmed: [boolean, boolean];
  pairsCompleted: number;
  orders: Map<string, TrackedOrder>;
  books: Map<string, { book: any; receivedAtMs: number }>;
  closeBookFeed: (() => Promise<void>) | null;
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
  forecastSpot: number;
  basisRatio: number | null;
  basisDivergenceBps: number | null;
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

const probabilityOrZero = (value: unknown, name: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1)
    throw new Error(`${name} must be between 0 and 1.`);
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

const parseSlugPrefixes = (value: any): string[] => {
  const prefixes = value?.slugPrefixes ?? value?.followingSlugPrefixes;
  if (!Array.isArray(prefixes) || prefixes.length === 0)
    throw new Error("slugPrefixes must contain at least one market slug prefix.");
  const parsed = [...new Set(prefixes.map((prefix: unknown) => String(prefix).trim()).filter(Boolean))];
  if (parsed.some(prefix => getTimeframeSeconds(prefix) !== 300 || !getAsset(prefix)))
    throw new Error("complete-set-maker supports only BTC/ETH 5-minute up/down prefixes.");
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

export const getDefaultCompleteSetMakerOptions = (): CompleteSetMakerOptions => ({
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
  orderTtlSeconds: 15,
  preOpenSeconds: 30,
  entryEndSeconds: 270,
  // This bounds pair *completion*, not the opening quote - an opening bid is `fair - entryEdge` and
  // never consults this. Loosening it from 0.015 raises the completing leg's ceiling from
  // `0.985 - avgPrice` to `0.990 - avgPrice`, half a cent more reach on the only order that turns a
  // residual into a redeemable set. Replaying a session's books, the achievable opening pair cost
  // had a median of 0.900, so the maker side is nowhere near either ceiling and gives up nothing.
  targetPairEdge: 0.010,
  // The market offers about 2.4c per complete set - 1.2c a leg. Demanding 2.5c a leg asked for
  // double that, so the quote sat below the book and only filled when the market moved onto it,
  // which is the definition of adverse selection. Measured over a run, `fair - entryEdge` set the
  // quote 60.8% of the time and the book only 2.4%: the strategy was pricing its own opinion
  // rather than joining. 0.005 leaves the book as the binding constraint most of the time.
  entryEdge: 0.005,
  // Completion no longer bids closer to fair than an opening quote. It is only worth doing on
  // favourable terms now that an unpaired share is no longer a near-certain loser.
  completionEdge: 0.015,
  // 10 x 2 layers bounds a one-sided build at 20 shares, inside `maxUnpairedShares`. At 15 x 3 a
  // single leg could fill 45 and blow through the cap in one sweep.
  quoteSizeShares: 10,
  // The CLOB rejects any order below $1 notional regardless of share count.
  minOrderUsdcSize: 1,
  quoteLayers: 2,
  quoteLayerStepTicks: 1,
  // Join the bid rather than improve on it. One tick is 1c, most of the 1.2c a leg is worth, so
  // outbidding the book spends the edge to get queue priority the flow does not require - this
  // account needs 0.2% of a market's volume, in books with over a thousand participants.
  quoteImprovementTicks: 0,
  requoteToleranceTicks: 2,
  // Dollars are what a losing residual actually costs, so this is the cap that binds. Unlike a
  // share count it means the same thing at 0.10 and at 0.90, where a share cap allowed nine times
  // the real exposure.
  //
  // It must stay above `orderMinSize x maxPrice` - about $5 at the exchange's five-share minimum
  // and a 0.99 ceiling - or the derived share room falls under the minimum order size on expensive
  // legs and the strategy silently stops quoting favourites from a flat book, which is precisely
  // the leg it needs to fill.
  maxUnpairedUsdc: 5,
  // Backstop only, for prices low enough that the dollar budget would permit an absurd share count.
  maxUnpairedShares: 25,
  minUnpairedFraction: 0.4,
  // A full ladder is 4 orders (2 legs x 2 layers) and `orderTtlSeconds` replaces it every 15s, so
  // a 270s window needs roughly 72 in the worst legitimate case. 120 leaves generous headroom for
  // re-pricing while still being two orders of magnitude below a runaway.
  // Sized for a first live run on a small account: a bad session costs the price of finding out,
  // not the account. Raise it deliberately once a run has completed without tripping anything.
  maxLossUsdc: 25,
  riskCheckMs: 10000,
  equityLogStep: 2,
  maxOrdersPerMarket: 120,
  orderConfirmGraceMs: 5000,
  orphanSweepMs: 15000,
  // Long enough that a burst of rejections costs one pause rather than dozens, short enough to lose
  // at most a fifth of a five-minute market window.
  tradingDisabledBackoffMs: 60000,
  // Comfortably longer than the observed gaps, which were overwhelmingly a single isolated second,
  // and well inside `orderTtlSeconds` so a quote never outlives the grace by much.
  staleFeedGraceMs: 5000,
  maxOutcomeShares: 500,
  maxMarketUsdcSize: 250,
  maxOpenUsdcExposure: 1000,
  /*
   * Calibrated against the CLOB mid via vol_implied = vol_model * z_model / z_market.
   *
   * Getting this wrong does not merely misprice - it decides which leg gets filled, and therefore
   * whether the strategy is adversely selected. Assuming too much volatility pulls every fair value
   * toward 0.50, so the model reads long shots as underpriced and favourites as overpriced. The
   * quote on the long shot then clears the book and fills; the quote on the favourite sits below
   * the bid and never does. The result is an inventory of cheap legs that lose.
   *
   * At 0.95 that is exactly what happened, and the bias was textbook-symmetric: against the book
   * mid, fair ran +15.5c on legs priced under 0.20 (99.3% of the time) and -15.5c on legs priced
   * over 0.80 (99.5%), crossing zero precisely at 0.50. Average fill price came out at 0.4069
   * against a 0.4933 for a profitable maker running the same markets.
   *
   * 1332 samples from a three-hour BTC run put the implied figure at a median of 0.50 (p25 0.39,
   * p75 0.65). ETH was not quoted in that run; its value is the same ratio applied to the old one,
   * so it is an inference rather than a measurement and should be checked on the next ETH session.
   */
  volatilityBpsPerSqrtSecond: { btc: 0.50, eth: 0.61 },
  enablePairCompletionTakes: true,
  minTakerPairEdge: 0.01,
  // The last minute of the 270s entry window, by which point the book has largely resolved and a
  // surviving residual is unlikely to pair itself passively.
  completionTakeAfterSeconds: 210,
  // Only complete when it is nearly free. This was 0.02 when the residual lost 93% of the time and
  // paying two cents to escape it was obviously right. It is now close to a fair coin, so holding
  // costs nothing in expectation while crossing costs the spread every time - and over-completing
  // pushed the average price paid to 0.5107 against a 0.491 win rate, which was the whole loss.
  maxCompletionCostPerShare: 0.005,
  enableValueTakes: true,
  minTakerValueEdge: 0.015,
  takerOrderUsdcSize: 10,
  takerCooldownMs: 3000,
  takerFeeRate: 0.07,
  // At 0.5s evaluation this line was 97% of the log by volume (1.3MB of a 1.34MB file) and almost
  // every copy was identical to the one before it. Changes still log immediately.
  planLogSeconds: 15,
  claimSeconds: 300,
  dryRun: true,
});

export const parseCompleteSetMakerOptions = (value: any): CompleteSetMakerOptions => {
  if (!value || typeof value !== "object")
    throw new Error("tradeOptions parameter is required.");
  const defaults = getDefaultCompleteSetMakerOptions();
  const referenceSource = String(value.referenceSource ?? defaults.referenceSource).trim().toLowerCase();
  if (referenceSource !== "chainlink" && referenceSource !== "binance" && referenceSource !== "hybrid")
    throw new Error("referenceSource must be chainlink, binance, or hybrid.");

  const options: CompleteSetMakerOptions = {
    referenceSource,
    slugPrefixes: parseSlugPrefixes(value),
    quoteRefreshMs: positiveNumber(value.quoteRefreshMs ?? defaults.quoteRefreshMs, "quoteRefreshMs"),
    maxReferenceAgeMs: positiveNumber(value.maxReferenceAgeMs ?? defaults.maxReferenceAgeMs, "maxReferenceAgeMs"),
    maxBinanceAgeMs: positiveNumber(value.maxBinanceAgeMs ?? defaults.maxBinanceAgeMs, "maxBinanceAgeMs"),
    twapWindowSeconds: positiveNumber(value.twapWindowSeconds ?? defaults.twapWindowSeconds, "twapWindowSeconds"),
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
    entryEndSeconds: positiveNumber(value.entryEndSeconds ?? defaults.entryEndSeconds, "entryEndSeconds"),
    targetPairEdge: positiveNumber(value.targetPairEdge ?? defaults.targetPairEdge, "targetPairEdge"),
    entryEdge: positiveNumber(value.entryEdge ?? defaults.entryEdge, "entryEdge"),
    completionEdge: nonNegativeNumber(value.completionEdge ?? defaults.completionEdge, "completionEdge"),
    quoteSizeShares: positiveNumber(value.quoteSizeShares ?? defaults.quoteSizeShares, "quoteSizeShares"),
    minOrderUsdcSize: positiveNumber(value.minOrderUsdcSize ?? defaults.minOrderUsdcSize, "minOrderUsdcSize"),
    quoteLayers: integer(value.quoteLayers ?? defaults.quoteLayers, "quoteLayers", 1),
    quoteLayerStepTicks: integer(
      value.quoteLayerStepTicks ?? defaults.quoteLayerStepTicks,
      "quoteLayerStepTicks",
      1,
    ),
    quoteImprovementTicks: integer(
      value.quoteImprovementTicks ?? defaults.quoteImprovementTicks,
      "quoteImprovementTicks",
      0,
    ),
    maxUnpairedUsdc: nonNegativeNumber(value.maxUnpairedUsdc ?? defaults.maxUnpairedUsdc, "maxUnpairedUsdc"),
    maxUnpairedShares: positiveNumber(value.maxUnpairedShares ?? defaults.maxUnpairedShares, "maxUnpairedShares"),
    minUnpairedFraction: probabilityOrZero(
      value.minUnpairedFraction ?? defaults.minUnpairedFraction,
      "minUnpairedFraction",
    ),
    requoteToleranceTicks: integer(
      value.requoteToleranceTicks ?? defaults.requoteToleranceTicks,
      "requoteToleranceTicks",
      0,
    ),
    maxLossUsdc: nonNegativeNumber(value.maxLossUsdc ?? defaults.maxLossUsdc, "maxLossUsdc"),
    riskCheckMs: positiveNumber(value.riskCheckMs ?? defaults.riskCheckMs, "riskCheckMs"),
    equityLogStep: nonNegativeNumber(value.equityLogStep ?? defaults.equityLogStep, "equityLogStep"),
    maxOrdersPerMarket: integer(
      value.maxOrdersPerMarket ?? defaults.maxOrdersPerMarket,
      "maxOrdersPerMarket",
      1,
    ),
    orderConfirmGraceMs: positiveNumber(
      value.orderConfirmGraceMs ?? defaults.orderConfirmGraceMs,
      "orderConfirmGraceMs",
    ),
    orphanSweepMs: positiveNumber(value.orphanSweepMs ?? defaults.orphanSweepMs, "orphanSweepMs"),
    tradingDisabledBackoffMs: positiveNumber(
      value.tradingDisabledBackoffMs ?? defaults.tradingDisabledBackoffMs,
      "tradingDisabledBackoffMs",
    ),
    staleFeedGraceMs: nonNegativeNumber(
      value.staleFeedGraceMs ?? defaults.staleFeedGraceMs,
      "staleFeedGraceMs",
    ),
    maxOutcomeShares: positiveNumber(value.maxOutcomeShares ?? defaults.maxOutcomeShares, "maxOutcomeShares"),
    maxMarketUsdcSize: positiveNumber(value.maxMarketUsdcSize ?? defaults.maxMarketUsdcSize, "maxMarketUsdcSize"),
    maxOpenUsdcExposure: positiveNumber(
      value.maxOpenUsdcExposure ?? defaults.maxOpenUsdcExposure,
      "maxOpenUsdcExposure",
    ),
    volatilityBpsPerSqrtSecond: parseVolatility(
      value.volatilityBpsPerSqrtSecond,
      defaults.volatilityBpsPerSqrtSecond,
    ),
    enablePairCompletionTakes: booleanValue(
      value.enablePairCompletionTakes,
      defaults.enablePairCompletionTakes,
      "enablePairCompletionTakes",
    ),
    minTakerPairEdge: positiveNumber(value.minTakerPairEdge ?? defaults.minTakerPairEdge, "minTakerPairEdge"),
    completionTakeAfterSeconds: nonNegativeNumber(
      value.completionTakeAfterSeconds ?? defaults.completionTakeAfterSeconds,
      "completionTakeAfterSeconds",
    ),
    maxCompletionCostPerShare: nonNegativeNumber(
      value.maxCompletionCostPerShare ?? defaults.maxCompletionCostPerShare,
      "maxCompletionCostPerShare",
    ),
    enableValueTakes: booleanValue(value.enableValueTakes, defaults.enableValueTakes, "enableValueTakes"),
    minTakerValueEdge: positiveNumber(value.minTakerValueEdge ?? defaults.minTakerValueEdge, "minTakerValueEdge"),
    takerOrderUsdcSize: positiveNumber(value.takerOrderUsdcSize ?? defaults.takerOrderUsdcSize, "takerOrderUsdcSize"),
    takerCooldownMs: positiveNumber(value.takerCooldownMs ?? defaults.takerCooldownMs, "takerCooldownMs"),
    takerFeeRate: nonNegativeNumber(value.takerFeeRate ?? defaults.takerFeeRate, "takerFeeRate"),
    planLogSeconds: nonNegativeNumber(value.planLogSeconds ?? defaults.planLogSeconds, "planLogSeconds"),
    claimSeconds: positiveNumber(value.claimSeconds ?? defaults.claimSeconds, "claimSeconds"),
    dryRun: booleanValue(value.dryRun, defaults.dryRun, "dryRun"),
  };

  if (options.preOpenSeconds > 60)
    throw new Error("preOpenSeconds must not exceed 60 seconds.");
  if (options.entryEndSeconds >= 300)
    throw new Error("entryEndSeconds must be less than 300 seconds.");
  if (options.targetPairEdge >= 0.25 || options.minTakerValueEdge >= 0.25 || options.entryEdge >= 0.25)
    throw new Error("targetPairEdge, entryEdge and minTakerValueEdge must be less than 0.25.");
  if (options.minTakerPairEdge > options.targetPairEdge)
    throw new Error("minTakerPairEdge must not exceed targetPairEdge.");
  if (options.quoteLayers > 10)
    throw new Error("quoteLayers must not exceed 10.");
  if (options.twapWindowSeconds > 300)
    throw new Error("twapWindowSeconds must not exceed 300 seconds.");
  if (options.maxUnpairedShares > options.maxOutcomeShares)
    throw new Error("maxUnpairedShares must not exceed maxOutcomeShares.");
  if (options.maxMarketUsdcSize > options.maxOpenUsdcExposure)
    throw new Error("maxOpenUsdcExposure must be greater than or equal to maxMarketUsdcSize.");
  if (options.basisEwmaAlpha === 0)
    throw new Error("basisEwmaAlpha must be greater than zero.");
  return options;
};

export const completeSetMakerOptionsRequireRestart = (
  current: CompleteSetMakerOptions,
  next: CompleteSetMakerOptions,
): boolean => {
  if (current.referenceSource !== next.referenceSource)
    return true;
  const currentPrefixes = [...current.slugPrefixes].sort();
  const nextPrefixes = [...next.slugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};

/**
 * Splits the running inventory into the risk-free paired block and the directional residual.
 * `combinedCost` is the number that decides whether the strategy is working: a complete set costs
 * avgPrice[0] + avgPrice[1] and always redeems for exactly 1.00, so anything below 1.00 is locked
 * profit regardless of which outcome wins.
 */
export const calculatePairState = (
  shares: readonly [number, number],
  cost: readonly [number, number],
): PairState => {
  if (![...shares, ...cost].every(value => Number.isFinite(value)))
    throw new Error("Pair state requires finite share and cost totals.");

  const held: [number, number] = [Math.max(0, shares[0]), Math.max(0, shares[1])];
  const avgPrice: [number, number] = [
    held[0] > 0 ? cost[0] / held[0] : 0,
    held[1] > 0 ? cost[1] / held[1] : 0,
  ];
  const pairedShares = Math.min(held[0], held[1]);
  const unpairedShares = Math.abs(held[0] - held[1]);
  const combinedCost = pairedShares > 0 ? avgPrice[0] + avgPrice[1] : 0;
  return {
    pairedShares,
    unpairedShares,
    unpairedIndex: unpairedShares === 0 ? -1 : (held[0] > held[1] ? 0 : 1),
    avgPrice,
    combinedCost,
    lockedEdge: pairedShares * (1 - combinedCost),
  };
};

/**
 * Cash that must stay available to close the current residual: for each unpaired share, the most
 * that could be paid for its partner while keeping the completed set under `pairBudget`.
 *
 * Opening quotes are not allowed to spend this. Without the reserve the market budget gets consumed
 * building an imbalance that can then never be closed, and a market-making position silently
 * degrades into a directional bet. A residual already bought above `pairBudget` reserves nothing -
 * it cannot be completed profitably at any price, so holding cash back for it buys nothing.
 */
export const calculateCompletionReserve = (pair: PairState, pairBudget: number): number =>
  pair.unpairedIndex < 0
    ? 0
    : pair.unpairedShares * Math.max(0, pairBudget - pair.avgPrice[pair.unpairedIndex]);

/**
 * Prices one leg of a complete set. Which ceiling applies depends on what the fill would do:
 *
 *  - Opening a position (no residual on the other leg): bid `fair - entryEdge`. Because the two
 *    legs' fair values sum to 1.00, buying each leg `entryEdge` below its own fair lands the pair
 *    at `1 - 2 * entryEdge` on its own. Anchoring this leg to the other side's current ask instead
 *    demands the whole pair edge from a single fill, which the book almost never offers.
 *  - Completing a pair (a residual is held on the other leg): bid `pairBudget - completionReference`.
 *    No fair-value cushion applies here. This fill is risk-*reducing* — it converts a directional
 *    residual into a set that redeems for exactly 1.00 — so paying above this leg's own fair is
 *    correct whenever the completed pair still costs less than `pairBudget`.
 *
 * The result is always passive: it joins or improves the bid but never crosses the ask.
 */
export const calculateCompleteSetBid = ({
  fairProbability,
  completionReference,
  pairBudget,
  entryEdge,
  completionEdge,
  bestBid,
  bestAsk,
  tickSize,
  improvementTicks,
  maxPrice = 0.99,
}: CompleteSetBidInput): number | null => {
  if (![fairProbability, pairBudget, entryEdge, tickSize].every(Number.isFinite))
    throw new Error("Invalid complete-set bid inputs.");
  if (tickSize <= 0 || entryEdge < 0)
    throw new Error("tickSize must be positive and entryEdge must be zero or positive.");
  if (completionReference != null && !Number.isFinite(completionReference))
    throw new Error("completionReference must be a finite number when provided.");

  // Completing a pair is never priced below what an opening quote on the same leg would pay.
  //
  // `pairBudget - completionReference` is derived entirely from what the first leg already cost,
  // so it does not move when the market does. Once the completing leg trades above that frozen
  // number the quote can never fill, and the position is stranded as a naked bet on the leg that
  // ran away - which is to say, on the loser. A live run showed exactly this: 20 shares bought as
  // Up fell from 0.35, the Down completion bid pinned at 0.66 while Down climbed to 0.98, and the
  // pair still unmade three minutes later.
  //
  // The money spent on the first leg is sunk. Refusing to complete does not recover it; it only
  // keeps a coin flip nobody wanted. Holding one share bought at 0.30 while the other leg trades
  // at 0.90 is worth ~$0.10, whereas completing at 0.89 is worth $0.11 - and carries no variance
  // at all. So the ceiling is the more generous of the budget-derived price and this leg's own
  // fair value, and completion uses a smaller edge than opening because it is the safer trade.
  const ceilingSource = completionReference != null
    ? Math.max(pairBudget - completionReference, fairProbability - completionEdge)
    : fairProbability - entryEdge;
  let ceiling = Math.min(maxPrice, ceilingSource);
  if (bestAsk > 0)
    ceiling = Math.min(ceiling, bestAsk - tickSize);
  if (ceiling < tickSize - 1e-9)
    return null;

  const competitive = bestBid > 0
    ? Math.min(ceiling, bestBid + improvementTicks * tickSize)
    : ceiling;
  const normalized = normalizePriceToTick(competitive, tickSize, OrderSide.SELL);
  return normalized >= tickSize && normalized <= maxPrice ? normalized : null;
};

/**
 * Decides whether crossing the spread to buy the missing leg still leaves the completed pair under
 * `pairBudget`. Completing a pair is risk-reducing — it converts a directional residual into a
 * position that redeems for 1.00 — so it is checked before any speculative taker order.
 */
export const calculatePairCompletionTake = ({
  unpairedShares,
  unpairedAveragePrice,
  completionAsk,
  takerFeeRate,
  pairBudget,
  completionFair,
  maxCompletionCostPerShare,
  maxShares,
}: PairCompletionInput): PairCompletion | null => {
  if (![unpairedShares, unpairedAveragePrice, completionAsk, takerFeeRate, pairBudget,
        completionFair, maxCompletionCostPerShare, maxShares]
    .every(value => Number.isFinite(value)))
    throw new Error("Invalid pair completion inputs.");
  if (unpairedShares <= 0 || maxShares <= 0)
    return null;
  if (completionAsk <= 0 || completionAsk >= 1)
    return null;

  const feePerShare = takerFeeRate * completionAsk * (1 - completionAsk);
  const allInPairCost = unpairedAveragePrice + completionAsk + feePerShare;

  // The decision cannot reference `unpairedAveragePrice`: that money is spent whichever way this
  // goes. Gating on the all-in pair cost refused to complete exactly when the first leg had been
  // bought badly - which is precisely when the residual is dangerous - and stranded it instead.
  //
  // What is actually being bought here is certainty. Crossing costs the spread plus the fee over
  // this leg's fair value, and buys the elimination of a position that otherwise resolves to zero
  // or one. The fee makes that cheap at exactly the right moment: it is `rate x p x (1 - p)`, so
  // 1.75c a share at a 0.50 price but 0.14c at 0.98. Late in a window, when the residual has become
  // a near-certain loser and completion is most valuable, it is also nearly free.
  const costOverFair = completionAsk + feePerShare - completionFair;
  if (costOverFair > maxCompletionCostPerShare)
    return null;

  return {
    shares: Math.min(unpairedShares, maxShares),
    price: completionAsk,
    feePerShare,
    allInPairCost,
    edgePerPair: 1 - allInPairCost,
  };
};

const getBestPrices = (book: any): BookSnapshot => {
  const bids = (book?.bids ?? []) as BookLevel[];
  const asks = (book?.asks ?? []) as BookLevel[];
  const bidPrices = bids
    .filter(level => Number(level.size) > 0)
    .map(level => Number(level.price))
    .filter(price => Number.isFinite(price) && price > 0);
  const askPrices = asks
    .filter(level => Number(level.size) > 0)
    .map(level => Number(level.price))
    .filter(price => Number.isFinite(price) && price > 0);
  return {
    bestBid: bidPrices.length > 0 ? Math.max(...bidPrices) : -1,
    bestAsk: askPrices.length > 0 ? Math.min(...askPrices) : -1,
  };
};

/**
 * The CLOB truncates share sizes to two decimals. A size of 4.999999996 passes an epsilon check
 * against a minimum of 5 but arrives as 4.99 and is rejected, so quantise the way the exchange
 * does before validating.
 */
export const SIZE_STEP = 0.01;

export const floorToSizeStep = (size: number): number =>
  Math.floor(size / SIZE_STEP + 1e-9) * SIZE_STEP;

/**
 * Share count for one ladder layer, or `null` when no legal order fits.
 *
 * Two floors have to be satisfied at once and they pull in opposite directions on a cheap leg: the
 * exchange rejects anything under `minOrderShares` shares *and* anything under `minOrderUsdcSize`
 * of notional. At $0.05 the nominal 10-share quote is only $0.50, so the size is scaled up to reach
 * the notional floor - which is what makes completing a pair in the tail possible at all. The
 * caller's `affordableShares` (room and budget) still bounds the result, so the scale-up can fail,
 * and then there is no quote to place.
 */
export const calculateQuoteSize = ({
  price,
  affordableShares,
  quoteSizeShares,
  minOrderUsdcSize,
  minOrderShares,
}: {
  price: number;
  affordableShares: number;
  quoteSizeShares: number;
  minOrderUsdcSize: number;
  minOrderShares: number;
}): number | null => {
  if (!(price > 0) || !(affordableShares > 0))
    return null;
  let size = floorToSizeStep(Math.min(
    affordableShares,
    Math.max(quoteSizeShares, minOrderUsdcSize / price),
  ));
  // Flooring to the size step can leave the notional a hair under the floor (5.26 x 0.19 =
  // $0.9994); take one more step when the budget still covers it.
  if (size * price < minOrderUsdcSize && size + SIZE_STEP <= affordableShares + 1e-9)
    size = floorToSizeStep(size + SIZE_STEP);
  if (size < minOrderShares || size * price < minOrderUsdcSize)
    return null;
  return size;
};

/**
 * What the account is worth right now: cash plus what its outcome shares would fetch.
 *
 * Shares are valued the way this strategy actually realises them. Within a market, `min(up, down)`
 * shares form complete sets that redeem for exactly $1.00 each whatever the outcome, so they are
 * worth their face value and carry no price risk. The unpaired remainder is a directional bet and
 * is marked at the live mid; when no book is available it is marked at zero, because the whole
 * point of the measurement is to notice losses early rather than to flatter them.
 *
 * Deliberately takes plain numbers: the caller must source them from the chain and the order book,
 * never from the strategy's own tally, so the figure survives the strategy being wrong about itself.
 */
export const calculateEquity = ({
  collateral,
  positions,
}: {
  collateral: number;
  positions: Array<{ shares: [number, number]; mid: [number, number] }>;
}): number => {
  let equity = collateral;
  for (const { shares, mid } of positions) {
    const paired = Math.min(shares[0], shares[1]);
    const unpairedIndex = shares[0] > shares[1] ? 0 : 1;
    const unpaired = Math.abs(shares[0] - shares[1]);
    const mark = Number.isFinite(mid[unpairedIndex]) && mid[unpairedIndex] > 0 ? mid[unpairedIndex] : 0;
    equity += paired + unpaired * mark;
  }
  return equity;
};

/**
 * How far the leading leg may run ahead of the lagging one, tightened as the window burns down.
 *
 * A complete set is built one leg at a time: both legs rest simultaneously, but only the leg the
 * market is moving away from actually fills, so every pair starts life as an imbalance and the
 * imbalance is always on the losing side. What matters is how much window is left to close it.
 * Early on the other leg has minutes of quoting in which to fill; in the last seconds an unpaired
 * share is simply a bet on the settlement price, and those resolved against this strategy 92% of
 * the time. The cap therefore decays linearly from `maxUnpairedShares` at the open to
 * `maxUnpairedShares * minUnpairedFraction` at `entryEndSeconds` and holds there.
 *
 * Before the open (`elapsedSeconds < 0`) the full cap applies; nothing has been bought yet.
 */
export const calculateUnpairedCap = ({
  maxUnpairedShares,
  minUnpairedFraction,
  elapsedSeconds,
  entryEndSeconds,
}: {
  maxUnpairedShares: number;
  minUnpairedFraction: number;
  elapsedSeconds: number;
  entryEndSeconds: number;
}): number => {
  if (entryEndSeconds <= 0)
    return maxUnpairedShares * minUnpairedFraction;
  const progress = Math.min(1, Math.max(0, elapsedSeconds / entryEndSeconds));
  return maxUnpairedShares * (1 - progress * (1 - minUnpairedFraction));
};

const isLiveStatus = (status: unknown): boolean => {
  const normalized = String(status ?? "").toUpperCase();
  return normalized === "LIVE" || normalized === "ORDER_STATUS_LIVE";
};

/**
 * The CLOB answers `null` for an order it no longer knows about, which the SDK's schema surfaces
 * as an `UnexpectedResponseError` rather than a not-found. A vanished order is not a transport
 * failure - it is a closed order - and treating it as an error strands it in `state.orders`, where
 * it holds budget forever and blocks the market state from ever being released.
 */
/**
 * Why this market cannot be quoted right now, or null when it can.
 *
 * The four flags overlap but are not redundant, and checking only one leaves a gap:
 *
 *  - `acceptingOrders` is the direct answer to "will the CLOB take an order". It is the most
 *    sensitive of the four: it can go false on a live, open market during maintenance, when
 *    neither `closed` nor `active` has moved at all.
 *  - `closed` means the market has ended. It is not implied by anything else - a settled market
 *    reports `active: true` - so it has to be tested on its own.
 *  - `active` false means delisted or hidden rather than settled.
 *  - `enableOrderBook` false means there is no CLOB for this market to quote into.
 *
 * Ordered most-specific first so the logged reason is the informative one. Every field is treated
 * permissively when absent: an upstream schema change should not silently stop all quoting.
 */
export const getMarketTradingBlock = (market: Market): string | null => {
  if (market.acceptingOrders === false)
    return "market not accepting orders";
  if (market.closed === true)
    return "market closed";
  if (market.active === false)
    return "market inactive";
  if (market.enableOrderBook === false)
    return "market has no order book";
  return null;
};

/**
 * True when the exchange refused the order because trading is switched off.
 *
 * Distinct from every other rejection: a post-only cross, a balance shortfall or a bad price are
 * all about *this* order and the next one may well succeed. "trading is disabled" is about the
 * venue, so retrying is pointless until it lifts - a live run sent 52 of them in seven seconds.
 */
export const isTradingDisabledError = (error: unknown): boolean => {
  const message = String((error as any)?.message ?? error).toLowerCase();
  return message.includes("trading is disabled") ||
    message.includes("trading disabled") ||
    message.includes("market is not accepting orders");
};

/**
 * True when a submission failed without telling us whether the order was accepted.
 *
 * The CLOB produces two different timeouts and they mean opposite things:
 *
 *  - `RequestRejectedError: order timed out` is the exchange *answering*. It considered the order
 *    and refused it, so nothing is resting and there is nothing to clean up.
 *  - `TransportError: Request timed out: POST /order` is the HTTP request giving up. The exchange
 *    may have accepted the order anyway, in which case it is live, holding collateral, and this
 *    process has no id for it - the exact shape of the failure that once escrowed a whole account.
 *
 * Only the second is ambiguous, and only it warrants reconciliation. Treating the first as
 * ambiguous would send the strategy hunting for orders that were never placed.
 */
export const isAmbiguousSubmitError = (error: unknown): boolean => {
  const candidate = error as any;
  const name = String(candidate?.name ?? "");
  if (name === "RequestRejectedError")
    return false;
  const message = String(candidate?.message ?? error).toLowerCase();
  return name === "TransportError" ||
    message.includes("request timed out") ||
    message.includes("socket hang up") ||
    message.includes("econnreset") ||
    message.includes("etimedout");
};

export const isOrderNotFoundError = (error: unknown): boolean => {
  const candidate = error as any;
  const message = String(candidate?.message ?? error).toLowerCase();
  return message.includes("expected object, received null") ||
    message.includes("order not found");
};

export class CompleteSetMakerTrade extends BaseTradeStrategy<CompleteSetMakerOptions> {
  private feeds = new Map<Asset, AssetFeedState>();
  private states = new Map<string, MarketState>();
  private closeReferenceFeeds: Array<() => Promise<void>> = [];
  private wakeQuoteLoop: (() => void) | null = null;
  private ordersSubmitted = 0;
  private ordersCanceled = 0;
  private ordersVanished = 0;
  /** Cancels the exchange accepted and then reported unknown - the normal ending of a quote. */
  private ordersCancelConfirmed = 0;
  private ordersUnacknowledged = 0;
  private ordersOrphaned = 0;
  private ordersAdopted = 0;
  private submitTimeouts = 0;
  private inventoryCorrections = 0;
  private lastOrphanSweepMs = 0;
  private lastRiskCheckMs = 0;
  private lastTradingCheckMs = 0;
  /**
   * Exchange-imposed pause. Unlike `haltReason` it is reversible and lifts on its own, and it
   * preserves the equity baseline and inventory so the run continues rather than restarting.
   */
  private closedOnlyPaused = false;
  /**
   * Epoch ms until which quoting is suspended after the exchange rejected an order with "trading
   * is disabled". Zero when no such pause is active.
   */
  private pausedUntilMs = 0;
  /**
   * Outcome-token pairs this run has ever traded, by slug, with the last mid seen on each. Outlives
   * the market state so inventory awaiting settlement still counts toward equity.
   */
  private heldTokens = new Map<
    string,
    { tokens: [string, string]; mid: [number, number]; settlesAt: number }
  >();
  /** Equity at the moment trading began; the datum every drawdown is measured against. */
  private startingEquity: number | null = null;
  private lowestEquity: number | null = null;
  private lastLoggedEquity = 0;
  private haltReason: string | null = null;
  private postOnlyRetries = 0;
  private postOnlyRejections = 0;
  private baselineFailures = 0;
  private marketsSkippedNoBaseline = 0;
  private makerFilledShares = 0;
  private pairCompletionTakes = 0;
  private valueTakes = 0;
  private takerSpend = 0;
  private pairsCompleted = 0;
  private lockedPairEdge = 0;
  private staleFeedGuards = 0;
  private divergenceGuards = 0;
  private lastQuote: Record<string, unknown> = {};

  constructor(client: PolyMarketClient, options: CompleteSetMakerOptions) {
    super(client, options);
  }

  getStrategyType(): "complete-set-maker" {
    return "complete-set-maker";
  }

  getStatus(): Record<string, unknown> {
    const nowMs = Date.now();
    const states = [...this.states.values()].map(state => {
      const pair = calculatePairState(state.shares, state.cost);
      return {
        slug: state.slug,
        baselinePrice: state.baselinePrice,
        shares: state.shares,
        cost: state.cost,
        pairedShares: Number(pair.pairedShares.toFixed(2)),
        unpairedShares: Number(pair.unpairedShares.toFixed(2)),
        combinedCost: Number(pair.combinedCost.toFixed(4)),
        lockedEdge: Number(pair.lockedEdge.toFixed(2)),
        takerSpend: Number(state.takerSpend.toFixed(2)),
        activeOrders: state.orders.size,
      };
    });
    return {
      ordersSubmitted: this.ordersSubmitted,
      ordersCanceled: this.ordersCanceled,
      ordersVanished: this.ordersVanished,
      ordersCancelConfirmed: this.ordersCancelConfirmed,
      // Both should stay at zero. A non-zero count means orders were live on the exchange that this
      // process had lost track of, which is the failure mode that escrowed a whole account balance.
      ordersUnacknowledged: this.ordersUnacknowledged,
      ordersOrphaned: this.ordersOrphaned,
      ordersAdopted: this.ordersAdopted,
      submitTimeouts: this.submitTimeouts,
      inventoryCorrections: this.inventoryCorrections,
      startingEquity: this.startingEquity == null ? null : Number(this.startingEquity.toFixed(2)),
      lowestEquity: this.lowestEquity == null ? null : Number(this.lowestEquity.toFixed(2)),
      maxDrawdown: this.startingEquity == null || this.lowestEquity == null
        ? null
        : Number((this.startingEquity - this.lowestEquity).toFixed(2)),
      maxLossUsdc: this.options.maxLossUsdc,
      haltReason: this.haltReason,
      tradingPaused: this.isTradingPaused(),
      pausedUntilMs: this.pausedUntilMs || null,
      postOnlyRetries: this.postOnlyRetries,
      postOnlyRejections: this.postOnlyRejections,
      baselineFailures: this.baselineFailures,
      marketsSkippedNoBaseline: this.marketsSkippedNoBaseline,
      makerFilledShares: Number(this.makerFilledShares.toFixed(2)),
      pairCompletionTakes: this.pairCompletionTakes,
      valueTakes: this.valueTakes,
      takerSpend: Number(this.takerSpend.toFixed(2)),
      pairsCompleted: Number(this.pairsCompleted.toFixed(2)),
      lockedPairEdge: Number(this.lockedPairEdge.toFixed(2)),
      staleFeedGuards: this.staleFeedGuards,
      divergenceGuards: this.divergenceGuards,
      openExposure: Number(this.getOpenExposure().toFixed(2)),
      feeds: Object.fromEntries([...this.feeds].map(([asset, feed]) => [asset, {
        chainlinkAgeMs: feed.chainlink.length > 0 ? nowMs - feed.chainlink[feed.chainlink.length - 1].timestampMs : null,
        binanceAgeMs: feed.binance.length > 0 ? nowMs - feed.binance[feed.binance.length - 1].timestampMs : null,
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

    const failures: string[] = [];
    for (const state of [...this.states.values()]) {
      for (const order of [...state.orders.values()]) {
        if (!await this.cancelTrackedOrder(state, order, reason))
          failures.push(order.orderId);
      }
      await this.closeBookFeed(state);
    }
    if (failures.length > 0)
      throw new Error(`Unable to confirm cancellation of ${failures.length} complete-set-maker order(s).`);
    this.states.clear();
    this.feeds.clear();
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
    const previous = history[history.length - 1];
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

    // A meaningful move on the fast feed invalidates every resting quote, so requote immediately
    // instead of waiting out the remainder of the poll interval.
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
        // Before anything else. A loss limit that runs after the quoting it is meant to stop has
        // already let another cycle of orders out.
        if (await this.enforceLossLimit())
          return;
        await this.checkTradingEnabled();
        await this.refreshStates(version);
        await this.sweepOrphanedOrders(version);
      } catch (error) {
        logger.error("[CompleteSetMaker] quote cycle failed", error);
      }
      const remainingDelay = Math.max(10, this.options.quoteRefreshMs - (Date.now() - cycleStarted));
      await this.waitForQuoteCycle(remainingDelay);
    }
  }

  /** True while quoting is suspended for either reason: an account restriction or a rejection. */
  private isTradingPaused(): boolean {
    return this.closedOnlyPaused || Date.now() < this.pausedUntilMs;
  }

  /**
   * Suspends quoting after the exchange refused an order outright.
   *
   * Polling `fetchClosedOnlyMode` is not enough on its own, and a live run showed why: the CLOB
   * rejected 52 orders with "trading is disabled" inside seven seconds, entirely within a single
   * ten-second poll, while `fetchClosedOnlyMode` reported false throughout. That flag describes an
   * account restriction; this is a different condition and the rejection is the only notice of it.
   *
   * The rejection therefore drives the pause directly. There is no signal that says when it lifts,
   * so the pause simply expires and the strategy tries again - if trading is still disabled the
   * next rejection re-arms it, which is a self-correcting backoff rather than a guess.
   */
  private async pauseForRejection(reason: string): Promise<void> {
    const alreadyPaused = Date.now() < this.pausedUntilMs;
    this.pausedUntilMs = Date.now() + this.options.tradingDisabledBackoffMs;
    if (alreadyPaused)
      return;

    logger.warn(
      `[CompleteSetMaker] PAUSED - ${reason}; cancelling the resting book and retrying in ` +
      `${(this.options.tradingDisabledBackoffMs / 1000).toFixed(0)}s`,
    );
    sendTelegramMessage(
      `[MPS PAUSE] strategy=${this.getStrategyType()}%0A` +
      `address=${this.client.getWalletAddress()}%0A` +
      `${reason} - quoting paused, position held%0A` +
      `retrying in ${(this.options.tradingDisabledBackoffMs / 1000).toFixed(0)}s`,
    );
    for (const state of [...this.states.values()])
      await this.cancelStateOrders(state, reason).catch(error =>
        logger.warn(`[CompleteSetMaker] pause cancellation failed slug=${state.slug}`, error));
  }

  /**
   * Pauses quoting while the exchange will not accept opening orders, and resumes when it will.
   *
   * This is deliberately not a halt. A loss limit means the strategy was wrong and a human should
   * look at it; a closed-only window means Polymarket is busy and will be back. Pausing cancels the
   * resting book - orders left out during a restriction collect rejections, and a leg that fills
   * while the other cannot be quoted leaves a pair that can no longer be completed - but keeps the
   * run, its equity baseline and its inventory intact so it picks up where it left off.
   *
   * A failed check leaves the current state alone rather than guessing. Assuming "open" would quote
   * into a restriction; assuming "closed" would stop a healthy run on one bad request.
   */
  private async checkTradingEnabled(): Promise<void> {
    if (this.options.dryRun || this.haltReason)
      return;
    const nowMs = Date.now();
    if (nowMs - this.lastTradingCheckMs < this.options.riskCheckMs)
      return;
    this.lastTradingCheckMs = nowMs;

    // A rejection-driven pause has no "all clear" signal, so it simply expires and the strategy
    // tries again. Announce the expiry, because from the outside a silent resume is indistinguishable
    // from a stall.
    if (this.pausedUntilMs > 0 && nowMs >= this.pausedUntilMs) {
      this.pausedUntilMs = 0;
      logger.info("[CompleteSetMaker] RESUMED - retrying after a trading-disabled pause");
      sendTelegramMessage(
        `[MPS RESUME] strategy=${this.getStrategyType()}%0A` +
        `address=${this.client.getWalletAddress()}%0A` +
        `trading-disabled pause expired - retrying`,
      );
    }

    let closedOnly: boolean;
    try {
      closedOnly = await this.client.isClosedOnlyMode();
    } catch (error) {
      logger.warn("[CompleteSetMaker] closed-only check failed; leaving trading state unchanged", error);
      return;
    }

    if (closedOnly === this.closedOnlyPaused)
      return;

    this.closedOnlyPaused = closedOnly;
    if (closedOnly) {
      logger.warn(
        "[CompleteSetMaker] PAUSED - Polymarket is in closed-only mode; cancelling the resting " +
        "book and holding position until trading reopens",
      );
      sendTelegramMessage(
        `[MPS PAUSE] strategy=${this.getStrategyType()}%0A` +
        `address=${this.client.getWalletAddress()}%0A` +
        `Polymarket closed-only mode - quoting paused, position held`,
      );
      for (const state of [...this.states.values()])
        await this.cancelStateOrders(state, "closed-only mode").catch(error =>
          logger.warn(`[CompleteSetMaker] pause cancellation failed slug=${state.slug}`, error));
      return;
    }

    logger.info("[CompleteSetMaker] RESUMED - Polymarket is accepting orders again");
    sendTelegramMessage(
      `[MPS RESUME] strategy=${this.getStrategyType()}%0A` +
      `address=${this.client.getWalletAddress()}%0A` +
      `trading reopened - quoting resumed`,
    );
  }

  /**
   * The loss limit. Returns true once the run has been halted, which ends the quote loop.
   *
   * Reads equity from the chain rather than from anything this class maintains. Every other guard
   * in the strategy - the budget caps, the imbalance caps, the completion reserve - is computed
   * from `state.shares` and `state.orders`, so a single bookkeeping fault disables all of them at
   * once. That is not a hypothetical: it happened, the internal tally read `[0.0, 0.0]` while $598
   * drained out of the wallet, and every cap sat idle because by its own arithmetic nothing had
   * been bought. This check would have fired within ten seconds.
   */
  private async enforceLossLimit(): Promise<boolean> {
    if (this.haltReason)
      return true;
    if (this.options.dryRun)
      return false;
    const nowMs = Date.now();
    if (this.startingEquity != null && nowMs - this.lastRiskCheckMs < this.options.riskCheckMs)
      return false;
    this.lastRiskCheckMs = nowMs;

    // Runs even with the limit disabled: the same pass reconciles inventory against the chain, and
    // that correction is what keeps the imbalance cap honest. Turning off the loss limit must not
    // quietly turn off the position accounting too.
    const equity = await this.measureEquity();
    if (equity == null || this.options.maxLossUsdc <= 0)
      return false;

    if (this.startingEquity == null) {
      this.startingEquity = equity;
      this.lowestEquity = equity;
      logger.info(
        `[CompleteSetMaker] risk baseline equity=${equity.toFixed(2)} ` +
        `maxLossUsdc=${this.options.maxLossUsdc}`,
      );
      return false;
    }
    this.lowestEquity = Math.min(this.lowestEquity ?? equity, equity);

    const drawdown = this.startingEquity - equity;
    // Equity moves in steps, not smoothly: a settling market revalues its whole residual at once,
    // so the limit can only fire after a jump it had no way to see coming. A run that halted at a
    // 39.22 drawdown against a 30 limit gave no trace of how it got there. Log every material move
    // so the trajectory is reconstructable, and always log the step that trips the limit.
    if (Math.abs(equity - this.lastLoggedEquity) >= this.options.equityLogStep ||
        drawdown >= this.options.maxLossUsdc) {
      this.lastLoggedEquity = equity;
      logger.info(
        `[CompleteSetMaker] equity=${equity.toFixed(2)} drawdown=${drawdown.toFixed(2)} ` +
        `limit=${this.options.maxLossUsdc} lowest=${(this.lowestEquity ?? equity).toFixed(2)}`,
      );
    }
    if (drawdown < this.options.maxLossUsdc)
      return false;

    await this.haltTrading(
      `loss limit reached: equity ${equity.toFixed(2)} is ${drawdown.toFixed(2)} below the ` +
      `${this.startingEquity.toFixed(2)} at start, limit ${this.options.maxLossUsdc}`,
    );
    return true;
  }

  /**
   * Equity from authoritative sources only: the wallet's spendable collateral and its on-chain
   * outcome-share balances, marked with book mids. Returns null when either read fails, so a
   * transient RPC error pauses the check rather than faking a loss and halting a healthy run.
   *
   * Valuation must outlive the market state. A window closes at `entryEndSeconds` and its state is
   * dropped, but the shares stay in the wallet until settlement and the claim loop redeem them
   * minutes later. Counting only live states would make that inventory vanish from equity the
   * instant the window ended and reappear when the cash landed - a phantom drawdown the size of a
   * whole market's position, which would halt a perfectly healthy run. So token pairs and their
   * last-seen mids are remembered until the chain says the balances are actually zero.
   */
  private async measureEquity(): Promise<number | null> {
    for (const state of this.states.values()) {
      if (!state.market)
        continue;
      const [first, second] = state.market.clobTokenIds.map(String);
      const mid = (tokenId: string): number => {
        const cached = state.books.get(tokenId);
        if (!cached)
          return 0;
        const { bestBid, bestAsk } = getBestPrices(cached.book);
        return bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : 0;
      };
      // The last mid before a book closes is the best mark there will ever be for a settled
      // residual: by expiry the book has already converged on the outcome, so it reads near 0 or
      // near 1 rather than the flat zero an absent book would give.
      const held = this.heldTokens.get(state.slug) ?? {
        tokens: [first, second] as [string, string],
        mid: [0, 0] as [number, number],
        settlesAt: state.start + 300,
      };
      held.mid = [mid(first) || held.mid[0], mid(second) || held.mid[1]];
      this.heldTokens.set(state.slug, held);
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const entries = [...this.heldTokens.entries()];
    const tokenIds = entries.flatMap(([, held]) => held.tokens);
    try {
      const [balances, shares] = await Promise.all([
        this.client.getCollateralBalances(),
        this.client.getShareBalances(tokenIds),
      ]);
      const positions = entries.map(([slug, held]) => {
        const owned: [number, number] = [
          shares.get(normalizeTokenId(held.tokens[0])) ?? 0,
          shares.get(normalizeTokenId(held.tokens[1])) ?? 0,
        ];
        // Redeemed and gone: stop carrying it, the cash is back in the collateral balance.
        if (owned[0] <= 0 && owned[1] <= 0 && !this.states.has(slug))
          this.heldTokens.delete(slug);
        // Once a market has settled its residual is worth $1 or $0, never the mid it last traded
        // at, and a winner is redeemed by the claim loop within minutes - so anything still sitting
        // here is overwhelmingly a loser. Marking it at the last mid is how a run drew down $55
        // against a $30 limit without tripping it: every worthless share kept reporting ~$0.45 of
        // equity that would never arrive. Paired shares are unaffected; a complete set redeems for
        // $1.00 whichever way it resolved.
        const settled = nowSeconds >= held.settlesAt;
        return { shares: owned, mid: settled ? [0, 0] as [number, number] : held.mid };
      });
      this.reconcileInventory(shares);
      return calculateEquity({ collateral: balances.collateral, positions });
    } catch (error) {
      logger.warn("[CompleteSetMaker] equity check failed; loss limit not evaluated", error);
      return null;
    }
  }

  /**
   * Corrects `state.shares` against what the chain says the wallet actually holds.
   *
   * The imbalance cap is the control that decides how much directional risk a market may carry, and
   * it reads `state.shares`. Orders that vanish are untracked without assuming a fill, so any fill
   * that landed just before the order disappeared is invisible - and inventory the strategy does
   * not know about is inventory the cap does not restrain. Over a two-hour run that let single
   * markets reach 34 unpaired shares against a cap of 12, and the residual is where the losses are.
   *
   * Corrections run in BOTH directions, because the chain is the ground truth and being wrong
   * either way is harmful. An earlier version corrected only upward, on the reasoning that
   * believing you hold too much is merely conservative. That was wrong: a live run had the local
   * tally at [25, 25] in a market where the chain held [5, 5], the phantom inventory filled every
   * cap, and the strategy stopped quoting entirely at 123 seconds with four minutes of window left.
   * It also poisons the completion reference and the reported pair cost.
   *
   * A downward correction has to survive two consecutive checks before it is applied. A fill needs
   * a block or two to settle, so a single reading of fewer shares on-chain may just be a trade in
   * flight; a discrepancy still there ten seconds later is real.
   */
  private reconcileInventory(shares: Map<string, number>): void {
    for (const state of this.states.values()) {
      if (!state.market)
        continue;
      for (let outcomeIndex = 0; outcomeIndex < 2; outcomeIndex++) {
        const tokenId = normalizeTokenId(String(state.market.clobTokenIds[outcomeIndex]));
        const onChain = shares.get(tokenId);
        if (onChain == null)
          continue;
        const missing = onChain - state.shares[outcomeIndex];

        // The chain says we hold less than the tally does. Confirm it once before acting, so a
        // trade still settling is not mistaken for phantom inventory, then trust the chain.
        if (missing < -SIZE_STEP) {
          if (!state.excessConfirmed[outcomeIndex]) {
            state.excessConfirmed[outcomeIndex] = true;
            continue;
          }
          const excess = -missing;
          const avg = state.shares[outcomeIndex] > 0
            ? state.cost[outcomeIndex] / state.shares[outcomeIndex]
            : 0;
          state.shares[outcomeIndex] = onChain;
          state.cost[outcomeIndex] = Math.max(0, state.cost[outcomeIndex] - excess * avg);
          state.excessConfirmed[outcomeIndex] = false;
          this.inventoryCorrections++;
          logger.error(
            `[CompleteSetMaker] phantom inventory removed slug=${state.slug} ` +
            `outcome=${outcomeIndex} local=${(onChain + excess).toFixed(2)} chain=${onChain.toFixed(2)} ` +
            `removed=${excess.toFixed(2)} at=${avg.toFixed(4)}; fills were booked that never ` +
            `happened - the caps have been binding against inventory that does not exist`,
          );
          continue;
        }
        state.excessConfirmed[outcomeIndex] = false;

        if (missing <= SIZE_STEP)
          continue;

        // Price the discovered shares at what the vanished orders on this leg were bid at; those
        // are the only orders that could have produced an unrecorded fill. With nothing to go on,
        // fall back to the live mid rather than leaving the cost at zero, which would make the
        // position look free and the completion reference nonsense.
        const unconfirmed = state.unconfirmedShares[outcomeIndex];
        const assumedPrice = unconfirmed > 0
          ? state.unconfirmedCost[outcomeIndex] / unconfirmed
          : this.getMid(state, outcomeIndex);
        state.shares[outcomeIndex] += missing;
        state.cost[outcomeIndex] += missing * assumedPrice;
        state.unconfirmedShares[outcomeIndex] = Math.max(0, unconfirmed - missing);
        state.unconfirmedCost[outcomeIndex] = Math.max(
          0,
          state.unconfirmedCost[outcomeIndex] - missing * assumedPrice,
        );
        this.inventoryCorrections++;
        logger.warn(
          `[CompleteSetMaker] inventory corrected slug=${state.slug} outcome=${outcomeIndex} ` +
          `local=${(state.shares[outcomeIndex] - missing).toFixed(2)} chain=${onChain.toFixed(2)} ` +
          `added=${missing.toFixed(2)} at=${assumedPrice.toFixed(4)}; a fill was not recorded and ` +
          `the imbalance cap has been running against an understated position`,
        );
      }
    }
  }

  /**
   * `maxUnpairedUsdc` restated as a share count for one leg, using that leg's current price.
   *
   * A residual costs what was paid for it, so the risk budget belongs in dollars. Holding the cap
   * in shares silently varies the real exposure by an order of magnitude across the price range,
   * and it varies it the wrong way round - loosest on the expensive shares that cost the most to be
   * wrong about. Dividing by the price fixes the dollars and lets the share count float.
   */
  private getUnpairedShareCap(state: MarketState, outcomeIndex: number): number {
    if (this.options.maxUnpairedUsdc <= 0)
      return Number.POSITIVE_INFINITY;
    const price = this.getMid(state, outcomeIndex);
    if (!(price > 0))
      return this.options.maxUnpairedShares;
    return this.options.maxUnpairedUsdc / price;
  }

  private getMid(state: MarketState, outcomeIndex: number): number {
    const tokenId = String(state.market?.clobTokenIds[outcomeIndex] ?? "");
    const cached = state.books.get(tokenId);
    if (!cached)
      return 0.5;
    const { bestBid, bestAsk } = getBestPrices(cached.book);
    return bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : 0.5;
  }

  /**
   * Ends the run for good. Cancels first and stops second, so nothing new can be placed while the
   * shutdown is in flight. Restarting requires a human, which is the point: an automated restart
   * after a loss limit is just a slower way of ignoring it.
   */
  private async haltTrading(reason: string): Promise<void> {
    if (this.haltReason)
      return;
    this.haltReason = reason;
    logger.error(
      `[CompleteSetMaker] HALTED - ${reason}. Cancelling all orders and stopping. ` +
      `The strategy will not restart on its own.`,
    );
    for (const state of [...this.states.values()])
      await this.cancelStateOrders(state, "loss limit reached").catch(error =>
        logger.warn(`[CompleteSetMaker] halt cancellation failed slug=${state.slug}`, error));
    void this.stop(reason).catch(error =>
      logger.error("[CompleteSetMaker] halt stop failed", error));
  }

  /**
   * Cancels live orders on this strategy's own tokens that it is not tracking.
   *
   * Local bookkeeping can lose an order in more than one way - a null `getOrder`, a placement whose
   * response carried no id, a crash between submitting and recording - and every one of them leaves
   * real collateral escrowed against an order nothing will ever cancel. The exchange's own open
   * order list is the only authority on what is actually resting, so it is what gets reconciled
   * against.
   *
   * Scoped deliberately to tokens belonging to markets this strategy currently holds state for, so
   * it can never cancel another strategy's orders or something placed by hand.
   */
  private async sweepOrphanedOrders(version: number): Promise<void> {
    if (this.options.dryRun || !this.running || version !== this.runVersion)
      return;
    const nowMs = Date.now();
    if (nowMs - this.lastOrphanSweepMs < this.options.orphanSweepMs)
      return;
    this.lastOrphanSweepMs = nowMs;

    const owned = new Map<string, MarketState>();
    for (const state of this.states.values())
      for (const tokenId of state.market?.clobTokenIds ?? [])
        owned.set(String(tokenId), state);
    if (owned.size === 0)
      return;

    let open: any[];
    try {
      open = await this.client.listOpenOrders();
    } catch (error) {
      logger.warn("[CompleteSetMaker] open-order reconciliation failed", error);
      return;
    }

    const tracked = new Set<string>();
    for (const state of this.states.values())
      for (const order of state.orders.values())
        tracked.add(order.orderId);

    for (const live of open) {
      const orderId = String(live?.id ?? live?.orderId ?? live?.order_id ?? "");
      const tokenId = String(live?.assetId ?? live?.asset_id ?? live?.tokenId ?? live?.token_id ?? "");
      const state = owned.get(tokenId);
      if (!orderId || !state || tracked.has(orderId))
        continue;
      this.ordersOrphaned++;

      // Adopt in preference to cancelling. A submission that timed out leaves behind exactly the
      // order the strategy meant to place, and taking ownership of it puts it back under normal
      // lifecycle management: its notional counts against the budget again, its fills are recorded
      // by the refresh, and - because it occupies a ladder slot - the next cycle stops placing a
      // duplicate beside it. Cancelling blind achieved none of those; it only stopped the leak.
      const adopted = this.adoptOrphanedOrder(state, orderId, tokenId, live);
      if (adopted) {
        this.ordersAdopted++;
        logger.warn(
          `[CompleteSetMaker] orphaned order adopted slug=${state.slug} order=${orderId} ` +
          `outcome=${adopted.outcomeIndex} price=${adopted.price} size=${adopted.size}; ` +
          `it is live on the exchange and is now tracked again`,
        );
        continue;
      }

      logger.error(
        `[CompleteSetMaker] orphaned order slug=${state.slug} order=${orderId} token=${tokenId}; ` +
        `live on the exchange, not tracked, and not adoptable - cancelling to release its collateral`,
      );
      await this.client.cancelOrder(orderId).catch(error =>
        logger.warn(`[CompleteSetMaker] orphan cancel failed order=${orderId}`, error));
    }
  }

  /**
   * Takes ownership of a live order the strategy had lost, if there is a free ladder slot for its
   * leg. Returns the tracked order, or null when it cannot be adopted and must be cancelled.
   *
   * A full ladder means the orphan is surplus to what the strategy wants resting, so there is
   * nowhere to put it and cancelling is correct. Unparseable price or size is also refused: an
   * order tracked with wrong numbers corrupts the budget and the imbalance cap, which is worse than
   * not tracking it at all.
   */
  private adoptOrphanedOrder(
    state: MarketState,
    orderId: string,
    tokenId: string,
    live: any,
  ): TrackedOrder | null {
    const outcomeIndex = (state.market?.clobTokenIds ?? [])
      .findIndex(candidate => String(candidate) === tokenId);
    if (outcomeIndex < 0)
      return null;

    const price = Number(live?.price);
    const original = Number(live?.originalSize ?? live?.original_size ?? live?.size);
    const matched = Number(live?.sizeMatched ?? live?.size_matched ?? 0);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(original) || original <= 0)
      return null;

    let key: string | null = null;
    for (let layer = 0; layer < this.options.quoteLayers; layer++) {
      if (!state.orders.has(`${outcomeIndex}:${layer}`)) {
        key = `${outcomeIndex}:${layer}`;
        break;
      }
    }
    if (key == null)
      return null;

    const order: TrackedOrder = {
      key,
      orderId,
      outcomeIndex,
      price,
      size: original,
      // Whatever it had already filled is inventory the strategy never recorded. Starting `matched`
      // at zero makes the next refresh report the full filled size as new, and `recordMatched`
      // books it - the same correction the on-chain reconciliation would eventually apply.
      matched: 0,
      submittedAt: Math.floor(Date.now() / 1000),
      missingSince: 0,
    };
    state.orders.set(key, order);
    if (Number.isFinite(matched) && matched > 0)
      this.recordMatched(state, order, matched);
    return order;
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
      if (this.states.has(slug))
        continue;
      const state: MarketState = {
        slug,
        ...definition,
        market: null,
        baselinePrice: null,
        baselineFailed: false,
        shares: [0, 0],
        cost: [0, 0],
        takerSpend: 0,
        lastTakerAt: 0,
        lastPlanLogMs: 0,
        lastPlanSignature: "",
        ordersPlaced: 0,
        orderCapLogged: false,
        staleSince: 0,
        unconfirmedShares: [0, 0],
        unconfirmedCost: [0, 0],
        excessConfirmed: [false, false],
        pairsCompleted: 0,
        orders: new Map(),
        books: new Map(),
        closeBookFeed: null,
      };
      this.states.set(slug, state);
      void this.prepareMarket(state, version);
    }

    for (const [slug, state] of [...this.states]) {
      if (desired.has(slug) && now <= state.start + this.options.entryEndSeconds)
        continue;
      await this.cancelStateOrders(state, `market quote window ended slug=${slug}`);
      if (state.orders.size > 0) {
        logger.error(`[CompleteSetMaker] retaining state with unresolved live orders slug=${slug}`);
        continue;
      }
      this.recordMarketResult(state);
      await this.closeBookFeed(state);
      this.states.delete(slug);
    }

    for (const state of this.states.values()) {
      if (!this.running || version !== this.runVersion)
        return;
      await this.evaluateState(state, now, version);
    }
  }

  private async prepareMarket(state: MarketState, version: number): Promise<void> {
    try {
      const market = await this.client.getMarketBySlug(state.slug);
      if (!this.running || version !== this.runVersion || this.states.get(state.slug) !== state)
        return;
      state.market = market;
      const closeBookFeed = await this.client.subscribeOrderBooks(
        market.clobTokenIds,
        (tokenId, book, receivedAtMs) => {
          state.books.set(tokenId, { book, receivedAtMs });
        },
      );
      // The window can close while the subscription handshake is in flight; without this the
      // stream would outlive its market state and never be closed.
      if (!this.running || version !== this.runVersion || this.states.get(state.slug) !== state) {
        await closeBookFeed().catch(error =>
          logger.warn(`[CompleteSetMaker] orphaned order-book stream close failed slug=${state.slug}`, error));
        return;
      }
      state.closeBookFeed = closeBookFeed;
    } catch (error) {
      logger.warn(`[CompleteSetMaker] market preparation failed slug=${state.slug}; using REST books`, error);
    }
  }

  private async evaluateState(state: MarketState, now: number, version: number): Promise<void> {
    if (this.haltReason || this.isTradingPaused())
      return;
    // A market can stop trading on its own, independently of the account-wide restriction.
    const blocked = state.market ? getMarketTradingBlock(state.market) : null;
    if (blocked) {
      await this.cancelStateOrders(state, `${blocked} slug=${state.slug}`);
      return;
    }
    const elapsed = now - state.start;
    if (elapsed < -this.options.preOpenSeconds || elapsed > this.options.entryEndSeconds)
      return;
    // The opening TWAP window has passed; no later data can reconstruct it, so stop re-evaluating
    // this market instead of retrying every cycle for the rest of the window.
    if (state.baselineFailed)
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
      // A momentary gap in the reference feed is not a reason to tear the book down. Quotes already
      // resting were priced off a fair value seconds old, and `orderTtlSeconds` tolerates far more
      // staleness than that by design; cancelling them and replacing them a tick later is pure
      // churn. Over one run this fired 179 times - 121 of them a single isolated second - and each
      // one cancelled the whole ladder.
      //
      // New quoting still stops immediately, because pricing a *new* order off a stale fair is a
      // different and worse thing than letting an existing one rest. Only a gap that persists past
      // the grace window is treated as a real outage worth flattening for.
      if (state.staleSince === 0)
        state.staleSince = nowMs;
      if (nowMs - state.staleSince < this.options.staleFeedGraceMs)
        return;
      await this.cancelStateOrders(state, `reference feed unavailable or stale slug=${state.slug}`);
      return;
    }
    state.staleSince = 0;
    const feed = this.getOrCreateFeed(state.asset);
    if (this.isPersistentDivergence(feed, nowMs)) {
      this.divergenceGuards++;
      await this.cancelStateOrders(state, `persistent Binance/Chainlink divergence slug=${state.slug}`);
      return;
    }

    // Never open a position in a market whose baseline can never be reconstructed. Without a
    // baseline there is no fair value, so the window produces no quotes and no pair completion -
    // anything already filled sits naked until settlement.
    if (elapsed < 0 && !this.canCaptureBaseline(state, feed)) {
      await this.cancelStateOrders(state, `reference history too short for a baseline slug=${state.slug}`);
      return;
    }

    if (elapsed >= 0 && state.baselinePrice == null) {
      state.baselinePrice = this.options.referenceSource === "binance"
        ? this.getPointAtOrBefore(feed.binance, state.start * 1000)?.value ?? null
        : calculateTimeWeightedAverage(
            feed.chainlink,
            (state.start - this.options.twapWindowSeconds) * 1000,
            state.start * 1000,
          );
      if (state.baselinePrice == null) {
        if (!state.baselineFailed) {
          state.baselineFailed = true;
          await this.cancelStateOrders(state, `baseline unavailable slug=${state.slug}`);
          const summary =
            `[CompleteSetMaker] baseline unavailable slug=${state.slug}; skipping this market for ` +
            `the rest of its window`;
          if (state.shares[0] > 0 || state.shares[1] > 0) {
            // The pre-open gate should make this unreachable. If it appears, a position was opened
            // in a market that cannot be priced, and it cannot be paired before settlement.
            this.baselineFailures++;
            logger.error(
              `${summary}. held=[${state.shares[0].toFixed(2)},${state.shares[1].toFixed(2)}] ` +
              `cannot be paired and is exposed until settlement`,
            );
          } else {
            // Routine for a window already open when the process started: the opening TWAP needs
            // reference history from before startup. The gate held, so nothing is at risk.
            this.marketsSkippedNoBaseline++;
            logger.info(`${summary}. No position was taken.`);
          }
        }
        return;
      }
      logger.info(
        `[CompleteSetMaker] settlement baseline slug=${state.slug} ` +
        `price=${state.baselinePrice.toFixed(6)} source=${this.options.referenceSource}`,
      );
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

    // Once the settlement TWAP window starts closing, part of the terminal price is already fixed,
    // so the effective time-to-expiry shrinks faster than the wall clock.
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
    const fairByIndex: [number, number] = [0, 0];
    fairByIndex[indexes.upIndex] = rawUpFair;
    fairByIndex[indexes.downIndex] = 1 - rawUpFair;

    const books = await Promise.all(state.market.clobTokenIds.map(async tokenId =>
      getBestPrices(await this.getBook(state, tokenId))));
    const pair = calculatePairState(state.shares, state.cost);
    await this.reconcileQuotes(state, pair, fairByIndex, books, now, version);
    await this.maybeTake(state, fairByIndex, books, now, version);

    this.lastQuote = {
      slug: state.slug,
      elapsed,
      referenceSource: this.options.referenceSource,
      chainlinkSpot: reference.chainlinkSpot,
      binanceSpot: reference.binanceSpot,
      forecastSpot: reference.forecastSpot,
      projectedTerminalTwap,
      basisDivergenceBps: reference.basisDivergenceBps,
      baselinePrice: state.baselinePrice,
      fair: fairByIndex,
      books,
      shares: state.shares,
      combinedCost: Number(pair.combinedCost.toFixed(4)),
      pairedShares: Number(pair.pairedShares.toFixed(2)),
      unpairedShares: Number(pair.unpairedShares.toFixed(2)),
      dryRun: this.options.dryRun,
    };
  }

  private async reconcileQuotes(
    state: MarketState,
    pair: PairState,
    fairByIndex: [number, number],
    books: BookSnapshot[],
    now: number,
    version: number,
  ): Promise<void> {
    const market = state.market!;
    if (this.options.dryRun)
      this.simulateMakerFills(state, books);
    const marketBudget = this.options.maxMarketUsdcSize -
      state.cost[0] - state.cost[1] - this.getOpenOrderNotional(state);
    const exposureBudget = this.options.maxOpenUsdcExposure - this.getTotalCommitment();
    const availableBudget = Math.max(0, Math.min(marketBudget, exposureBudget));
    const pairBudget = 1 - this.options.targetPairEdge;
    const desired = new Map<string, { outcomeIndex: number; price: number; size: number }>();

    // Budget priority. While a residual is held, the leg that completes it is risk-*reducing* and
    // gets first call on what is left; splitting evenly starves exactly the quote that would turn
    // a directional position into a set redeeming at 1.00. With a balanced book neither leg has
    // priority, so split evenly instead and let both rest.
    const completionIndex = pair.unpairedIndex >= 0 ? 1 - pair.unpairedIndex : -1;
    const legOrder = completionIndex >= 0 ? [completionIndex, pair.unpairedIndex] : [0, 1];

    // Every unpaired share carries an obligation: closing it costs up to `pairBudget` less what was
    // already paid for it. Opening quotes must not spend that money. Without this the market budget
    // gets consumed building an imbalance that can then never be closed, and a market-making
    // position silently degrades into a directional bet.
    const completionReserve = this.getCompletionReserve(pair);
    const unpairedCap = calculateUnpairedCap({
      maxUnpairedShares: this.options.maxUnpairedShares,
      minUnpairedFraction: this.options.minUnpairedFraction,
      elapsedSeconds: now - state.start,
      entryEndSeconds: this.options.entryEndSeconds,
    });
    let budgetLeft = availableBudget;

    // Before the window opens there is no baseline, so `fairByIndex` is a hardcoded 0.50 placeholder
    // rather than a view - the same reason `maybeTake` refuses to trade pre-open. Resting bids
    // against it is worse than taking against it. Both legs get bid near 0.50 while the book's own
    // view may be 0.43/0.57, and the only leg that fills is the one the market is moving away from:
    // pure adverse selection with no fair value to defend it. Measured across a full session the
    // pre-open window produced 15% of the volume but 55% of the final unpaired residual, and in
    // three markets it exhausted the imbalance cap before the window had opened at all, leaving a
    // 100-share naked position that never traded again. Leaving `desired` empty also cancels
    // anything already resting from an earlier cycle.
    const preOpen = state.baselinePrice == null;

    for (const outcomeIndex of preOpen ? [] : legOrder) {
      const cap = outcomeIndex === completionIndex
        ? budgetLeft
        : completionIndex >= 0
          ? Math.max(0, budgetLeft - completionReserve)
          : availableBudget / 2;
      let remainingBudget = Math.min(cap, budgetLeft);
      const otherIndex = 1 - outcomeIndex;
      const imbalance = state.shares[outcomeIndex] - state.shares[otherIndex];
      // Room shrinks as this leg runs ahead of the other and grows while it lags, which keeps the
      // book biased toward completing pairs rather than accumulating a directional position. The
      // cap itself also shrinks as the window burns down, so a late imbalance stays small.
      //
      // The binding cap is denominated in dollars, not shares, because dollars are what a losing
      // residual costs. A share-only limit means something different at every price: eight unpaired
      // shares risk $7.20 at 0.90 and $0.80 at 0.10, so it tightens exactly where risk is cheap and
      // loosens where it is expensive. Dividing the dollar budget by this leg's price restates it
      // as share room, and the share cap stays on behind it as a backstop against a price so small
      // that the dollar budget would permit an absurd share count.
      // Resting orders count against the cap, because they are inventory the strategy has already
      // committed to buying. Measuring only filled shares let the imbalance overrun by the whole
      // resting ladder: with three layers of five shares on one leg and none on the other, every
      // level could fill before the next cycle recomputed anything. One market reached a 40-share
      // residual against a cap worth 11 - $17.60 of directional risk under a $5 limit - and that
      // single market was the entire loss for the run. Widening the ladder made it worse, since the
      // overrun scales with resting size.
      const outcomeRoom = Math.min(
        this.options.maxOutcomeShares - state.shares[outcomeIndex] - this.getOpenOrderShares(state, outcomeIndex),
        Math.min(unpairedCap, this.getUnpairedShareCap(state, outcomeIndex))
          - imbalance
          - this.getOpenOrderShares(state, outcomeIndex)
          + this.getOpenOrderShares(state, otherIndex),
      );
      if (outcomeRoom < market.orderMinSize)
        continue;

      // A residual on the other leg makes this quote a pair-completion; otherwise it opens a
      // position and is priced off this leg's own fair value.
      const completionReference = pair.unpairedIndex === otherIndex && pair.avgPrice[otherIndex] > 0
        ? pair.avgPrice[otherIndex]
        : null;

      const baseBid = calculateCompleteSetBid({
        fairProbability: fairByIndex[outcomeIndex],
        completionReference,
        pairBudget,
        entryEdge: this.options.entryEdge,
        completionEdge: this.options.completionEdge,
        bestBid: books[outcomeIndex].bestBid,
        bestAsk: books[outcomeIndex].bestAsk,
        tickSize: market.orderPriceMinTickSize,
        improvementTicks: this.options.quoteImprovementTicks,
      });
      if (baseBid == null)
        continue;

      let remainingOutcomeShares = outcomeRoom;
      for (let layer = 0; layer < this.options.quoteLayers; layer++) {
        const rawPrice = baseBid - layer * this.options.quoteLayerStepTicks * market.orderPriceMinTickSize;
        if (rawPrice < market.orderPriceMinTickSize)
          break;
        const price = normalizePriceToTick(rawPrice, market.orderPriceMinTickSize, OrderSide.SELL);
        const size = calculateQuoteSize({
          price,
          affordableShares: Math.min(remainingOutcomeShares, remainingBudget / price),
          quoteSizeShares: this.options.quoteSizeShares,
          minOrderUsdcSize: this.options.minOrderUsdcSize,
          minOrderShares: market.orderMinSize,
        });
        if (size == null)
          break;
        desired.set(`${outcomeIndex}:${layer}`, { outcomeIndex, price, size });
        remainingBudget -= size * price;
        budgetLeft -= size * price;
        remainingOutcomeShares -= size;
      }
    }

    // Snapshot the intended ladder before reconciliation prunes entries that are already resting,
    // so the log shows what the strategy wants quoted rather than only the incremental changes.
    this.logQuotePlan(state, pair, fairByIndex, books, desired);

    for (const [key, order] of [...state.orders]) {
      const target = desired.get(key);
      await this.refreshTrackedOrder(state, order);
      if (!state.orders.has(key))
        continue;
      const expired = now - order.submittedAt >= this.options.orderTtlSeconds;
      const tick = market.orderPriceMinTickSize;
      const drift = target ? target.price - order.price : 0;
      // Asymmetric on purpose. A quote resting ABOVE where the strategy now wants to bid is stale
      // on the expensive side and will be picked off, so it moves at once however small the gap.
      // Resting BELOW is only a missed opportunity, and cancelling to chase it forfeits queue
      // priority that took time to earn - 73% of legs were already behind the best bid and being
      // replaced every time fair value twitched, which cost 60 orders a market and tripped the
      // circuit breaker in 8 of 22 windows. Being patient in the safe direction is free.
      const changed = !target ||
        drift < -tick / 2 ||
        drift > (this.options.requoteToleranceTicks + 0.5) * tick;
      if (expired || changed) {
        await this.cancelTrackedOrder(state, order, expired ? "quote TTL" : "quote changed");
        if (state.orders.has(key))
          desired.delete(key);
      } else {
        desired.delete(key);
      }
    }

    if (!this.running || version !== this.runVersion)
      return;

    for (const [key, target] of desired) {
      if (this.options.dryRun) {
        state.orders.set(key, {
          key,
          orderId: `dry-run:${state.slug}:${key}`,
          outcomeIndex: target.outcomeIndex,
          price: target.price,
          size: target.size,
          matched: 0,
          submittedAt: now,
          missingSince: 0,
        });
        this.ordersSubmitted++;
        continue;
      }
      // A live runaway placed 165 orders into one market in 27 seconds and escrowed an entire
      // account balance. The notional caps could not stop it because the accounting they read had
      // itself been corrupted. This counter reads nothing but its own increments, so it holds even
      // when every other number is wrong.
      if (state.ordersPlaced >= this.options.maxOrdersPerMarket) {
        if (!state.orderCapLogged) {
          state.orderCapLogged = true;
          logger.error(
            `[CompleteSetMaker] order cap reached slug=${state.slug} ` +
            `placed=${state.ordersPlaced} cap=${this.options.maxOrdersPerMarket}; ` +
            `no further orders this window. This is a circuit breaker - if it fires in normal ` +
            `operation the strategy is churning orders and should be investigated`,
          );
        }
        continue;
      }
      await this.submitPassiveQuote(state, market, key, target, now);
    }
  }

  /**
   * Places one post-only bid. The book can move between the snapshot the price was derived from
   * and the order reaching the CLOB, which rejects the order rather than crossing. Rather than lose
   * the quote for the whole cycle, re-price once and retry.
   *
   * The repair reads the *ask*, not the bid: a buy crosses when it reaches or exceeds the best ask,
   * so the deepest safe price is one tick below it. Re-pricing against the bid would leave the
   * order crossed whenever the spread had collapsed, which is exactly the case that produced the
   * rejection.
   */
  private async submitPassiveQuote(
    state: MarketState,
    market: Market,
    key: string,
    target: { outcomeIndex: number; price: number; size: number },
    now: number,
  ): Promise<void> {
    // The last gate before money leaves. Everything upstream is also guarded, but this is the only
    // line that actually places an order, so it checks for itself.
    if (this.haltReason || this.isTradingPaused())
      return;
    const tokenId = market.clobTokenIds[target.outcomeIndex];
    let price = target.price;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response: any = await this.client.executeOrder({
          tokenId,
          price,
          side: OrderSide.BUY,
          size: target.size,
          tickSize: market.orderPriceMinTickSize,
          postOnly: true,
        });
        this.ordersSubmitted++;
        state.ordersPlaced++;
        if (response?.ok && response.orderId) {
          state.orders.set(key, {
            key,
            orderId: response.orderId,
            outcomeIndex: target.outcomeIndex,
            price,
            size: target.size,
            matched: 0,
            submittedAt: now,
            missingSince: 0,
          });
        } else {
          // The request did not throw, so the exchange may well hold a live order that this process
          // has no id for and can never cancel. Nothing here can recover it; the periodic orphan
          // sweep is what finds it. Log at error so it is never silent.
          logger.error(
            `[CompleteSetMaker] order placed without a usable id slug=${state.slug} ` +
            `outcome=${target.outcomeIndex} price=${price} size=${target.size} ` +
            `ok=${response?.ok} orderId=${response?.orderId}; it may be live and untracked`,
          );
        }
        return;
      } catch (error) {
        // The venue is off, not this order. Stop the whole book rather than reprice and retry.
        if (isTradingDisabledError(error)) {
          await this.pauseForRejection("exchange reported trading is disabled");
          return;
        }
        const crossed = isPostOnlyCrossError(error);
        if (crossed)
          this.postOnlyRejections++;

        // The request gave up before the exchange answered, so this order may be resting right now
        // with nobody tracking it. Count it against the per-market order budget - it may really
        // have been placed - and reconcile against the exchange on the next cycle instead of
        // waiting out the sweep interval, during which the ladder would happily place a duplicate.
        if (isAmbiguousSubmitError(error)) {
          this.submitTimeouts++;
          state.ordersPlaced++;
          this.lastOrphanSweepMs = 0;
          logger.warn(
            `[CompleteSetMaker] order submission timed out slug=${state.slug} ` +
            `outcome=${target.outcomeIndex} price=${price} size=${target.size}; the exchange may ` +
            `have accepted it - reconciling against open orders before quoting this slot again`,
          );
          return;
        }

        if (attempt === 2 || !crossed) {
          // A post-only rejection means the book moved to where this bid would take liquidity.
          // That is an expected outcome in a fast market, not a fault, so log it as one compact
          // line instead of dumping a stack trace that buries genuine failures.
          if (crossed) {
            logger.info(
              `[CompleteSetMaker] passive quote skipped slug=${state.slug} ` +
              `outcome=${target.outcomeIndex} price=${price} reason=post-only-would-cross ` +
              `attempt=${attempt}`,
            );
          } else {
            logger.info(
              `[CompleteSetMaker] passive quote skipped slug=${state.slug} ` +
              `outcome=${target.outcomeIndex} price=${price}`,
              error,
            );
          }
          return;
        }

        // Crossing is decided by the ask. Re-read the pushed CLOB snapshot, which the websocket
        // kept updating while this order was in flight. The shared price cache is a 500ms poll -
        // often staler than the snapshot this price was derived from, so using it to repair a
        // staleness problem just re-crosses.
        const freshAsk = getBestPrices(await this.getBook(state, tokenId)).bestAsk;
        if (!Number.isFinite(freshAsk) || freshAsk <= 0) {
          logger.info(
            `[CompleteSetMaker] passive quote skipped slug=${state.slug} ` +
            `outcome=${target.outcomeIndex} price=${price} reason=no-live-ask freshAsk=${freshAsk}`,
          );
          return;
        }
        const retryPrice = normalizePriceToTick(
          Math.min(price, freshAsk - market.orderPriceMinTickSize),
          market.orderPriceMinTickSize,
          OrderSide.SELL,
        );
        if (retryPrice >= price) {
          logger.info(
            `[CompleteSetMaker] passive quote skipped slug=${state.slug} ` +
            `outcome=${target.outcomeIndex} price=${price} reason=no-safer-retry-price ` +
            `freshAsk=${freshAsk}`,
          );
          return;
        }
        if (retryPrice < market.orderPriceMinTickSize ||
            target.size * retryPrice < this.options.minOrderUsdcSize) {
          logger.info(
            `[CompleteSetMaker] passive quote skipped slug=${state.slug} ` +
            `outcome=${target.outcomeIndex} retryPrice=${retryPrice} ` +
            `reason=retry-below-tick-or-notional`,
          );
          return;
        }
        this.postOnlyRetries++;
        logger.info(
          `[CompleteSetMaker] quote crossed stale book; retrying once slug=${state.slug} ` +
          `outcome=${target.outcomeIndex} price=${price}->${retryPrice} size=${target.size.toFixed(2)}`,
        );
        price = retryPrice;
      }
    }
  }

  /**
   * One line per market describing the ladder the strategy wants resting. This is the only
   * visibility a dry run has, because without fills the per-market close summary never fires.
   * `quotedPair` is the number that matters: the two top-of-ladder bids must sum below `budget`
   * for a filled pair to redeem at a profit.
   *
   * Emitted whenever the material state changes - inventory moved, or a leg started or stopped
   * quoting - and otherwise only as a `planLogSeconds` heartbeat. Logging every evaluation instead
   * produced ~5000 near-identical lines an hour that drowned the fills and closes.
   */
  private logQuotePlan(
    state: MarketState,
    pair: PairState,
    fairByIndex: [number, number],
    books: BookSnapshot[],
    desired: Map<string, { outcomeIndex: number; price: number; size: number }>,
  ): void {
    const nowMs = Date.now();
    const plan: Array<{ top: number; size: number; layers: number } | null> = [null, null];
    for (const target of desired.values()) {
      const existing = plan[target.outcomeIndex];
      if (!existing)
        plan[target.outcomeIndex] = { top: target.price, size: target.size, layers: 1 };
      else {
        existing.top = Math.max(existing.top, target.price);
        existing.size += target.size;
        existing.layers++;
      }
    }

    const describe = (index: number): string => {
      const entry = plan[index];
      return entry
        ? `${entry.top.toFixed(2)}x${entry.size.toFixed(1)}/${entry.layers}L`
        : "none";
    };
    const quotedPair = plan[0] && plan[1] ? plan[0].top + plan[1].top : null;

    // Prices and sizes drift every tick and are deliberately excluded: including them would make
    // every line "changed" and defeat the suppression. Inventory and quote on/off are what a reader
    // is actually scanning for.
    const signature =
      `${state.shares[0].toFixed(2)}/${state.shares[1].toFixed(2)}|` +
      `${plan[0] ? "q" : "-"}${plan[1] ? "q" : "-"}`;
    const heartbeatMs = this.options.planLogSeconds * 1000;
    const heartbeatDue = heartbeatMs > 0 && nowMs - state.lastPlanLogMs >= heartbeatMs;
    if (signature === state.lastPlanSignature && !heartbeatDue)
      return;
    state.lastPlanSignature = signature;
    state.lastPlanLogMs = nowMs;

    // Recomputed rather than threaded through: it is display-only, and keeping it out of the
    // signature above matters - a value that drifts every tick would make every line "changed".
    const elapsedSeconds = Math.floor(nowMs / 1000) - state.start;
    const unpairedCap = calculateUnpairedCap({
      maxUnpairedShares: this.options.maxUnpairedShares,
      minUnpairedFraction: this.options.minUnpairedFraction,
      elapsedSeconds,
      entryEndSeconds: this.options.entryEndSeconds,
    });

    logger.info(
      `[CompleteSetMaker] quote plan slug=${state.slug} elapsed=${elapsedSeconds}s ` +
      `fair=[${fairByIndex[0].toFixed(3)},${fairByIndex[1].toFixed(3)}] ` +
      `book=[${books[0].bestBid.toFixed(2)}/${books[0].bestAsk.toFixed(2)},` +
      `${books[1].bestBid.toFixed(2)}/${books[1].bestAsk.toFixed(2)}] ` +
      `plan=[${describe(0)},${describe(1)}] ` +
      `quotedPair=${quotedPair == null ? "n/a" : quotedPair.toFixed(3)} ` +
      `budget=${(1 - this.options.targetPairEdge).toFixed(3)} ` +
      `held=[${state.shares[0].toFixed(1)},${state.shares[1].toFixed(1)}] ` +
      `combinedCost=${pair.combinedCost.toFixed(3)} ` +
      `reserve=${this.getCompletionReserve(pair).toFixed(2)} ` +
      `unpairedCap=${unpairedCap.toFixed(1)} dryRun=${this.options.dryRun}`,
    );
  }

  private async maybeTake(
    state: MarketState,
    fairByIndex: [number, number],
    books: BookSnapshot[],
    now: number,
    version: number,
  ): Promise<void> {
    if (!this.options.enablePairCompletionTakes && !this.options.enableValueTakes)
      return;
    // Before the window opens `fairByIndex` is a hardcoded 0.50 placeholder, not a view. Taking
    // against it is noise trading that pays real fees, so wait for a captured baseline.
    if (state.baselinePrice == null)
      return;
    if (now * 1000 - state.lastTakerAt < this.options.takerCooldownMs)
      return;

    const market = state.market!;
    const remainingBudget = Math.min(
      this.options.maxMarketUsdcSize - state.cost[0] - state.cost[1] - this.getOpenOrderNotional(state),
      this.options.maxOpenUsdcExposure - this.getTotalCommitment(),
    );
    if (remainingBudget < 1)
      return;

    const pair = calculatePairState(state.shares, state.cost);
    // Crossing to complete is a last resort, not a reflex. Measured against holding, it always
    // loses the spread plus the fee, so its only justification is that there is no longer time for
    // the passive completion quote to do the same job for free. Early in a window there is plenty:
    // the price is far from settled and the residual can still pair itself, or simply recover.
    //
    // Without this gate the rescue fired at 2, 7, 12, 13, 17 seconds into a 300-second window and
    // bought 17 of 23 complete sets for more than the $1.00 they redeem for - a median all-in pair
    // cost of 1.014 and a worst case of 1.179, every one a locked loss. It also destroyed the pair
    // block it was meant to protect, taking the median combined cost from 0.939 to 0.986.
    const elapsed = now - state.start;
    const completionTakeAllowed = elapsed >= this.options.completionTakeAfterSeconds;
    if (this.options.enablePairCompletionTakes && completionTakeAllowed && pair.unpairedIndex >= 0) {
      const completionIndex = 1 - pair.unpairedIndex;
      const ask = books[completionIndex].bestAsk;
      const feeGuess = this.options.takerFeeRate * ask * (1 - ask);
      const completion = ask > 0
        ? calculatePairCompletionTake({
            unpairedShares: pair.unpairedShares,
            unpairedAveragePrice: pair.avgPrice[pair.unpairedIndex],
            completionAsk: ask,
            takerFeeRate: this.options.takerFeeRate,
            pairBudget: 1 - this.options.minTakerPairEdge,
            completionFair: fairByIndex[completionIndex],
            maxCompletionCostPerShare: this.options.maxCompletionCostPerShare,
            maxShares: Math.min(
              this.options.takerOrderUsdcSize / (ask + feeGuess),
              remainingBudget / (ask + feeGuess),
              this.options.maxOutcomeShares - state.shares[completionIndex],
            ),
          })
        : null;
      if (completion && completion.shares >= market.orderMinSize) {
        const amount = completion.shares * (completion.price + completion.feePerShare);
        await this.submitTake(state, completionIndex, completion.price, completion.feePerShare, amount, version, {
          reason: "pair-completion",
          detail:
            `residualOutcome=${pair.unpairedIndex} residualAvg=${pair.avgPrice[pair.unpairedIndex].toFixed(4)} ` +
            `ask=${completion.price.toFixed(4)} allInPair=${completion.allInPairCost.toFixed(4)} ` +
            `edge=${completion.edgePerPair.toFixed(4)}`,
        });
        return;
      }
    }

    if (!this.options.enableValueTakes)
      return;

    // A value take opens an imbalance outright, so it answers to the same decaying cap the maker
    // ladder does - more so, since it pays a fee for the privilege.
    const unpairedCap = calculateUnpairedCap({
      maxUnpairedShares: this.options.maxUnpairedShares,
      minUnpairedFraction: this.options.minUnpairedFraction,
      elapsedSeconds: now - state.start,
      entryEndSeconds: this.options.entryEndSeconds,
    });

    let best: { outcomeIndex: number; ask: number; edge: number; feePerShare: number } | null = null;
    for (let outcomeIndex = 0; outcomeIndex < 2; outcomeIndex++) {
      const ask = books[outcomeIndex].bestAsk;
      if (ask <= 0 || ask >= 1)
        continue;
      const imbalance = state.shares[outcomeIndex] - state.shares[1 - outcomeIndex];
      // Same dollar-denominated cap the maker ladder uses; a take that opens a residual carries the
      // same risk, and pays a fee on top of it.
      if (imbalance >= Math.min(unpairedCap, this.getUnpairedShareCap(state, outcomeIndex)) ||
          state.shares[outcomeIndex] >= this.options.maxOutcomeShares)
        continue;
      const feePerShare = this.options.takerFeeRate * ask * (1 - ask);
      const edge = fairByIndex[outcomeIndex] - ask - feePerShare;
      if (edge >= this.options.minTakerValueEdge && (!best || edge > best.edge))
        best = { outcomeIndex, ask, edge, feePerShare };
    }
    if (!best)
      return;

    const imbalance = state.shares[best.outcomeIndex] - state.shares[1 - best.outcomeIndex];
    const shareRoom = Math.min(
      this.options.maxOutcomeShares - state.shares[best.outcomeIndex],
      Math.min(unpairedCap, this.getUnpairedShareCap(state, best.outcomeIndex)) - imbalance,
    );
    const amount = Math.min(
      this.options.takerOrderUsdcSize,
      remainingBudget,
      shareRoom * (best.ask + best.feePerShare),
    );
    if (amount < 1 || shareRoom < market.orderMinSize)
      return;
    await this.submitTake(state, best.outcomeIndex, best.ask, best.feePerShare, amount, version, {
      reason: "value",
      detail: `fair=${fairByIndex[best.outcomeIndex].toFixed(4)} ask=${best.ask.toFixed(4)} edge=${best.edge.toFixed(4)}`,
    });
  }

  private async submitTake(
    state: MarketState,
    outcomeIndex: number,
    price: number,
    feePerShare: number,
    amount: number,
    version: number,
    context: { reason: "pair-completion" | "value"; detail: string },
  ): Promise<void> {
    if (this.haltReason || this.isTradingPaused())
      return;
    state.lastTakerAt = Date.now();
    logger.info(
      `[CompleteSetMaker] taker ${context.reason} slug=${state.slug} outcome=${outcomeIndex} ` +
      `${context.detail} amount=${amount.toFixed(2)} dryRun=${this.options.dryRun}`,
    );
    if (this.options.dryRun) {
      // A marketable order at the observed ask is assumed to fill, so inventory accumulates and the
      // pairing, residual-bias and completion paths are actually exercised by a dry run.
      this.applyTakerFill(state, outcomeIndex, amount, amount / (price + feePerShare), context.reason);
      return;
    }
    if (!this.running || version !== this.runVersion)
      return;

    const response: any = await this.client.executeMarketOrder({
      tokenId: state.market!.clobTokenIds[outcomeIndex],
      amount,
      maxSpend: amount,
      maxPrice: price,
      side: OrderSide.BUY,
      orderType: OrderType.FOK,
    });
    this.ordersSubmitted++;
    if (!response?.ok) {
      // The taker path reports a refusal in the response rather than throwing, so the same venue-off
      // condition has to be recognised here too or the strategy keeps crossing into a closed book.
      if (isTradingDisabledError(response?.error?.message ?? JSON.stringify(response ?? {}))) {
        await this.pauseForRejection("exchange reported trading is disabled");
        return;
      }
      logger.warn(`[CompleteSetMaker] taker ${context.reason} failed slug=${state.slug}`, response);
      return;
    }

    // On a BUY the maker asset is USDC and the taker asset is the outcome token.
    const filledUsdc = Number(response.makingAmount ?? 0) || amount;
    const filledShares = Number(response.takingAmount ?? 0) || amount / (price + feePerShare);
    this.applyTakerFill(state, outcomeIndex, filledUsdc, filledShares, context.reason);
  }

  private applyTakerFill(
    state: MarketState,
    outcomeIndex: number,
    filledUsdc: number,
    filledShares: number,
    reason: "pair-completion" | "value",
  ): void {
    state.shares[outcomeIndex] += filledShares;
    state.cost[outcomeIndex] += filledUsdc;
    state.takerSpend += filledUsdc;
    this.takerSpend += filledUsdc;
    if (reason === "pair-completion")
      this.pairCompletionTakes++;
    else
      this.valueTakes++;
  }

  /**
   * Dry-run only: a resting bid is treated as filled once the observed best ask trades down to it.
   * Without this the dry run never accumulates inventory, so `combinedCost` stays 0.000 and the
   * pairing logic is never exercised.
   */
  private simulateMakerFills(state: MarketState, books: BookSnapshot[]): void {
    for (const [key, order] of [...state.orders]) {
      const ask = books[order.outcomeIndex]?.bestAsk ?? -1;
      if (ask <= 0 || ask > order.price + 1e-9)
        continue;
      this.recordMatched(state, order, order.size);
      state.orders.delete(key);
    }
  }

  private async refreshTrackedOrder(state: MarketState, order: TrackedOrder): Promise<void> {
    // Dry-run orders exist only in memory; fills are applied by simulateMakerFills.
    if (this.options.dryRun)
      return;
    try {
      const latest: any = await this.client.getOrder(order.orderId);
      this.recordMatched(state, order, Number(latest?.sizeMatched ?? latest?.size_matched ?? 0));
      order.missingSince = 0;
      if (!isLiveStatus(latest?.status))
        state.orders.delete(order.key);
    } catch (error) {
      if (isOrderNotFoundError(error)) {
        await this.handleUnacknowledgedOrder(state, order);
        return;
      }
      logger.warn(`[CompleteSetMaker] order refresh failed order=${order.orderId}`, error);
    }
  }

  /**
   * Handles a `getOrder` that came back null.
   *
   * A null answer does NOT mean the order is gone. The CLOB routinely fails to acknowledge an order
   * for a second or two after accepting it, and during that window the order is live and escrowing
   * collateral. Treating null as "closed" and dropping the order from `state.orders` is what
   * destroyed a live account: the untracked order kept its collateral, `getOpenOrderNotional` no
   * longer counted it, the budget therefore looked free, the ladder looked absent, and a
   * replacement went out - 165 times in 27 seconds, until the exchange refused for lack of
   * collateral with $543 escrowed against orders nobody was tracking and $0.37 actually filled.
   *
   * So silence is never grounds for forgetting an order. The order stays tracked - still holding
   * budget, still blocking a replacement at its key - until either the CLOB acknowledges it again
   * or, after `orderConfirmGraceMs` of continuous silence, a real cancel is sent. Only a cancel
   * that the exchange confirms allows the order to be dropped.
   */
  private async handleUnacknowledgedOrder(state: MarketState, order: TrackedOrder): Promise<void> {
    const nowMs = Date.now();
    if (order.missingSince === 0) {
      order.missingSince = nowMs;
      return;
    }
    if (nowMs - order.missingSince < this.options.orderConfirmGraceMs)
      return;

    this.ordersUnacknowledged++;
    logger.warn(
      `[CompleteSetMaker] order unacknowledged slug=${state.slug} order=${order.orderId} ` +
      `outcome=${order.outcomeIndex} price=${order.price} size=${order.size} ` +
      `silentMs=${nowMs - order.missingSince}; cancelling rather than assuming it is gone`,
    );
    await this.cancelTrackedOrder(state, order, "unacknowledged by the CLOB");
  }

  /**
   * Stops tracking an order the CLOB will no longer report on, from either of the cancel paths.
   *
   * `cancelAccepted` is what separates routine from alarming, and the distinction matters a great
   * deal for whoever reads the log. When the exchange accepted the cancel, the order disappearing
   * afterwards is the cancel working - the expected ending of every quote the strategy retires, and
   * there are hundreds per hour. When the order was already unknown *before* the cancel, it ended
   * some other way - most likely filled - and that is worth a warning.
   *
   * Both cases record the outstanding size as unconfirmed, because either can race a fill: the
   * final matched size is unknowable from a null response. No fill is assumed, since understating
   * inventory only makes the strategy buy more of a leg it already holds, which the share and
   * budget caps bound, whereas overstating it would leave real exposure it believes is paired. The
   * on-chain reconciliation is what settles the difference; this records the price to value it.
   *
   * Reachable only from the cancel paths. Never call it on a bare refresh miss - see
   * `handleUnacknowledgedOrder` for what that costs.
   */
  private forgetClosedOrder(
    state: MarketState,
    order: TrackedOrder,
    reason: string,
    cancelAccepted: boolean,
  ): void {
    state.orders.delete(order.key);
    const outstanding = Math.max(0, order.size - order.matched);
    state.unconfirmedShares[order.outcomeIndex] += outstanding;
    state.unconfirmedCost[order.outcomeIndex] += outstanding * order.price;

    if (cancelAccepted) {
      this.ordersCancelConfirmed++;
      return;
    }

    this.ordersVanished++;
    logger.warn(
      `[CompleteSetMaker] order vanished slug=${state.slug} order=${order.orderId} reason=${reason} ` +
      `outcome=${order.outcomeIndex} price=${order.price} size=${order.size} matched=${order.matched}; ` +
      `it was already unknown before the cancel, so it likely filled - local inventory may ` +
      `understate by up to ${(order.size - order.matched).toFixed(2)} shares until reconciliation`,
    );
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
    if (this.options.dryRun) {
      state.orders.delete(order.key);
      this.ordersCanceled++;
      return true;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Whether the exchange accepted the cancel decides how to read a later "unknown order".
      // After an accepted cancel the order is *supposed* to disappear, so a not-found lookup is
      // confirmation, not an anomaly. Conflating the two reported 920 routine cancellations as
      // mysterious disappearances in a single run and buried the handful that mattered.
      let cancelAccepted = false;
      try {
        await this.client.cancelOrder(order.orderId);
        cancelAccepted = true;
        this.ordersCanceled++;
        const latest: any = await this.client.getOrder(order.orderId);
        this.recordMatched(state, order, Number(latest?.sizeMatched ?? latest?.size_matched ?? 0));
        if (!isLiveStatus(latest?.status)) {
          state.orders.delete(order.key);
          return true;
        }
      } catch (error) {
        if (isOrderNotFoundError(error)) {
          this.forgetClosedOrder(state, order, reason, cancelAccepted);
          return true;
        }
        try {
          const latest: any = await this.client.getOrder(order.orderId);
          this.recordMatched(state, order, Number(latest?.sizeMatched ?? latest?.size_matched ?? 0));
          if (!isLiveStatus(latest?.status)) {
            state.orders.delete(order.key);
            return true;
          }
        } catch (lookupError) {
          // A vanished order is closed; any other lookup failure proves nothing.
          if (isOrderNotFoundError(lookupError)) {
            this.forgetClosedOrder(state, order, reason, cancelAccepted);
            return true;
          }
        }
        logger.warn(
          `[CompleteSetMaker] cancellation failed order=${order.orderId} reason=${reason} attempt=${attempt}/3`,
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

  private recordMarketResult(state: MarketState): void {
    const pair = calculatePairState(state.shares, state.cost);
    if (pair.pairedShares <= 0 && pair.unpairedShares <= 0)
      return;
    this.pairsCompleted += pair.pairedShares;
    this.lockedPairEdge += pair.lockedEdge;
    logger.info(
      `[CompleteSetMaker] market closed slug=${state.slug} ` +
      `shares=[${state.shares[0].toFixed(2)},${state.shares[1].toFixed(2)}] ` +
      `paired=${pair.pairedShares.toFixed(2)} unpaired=${pair.unpairedShares.toFixed(2)} ` +
      `combinedCost=${pair.combinedCost.toFixed(4)} lockedEdge=${pair.lockedEdge.toFixed(2)} ` +
      `takerSpend=${state.takerSpend.toFixed(2)}`,
    );
  }

  private async closeBookFeed(state: MarketState): Promise<void> {
    const closeBookFeed = state.closeBookFeed;
    state.closeBookFeed = null;
    state.books.clear();
    await closeBookFeed?.().catch(error =>
      logger.warn(`[CompleteSetMaker] order-book stream close failed slug=${state.slug}`, error));
  }

  /** Prefers the pushed CLOB snapshot and only pays for a REST round trip when it is missing or stale. */
  private async getBook(state: MarketState, tokenId: string): Promise<any> {
    const pushed = state.books.get(tokenId);
    if (pushed && Date.now() - pushed.receivedAtMs <= this.options.maxReferenceAgeMs)
      return pushed.book;
    try {
      return await this.client.getOrderBook(tokenId);
    } catch (error) {
      logger.warn(`[CompleteSetMaker] order-book fetch failed slug=${state.slug} token=${tokenId}`, error);
      return null;
    }
  }

  /** Cash already spent across every tracked market. */
  private getOpenExposure(): number {
    let exposure = 0;
    for (const state of this.states.values())
      exposure += state.cost[0] + state.cost[1];
    return exposure;
  }

  private getCompletionReserve(pair: PairState): number {
    return calculateCompletionReserve(pair, 1 - this.options.targetPairEdge);
  }

  /**
   * Unfilled shares resting on one leg of one market.
   *
   * These are inventory the strategy has already committed to buying, so the imbalance cap has to
   * count them. Judging the cap on filled shares alone let the residual overrun by the entire
   * resting ladder before the next cycle could react.
   */
  private getOpenOrderShares(state: MarketState, outcomeIndex: number): number {
    let shares = 0;
    for (const order of state.orders.values()) {
      if (order.outcomeIndex === outcomeIndex)
        shares += Math.max(0, order.size - order.matched);
    }
    return shares;
  }

  /** Unfilled notional resting on the book, optionally for a single market. */
  private getOpenOrderNotional(only?: MarketState): number {
    let notional = 0;
    for (const state of this.states.values()) {
      if (only && state !== only)
        continue;
      for (const order of state.orders.values())
        notional += Math.max(0, order.size - order.matched) * order.price;
    }
    return notional;
  }

  /** Everything the strategy could still be on the hook for: filled cost plus live quotes. */
  private getTotalCommitment(): number {
    return this.getOpenExposure() + this.getOpenOrderNotional();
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
    const chainlink = feed.chainlink[feed.chainlink.length - 1];
    const binance = feed.binance[feed.binance.length - 1];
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
    const chainlink = feed.chainlink[feed.chainlink.length - 1];
    const binance = feed.binance[feed.binance.length - 1];
    const chainlinkFresh = !!chainlink && nowMs - chainlink.timestampMs <= this.options.maxReferenceAgeMs;
    const binanceFresh = !!binance && nowMs - binance.timestampMs <= this.options.maxBinanceAgeMs;

    if (this.options.referenceSource === "chainlink") {
      if (!chainlinkFresh)
        return null;
      return {
        chainlinkSpot: chainlink!.value,
        binanceSpot: binanceFresh ? binance!.value : null,
        forecastSpot: chainlink!.value,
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
        forecastSpot: binance!.value,
        basisRatio: feed.basisRatio,
        basisDivergenceBps: null,
      };
    }
    if (!chainlinkFresh || !binanceFresh || feed.basisRatio == null || feed.basisSamples < 5)
      return null;

    const normalizedBinance = binance!.value * feed.basisRatio;
    return {
      chainlinkSpot: chainlink!.value,
      binanceSpot: binance!.value,
      forecastSpot: calculateHybridForecastSpot(
        chainlink!.value,
        binance!.value,
        feed.basisRatio,
        this.options.hybridBinanceWeight,
      ),
      basisRatio: feed.basisRatio,
      basisDivergenceBps: Math.abs(normalizedBinance / chainlink!.value - 1) * 10_000,
    };
  }

  private isPersistentDivergence(feed: AssetFeedState, nowMs: number): boolean {
    return this.options.referenceSource === "hybrid" &&
      feed.divergenceSinceMs != null &&
      nowMs - feed.divergenceSinceMs >= this.options.divergenceGraceSeconds * 1000;
  }

  /**
   * The opening baseline is a TWAP over the `twapWindowSeconds` ending at the market open, so it
   * needs a reference sample from at least that far before the boundary. Immediately after startup
   * that history does not exist yet and the baseline can never be computed for markets already in
   * flight - which is why those windows must not be entered.
   */
  private canCaptureBaseline(state: MarketState, feed: AssetFeedState): boolean {
    const history = this.options.referenceSource === "binance" ? feed.binance : feed.chainlink;
    if (history.length === 0)
      return false;
    const requiredMs = this.options.referenceSource === "binance"
      ? state.start * 1000
      : (state.start - this.options.twapWindowSeconds) * 1000;
    return history[0].timestampMs <= requiredMs;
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
