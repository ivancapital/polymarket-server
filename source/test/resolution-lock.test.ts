import assert from "node:assert/strict";
import {
  calculateBoundedOutcome,
  calculateTerminalTwapBounds,
  getBestAsk,
  getDefaultResolutionLockOptions,
  meanBetween,
  parseResolutionLockOptions,
  ResolutionLockTrade,
  sampleAt,
} from "../strategies/resolution-lock";

const TIMEFRAME = 300;
const TICK_MS = 1000;
const WINDOW = 60;

type Book = { asks: Array<{ price: number; size: number }> };

/**
 * The roll-in / roll-out identity is the whole basis of a pre-close lock, so pin it directly: when
 * the spot arriving in the window matches the spot leaving it, the settlement TWAP cannot move.
 */
const testStableSpotLeavesTwapUnchanged = () => {
  const bounds = calculateTerminalTwapBounds(100_000, 100_000, 100_000, 20, WINDOW, 0);
  assert.equal(bounds.expected, 100_000);
  assert.equal(bounds.low, 100_000);
  assert.equal(bounds.high, 100_000);
};

/** Rolling out cheaper spot than is rolling in must drag the settlement TWAP up, diluted by time. */
const testRollInDominatesByRemainingWeight = () => {
  const bounds = calculateTerminalTwapBounds(100_000, 99_400, 100_000, 30, WINDOW, 0);
  // 30/60 of the (100000 - 99400) gap is still to be applied.
  assert.equal(Math.round(bounds.expected), 100_300);
};

const testBoundsWidenWithAdverseMove = () => {
  const tight = calculateTerminalTwapBounds(100_000, 100_000, 100_000, 20, WINDOW, 0);
  const wide = calculateTerminalTwapBounds(100_000, 100_000, 100_000, 20, WINDOW, 50);
  assert.ok(wide.low < tight.low && wide.high > tight.high, "an adverse allowance must widen the bound");
  assert.ok(wide.low < wide.expected && wide.expected < wide.high);
};

const testNoRemainingTimeCollapsesBounds = () => {
  const bounds = calculateTerminalTwapBounds(100_123, 98_000, 101_000, 0, WINDOW, 500);
  assert.equal(bounds.low, 100_123);
  assert.equal(bounds.high, 100_123);
};

const testBoundsRejectImpossibleInputs = () => {
  assert.throws(() => calculateTerminalTwapBounds(100, 100, 100, 61, WINDOW, 0), /remainingSeconds/);
  assert.throws(() => calculateTerminalTwapBounds(0, 100, 100, 10, WINDOW, 0), /positive numbers/);
};

/** A straddling bound is exactly the case where the winner is not yet knowable. */
const testStraddlingBoundDeclaresNoWinner = () => {
  const bounds = { low: 99_900, high: 100_100, expected: 100_000 };
  assert.equal(calculateBoundedOutcome(100_000, bounds, 0, "locked"), null);
};

const testOneSidedBoundsDeclareWinners = () => {
  const up = calculateBoundedOutcome(100_000, { low: 100_050, high: 100_200, expected: 100_100 }, 0, "locked");
  assert.equal(up?.direction, "Up");
  assert.equal(up?.basis, "locked");
  const down = calculateBoundedOutcome(100_000, { low: 99_700, high: 99_900, expected: 99_800 }, 0, "locked");
  assert.equal(down?.direction, "Down");
};

/** Up/down markets resolve "Up" when the settlement TWAP ties the open, not as a coin flip. */
const testTieResolvesUp = () => {
  const outcome = calculateBoundedOutcome(100_000, { low: 100_000, high: 100_000, expected: 100_000 }, 0, "locked");
  assert.equal(outcome?.direction, "Up");
};

const testMarginRequirementBlocksThinEdges = () => {
  const bounds = { low: 100_001, high: 100_050, expected: 100_020 };
  assert.ok(calculateBoundedOutcome(100_000, bounds, 0, "locked"), "no margin required means a winner");
  assert.equal(calculateBoundedOutcome(100_000, bounds, 5, "locked"), null, "a 5bp floor must reject a 0.1bp edge");
};

