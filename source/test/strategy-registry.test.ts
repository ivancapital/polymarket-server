import assert from "node:assert/strict";
import {
  getDefaultStrategyOptions,
  listTradeStrategies,
  normalizeStrategyType,
  parseStrategyOptions,
} from "../strategies/registry";
import { calculateMomentumSignal } from "../strategies/momentum-trade";
import { calculatePairCost } from "../strategies/paired-arbitrage";
import {
  calculateHybridForecastSpot,
  calculateMakerBid,
  calculateOracleUpProbability,
  calculateProjectedTerminalTwap,
  calculateTimeWeightedAverage,
} from "../strategies/oracle-market-maker";
import {
  calculateLockedOutcome,
  calculateSettlementOutcome,
  calculateSweepableNotional,
} from "../strategies/settlement-sweep";
import {
  calculateCompleteSetBid,
  calculateCompletionReserve,
  calculateEquity,
  calculatePairCompletionTake,
  calculatePairState,
  calculateQuoteSize,
  calculateUnpairedCap,
  floorToSizeStep,
  getMarketTradingBlock,
  isAmbiguousSubmitError,
  isTradingDisabledError,
  isOrderNotFoundError,
} from "../strategies/complete-set-maker";

const testRegistry = () => {
  assert.equal(normalizeStrategyType(undefined), "copy-trade");
  assert.equal(normalizeStrategyType("copy"), "copy-trade");
  assert.equal(normalizeStrategyType("paired"), "paired-arbitrage");
  assert.equal(normalizeStrategyType("momentum-trade"), "momentum");
  assert.equal(normalizeStrategyType("market-maker"), "oracle-market-maker");
  assert.equal(normalizeStrategyType("complete-set"), "complete-set-maker");
  assert.throws(() => normalizeStrategyType("unknown"), /Unsupported strategyType/);

  const strategies = listTradeStrategies();
  assert.deepEqual(strategies.map(item => item.strategyType), [
    "copy-trade",
    "paired-arbitrage",
    "momentum",
    "oracle-market-maker",
    "complete-set-maker",
    "settlement-sweep",
    "resolution-lock",
  ]);
  assert.equal(getDefaultStrategyOptions("paired-arbitrage").dryRun, true);
  assert.equal(getDefaultStrategyOptions("momentum").dryRun, true);
  assert.equal(getDefaultStrategyOptions("oracle-market-maker").dryRun, true);
  assert.equal(getDefaultStrategyOptions("complete-set-maker").dryRun, true);
  assert.equal(normalizeStrategyType("sweep"), "settlement-sweep");
  assert.equal(getDefaultStrategyOptions("settlement-sweep").dryRun, true);
  assert.equal(normalizeStrategyType("lock"), "resolution-lock");
  assert.equal(getDefaultStrategyOptions("resolution-lock").dryRun, true);
};

