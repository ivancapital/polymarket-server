import { parseStrategyOptions } from "../strategies/registry";
console.log(JSON.stringify(parseStrategyOptions("complete-set-maker", {
  slugPrefixes: ["btc-updown-5m"],
  maxMarketUsdcSize: 50,
  maxOpenUsdcExposure: 200,
  maxOutcomeShares: 150,
  enableValueTakes: false,
  dryRun: false,
}), null, 2));
