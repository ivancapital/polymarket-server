import assert from "assert";
import { CopyTrade, CopyTradeOptions } from "../strategies/copy-trade";

const follower = "0x1111111111111111111111111111111111111111";
const options: CopyTradeOptions = {
  mode: "taker",
  makerOrderTtlSeconds: 5,
  followingAddresses: follower,
  followingSlugPrefixes: ["btc-updown-5m"],
  tradeMultiplier: 0.1,
  maxSingleTradeUsdcSize: 20,
  slippage: 0.01,
  claimSeconds: 300,
};

let subscribeCount = 0;
let releaseCount = 0;
const mempool = {
  subscribe: () => {
    subscribeCount++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseCount++;
      }
    };
  },
};

let activities: any[] = [];
let activityError: Error = null;
const client = {
  getActivities: async () => {
    if (activityError)
      throw activityError;
    return activities;
  },
};

// Environment values are intentionally assigned after importing CopyTrade.
// They must be read when the strategy instance is constructed, not on import.
process.env.MEMPOOL_IDLE_SECONDS = "10";
process.env.FOLLOWER_ACTIVITY_POLL_SECONDS = "5";
process.env.ACTIVITY_POLL_FAILURES_BEFORE_RESUME = "3";
const trade = new CopyTrade(client as any, options, mempool as any);
const state = trade as any;
assert.equal(state.mempoolIdleTimeoutMs, 10_000);
assert.equal(state.followerActivityPollMs, 5_000);
state.running = true;
state.releaseMempoolSubscription = mempool.subscribe();

state.enterIdleMempoolMode();
assert.equal(releaseCount, 1);
assert.equal(state.releaseMempoolSubscription, null);

activities = [{
  id: "0xactivity",
  source: follower,
  slug: "btc-updown-5m-123",
  timestamp: state.idleActivityStartTimestamp,
}];
await state.pollFollowerActivity();

assert.equal(subscribeCount, 2);
assert.equal(typeof state.releaseMempoolSubscription, "function");
assert.equal(state.activityPollFailureCount, 0);

state.enterIdleMempoolMode();
activityError = new Error("temporary activity API failure");
await state.pollFollowerActivity();
await state.pollFollowerActivity();
await state.pollFollowerActivity();

assert.equal(subscribeCount, 3);
assert.equal(typeof state.releaseMempoolSubscription, "function");
assert.equal(state.activityPollFailureCount, 0);

state.running = false;
state.clearActivityMonitor();
state.releaseMempoolSubscription();

console.log("copy trade idle mempool tests passed");
process.exit(0);