const testCompleteSetMakerMath = () => {
  // Balanced inventory: everything is paired and the combined cost is what decides profitability.
  const balanced = calculatePairState([100, 100], [45, 48]);
  assert.equal(balanced.pairedShares, 100);
  assert.equal(balanced.unpairedShares, 0);
  assert.equal(balanced.unpairedIndex, -1);
  assert.equal(Number(balanced.combinedCost.toFixed(4)), 0.93);
  assert.equal(Number(balanced.lockedEdge.toFixed(2)), 7);

  // A residual on outcome 0 is reported so the quoting side can bias toward completing it.
  const skewed = calculatePairState([150, 100], [75, 48]);
  assert.equal(skewed.pairedShares, 100);
  assert.equal(skewed.unpairedShares, 50);
  assert.equal(skewed.unpairedIndex, 0);
  assert.equal(Number(skewed.avgPrice[0].toFixed(4)), 0.5);
  assert.deepEqual(calculatePairState([0, 0], [0, 0]).combinedCost, 0);

  // Opening a position: priced off this leg's own fair less entryEdge, independent of the other
  // side's book. 0.60 fair - 0.025 = 0.575, floored to the 0.01 tick.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.6,
    completionReference: null,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.5,
    bestAsk: 0.62,
    tickSize: 0.01,
    improvementTicks: 1,
  }), 0.51);
  // Completing a pair: 0.985 budget less the 0.475 already paid on the other leg allows 0.51 -
  // above this leg's own 0.50 fair, which is correct because the completed set redeems at 1.00.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.5,
    completionReference: 0.475,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.52,
    bestAsk: 0.56,
    tickSize: 0.01,
    improvementTicks: 1,
  }), 0.51);
  // The completion ceiling is what makes a near-worthless leg still worth buying: fair is 0.001 but
  // the pair completes at 0.985, so the leg is quotable. The old fair ceiling vetoed this.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.001,
    completionReference: 0.95,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.01,
    bestAsk: 0.03,
    tickSize: 0.01,
    improvementTicks: 1,
  }), 0.02);
  // The quote never crosses: one tick under the best ask is the ceiling.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.9,
    completionReference: null,
    pairBudget: 0.985,
    entryEdge: 0,
    completionEdge: 0.005,
    bestBid: 0.8,
    bestAsk: 0.82,
    tickSize: 0.01,
    improvementTicks: 5,
  }), 0.81);
  // A first leg bought above the whole pair budget used to veto the completion outright. That was
  // the sunk-cost bug: the 0.99 is spent either way, and the only live question is what to do now.
  // Holding leaves a share worth its 0.50 fair; completing at 0.41 locks $1.00 for 0.41, worth
  // 0.59. Completing is better, so the quote goes out at the competitive 0.41 rather than nothing.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.5,
    completionReference: 0.99,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.4,
    bestAsk: 0.5,
    tickSize: 0.01,
    improvementTicks: 1,
  }), 0.41);
  assert.throws(() => calculateCompleteSetBid({
    fairProbability: 0.5,
    completionReference: null,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.4,
    bestAsk: 0.5,
    tickSize: 0,
    improvementTicks: 1,
  }), /tickSize must be positive/);

  // The completion quote must follow the market, not freeze at a price derived from sunk cost.
  // Holding a leg bought at 0.30 while the other trades at 0.90, the budget-derived ceiling is
  // 0.985 - 0.30 = 0.685 - far below the book, so the quote could never fill and the position was
  // stranded as a naked bet on the leg that ran away. A live run lost 20 shares exactly this way.
  // Completing at 0.89 is worth $0.11 against $0.10 for holding, and carries no variance at all.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.9,
    completionReference: 0.30,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.9,
    bestAsk: 0.91,
    tickSize: 0.01,
    improvementTicks: 1,
  }), 0.89);
  // The budget-derived ceiling still wins when it is the more generous of the two, which is what
  // makes an early completion cheap: 0.985 - 0.40 = 0.585 beats 0.50 - 0.005.
  assert.equal(calculateCompleteSetBid({
    fairProbability: 0.5,
    completionReference: 0.40,
    pairBudget: 0.985,
    entryEdge: 0.025,
    completionEdge: 0.005,
    bestBid: 0.58,
    bestAsk: 0.60,
    tickSize: 0.01,
    improvementTicks: 1,
  }), 0.58);

  // Late in a window the residual is a near-certain loser and crossing out of it is nearly free:
  // the fee is rate x p x (1 - p), so 0.07 x 0.97 x 0.03 = 0.2c a share at 0.97 against 1.75c at
  // mid. Paying 0.5c over fair to convert a share worth ~0.03 into a guaranteed 1.00 is the trade
  // this exists for, and the old all-in-cost gate refused it precisely here - the held leg's 0.30
  // put the pair at 1.27 and vetoed everything.
  const lateRescue = calculatePairCompletionTake({
    unpairedShares: 20,
    unpairedAveragePrice: 0.30,
    completionAsk: 0.975,
    takerFeeRate: 0.07,
    pairBudget: 0.99,
    completionFair: 0.97,
    maxCompletionCostPerShare: 0.02,
    maxShares: 20,
  });
  assert.equal(lateRescue.shares, 20);
  assert.ok(lateRescue.allInPairCost > 1);
  // Crossing far above fair is still refused, however desperate the residual looks.
  assert.equal(calculatePairCompletionTake({
    unpairedShares: 20,
    unpairedAveragePrice: 0.30,
    completionAsk: 0.975,
    takerFeeRate: 0.07,
    pairBudget: 0.99,
    completionFair: 0.90,
    maxCompletionCostPerShare: 0.02,
    maxShares: 20,
  }), null);

  // Crossing to complete the pair: 0.44 held + 0.53 ask + 0.0174 fee = 0.9874, inside a 0.99 budget.
  const completion = calculatePairCompletionTake({
    unpairedShares: 40,
    unpairedAveragePrice: 0.44,
    completionAsk: 0.53,
    takerFeeRate: 0.07,
    pairBudget: 0.99,
    completionFair: 0.53,
    maxCompletionCostPerShare: 0.02,
    maxShares: 25,
  });
  assert.equal(completion.shares, 25);
  assert.equal(Number(completion.allInPairCost.toFixed(5)), 0.98744);
  assert.equal(Number(completion.edgePerPair.toFixed(5)), 0.01256);
  // The same fill is rejected once the required edge no longer fits.
  assert.equal(calculatePairCompletionTake({
    unpairedShares: 40,
    unpairedAveragePrice: 0.44,
    completionAsk: 0.53,
    takerFeeRate: 0.07,
    pairBudget: 0.96,
    completionFair: 0.40,
    maxCompletionCostPerShare: 0.02,
    maxShares: 25,
  }), null);
  assert.equal(calculatePairCompletionTake({
    unpairedShares: 0,
    unpairedAveragePrice: 0.44,
    completionAsk: 0.53,
    takerFeeRate: 0.07,
    pairBudget: 0.99,
    completionFair: 0.53,
    maxCompletionCostPerShare: 0.02,
    maxShares: 25,
  }), null);

  // A CLOB order lookup that returns null is a closed order, not a transport failure. Treating it
  // as an error stranded the order in tracking, where it held budget and blocked state cleanup.
  assert.equal(isOrderNotFoundError(new Error(
    "Received an incompatible API response.\nFix the following issues:\n" +
    "- Invalid input: expected object, received null",
  )), true);
  assert.equal(isOrderNotFoundError({ name: "UnexpectedResponseError", message: "order not found" }), true);
  assert.equal(isOrderNotFoundError(new Error("request timed out")), false);
  assert.equal(isOrderNotFoundError(new Error(
    "invalid post-only order: order crosses book",
  )), false);

  // The two CLOB timeouts mean opposite things. A transport timeout leaves the order's fate
  // unknown - it may be resting and untracked - and must trigger reconciliation. A
  // RequestRejectedError is the exchange answering "no", so nothing was placed and hunting for it
  // would be wasted work.
  assert.equal(isAmbiguousSubmitError({
    name: "TransportError",
    message: "Request timed out: POST https://clob.polymarket.com/order",
  }), true);
  assert.equal(isAmbiguousSubmitError({
    name: "RequestRejectedError",
    message: "order timed out (https://clob.polymarket.com/order)",
  }), false);
  assert.equal(isAmbiguousSubmitError(new Error("socket hang up")), true);
  assert.equal(isAmbiguousSubmitError(new Error("read ECONNRESET")), true);
  // A post-only rejection is a clean refusal, not an unknown outcome.
  assert.equal(isAmbiguousSubmitError({
    name: "RequestRejectedError",
    message: "invalid post-only order: order crosses book",
  }), false);
  assert.equal(isAmbiguousSubmitError(new Error("not enough balance / allowance")), false);

  const options = parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m", "eth-updown-5m"],
  });
  assert.equal(options.referenceSource, "hybrid");
  // Loosened from 0.015 to give the pair-completing leg half a cent more reach; opening quotes are
  // priced off entryEdge and never consult this, so the maker side gives up nothing.
  assert.equal(options.targetPairEdge, 0.010);
  // The book offers ~1.2c a leg; asking 2.5c meant the quote only filled when the market moved
  // onto it. fair - entryEdge set the quote 60.8% of the time, the book just 2.4%.
  assert.equal(options.entryEdge, 0.005);
  // Completion bids closer to fair than opening does: it removes risk rather than taking it on.
  assert.equal(options.completionEdge, 0.015);
  // Cents per share payable above fair to cross out of a residual - buying certainty, not edge.
  // Lowered once the residual became a fair coin: holding is free, crossing costs the spread.
  assert.equal(options.maxCompletionCostPerShare, 0.005);
  // Crossing to complete is a last resort: it always costs the spread and fee against holding, so
  // it waits until the passive quote has run out of window. Firing at 2-70s bought 17 of 23 sets
  // above $1.00 and took the median pair cost from 0.939 to 0.986.
  assert.equal(options.completionTakeAfterSeconds, 210);
  // 10 x 2 = 20 shares of one-sided ladder, deliberately under maxUnpairedShares.
  assert.equal(options.quoteSizeShares, 10);
  assert.equal(options.quoteLayers, 2);
  // Dollars bind, shares back-stop. A share-only cap allowed 9x the real exposure at 0.90 that it
  // did at 0.10, which is backwards - loosest exactly where being wrong costs most.
  assert.equal(options.maxUnpairedUsdc, 5);
  assert.equal(options.maxUnpairedShares, 25);
  assert.equal(options.minUnpairedFraction, 0.4);
  // Circuit breakers against the order runaway that escrowed a live account balance. maxOrders is
  // counted from submissions, so it survives the corrupted inventory accounting that disabled every
  // notional cap; the grace stops a just-placed order being mistaken for a dead one.
  // Asymmetric requote hysteresis: patient when the quote is too low, immediate when too high.
  assert.equal(options.requoteToleranceTicks, 2);
  assert.equal(options.maxLossUsdc, 25);
  assert.equal(options.riskCheckMs, 10000);
  // 0 is legal and disables the loss limit; it must never be used on a live run.
  assert.equal(parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    maxLossUsdc: 0,
  }).maxLossUsdc, 0);
  assert.equal(options.maxOrdersPerMarket, 120);
  assert.equal(options.orderConfirmGraceMs, 5000);
  assert.equal(options.orphanSweepMs, 15000);
  // Nothing announces when a disabled venue reopens, so the pause expires and the strategy retries.
  assert.equal(options.tradingDisabledBackoffMs, 60000);
  // A brief reference-feed gap stops new quoting but must not tear down the resting book.
  assert.equal(options.staleFeedGraceMs, 5000);
  assert.equal(parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    staleFeedGraceMs: 0,
  }).staleFeedGraceMs, 0);
  assert.throws(() => parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    maxOrdersPerMarket: 0,
  }), /maxOrdersPerMarket must be an integer greater than or equal to 1/);
  assert.equal(options.enablePairCompletionTakes, true);
  assert.equal(options.takerFeeRate, 0.07);
  // The quote-plan heartbeat; 0 is legal and means "log material changes only".
  assert.equal(options.planLogSeconds, 15);
  assert.equal(parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    planLogSeconds: 0,
  }).planLogSeconds, 0);
  // Too much assumed volatility pulls fair toward 0.50, which makes the model buy long shots and
  // miss favourites - the adverse selection that drove every losing run. 0.95 measured out at an
  // implied 0.50 over 1332 samples; ETH is the same ratio applied and still needs measuring.
  assert.deepEqual(options.volatilityBpsPerSqrtSecond, { btc: 0.50, eth: 0.61 });
  assert.throws(() => parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["sol-updown-5m"],
  }), /supports only BTC\/ETH 5-minute/);
  assert.throws(() => parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    minTakerPairEdge: 0.05,
    targetPairEdge: 0.04,
  }), /minTakerPairEdge must not exceed targetPairEdge/);
  assert.throws(() => parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    maxUnpairedShares: 600,
    maxOutcomeShares: 500,
  }), /maxUnpairedShares must not exceed maxOutcomeShares/);
  assert.throws(() => parseStrategyOptions("complete-set-maker", {
    slugPrefixes: ["btc-updown-5m"],
    minUnpairedFraction: 1.5,
  }), /minUnpairedFraction must be between 0 and 1/);
};

