import { createSession, getSessionByKey } from "../global/session";
import { analyzeTrades } from "./test";

export const test = async (defaultOptions) => {
  // test code
  // const sessionKey = await createSession({
  //   privateKey: process.env.PRIVATE_KEY,
  // });

  // const followingSlugPrefixes = [
  //   "btc-updown-5m"
  // ];

  // await startCopyTradeForSession(sessionKey, {
  //   mode: "taker",
  //   makerOrderTtlSeconds: 5,
  //   followingAddresses: process.env.USER_ADDRESSES.toLowerCase(),
  //   followingSlugPrefixes,
  //   tradeMultiplier: 0.1,
  //   maxSingleTradeUsdcSize: 30,
  //   slippage: 0.1,
  //   claimSeconds: 500,
  // });

  const isTest = true;

  // test code
  const { key } = await createSession({ 
    privateKey: process.env.PRIVATE_KEY,
  });

  const client = getSessionByKey(key);

  const followingSlugPrefixes = [
    "btc-updown-5m", 
    //"btc-updown-15m"
    // "btc-updown-15m", "eth-updown-15m", "sol-updown-15m", "xrp-updown-15m",
    // "bitcoin-up-or-down", "ethereum-up-or-down", "solana-up-or-down", "xrp-up-or-down",
    // "btc-updown-5m", "eth-updown-5m", "sol-updown-5m", "xrp-updown-5m",
    // "btc-updown-4h", "eth-updown-4h", "sol-updown-4h", "xrp-updown-4h",
    // "bitcoin-up-or-down-on", "ethereum-up-or-down-on", "solana-up-or-down-on", "xrp-up-or-down-on"
  ];

  if (!isTest) {
    // const trade = new CopyTrade(client, {
    //   mode: "taker",
    //   makerOrderTtlSeconds: 5,
    //   followingAddress: process.env.USER_ADDRESSES.toLowerCase(),
    //   followingSlugPrefixes,
    //   tradeMultiplier: 0.1,
    //   maxSingleTradeUsdcSize: 30,
    //   slippage: 0.1,
    //   claimSeconds: 500,
    // });

    // trade.start();
  } else {
    const slugs = [];
    const start = 1772643900; //1772228400;
    const count = 300;
    const end = start + 300 * count;
    for (var i = start; i <= end; i+=300)
    slugs.push(`btc-updown-5m-${i}`);

    //await analyzePositions(client, ["btc-updown-5m"], 0, 0, 100, 200);
    //await analyzeProfit(client, ["btc-updown-15m", "eth-updown-15m", "eth-updown-5m"], "0x1d0034134e339a309700ff2d34e99fa2d48b0313", 0, 0, 500); // "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17"
    //await analyzeProfit(client, ["btc-updown-5m"], "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17", 1772022000, 1772022000, 3); // "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17"
    //await analyzeProfit(client, ["btc-updown-5m"], "0x571c285a83eba5322b5f916ba681669dc368a61f", 1772022000, 1772022000, 0); // "0x1d0034134e339a309700ff2d34e99fa2d48b0313"
    // const slgus = [
    //   "btc-updown-5m-1771795200", "btc-updown-5m-1771801500", "btc-updown-5m-1771799400", "btc-updown-5m-1771781400", "btc-updown-5m-1771803000",
    //   "btc-updown-5m-1771787100", "btc-updown-5m-1771800000", "btc-updown-5m-1771800300", "btc-updown-5m-1771789200"
    // ];

    //await analyzeProfit(client, ["btc-updown-5m"], "0x63ce342161250d705dc0b16df89036c8e5f9ba9a", start, end, 0); // "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17"
    await analyzeTrades(client, ["btc-updown-5m-1780932600"], "0x9Dee8e41789A11CbF3fE6085EEEa449c59B4A0f4");
    //await analyzeProfit(client, ["btc-updown-5m"], "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17", 0, 0, 5); // "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17"

    // await compareExecution(client, ["btc-updown-5m"], "0x571c285a83eba5322b5f916ba681669dc368a61f", "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17", start, end, 0);

    // const slugs2 = [];
    // const start2 = 1772228400;
    // const count2 = 150;
    // const end2 = start2 + 300 * count2;
    // for (var i = start2; i <= end2; i+=300)
    //   slugs2.push(`btc-updown-5m-${i}`);

    // await analyzeTrades(client, slugs2, "0x571c285a83eba5322b5f916ba681669dc368a61f");
    // await analyzeTrades(client, slugs2, "0xA12A608a8b04327a09Ea2f40f995ff33699A0D17");
    //await client.claimAllClaimablePositions();
    
    // await client.cancelAllPendingTransactions();
    //await detectWhales(client, slugs);

    //await orderTest(client);
    //testSignals();
    //const input = "H:\\projects\\mars-polymarket-client\\documents\\whales\\0x571c285a83eba5322b5f916ba681669dc368a61f\\trades_btc-updown-5m-1771912200_0x571c285a83eba5322b5f916ba681669dc368a61f.csv";
    //const output = "H:\\projects\\mars-polymarket-client\\documents\\whales\\0x571c285a83eba5322b5f916ba681669dc368a61f\\trades_btc-updown-5m-1771912200_output.csv";
    //runFullGenerationPipeline(input, output);

    //startSubscribeOrderBook();
    //console.log(`done!!`);
  }
}
    
