import assert from "node:assert/strict";
import { parseCopyTradeOptions } from "../routes/trade-options";
import { CopyTrade, CopyTradeOptions } from "../strategies/copy-trade";
import { normalizeTokenId } from "../utils/positionResolution";
import { planCappedBuy } from "../utils/tradeSize";

const UP = "1001";
const DOWN = "1002";
const SLUG = "btc-updown-5m-1789344900";
const FOLLOWER = "0xa4f844fc93bb479ea3f356b43839b0be4055e6a0";

/**
 * Polymarket's price feed returns the best BID for `BUY` and the best ASK for `SELL`; this was
 * checked against live order books. The harness keys prices the same way, so a test that gets the
 * sides backwards fails here rather than in production.
 */
const quotes = (tokenId: string, { bid, ask }: { bid: number; ask: number }) => ({
  [`${tokenId}:BUY`]: bid,
  [`${tokenId}:SELL`]: ask,
});

/** btc-updown-5m-1789344900: 500 shares requested, 4c slippage over a 1c ask, $6 cap. */
const testIncidentBookFillsTheWholeCopy = () => {
  assert.deepEqual(planCappedBuy([{ price: "0.01", size: "2000" }], 500, 0.05, 6), { size: 500, price: 0.01 });
};

/**
 * 200 shares at 1c and 1000 at 3c. Reaching 500 needs the 3c level, where $6 only guarantees 200,
 * so the plan keeps the cheaper limit: the same 200 shares, with no fill allowed above 1c.
 */
const testThinBookKeepsTheGuaranteedCap = () => {
  const asks = [{ price: 0.03, size: 1000 }, { price: 0.01, size: 200 }];
  assert.deepEqual(planCappedBuy(asks, 500, 0.05, 6), { size: 200, price: 0.01 });
  assert.deepEqual(planCappedBuy(asks, 500, 0.05, 0), { size: 500, price: 0.03 }, "no cap reaches the target");
  assert.equal(planCappedBuy([{ price: 0.07, size: 1000 }], 500, 0.05, 6), null, "nothing within the slippage bound");
};

const testNewOptions = () => {
  const base = {
    followingAddresses: FOLLOWER,
    followingSlugPrefixes: ["btc-updown-5m"],
    tradeMultiplier: 0.5,
    maxSingleTradeUsdcSize: 6,
    slippage: 0.04,
    claimSeconds: 300,
    makerOrderTtlSeconds: 5,
  };
  const defaults = parseCopyTradeOptions(base);
  assert.equal(defaults.sizingMode, "shares", "existing sessions keep share sizing");
  assert.equal(defaults.maxLossUsdc, 0);
  assert.equal(defaults.riskCheckSeconds, 15);
  assert.equal(parseCopyTradeOptions({ ...base, sizingMode: " USDC " }).sizingMode, "usdc");
  assert.throws(() => parseCopyTradeOptions({ ...base, sizingMode: "notional" }), /sizingMode/);
  assert.throws(() => parseCopyTradeOptions({ ...base, maxLossUsdc: -1 }), /maxLossUsdc/);
  assert.throws(() => parseCopyTradeOptions({ ...base, riskCheckSeconds: 0 }), /riskCheckSeconds/);
};

type HarnessOptions = {
  asks?: Array<{ price: string | number; size: string | number }>;
  prices?: Record<string, number>;
  shares?: Record<string, number>;
  collateral?: number;
  winner?: number | null;
};

