import assert from "node:assert/strict";
import {
  calculateSettlementOutcome,
  getDefaultSettlementSweepOptions,
  SettlementSweepTrade,
} from "../strategies/settlement-sweep";
import { calculateTimeWeightedAverage } from "../strategies/oracle-market-maker";

const TIMEFRAME = 300;
const TICK_MS = 1000;

type Book = { asks: Array<{ price: number; size: number }> };

const testTerminalTickCannotReplaceTwap = () => {
  const end = 1_000_000;
  const points = [
    { timestampMs: end - 60_000, value: 99 },
    { timestampMs: end - 1_000, value: 101 },
    { timestampMs: end, value: 101 },
  ];
  const terminal = calculateTimeWeightedAverage(points, end - 60_000, end)!;
  assert.ok(terminal < 100, "the one-second closing spike must not replace the trailing TWAP");
  assert.equal(calculateSettlementOutcome(100, terminal, 0)?.direction, "Down");
};

/**
 * Drives the strategy through real Chainlink-style ticks so the window arithmetic in `evaluate` is
 * exercised end to end. A regression here means closed windows stopped settling.
 */
const createHarness = (book: Book) => {
  const orders: any[] = [];
  let orderBookFetches = 0;
  let chainlinkHandler: ((tick: any) => void | Promise<void>) | null = null;
  let binanceHandler: ((tick: any) => void | Promise<void>) | null = null;

  const client: any = {
    getWalletAddress: () => "0xtest",
    getUsdcBalance: async () => "1000",
    subScribeMarkets: async () => undefined,
    unsubScribeAllMarkets: () => undefined,
    claimAllClaimablePositions: async () => [],
    subscribeCryptoPrices: async (source: string, _symbols: string[], callback: any) => {
      if (source === "chainlink")
        chainlinkHandler = callback;
      else
        binanceHandler = callback;
      return async () => {
        if (source === "chainlink") chainlinkHandler = null;
        else binanceHandler = null;
      };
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
    getOrderBook: async () => {
      orderBookFetches++;
      return book;
    },
    executeMarketOrder: async (options: any) => {
      orders.push(options);
      return { ok: true, makingAmount: String(options.amount), takingAmount: String(options.amount) };
    },
  };

  return {
    client,
    orders,
    emit: async (tick: any) => { await chainlinkHandler?.(tick); },
    isSubscribed: () => chainlinkHandler != null && binanceHandler != null,
    getOrderBookFetches: () => orderBookFetches,
  };
};

const testClosedWindowSettles = async () => {
  const harness = createHarness({ asks: [{ price: 0.9, size: 100 }] });
  const options = {
    ...getDefaultSettlementSweepOptions(),
    slugPrefixes: ["btc-updown-5m"],
    dryRun: true,
    sweepStartSeconds: 0,
    sweepEndSeconds: 25,
  };
  const strategy = new SettlementSweepTrade(harness.client, options);
  await strategy.start();
  assert.equal(harness.isSubscribed(), true);

  // Align to a window boundary so `windowStart` is exactly a multiple of the timeframe.
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % TIMEFRAME);
  // Feed the trailing TWAP window that precedes the window open, then a rising window.
  const from = windowStart - options.twapWindowSeconds;
  for (let timestamp = from; timestamp <= windowStart + TIMEFRAME + 5; timestamp++) {
    await harness.emit({
      symbol: "btc/usd",
      timestamp: timestamp * TICK_MS,
      value: timestamp <= windowStart ? 100_000 : 100_500,
    });
  }

  const status = strategy.getStatus();
  assert.ok((status.baselinesCaptured as number) >= 1, "expected a baseline to be captured");
  assert.equal(status.settlementsSeen, 1, "closed window must settle exactly once");
  assert.equal(
    (status.lastSettlement as any).direction,
    "Up",
    "a rising window must settle Up",
  );
  assert.equal(status.skippedLateSettlement, 0);
  assert.equal(harness.getOrderBookFetches(), 0, "first sweep should use the pushed book snapshot");
  await strategy.stop();
};

const testOpenWindowDoesNotSettle = async () => {
  const harness = createHarness({ asks: [{ price: 0.9, size: 100 }] });
  const strategy = new SettlementSweepTrade(harness.client, {
    ...getDefaultSettlementSweepOptions(),
    slugPrefixes: ["btc-updown-5m"],
    dryRun: true,
  });
  await strategy.start();

  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % TIMEFRAME);
  // Stop halfway through the window: nothing has closed, so nothing may settle.
  for (let timestamp = windowStart - 60; timestamp <= windowStart + 120; timestamp++) {
    await harness.emit({
      symbol: "btc/usd",
      timestamp: timestamp * TICK_MS,
      value: timestamp <= windowStart ? 100_000 : 100_500,
    });
  }

  assert.equal(strategy.getStatus().settlementsSeen, 0, "an open window must not settle");
  await strategy.stop();
};

const main = async () => {
  testTerminalTickCannotReplaceTwap();
  await testClosedWindowSettles();
  await testOpenWindowDoesNotSettle();
  console.log("settlement-sweep window tests passed");
  process.exit(0);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
