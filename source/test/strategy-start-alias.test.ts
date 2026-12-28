import assert from "node:assert/strict";

import { createSession } from "../global/session";
import { startTrade } from "../routes/session";
import { PolyMarketClient } from "../services/polymarket";
import { encryptData, generateKeys } from "../utils/hash";

// A stubbed session: no wallet, network or orders. The invalid options below also stop every
// request before a strategy could start.
process.env.ALCHEMY_API_KEY = "test";
PolyMarketClient.prototype.startService = async () => ({ address: "0x0", balance: 0 });
generateKeys();
const { sessionKey } = await createSession({ privateKey: `0x${"11".repeat(32)}` });

const startError = async (strategyType: string, tradeOptions: unknown): Promise<string> => {
  const payload = encryptData(JSON.stringify({ sessionKey, strategyType, tradeOptions }));
  let body: any;
  const response: any = {
    status: () => response,
    send: (value: unknown) => { body = value; return response; },
    json: (value: unknown) => { body = value; return response; },
  };
  await startTrade({ body: { data: Buffer.from(payload).toString("base64") } } as any, response);
  return body.error;
};

// Short names reach their own strategy's option parser.
for (const strategyType of ["sweep", "paired", "Momentum", "settlement-sweep"])
  assert.match(await startError(strategyType, { slugPrefixes: ["btc-updown-5m"], dryRun: "invalid" }), /dryRun must be a boolean/);
assert.match(await startError("copy", {}), /followingAddresses parameter is required/);

assert.match(await startError("unknown", {}), /Unsupported strategyType 'unknown'/);
assert.match(await startError("", {}), /strategy type parameter is required/);

console.log("strategy start alias tests passed");
process.exit(0);
