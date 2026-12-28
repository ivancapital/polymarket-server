import assert from "assert";
import { BUY_SIDE, SELL_SIDE } from "../models/enums";
import { copyTradeOptionsRequireRestart, parseCopyTradeOptions } from "../routes/trade-options";
import { CopyTrade, getCopyTradeExecutionPrice } from "../strategies/copy-trade";

const base = parseCopyTradeOptions({
  mode: "taker",
  makerOrderTtlSeconds: 5,
  followingAddresses: "0x1111111111111111111111111111111111111111",
  followingSlugPrefixes: ["btc-updown-5m"],
  tradeMultiplier: 0.1,
  maxSingleTradeUsdcSize: 30,
  slippage: 0.02,
  claimSeconds: 300,
});

assert.equal(copyTradeOptionsRequireRestart(base, { ...base, tradeMultiplier: 0.2 }), false);
assert.equal(copyTradeOptionsRequireRestart(base, { ...base, makerOrderTtlSeconds: 10 }), false);
assert.equal(copyTradeOptionsRequireRestart(base, { ...base, mode: "maker" }), true);
assert.equal(copyTradeOptionsRequireRestart(base, {
  ...base,
  followingSlugPrefixes: ["eth-updown-5m"],
}), true);

// Maker mode keeps the follower's price and rounds only in our favor.
assert.equal(getCopyTradeExecutionPrice("maker", 0.531, 0.60, 0.02, 0.01, BUY_SIDE), 0.53);
assert.equal(getCopyTradeExecutionPrice("maker", 0.539, 0.40, 0.02, 0.01, SELL_SIDE), 0.54);
assert.equal(getCopyTradeExecutionPrice("maker", 0.55, 0.50, 0.02, 0.01, BUY_SIDE), 0.49);
assert.equal(getCopyTradeExecutionPrice("maker", 0.45, 0.50, 0.02, 0.01, SELL_SIDE), 0.51);
// Taker mode preserves the existing current-price plus slippage behavior.
assert.equal(getCopyTradeExecutionPrice("taker", 0.40, 0.50, 0.02, 0.01, BUY_SIDE), 0.52);
assert.equal(getCopyTradeExecutionPrice("taker", 0.60, 0.50, 0.02, 0.01, SELL_SIDE), 0.48);

let canceledOrderId = "";
const fakeTrade: any = Object.create(CopyTrade.prototype);
fakeTrade.client = {
  executeOrder: async () => ({ ok: true, status: "live", orderId: "maker-order-1" }),
  cancelOrder: async (orderId: string) => {
    canceledOrderId = orderId;
    return { canceled: [orderId], notCanceled: {} };
  },
};
fakeTrade.running = true;
fakeTrade.options = { makerOrderTtlSeconds: 0.01, maxSingleTradeUsdcSize: 30 };
fakeTrade.liveMakerOrderIds = new Set<string>();
fakeTrade.makerOrderTimers = new Map<string, NodeJS.Timeout>();

await fakeTrade.executeCopyOrder({ postOnly: true }, "test maker order");
assert.equal(fakeTrade.liveMakerOrderIds.has("maker-order-1"), true);
await new Promise(resolve => setTimeout(resolve, 30));
assert.equal(canceledOrderId, "maker-order-1");
assert.equal(fakeTrade.liveMakerOrderIds.size, 0);

const attemptedPrices: number[] = [];
const requestedPriceSides: string[] = [];
const retryTrade: any = Object.create(CopyTrade.prototype);
retryTrade.client = {
  executeOrder: async (options: any) => {
    attemptedPrices.push(options.price);
    if (attemptedPrices.length === 1)
      throw new Error("invalid post-only order: order crosses book");
    return { ok: true, status: "live", orderId: "maker-order-2" };
  },
  getPriceByAssetId: (_tokenId: string, side: string) => {
    requestedPriceSides.push(side);
    return 0.50;
  },
  cancelOrder: async (orderId: string) => ({ canceled: [orderId], notCanceled: {} }),
};
retryTrade.running = true;
retryTrade.options = { makerOrderTtlSeconds: 0.01, maxSingleTradeUsdcSize: 30 };
retryTrade.liveMakerOrderIds = new Set<string>();
retryTrade.makerOrderTimers = new Map<string, NodeJS.Timeout>();
await retryTrade.executeCopyOrder({
  tokenId: "token",
  price: 0.55,
  side: BUY_SIDE,
  size: 10,
  tickSize: 0.01,
  postOnly: true,
}, "test crossing retry");
assert.deepEqual(attemptedPrices, [0.55, 0.49]);
assert.deepEqual(requestedPriceSides, [SELL_SIDE]);
await new Promise(resolve => setTimeout(resolve, 30));

let timeoutCancelCalls = 0;
const uncertainCancelTrade: any = Object.create(CopyTrade.prototype);
uncertainCancelTrade.client = {
  cancelOrder: async () => {
    timeoutCancelCalls++;
    const error = new Error("Request timed out: DELETE https://clob.polymarket.com/order");
    error.name = "TransportError";
    throw error;
  },
  getOrder: async () => ({ status: "CANCELED" }),
};
uncertainCancelTrade.liveMakerOrderIds = new Set<string>(["uncertain-order"]);
uncertainCancelTrade.makerOrderTimers = new Map<string, NodeJS.Timeout>();
await uncertainCancelTrade.cancelMakerOrder("uncertain-order", "test uncertain cancellation");
assert.equal(timeoutCancelCalls, 1);
assert.equal(uncertainCancelTrade.liveMakerOrderIds.size, 0);
assert.equal(uncertainCancelTrade.makerOrderTimers.size, 0);

console.log("copy trade mode tests passed");
process.exit(0);