const testSampleAtRespectsStaleness = () => {
  const points = [
    { timestampMs: 1_000, value: 10 },
    { timestampMs: 2_000, value: 20 },
    { timestampMs: 9_000, value: 90 },
  ];
  assert.equal(sampleAt(points, 2_500, 4_000)?.value, 20, "must take the last sample at or before the instant");
  assert.equal(sampleAt(points, 8_000, 4_000), null, "a sample older than the allowance is unusable");
  assert.equal(sampleAt(points, 500, 4_000), null, "no sample exists before the first point");
};

const testMeanBetweenCoversInclusiveRange = () => {
  const points = [
    { timestampMs: 1_000, value: 10 },
    { timestampMs: 2_000, value: 20 },
    { timestampMs: 3_000, value: 30 },
  ];
  assert.equal(meanBetween(points, 1_000, 3_000), 20);
  assert.equal(meanBetween(points, 4_000, 5_000), null);
  assert.throws(() => meanBetween(points, 3_000, 3_000), /positive width/);
};

const testBestAskIgnoresEmptyLevels = () => {
  assert.equal(getBestAsk({ asks: [{ price: 0.99, size: 0 }, { price: 0.995, size: 4 }] }), 0.995);
  assert.equal(getBestAsk({ asks: [] }), null);
};

const testOptionsValidation = () => {
  const defaults = getDefaultResolutionLockOptions();
  assert.equal(defaults.twapWindowSeconds, 60);
  assert.equal(defaults.enablePreCloseLock, false, "the risk-free phase must be the default");
  assert.equal(defaults.dryRun, true);

  assert.throws(
    () => parseResolutionLockOptions({ slugPrefixes: ["btc-updown-5m"], twapWindowSeconds: 45 }),
    /30 or 60/,
  );
  assert.throws(
    () => parseResolutionLockOptions({ slugPrefixes: ["btc-updown-5m"], postCloseStartSeconds: 20, postCloseEndSeconds: 10 }),
    /postCloseEndSeconds/,
  );
  // A lock cannot be attempted before any of the settlement window has been observed.
  assert.throws(
    () => parseResolutionLockOptions({
      slugPrefixes: ["btc-updown-5m"],
      enablePreCloseLock: true,
      preCloseStartSeconds: 90,
    }),
    /preCloseStartSeconds/,
  );
  assert.throws(() => parseResolutionLockOptions({ slugPrefixes: ["gold-updown-5m"] }), /unsupported/);

  const parsed = parseResolutionLockOptions({
    slugPrefixes: ["btc-updown-5m", "btc-updown-5m"],
    adverseMoveBpsPerSqrtSecond: { btc: 2 },
  });
  assert.deepEqual(parsed.slugPrefixes, ["btc-updown-5m"], "duplicate prefixes must collapse");
  assert.equal(parsed.adverseMoveBpsPerSqrtSecond.btc, 2);
  assert.equal(parsed.adverseMoveBpsPerSqrtSecond.eth, 1.5, "unspecified assets keep their default bound");
};

const createHarness = (book: Book) => {
  const orders: any[] = [];
  let twapHandler: ((tick: any) => void | Promise<void>) | null = null;
  let spotSubscriptions = 0;

  const client: any = {
    getWalletAddress: () => "0xtest",
    getUsdcBalance: async () => "1000",
    subScribeMarkets: async () => undefined,
    unsubScribeAllMarkets: () => undefined,
    claimAllClaimablePositions: async () => [],
    subscribeChainlinkTwap: async (_windowSeconds: number, _symbols: string[], callback: any) => {
      twapHandler = callback;
      return async () => { twapHandler = null; };
    },
    subscribeCryptoPrices: async () => {
      spotSubscriptions++;
      return async () => undefined;
    },
    getMarketBySlug: async (slug: string) => ({
      slug,
      conditionId: "0xcondition",
      outcomes: ["Up", "Down"],
      clobTokenIds: ["token-up", "token-down"],
    }),
    subscribeOrderBooks: async (tokenIds: string[], callback: any) => {
      for (const tokenId of tokenIds)
        await callback(tokenId, book, Date.now());
      return async () => undefined;
    },
    getOrderBook: async () => book,
    executeMarketOrder: async (options: any) => {
      orders.push(options);
      return { ok: true, makingAmount: String(options.amount), takingAmount: String(options.amount) };
    },
  };

  return {
    client,
    orders,
    emit: async (tick: any) => { await twapHandler?.(tick); },
    isSubscribed: () => twapHandler != null,
    getSpotSubscriptions: () => spotSubscriptions,
  };
};