const testTradingDisabledError = () => {
  // The exact rejection a live run produced 52 times in seven seconds, entirely inside one poll
  // interval - which is why the rejection has to drive the pause rather than a periodic check.
  assert.equal(isTradingDisabledError({
    name: "RequestRejectedError",
    message: "trading is disabled (https://clob.polymarket.com/order)",
  }), true);
  assert.equal(isTradingDisabledError(new Error("market is not accepting orders")), true);

  // Rejections about *this* order must not pause the venue: the next order may well succeed.
  assert.equal(isTradingDisabledError(new Error("invalid post-only order: order crosses book")), false);
  assert.equal(isTradingDisabledError(new Error("not enough balance / allowance")), false);
  assert.equal(isTradingDisabledError(new Error("Request timed out: POST /order")), false);
  assert.equal(isTradingDisabledError(null), false);
};

const testMarketTradingBlock = () => {
  const base: any = { acceptingOrders: true, closed: false, active: true, enableOrderBook: true };
  assert.equal(getMarketTradingBlock(base), null);

  // The most sensitive flag. A live, open market can stop taking orders during maintenance while
  // neither `closed` nor `active` has moved at all, so checking only those two misses it.
  assert.equal(getMarketTradingBlock({ ...base, acceptingOrders: false }), "market not accepting orders");
  // A settled market reports active: true, so `closed` has to be tested in its own right rather
  // than inferred from anything else.
  assert.equal(getMarketTradingBlock({ ...base, closed: true, active: true }), "market closed");
  assert.equal(getMarketTradingBlock({ ...base, active: false }), "market inactive");
  assert.equal(getMarketTradingBlock({ ...base, enableOrderBook: false }), "market has no order book");

  // Absent fields are permissive: an upstream schema change must not silently stop all quoting.
  assert.equal(getMarketTradingBlock({} as any), null);
};

