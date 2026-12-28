import assert from "node:assert/strict";
import { getDesiredMarketSlugs } from "../services/market-slugs";

const slugs = [...getDesiredMarketSlugs(["btc-updown-5m"], 1_788_180_290)];

assert.deepEqual(slugs, [
  "btc-updown-5m-1788180000",
  "btc-updown-5m-1788180300",
  "btc-updown-5m-1788180600",
]);

console.log("market data rollover tests passed");
process.exit(0);
