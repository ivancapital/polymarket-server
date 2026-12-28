import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { copyTradeOptionsRequireRestart, parseCopyTradeOptions } from "../routes/trade-options";
import { V2_EXCHANGE_ADDRESSES } from "../services/follower-logs";
import { CopyTrade, CopyTradeOptions } from "../strategies/copy-trade";
import { decodeV2OrderFilledFill, V2_ORDER_FILLED_TOPIC } from "../utils/contract";

/**
 * One real V2 match captured from Polygon, with Polymarket's own RTDS record of each fill. A taker
 * bought 1000 Up shares against two resting orders: a seller of 90 Up and a buyer of 910 Down, whose
 * USDC was minted into the complementary pair. Every fill is a separate `OrderFilled` log in the
 * same transaction, and the seller's log names the taker as its indexed `taker`.
 */
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v2-order-filled.json", import.meta.url), "utf8"));
const { takerBuy, makerSell, makerBuy } = fixture.fixtures;
const MATCH_TX = String(takerBuy.log.transactionHash).toLowerCase();
const UP_TOKEN = String(takerBuy.rtds.asset);
const DOWN_TOKEN = String(makerBuy.rtds.asset);
const SLUG = "btc-updown-5m-1789326900";

const closeTo = (actual: number, expected: number, context: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${context}: expected ${expected}, got ${actual}`);

const testFixtureIsOneMatch = () => {
  for (const sample of [makerSell, makerBuy])
    assert.equal(String(sample.log.transactionHash).toLowerCase(), MATCH_TX);
  assert.equal(takerBuy.counterpartyLog.logIndex, makerSell.log.logIndex, "the taker's counterparty is the seller");
  assert.equal(String(makerSell.rtds.asset), UP_TOKEN);
  assert.notEqual(DOWN_TOKEN, UP_TOKEN);
};

const testTopicAndExchangesMatchChain = () => {
  assert.equal(V2_ORDER_FILLED_TOPIC, String(takerBuy.log.topics[0]).toLowerCase());
  assert.deepEqual([...V2_EXCHANGE_ADDRESSES].sort(), [...fixture.exchanges].sort());
};

/** The decoded fill has to be exactly what Polymarket itself reports for that wallet. */
const testDecodedFillsMatchPolymarket = () => {
  const cases: Array<[string, any, "taker" | "maker"]> = [
    ["takerBuy", takerBuy, "taker"],
    ["makerSell", makerSell, "maker"],
    ["makerBuy", makerBuy, "maker"],
  ];
  for (const [name, sample, role] of cases) {
    const fill = decodeV2OrderFilledFill(sample.log, [sample.wallet], V2_EXCHANGE_ADDRESSES);
    assert.ok(fill, `${name} must decode`);
    assert.equal(fill.side, sample.rtds.side === "BUY" ? 0 : 1, `${name} side`);
    assert.equal(fill.tokenId, String(sample.rtds.asset), `${name} token`);
    assert.equal(fill.role, role, `${name} role`);
    assert.equal(fill.source, sample.wallet);
    assert.equal(fill.orderIndex, parseInt(sample.log.logIndex, 16));
    closeTo(fill.size, sample.rtds.size, `${name} size`);
    closeTo(fill.price, sample.rtds.price, `${name} price`);
  }
};

/**
 * A wallet named as `taker` is looking at its counterparty's fill. Copying it would reproduce the
 * counterparty's side and size, so it must never decode as that wallet's own fill.
 */
const testCounterpartyLogIsNotTheFollowersFill = () => {
  assert.equal(`0x${takerBuy.counterpartyLog.topics[3].slice(26)}`.toLowerCase(), takerBuy.wallet);
  assert.equal(decodeV2OrderFilledFill(takerBuy.counterpartyLog, [takerBuy.wallet], V2_EXCHANGE_ADDRESSES), null);
};

const testDecoderRejectsForeignLogs = () => {
  const stranger = "0x1111111111111111111111111111111111111111";
  assert.equal(decodeV2OrderFilledFill(takerBuy.log, [stranger], V2_EXCHANGE_ADDRESSES), null);
  assert.equal(
    decodeV2OrderFilledFill({ ...takerBuy.log, address: stranger }, [takerBuy.wallet], V2_EXCHANGE_ADDRESSES),
    null,
    "a lookalike event from another contract must be ignored",
  );
  const wrongTopic = [`0x${"ab".repeat(32)}`, ...takerBuy.log.topics.slice(1)];
  assert.equal(
    decodeV2OrderFilledFill({ ...takerBuy.log, topics: wrongTopic }, [takerBuy.wallet], V2_EXCHANGE_ADDRESSES),
    null,
  );
};

const testSignalSourceOption = () => {
  const base = {
    followingAddresses: "0x1111111111111111111111111111111111111111",
    followingSlugPrefixes: ["btc-updown-5m"],
    tradeMultiplier: 0.1,
    maxSingleTradeUsdcSize: 30,
    slippage: 0.02,
    claimSeconds: 300,
    makerOrderTtlSeconds: 5,
  };
  assert.equal(parseCopyTradeOptions(base).signalSource, "mempool", "existing sessions keep the mempool");
  assert.equal(parseCopyTradeOptions({ ...base, signalSource: " LOGS+RTDS " }).signalSource, "logs+rtds");
  assert.throws(() => parseCopyTradeOptions({ ...base, signalSource: "polygonscan" }), /signalSource/);

  const parsed = parseCopyTradeOptions({ ...base, signalSource: "logs" });
  assert.equal(copyTradeOptionsRequireRestart(parsed, { ...parsed, signalSource: "rtds" }), true);
  assert.equal(copyTradeOptionsRequireRestart(parsed, { ...parsed, tradeMultiplier: 0.2 }), false);
};

const createFeed = () => {
  const feed = {
    subscribes: 0,
    releases: 0,
    addresses: [] as string[],
    listener: null as ((payload: any) => any) | null,
    subscribe(addresses: string[], listener: (payload: any) => any) {
      feed.subscribes++;
      feed.addresses = addresses;
      feed.listener = listener;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          feed.releases++;
        }
      };
    },
  };
  return feed;
};

const createHarness = (signalSource: CopyTradeOptions["signalSource"], followers: string[]) => {
  const orders: any[] = [];
  const receiptFetches: string[] = [];
  const client: any = {
    getMarketByAssetId: async () => ({
      slug: SLUG,
      conditionId: "0xcondition",
      outcomes: ["Up", "Down"],
      clobTokenIds: [UP_TOKEN, DOWN_TOKEN],
      orderPriceMinTickSize: 0.01,
      orderMinSize: 5,
    }),
    getPriceByAssetId: () => 0.5,
    executeOrder: async (options: any) => {
      orders.push(options);
      return { ok: true, status: "matched" };
    },
    getTransactionReceipt: async (hash: string) => {
      receiptFetches.push(hash);
      return hash.toLowerCase() === MATCH_TX
        ? { logs: [makerSell.log, makerBuy.log, takerBuy.log] }
        : null;
    },
  };
  const mempool = createFeed();
  const logs = createFeed();
  const rtds = createFeed();
  const options: CopyTradeOptions = {
    mode: "taker",
    signalSource,
    makerOrderTtlSeconds: 5,
    followingAddresses: followers.join(","),
    followingSlugPrefixes: ["btc-updown-5m"],
    tradeMultiplier: 0.1,
    maxSingleTradeUsdcSize: 0,
    slippage: 0.01,
    claimSeconds: 300,
  };
  const trade = new CopyTrade(client, options, mempool as any, logs as any, rtds as any);
  const state = trade as any;
  state.running = true;
  state.releaseFollowerFeeds = state.subscribeToFollowerFeeds(state.targetAddresses);
  return { trade, state, orders, receiptFetches, mempool, logs, rtds };
};

const settle = async () => {
  for (let index = 0; index < 5; index++)
    await new Promise(resolve => setTimeout(resolve, 10));
};

const rtdsTradeFor = (sample: any) => ({
  proxyWallet: sample.wallet,
  transactionHash: sample.log.transactionHash,
  asset: sample.rtds.asset,
  side: sample.rtds.side,
  size: sample.rtds.size,
  price: sample.rtds.price,
  slug: SLUG,
});

/** Logs and RTDS race; the follower's fill is copied exactly once, and nobody else's. */
const testRacingFeedsCopyOnlyTheFollowersFillOnce = async () => {
  const { state, orders, receiptFetches, mempool, logs, rtds } = createHarness("logs+rtds", [takerBuy.wallet]);
  assert.equal(logs.subscribes, 1);
  assert.equal(rtds.subscribes, 1);
  assert.equal(mempool.subscribes, 0, "the alternative sources must never open the mempool");

  logs.listener(takerBuy.log);
  await settle();
  assert.equal(orders.length, 1);
  assert.equal(orders[0].tokenId, UP_TOKEN);
  assert.equal(orders[0].side, "BUY");
  assert.equal(orders[0].size, 100, "1000 followed shares at tradeMultiplier 0.1");
  assert.equal(orders[0].price, 0.51);

  // The same fill reported again by either feed must not trade twice.
  logs.listener(takerBuy.log);
  await rtds.listener(rtdsTradeFor(takerBuy));
  await settle();
  assert.equal(orders.length, 1, "duplicate reports must be ignored");
  assert.equal(receiptFetches.length, 0, "a transaction the log feed delivered needs no receipt");

  // The unfollowed seller's fill in the same match must not be copied even if it reaches the strategy.
  logs.listener(makerSell.log);
  await settle();
  assert.equal(orders.length, 1);

  assert.equal(mempool.subscribes, 0, "copying a signal must not wake the mempool");
  assert.equal(state.releaseMempoolSubscription, null);
  state.releaseFollowerFeeds();
  assert.equal(logs.releases, 1);
  assert.equal(rtds.releases, 1);
};

/** A fill the log feed missed is recovered from the receipt, once, and its late log is a duplicate. */
const testRtdsRecoversAMissedFill = async () => {
  const { orders, receiptFetches, logs, rtds } = createHarness("logs+rtds", [makerSell.wallet]);

  await rtds.listener(rtdsTradeFor(makerSell));
  await rtds.listener(rtdsTradeFor(makerSell));
  await settle();
  assert.equal(receiptFetches.length, 1, "one receipt per transaction");
  assert.equal(orders.length, 1, "only the followed seller's fill in the receipt is copied");
  assert.equal(orders[0].tokenId, UP_TOKEN);
  assert.equal(orders[0].side, "SELL");
  assert.equal(orders[0].size, 9, "90 followed shares at tradeMultiplier 0.1");
  assert.equal(orders[0].price, 0.49);

  logs.listener(makerSell.log);
  await settle();
  assert.equal(orders.length, 1);
};

/** One receipt read copies every followed wallet's fill in the transaction, each on its own token. */
const testReceiptCopiesEveryFollowedFill = async () => {
  const { orders, receiptFetches, rtds } = createHarness("rtds", [makerSell.wallet, makerBuy.wallet]);

  await rtds.listener(rtdsTradeFor(makerSell));
  await rtds.listener(rtdsTradeFor(makerBuy));
  await settle();
  assert.equal(receiptFetches.length, 1, "both followers traded in one transaction");
  assert.equal(orders.length, 2);
  const sell = orders.find(order => order.side === "SELL");
  const buy = orders.find(order => order.side === "BUY");
  assert.equal(sell?.tokenId, UP_TOKEN);
  assert.equal(sell?.size, 9);
  assert.equal(buy?.tokenId, DOWN_TOKEN);
  assert.equal(buy?.size, 91, "910 followed shares at tradeMultiplier 0.1");
};

const testRtdsIgnoresUnfollowedMarkets = async () => {
  const { orders, receiptFetches, rtds } = createHarness("rtds", [makerSell.wallet]);
  await rtds.listener({ ...rtdsTradeFor(makerSell), slug: "eth-updown-15m-1789326900" });
  await settle();
  assert.equal(receiptFetches.length, 0, "no receipt read for a market the session does not copy");
  assert.equal(orders.length, 0);
};

const testSingleSourceModes = () => {
  const logsOnly = createHarness("logs", [takerBuy.wallet]);
  assert.equal(logsOnly.logs.subscribes, 1);
  assert.equal(logsOnly.rtds.subscribes, 0);
  const rtdsOnly = createHarness("rtds", [takerBuy.wallet]);
  assert.equal(rtdsOnly.logs.subscribes, 0);
  assert.equal(rtdsOnly.rtds.subscribes, 1);
};

/** Changing followers re-points the feeds without a gap and releases the old subscription. */
const testFollowerChangeResubscribes = () => {
  const { trade, logs, rtds } = createHarness("logs+rtds", [takerBuy.wallet, makerSell.wallet]);
  trade.updateOptions({ ...trade.getOptions(), followingAddresses: takerBuy.wallet });
  assert.equal(logs.subscribes, 2);
  assert.equal(logs.releases, 1);
  assert.equal(rtds.subscribes, 2);
  assert.equal(rtds.releases, 1);
  assert.deepEqual(logs.addresses, [takerBuy.wallet]);
};

const main = async () => {
  testFixtureIsOneMatch();
  testTopicAndExchangesMatchChain();
  testDecodedFillsMatchPolymarket();
  testCounterpartyLogIsNotTheFollowersFill();
  testDecoderRejectsForeignLogs();
  testSignalSourceOption();
  await testRacingFeedsCopyOnlyTheFollowersFillOnce();
  await testRtdsRecoversAMissedFill();
  await testReceiptCopiesEveryFollowedFill();
  await testRtdsIgnoresUnfollowedMarkets();
  testSingleSourceModes();
  testFollowerChangeResubscribes();
  console.log("copy trade follower feed tests passed");
  process.exit(0);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