const testUnpairedCap = () => {
  const cap = (elapsedSeconds: number) => calculateUnpairedCap({
    maxUnpairedShares: 25,
    minUnpairedFraction: 0.4,
    elapsedSeconds,
    entryEndSeconds: 270,
  });

  // Before and at the open the full cap applies; nothing has been bought yet.
  assert.equal(cap(-30), 25);
  assert.equal(cap(0), 25);
  // Linear decay in between, and it holds at the floor past the entry cutoff rather than going
  // negative - a negative cap would block the lagging leg and strand the residual it needs to pair.
  assert.equal(cap(135), 17.5);
  assert.equal(cap(270), 10);
  assert.equal(cap(600), 10);

  // A fraction of 1 disables the decay entirely, which is how an operator opts out.
  assert.equal(calculateUnpairedCap({
    maxUnpairedShares: 25,
    minUnpairedFraction: 1,
    elapsedSeconds: 270,
    entryEndSeconds: 270,
  }), 25);

  // The cap only constrains the leg that is ahead: room is `cap - imbalance`, so the lagging leg
  // gains room as the imbalance grows and can always quote to complete the pair.
  assert.equal(cap(270) - -12, 22);
};

const testEquity = () => {
  // Cash only.
  assert.equal(calculateEquity({ collateral: 100, positions: [] }), 100);

  // 40 complete sets are worth face value whichever way the market resolves, so the mid is
  // irrelevant to them - only the 10 unpaired shares are marked.
  assert.equal(calculateEquity({
    collateral: 50,
    positions: [{ shares: [50, 40], mid: [0.6, 0.4] }],
  }), 50 + 40 + 10 * 0.6);

  // A missing book marks the residual at zero rather than guessing, so a stale feed makes the
  // measurement pessimistic and the limit fires early instead of late.
  assert.equal(calculateEquity({
    collateral: 50,
    positions: [{ shares: [50, 40], mid: [0, 0] }],
  }), 90);

  // The residual is on whichever leg is larger; here that is outcome 1.
  assert.equal(calculateEquity({
    collateral: 0,
    positions: [{ shares: [10, 30], mid: [0.9, 0.1] }],
  }), 10 + 20 * 0.1);

  // Balanced inventory carries no directional risk at all.
  assert.equal(calculateEquity({
    collateral: 5,
    positions: [{ shares: [25, 25], mid: [0.5, 0.5] }],
  }), 30);

  // Several markets accumulate.
  assert.equal(calculateEquity({
    collateral: 10,
    positions: [
      { shares: [20, 20], mid: [0.5, 0.5] },
      { shares: [0, 10], mid: [0.5, 0.2] },
    ],
  }), 10 + 20 + 10 * 0.2);

  // A settled market's residual is marked at zero by the caller, not at the mid it last traded at.
  // Carrying the stale mid is what let a run draw down $55 against a $30 limit without tripping it:
  // every worthless share kept reporting equity that would never arrive. Paired shares still count
  // in full, because a complete set redeems for $1.00 whichever way it resolved.
  assert.equal(calculateEquity({
    collateral: 20,
    positions: [{ shares: [30, 10], mid: [0, 0] }],
  }), 30);

  // The incident this exists to catch: the wallet has drained into a one-sided position that the
  // book now prices near zero. Equity collapses even though a share-count tally would look fine.
  const before = calculateEquity({ collateral: 638, positions: [] });
  const after = calculateEquity({
    collateral: 40,
    positions: [{ shares: [0, 655], mid: [0.6, 0.05] }],
  });
  assert.equal(before - after > 500, true);
};

