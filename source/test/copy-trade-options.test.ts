import assert from "assert";
import { parseCopyTradeOptions } from "../routes/trade-options";

const options = parseCopyTradeOptions({
  mode: "MAKER",
  makerOrderTtlSeconds: "5",
  followingAddresses: " 0x1111111111111111111111111111111111111111 ",
  followingSlugPrefixes: [" btc-updown-5m "],
  tradeMultiplier: "0.5",
  maxSingleTradeUsdcSize: 0,
  slippage: "0.02",
  claimSeconds: 200,
});

assert.equal(options.mode, "maker");
assert.equal(options.makerOrderTtlSeconds, 5);
assert.equal(options.followingAddresses, "0x1111111111111111111111111111111111111111");
assert.deepEqual(options.followingSlugPrefixes, ["btc-updown-5m"]);
assert.equal(options.tradeMultiplier, 0.5);
assert.equal(options.maxSingleTradeUsdcSize, 0);
assert.equal(options.slippage, 0.02);
assert.equal(options.claimSeconds, 200);

assert.throws(() => parseCopyTradeOptions({ ...options, followingAddresses: "invalid" }));
assert.throws(() => parseCopyTradeOptions({ ...options, maxSingleTradeUsdcSize: -1 }));
assert.throws(() => parseCopyTradeOptions({ ...options, tradeMultiplier: 0 }));
assert.throws(() => parseCopyTradeOptions({ ...options, mode: "hybrid" }));
assert.throws(() => parseCopyTradeOptions({ ...options, makerOrderTtlSeconds: 0 }));

const takerOptions = parseCopyTradeOptions({ ...options, mode: undefined });
assert.equal(takerOptions.mode, "taker");

console.log("copy trade option tests passed");
