import assert from "node:assert/strict";
import { getDefaultMomentumTradeOptions, MomentumTrade } from "../strategies/momentum-trade";
import { getDefaultPairedArbitrageOptions, PairedArbitrageTrade } from "../strategies/paired-arbitrage";
import { getBestAsk, getBestBid } from "../utils/quotes";

const UP = "token-up";
const DOWN = "token-down";

/**
 * Prices keyed the way Polymarket's feed actually keys them, which was checked against live order
 * books: `BUY` returns the best bid and `SELL` the best ask.
 */
const feed = (books: Record<string, { bid: number; ask: number }>) => {
  const prices: Record<string, number> = {};
  for (const [tokenId, { bid, ask }] of Object.entries(books)) {
    prices[`${tokenId}:BUY`] = bid;
    prices[`${tokenId}:SELL`] = ask;
  }
  return (tokenId: string, side: string) => prices[`${tokenId}:${side}`] ?? -1;
};

const market = {
  slug: "btc-updown-5m-1",
  conditionId: "0xcondition",
  outcomes: ["Up", "Down"],
  clobTokenIds: [UP, DOWN],
  orderMinSize: 5,
  orderPriceMinTickSize: 0.01,
};

const createClient = (books: Record<string, { bid: number; ask: number }>) => {
  const calls = { marketOrders: [] as any[], limitOrders: [] as any[] };
  const client: any = {
    getWalletAddress: () => "0xme",
    getMarketBySlug: async () => market,
    getPriceByAssetId: feed(books),
    executeMarketOrder: async (options: any) => {
      calls.marketOrders.push(options);
      return { ok: true, status: "matched" };
    },
    executeOrder: async (options: any) => {
      calls.limitOrders.push(options);
      return { ok: true, status: "live", orderId: `order-${calls.limitOrders.length}` };
    },
  };
  return { client, calls };
};

const testHelpersReadTheRightSide = () => {
  const source = { getPriceByAssetId: feed({ [UP]: { bid: 0.4, ask: 0.45 } }) };
  assert.equal(getBestBid(source, UP), 0.4);
  assert.equal(getBestAsk(source, UP), 0.45);
  assert.equal(getBestAsk(source, "unknown"), -1, "an unpolled token keeps the feed's -1");
};

const runMomentum = async (book: { bid: number; ask: number }) => {
  const { client, calls } = createClient({ [UP]: book });
  const strategy = new MomentumTrade(client, { ...getDefaultMomentumTradeOptions(), dryRun: false });
  const state = strategy as any;
  state.running = true;
  await state.executeSignal(market.slug, { direction: "Up", movementBps: 10 }, 100_000, 60, state.runVersion);
  return calls;
};

/**
 * Momentum's entry range (0.35-0.75 by default) and its max price are about the ask. A 30c bid under
 * a 40c ask is a valid entry at up to 42c; the bid alone would have been filtered out as too cheap.
 */
const testMomentumEntersOnTheAsk = async () => {
  const valid = await runMomentum({ bid: 0.3, ask: 0.4 });
  assert.equal(valid.marketOrders.length, 1);
  // 0.40 + 0.02 is not exactly 0.42 in floating point; the SDK rounds the max price to the tick.
  assert.ok(Math.abs(valid.marketOrders[0].maxPrice - 0.42) < 1e-9, "40c ask plus 2c slippage");

  const tooExpensive = await runMomentum({ bid: 0.5, ask: 0.8 });
  assert.equal(tooExpensive.marketOrders.length, 0, "an 80c ask is above the 75c limit whatever the bid is");

  const noAsks = await runMomentum({ bid: 0.5, ask: 0 });
  assert.equal(noAsks.marketOrders.length, 0, "nothing to buy from");
};

const runPairedArbitrage = async (
  executionMode: "maker" | "taker",
  books: Record<string, { bid: number; ask: number }>,
) => {
  const { client, calls } = createClient(books);
  const strategy = new PairedArbitrageTrade(client, {
    ...getDefaultPairedArbitrageOptions(),
    executionMode,
    dryRun: false,
    // The whole five-minute window, so the test does not depend on the clock.
    entryStartSeconds: 0,
    entryEndSeconds: 299,
  });
  const state = strategy as any;
  state.running = true;
  await state.evaluatePrefix("btc-updown-5m", state.runVersion);
  return calls;
};

/**
 * Buying both sides costs the two asks. 40c bids under 52c asks look like an 80c pair, but the
 * pair really costs $1.04 and is no arbitrage at all.
 */
const testTakerPairIsCostedAtTheAsks = async () => {
  const noEdge = await runPairedArbitrage("taker", {
    [UP]: { bid: 0.4, ask: 0.52 },
    [DOWN]: { bid: 0.4, ask: 0.52 },
  });
  assert.equal(noEdge.marketOrders.length, 0, "a $1.04 pair is not an opportunity");

  const edge = await runPairedArbitrage("taker", {
    [UP]: { bid: 0.4, ask: 0.45 },
    [DOWN]: { bid: 0.4, ask: 0.45 },
  });
  assert.equal(edge.marketOrders.length, 2);
  assert.deepEqual(edge.marketOrders.map(order => order.maxPrice), [0.45, 0.45], "each leg may fill up to its ask");
};

/** A maker pair joins the bids; a post-only buy at the ask would cross and be rejected. */
const testMakerPairJoinsTheBids = async () => {
  const calls = await runPairedArbitrage("maker", {
    [UP]: { bid: 0.4, ask: 0.45 },
    [DOWN]: { bid: 0.4, ask: 0.45 },
  });
  assert.equal(calls.limitOrders.length, 2);
  assert.deepEqual(calls.limitOrders.map(order => order.price), [0.4, 0.4]);
  assert.ok(calls.limitOrders.every(order => order.postOnly === true && order.side === "BUY"));
};

const main = async () => {
  testHelpersReadTheRightSide();
  await testMomentumEntersOnTheAsk();
  await testTakerPairIsCostedAtTheAsks();
  await testMakerPairJoinsTheBids();
  console.log("best quote tests passed");
  process.exit(0);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