const testCompletionReserve = () => {
  // A balanced book owes nothing.
  assert.equal(calculateCompletionReserve(calculatePairState([50, 50], [24, 25]), 0.99), 0);

  // 20 unpaired Up shares bought at 0.60 each need up to 0.39 apiece held back to complete.
  const long = calculatePairState([70, 50], [42, 25]);
  assert.equal(long.unpairedIndex, 0);
  assert.equal(long.unpairedShares, 20);
  assert.ok(Math.abs(calculateCompletionReserve(long, 0.99) - 20 * 0.39) < 1e-9);

  // A residual already bought above the pair budget can never be completed profitably, so it
  // reserves nothing rather than a negative amount that would inflate the available budget.
  const overpaid = calculatePairState([10, 0], [9.95, 0]);
  assert.equal(calculateCompletionReserve(overpaid, 0.99), 0);
};

const testQuoteSize = () => {
  const size = (price: number, affordableShares: number) => calculateQuoteSize({
    price,
    affordableShares,
    quoteSizeShares: 10,
    minOrderUsdcSize: 1,
    minOrderShares: 5,
  });

  // A normally priced leg just quotes the nominal size.
  assert.equal(size(0.5, 100), 10);
  // Room, not the nominal size, is the binding constraint when the leg is nearly full.
  assert.equal(size(0.5, 7.5), 7.5);
  // A cheap leg is scaled up past the nominal size to clear the $1 notional floor: 10 x 0.05 is
  // only $0.50, so 20 shares are needed.
  assert.equal(size(0.05, 100), 20);
  // The scale-up is still bounded by what the budget and room allow; 12 shares at $0.05 is $0.60,
  // under the floor, so there is no legal order to place.
  assert.equal(size(0.05, 12), null);
  // Flooring to the size step can land a hair under the notional floor - 5.26 x 0.19 = $0.9994 -
  // and one more step recovers it when the room covers it.
  // The extra step re-floors through binary arithmetic, so this lands within a rounding error of
  // 5.27 rather than exactly on it. The CLOB truncates to two decimals, so that is 5.27 to it.
  assert.ok(Math.abs(size(0.19, 5.27)! - 5.27) < 1e-9);
  assert.equal(size(0.19, 5.26), null);
  // Below the exchange's 5-share minimum nothing can be quoted, however cheap the leg.
  assert.equal(size(0.9, 4.99), null);
  assert.equal(size(0.5, 0), null);
  assert.equal(size(0, 100), null);
};