const createHarness = (overrides: Partial<CopyTradeOptions>, setup: HarnessOptions = {}) => {
  const world = {
    asks: setup.asks ?? [{ price: "0.01", size: "2000" }],
    // Default book: a 1c ask and no bids, as on the losing side of a settling up/down market.
    prices: setup.prices ?? quotes(UP, { bid: 0, ask: 0.01 }),
    shares: setup.shares ?? {},
    collateral: setup.collateral ?? 100,
    winner: setup.winner ?? null,
    collateralFails: false,
  };
  const calls = { limitOrders: [] as any[], marketOrders: [] as any[], bookReads: 0, cancelAll: 0, collateralReads: 0 };
  const client: any = {
    getWalletAddress: () => "0xme",
    unsubScribeAllMarkets: () => undefined,
    getMarketByAssetId: async () => ({
      slug: SLUG,
      conditionId: "0xcondition",
      outcomes: ["Up", "Down"],
      clobTokenIds: [UP, DOWN],
      orderPriceMinTickSize: 0.01,
      orderMinSize: 5,
    }),
    getPriceByAssetId: (tokenId: string, side: string) => world.prices[`${tokenId}:${side}`] ?? -1,
    getOrderBook: async () => {
      calls.bookReads++;
      return { asks: world.asks };
    },
    executeOrder: async (options: any) => {
      calls.limitOrders.push(options);
      return { ok: true, status: "matched" };
    },
    executeMarketOrder: async (options: any) => {
      calls.marketOrders.push(options);
      return { ok: true, status: "matched" };
    },
    getShareBalances: async (ids: string[]) =>
      new Map(ids.map(id => [normalizeTokenId(id), world.shares[id] ?? 0])),
    getCollateralBalances: async () => {
      calls.collateralReads++;
      if (world.collateralFails)
        throw new Error("rpc down");
      return { collateral: world.collateral, legacyUsdcE: 0, total: world.collateral };
    },
    getWinningOutcomeIndex: async () => world.winner,
    cancelAllOrders: async () => {
      calls.cancelAll++;
    },
  };
  const options: CopyTradeOptions = {
    mode: "taker",
    signalSource: "logs",
    sizingMode: "shares",
    makerOrderTtlSeconds: 5,
    followingAddresses: FOLLOWER,
    followingSlugPrefixes: ["btc-updown-5m"],
    tradeMultiplier: 0.5,
    maxSingleTradeUsdcSize: 6,
    slippage: 0.04,
    claimSeconds: 300,
    maxLossUsdc: 0,
    riskCheckSeconds: 15,
    ...overrides,
  };
  const trade = new CopyTrade(client, options);
  const state = trade as any;
  state.running = true;
  return { trade, state, world, calls };
};

const settle = async () => {
  for (let index = 0; index < 5; index++)
    await new Promise(resolve => setTimeout(resolve, 10));
};

let fillCounter = 0;
const followerFill = (state: any, side: 0 | 1, size: number, price: number, tokenId: string = UP) => {
  state.onFillsDetected(`0x${(++fillCounter).toString(16).padStart(64, "0")}`, [{
    source: FOLLOWER,
    role: "taker",
    orderIndex: 0,
    tokenId,
    side,
    usdcSize: size * price,
    size,
    price,
  }], "logs");
};

/** The 00:19 event, replayed: the copy must be the full 500 shares. */
const testShareSizingNoLongerCapsAtTheSlippageBound = async () => {
  const { state, calls } = createHarness({ sizingMode: "shares" });
  followerFill(state, 0, 1000, 0.01);
  await settle();
  assert.equal(calls.bookReads, 1, "a binding cap reads the book once");
  assert.equal(calls.limitOrders.length, 1);
  assert.equal(calls.limitOrders[0].size, 500, "1000 followed shares at tradeMultiplier 0.5");
  assert.equal(calls.limitOrders[0].price, 0.01, "priced at the ask it needs, not the 0.05 slippage bound");
  assert.ok(calls.limitOrders[0].size * calls.limitOrders[0].price <= 6 + 1e-9, "the $6 cap still bounds the spend");
};

const testShareSizingSkipsTheBookWhenTheCapDoesNotBind = async () => {
  const { state, calls } = createHarness({ sizingMode: "shares", tradeMultiplier: 0.1 });
  followerFill(state, 0, 1000, 0.01);
  await settle();
  assert.equal(calls.bookReads, 0, "100 shares at the 0.05 bound is $5, inside the cap");
  assert.equal(calls.limitOrders[0].size, 100);
  assert.equal(calls.limitOrders[0].price, 0.05);
};

/**
 * A taker BUY crosses the ask, not the bid. With a 40c bid and a 45c ask, 2c of slippage must give
 * a 47c limit; reading the bid gave 42c, which sits under the ask and never fills.
 */