/**
 * Drives the strategy across a real window boundary. A regression here means closed windows stopped
 * being recognised as settled, which is the one phase that carries no prediction risk.
 */
const testClosedWindowSettlesFromTwapStream = async () => {
  const harness = createHarness({ asks: [{ price: 0.9, size: 100 }] });
  const strategy = new ResolutionLockTrade(harness.client, {
    ...getDefaultResolutionLockOptions(),
    slugPrefixes: ["btc-updown-5m"],
    dryRun: true,
    postCloseStartSeconds: 0,
    postCloseEndSeconds: 25,
  });
  await strategy.start();
  assert.equal(harness.isSubscribed(), true);
  assert.equal(
    harness.getSpotSubscriptions(),
    0,
    "with both forecasting phases off the strategy must not open spot feeds it never reads",
  );

  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % TIMEFRAME);
  for (let timestamp = windowStart; timestamp <= windowStart + TIMEFRAME + 3; timestamp++) {
    await harness.emit({
      symbol: "btc/usd",
      timestamp: timestamp * TICK_MS,
      value: timestamp <= windowStart ? 100_000 : 100_500,
    });
  }

  const status = strategy.getStatus();
  assert.ok((status.baselinesCaptured as number) >= 1, "expected a baseline off the TWAP stream");
  assert.equal(status.settledEntries, 1, "a closed window must settle exactly once");
  assert.equal(status.lockedEntries, 0, "no forecast may be involved once the window has closed");
  assert.equal((status.lastEntry as any).direction, "Up");
  assert.equal((status.lastEntry as any).basis, "settled");
  assert.equal(status.skippedLateSettlement, 0);
  await strategy.stop();
};

const testFallingWindowSettlesDown = async () => {
  const harness = createHarness({ asks: [{ price: 0.9, size: 100 }] });
  const strategy = new ResolutionLockTrade(harness.client, {
    ...getDefaultResolutionLockOptions(),
    slugPrefixes: ["btc-updown-5m"],
    dryRun: true,
    postCloseStartSeconds: 0,
    postCloseEndSeconds: 25,
  });
  await strategy.start();

  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % TIMEFRAME);
  for (let timestamp = windowStart; timestamp <= windowStart + TIMEFRAME + 3; timestamp++) {
    await harness.emit({
      symbol: "btc/usd",
      timestamp: timestamp * TICK_MS,
      value: timestamp <= windowStart ? 100_000 : 99_500,
    });
  }

  assert.equal((strategy.getStatus().lastEntry as any).direction, "Down");
  await strategy.stop();
};

const testOpenWindowDoesNotSettle = async () => {
  const harness = createHarness({ asks: [{ price: 0.9, size: 100 }] });
  const strategy = new ResolutionLockTrade(harness.client, {
    ...getDefaultResolutionLockOptions(),
    slugPrefixes: ["btc-updown-5m"],
    dryRun: true,
  });
  await strategy.start();

  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % TIMEFRAME);
  for (let timestamp = windowStart; timestamp <= windowStart + 120; timestamp++) {
    await harness.emit({
      symbol: "btc/usd",
      timestamp: timestamp * TICK_MS,
      value: timestamp <= windowStart ? 100_000 : 100_500,
    });
  }

  const status = strategy.getStatus();
  assert.equal(status.settledEntries, 0, "an open window must not settle");
  assert.equal(status.lockedEntries, 0, "the pre-close phase is off by default");
  await strategy.stop();
};

const main = async () => {
  testStableSpotLeavesTwapUnchanged();
  testRollInDominatesByRemainingWeight();
  testBoundsWidenWithAdverseMove();
  testNoRemainingTimeCollapsesBounds();
  testBoundsRejectImpossibleInputs();
  testStraddlingBoundDeclaresNoWinner();
  testOneSidedBoundsDeclareWinners();
  testTieResolvesUp();
  testMarginRequirementBlocksThinEdges();
  testSampleAtRespectsStaleness();
  testMeanBetweenCoversInclusiveRange();
  testBestAskIgnoresEmptyLevels();
  testOptionsValidation();
  await testClosedWindowSettlesFromTwapStream();
  await testFallingWindowSettlesDown();
  await testOpenWindowDoesNotSettle();
  console.log("resolution-lock tests passed");
  process.exit(0);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