const testFloorToSizeStep = () => {
  // The CLOB truncates to two decimals, so 4.999999996 must not pass a 5-share minimum: it would
  // arrive as 4.99 and be rejected.
  assert.equal(floorToSizeStep(4.999_999_996), 4.99);
  assert.equal(floorToSizeStep(5), 5);
  assert.equal(floorToSizeStep(5.267), 5.26);
  assert.equal(floorToSizeStep(0.004), 0);
  // Binary representation must not round a clean value down a step.
  assert.equal(floorToSizeStep(0.29), 0.29);
  assert.equal(floorToSizeStep(15.15), 15.15);
};

const testSettlementSweepMath = () => {
  // Terminal TWAP above the baseline resolves Up, below resolves Down.
  assert.deepEqual(calculateSettlementOutcome(100, 100.02, 0.5), {
    direction: "Up",
    baseline: 100,
    terminalTwap: 100.02,
    marginBps: 1.999999999999602,
  });
  assert.equal(calculateSettlementOutcome(100, 100.002, 0.1).direction, "Up");
  assert.equal(calculateSettlementOutcome(100, 99.98, 0.5).direction, "Down");
  // Inside the margin band the settlement is treated as too close to call.
  assert.equal(calculateSettlementOutcome(100, 100.000_1, 0.5), null);
  assert.throws(() => calculateSettlementOutcome(0, 100, 0.5), /must be positive numbers/);

  // Fully elapsed window: no time left to move, so the outcome is locked.
  const settled = calculateLockedOutcome(
    [{ timestampMs: 0, value: 100 }, { timestampMs: 60_000, value: 101 }],
    100,
    101,
    120_000,
    120_000,
    60,
    0.45,
    4,
    0.5,
  );
  assert.equal(settled.direction, "Up");
  // With 60s still unlocked a 1% edge cannot survive the adverse-move assumption.
  assert.equal(calculateLockedOutcome(
    [{ timestampMs: 0, value: 100 }],
    100,
    100.01,
    60_000,
    120_000,
    60,
    50,
    4,
    0.5,
  ), null);

  const depth = calculateSweepableNotional({
    asks: [
      { price: "0.33", size: "100" },
      { price: "0.98", size: "50" },
      { price: "0.995", size: "1000" },
      { price: "0.002", size: "10" },
    ],
  }, 0.01, 0.99);
  assert.equal(depth.shares, 150);
  assert.equal(Number(depth.notional.toFixed(4)), 82);
  assert.equal(depth.worstPrice, 0.98);
  assert.deepEqual(calculateSweepableNotional({}, 0.01, 0.99), {
    notional: 0,
    shares: 0,
    worstPrice: 0,
  });

  const options = parseStrategyOptions("settlement-sweep", {
    slugPrefixes: ["btc-updown-5m", "doge-updown-5m"],
  });
  assert.equal(options.enablePreCloseEntry, true);
  assert.equal(options.preCloseStartSeconds, 15);
  assert.equal(options.preCloseMaxEntryPrice, 0.95);
  assert.equal(options.preCloseLockSigmas, 5);
  assert.equal(options.sweepStartSeconds, 0);
  assert.equal(options.sweepEndSeconds, 12);
  assert.equal(options.sweepIntervalMs, 100);
  assert.equal(options.maxEntryPrice, 0.97);
  assert.equal(options.maxMarketUsdcSize, 50);
  assert.equal(options.maxOpenUsdcExposure, 200);
  assert.throws(() => parseStrategyOptions("settlement-sweep", {
    slugPrefixes: ["btc-updown-5m"],
    sweepStartSeconds: 3,
    sweepEndSeconds: 2,
  }), /sweepEndSeconds must be greater than sweepStartSeconds/);
  assert.throws(() => parseStrategyOptions("settlement-sweep", {
    slugPrefixes: ["btc-updown-5m"],
    maxMarketUsdcSize: 500,
    maxOpenUsdcExposure: 100,
  }), /maxOpenUsdcExposure must be greater than or equal to maxMarketUsdcSize/);
  assert.throws(() => parseStrategyOptions("settlement-sweep", {
    slugPrefixes: ["pepe-updown-5m"],
  }), /unsupported crypto market/);
};