const testTakerBuyIsAnchoredToTheAsk = async () => {
  const { state, calls } = createHarness(
    { sizingMode: "shares", tradeMultiplier: 1, maxSingleTradeUsdcSize: 0, slippage: 0.02 },
    { prices: quotes(UP, { bid: 0.4, ask: 0.45 }) },
  );
  followerFill(state, 0, 100, 0.45);
  await settle();
  assert.equal(calls.limitOrders[0].price, 0.47);
};

const testTakerSellIsAnchoredToTheBid = async () => {
  const { state, calls } = createHarness(
    { sizingMode: "shares", tradeMultiplier: 1, maxSingleTradeUsdcSize: 0, slippage: 0.02 },
    { prices: quotes(UP, { bid: 0.4, ask: 0.45 }) },
  );
  followerFill(state, 1, 100, 0.4);
  await settle();
  assert.equal(calls.limitOrders[0].side, "SELL");
  assert.equal(calls.limitOrders[0].price, 0.38);
};

/** Nothing to buy from means nothing to copy, rather than an order sized for "Infinity" shares. */
const testNoAskMeansNoBuy = async () => {
  const { state, calls } = createHarness({ sizingMode: "usdc" }, { prices: quotes(UP, { bid: 0.2, ask: 0 }) });
  followerFill(state, 0, 1000, 0.01);
  await settle();
  assert.equal(calls.limitOrders.length + calls.marketOrders.length, 0);
  assert.equal(state.mergedSignals.size, 0, "the signal is dropped, not carried into the next copy");
};

/**
 * btc-updown-5m-1789370100, replayed: the follower paid $10 for 1000 shares at 1c and the copy runs
 * at 0.2. The copy is $2 of notional, 200 shares at 1c, with the taker fee on top. Folding the fee
 * into the $2 bought 188.
 */
const testUsdcSizingBuysTheFollowersNotional = async () => {
  const { state, calls } = createHarness(
    { sizingMode: "usdc", tradeMultiplier: 0.2, slippage: 0.1, maxSingleTradeUsdcSize: 30 },
  );
  followerFill(state, 0, 1000, 0.01);
  await settle();
  assert.equal(calls.limitOrders.length, 0);
  assert.equal(calls.marketOrders.length, 1);
  const order = calls.marketOrders[0];
  assert.equal(order.amount, 2);
  assert.equal(order.maxSpend, undefined, "the fee is paid on top, not taken out of the $2");
  assert.equal(order.maxPrice, 0.11, "1c ask plus 10c slippage caps the price, not the size");
  assert.equal(order.side, "BUY");
  assert.equal(order.orderType, "FAK");
  assert.equal(calls.bookReads, 0);
};

const testUsdcSizingRespectsTheCap = async () => {
  const { state, calls } = createHarness({ sizingMode: "usdc" });
  followerFill(state, 0, 2000, 0.01);
  await settle();
  assert.equal(calls.marketOrders[0].amount, 6, "$20 x 0.5 = $10, capped at $6");
};

/** A USDC-sized position can be smaller than the follower's fraction; never sell more than is held. */
const testUsdcSellsAreClampedToHoldings = async () => {
  const book = quotes(UP, { bid: 0.5, ask: 0.51 });
  const held = createHarness({ sizingMode: "usdc" }, { prices: book, shares: { [UP]: 120 } });
  followerFill(held.state, 1, 1000, 0.5);
  await settle();
  assert.equal(held.calls.limitOrders.length, 1);
  assert.equal(held.calls.limitOrders[0].side, "SELL");
  assert.equal(held.calls.limitOrders[0].size, 120, "500 requested, 120 held");
  assert.equal(held.calls.limitOrders[0].price, 0.46, "50c bid minus 4c slippage");

  const empty = createHarness({ sizingMode: "usdc" }, { prices: book, shares: {} });
  followerFill(empty.state, 1, 1000, 0.5);
  await settle();
  assert.equal(empty.calls.limitOrders.length, 0, "nothing held, nothing sold");
};