const testOracleMarketMakerMath = () => {
  assert.equal(calculateTimeWeightedAverage([
    { timestampMs: 0, value: 100 },
    { timestampMs: 500, value: 110 },
  ], 0, 1000), 105);
  assert.equal(calculateTimeWeightedAverage([
    { timestampMs: 1, value: 100 },
  ], 0, 1000), null);
  assert.equal(calculateProjectedTerminalTwap([
    { timestampMs: 60_000, value: 100 },
    { timestampMs: 75_000, value: 102 },
  ], 90_000, 120_000, 60, 110), 105.5);
  assert.equal(calculateProjectedTerminalTwap([], 30_000, 120_000, 60, 110), 110);
  assert.equal(Number(calculateHybridForecastSpot(100, 101, 0.99, 0.7).toFixed(3)), 99.993);
  assert.ok(Math.abs(calculateOracleUpProbability(100, 100, 300, 0.5) - 0.5) < 1e-6);
  assert.ok(calculateOracleUpProbability(100, 100.1, 30, 0.5) > 0.99);
  assert.ok(calculateOracleUpProbability(100, 99.9, 30, 0.5) < 0.01);
  assert.equal(calculateMakerBid({
    fairProbability: 0.55,
    bestBid: 0.50,
    bestAsk: 0.53,
    tickSize: 0.01,
    makerEdge: 0.01,
    improvementTicks: 1,
  }), 0.51);
  assert.equal(calculateMakerBid({
    fairProbability: 0.999,
    bestBid: 0.98,
    bestAsk: -1,
    tickSize: 0.01,
    makerEdge: 0.005,
    improvementTicks: 1,
  }), 0.99);

  const options = parseStrategyOptions("oracle-market-maker", {
    slugPrefixes: ["btc-updown-5m", "eth-updown-5m"],
  });
  assert.equal(options.referenceSource, "hybrid");
  assert.equal(options.twapWindowSeconds, 60);
  assert.equal(options.hybridBinanceWeight, 0.7);
  assert.deepEqual(options.volatilityBpsPerSqrtSecond, { btc: 0.45, eth: 0.7 });
  assert.throws(() => parseStrategyOptions("oracle-market-maker", {
    slugPrefixes: ["sol-updown-5m"],
  }), /supports only BTC\/ETH 5-minute/);
  assert.throws(() => parseStrategyOptions("oracle-market-maker", {
    slugPrefixes: ["btc-updown-5m"],
    hybridBinanceWeight: 1.1,
  }), /between 0 and 1/);
};