/** Drawdown measured on-chain trips the limit, cancels everything, and blocks later copies. */
const testLossLimitHaltsOnOnChainDrawdown = async () => {
  const { state, world, calls } = createHarness(
    { maxLossUsdc: 25 },
    { collateral: 100, prices: quotes(UP, { bid: 0.4, ask: 0.6 }) },
  );
  await state.startLossLimit();
  assert.equal(state.startingEquity, 100);
  state.trackPosition({ conditionId: "0xcondition" }, UP, 0, 0.5);

  world.collateral = 80;
  world.shares[UP] = 40;
  await state.enforceLossLimit();
  assert.equal(state.haltReason, null, "40 shares at a 0.50 mid keep equity at 100");

  world.prices = quotes(UP, { bid: 0.1, ask: 0.2 });
  world.collateral = 70;
  await state.enforceLossLimit();
  assert.equal(state.haltReason, null, "equity 76 is a 24 drawdown, under 25");

  world.collateral = 69;
  await state.enforceLossLimit();
  assert.match(String(state.haltReason), /loss limit reached/);
  assert.equal(calls.cancelAll, 1, "every open order is cancelled");
  assert.equal(state.running, false, "the strategy stops and does not restart itself");

  state.running = true;
  world.prices = quotes(UP, { bid: 0, ask: 0.01 });
  followerFill(state, 0, 1000, 0.01);
  await settle();
  assert.equal(calls.limitOrders.length + calls.marketOrders.length, 0, "no order after a halt");
  state.running = false;
};

/** A position with asks but no bid cannot be sold, so it counts for nothing. */
const testUnsellablePositionIsMarkedAtZero = async () => {
  const { state } = createHarness(
    { maxLossUsdc: 1000 },
    { collateral: 50, prices: quotes(UP, { bid: 0, ask: 0.01 }), shares: { [UP]: 10 } },
  );
  state.trackPosition({ conditionId: "0xcondition" }, UP, 0, 0.5);
  assert.equal(await state.measureEquity(), 50);
};

/** Once the book is gone the chain's payout decides the mark, not the last price seen. */
const testSettledPositionsAreMarkedByTheChain = async () => {
  const lost = createHarness({ maxLossUsdc: 1000 }, { collateral: 50, prices: {}, shares: { [UP]: 10 }, winner: 1 });
  lost.state.trackPosition({ conditionId: "0xcondition" }, UP, 0, 0.9);
  assert.equal(await lost.state.measureEquity(), 50, "a settled loser is worth nothing");

  const won = createHarness({ maxLossUsdc: 1000 }, { collateral: 50, prices: {}, shares: { [UP]: 10 }, winner: 0 });
  won.state.trackPosition({ conditionId: "0xcondition" }, UP, 0, 0.1);
  assert.equal(await won.state.measureEquity(), 60, "a settled winner is worth $1 a share");
};

const testLossLimitRefusesToStartBlind = async () => {
  const blind = createHarness({ maxLossUsdc: 25 });
  blind.world.collateralFails = true;
  await assert.rejects(() => blind.state.startLossLimit(), /refusing to trade/);
  blind.state.clearRiskTimer();

  const disabled = createHarness({ maxLossUsdc: 0 });
  await disabled.state.startLossLimit();
  assert.equal(disabled.calls.collateralReads, 0, "a disabled limit takes no baseline");
  disabled.state.clearRiskTimer();
};

const main = async () => {
  testIncidentBookFillsTheWholeCopy();
  testThinBookKeepsTheGuaranteedCap();
  testNewOptions();
  await testShareSizingNoLongerCapsAtTheSlippageBound();
  await testShareSizingSkipsTheBookWhenTheCapDoesNotBind();
  await testTakerBuyIsAnchoredToTheAsk();
  await testTakerSellIsAnchoredToTheBid();
  await testNoAskMeansNoBuy();
  await testUsdcSizingBuysTheFollowersNotional();
  await testUsdcSizingRespectsTheCap();
  await testUsdcSellsAreClampedToHoldings();
  await testLossLimitHaltsOnOnChainDrawdown();
  await testUnsellablePositionIsMarkedAtZero();
  await testSettledPositionsAreMarkedByTheChain();
  await testLossLimitRefusesToStartBlind();
  console.log("copy trade sizing and risk tests passed");
  process.exit(0);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