const testPairedArbitrageMath = () => {
  const cost = calculatePairCost(0.45, 0.45, 0.07);
  assert.equal(Number(cost.allInCostPerPair.toFixed(5)), 0.93465);
  assert.equal(Number(cost.profitPerPair.toFixed(5)), 0.06535);
  assert.equal(Number(cost.profitBps.toFixed(1)), 653.5);

  const options = parseStrategyOptions("paired-arbitrage", {
    slugPrefixes: ["btc-updown-5m"],
  });
  assert.equal(options.executionMode, "maker");
  assert.equal(options.dryRun, true);
  assert.throws(() => parseStrategyOptions("paired-arbitrage", {
    slugPrefixes: ["btc-updown-5m"],
    maxUnpairedUsdcSize: 0,
  }), /maxUnpairedUsdcSize must be positive/);
};

const testMomentumSignal = () => {
  assert.equal(calculateMomentumSignal(100, 100.05, 8), null);
  assert.deepEqual(calculateMomentumSignal(100, 100.1, 8), {
    direction: "Up",
    movementBps: 9.999999999999432,
  });
  assert.deepEqual(calculateMomentumSignal(100, 99.9, 8), {
    direction: "Down",
    movementBps: -9.999999999999432,
  });

  const options = parseStrategyOptions("momentum", {
    slugPrefixes: ["btc-updown-5m"],
  });
  assert.equal(options.referenceSource, "chainlink");
  assert.equal(options.dryRun, true);
  assert.throws(() => parseStrategyOptions("momentum", {
    slugPrefixes: ["doge-updown-5m"],
  }), /unsupported crypto market/);
};

testRegistry();
testPairedArbitrageMath();
testMomentumSignal();
testOracleMarketMakerMath();
testCompleteSetMakerMath();
testTradingDisabledError();
testMarketTradingBlock();
testUnpairedCap();
testEquity();
testCompletionReserve();
testQuoteSize();
testFloorToSizeStep();
testSettlementSweepMath();
console.log("strategy-registry tests passed");
process.exit(0);
