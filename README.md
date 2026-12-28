# polymarket-server

A Node.js/TypeScript server that runs automated trading strategies on
[Polymarket](https://polymarket.com), mainly on the crypto up/down markets
(for example `btc-updown-5m`). A client opens a session with a wallet key over
an encrypted HTTP API, then starts, tunes and stops one strategy per session.
The server places the orders, redeems resolved positions and reports to
Telegram.

> **This software trades real money.** Starting a session can send on-chain
> approval transactions and cancels every open order on the account, before any
> strategy runs. `copy-trade` has no dry-run mode. Every other strategy defaults
> to `dryRun: true`.

## Contents

- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Project structure](#project-structure)
- [Strategies](#strategies)
- [HTTP API](#http-api)
- [Production](#production)
- [Scripts](#scripts)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- Strategy reference: [copy-trade parameters](#copy-trade-parameters),
  [shared feeds](#shared-copy-trade-feeds),
  [signal sources](#copy-trade-signal-sources),
  [sizing and loss limit](#copy-trade-sizing-and-loss-limit),
  [late settlement sweep](#late-settlement-sweep),
  [resolution-lock](#resolution-lock)

## Quick start

You need Node.js 24 or newer, an [Alchemy](https://www.alchemy.com) API key for
Polygon, and a wallet (EOA) holding Polymarket collateral plus some POL for gas.

Run every command from the `source` directory:

```bash
cd source
npm install
cp env.example .env    # then set ALCHEMY_API_KEY
npm start              # restarts whenever a source file changes
```

`GET http://localhost:3330/` answers `*** trading server is running! ***`
when the server is up. At startup the server prints a new 16-character
access code to the console, unless you set `ACCESS_CODE`; clients need it to [log in](#authentication).

## Configuration

Settings are read from `source/.env`. Never commit that file.

| Variable | Default | Effect |
|---|---|---|
| `HTTP_PORT` | `3330` in `env.example` | HTTP API port |
| `SOCKET_PORT` | `3331` in `env.example` | Socket.IO port; it accepts connections, but nothing is broadcast on it yet |
| `ACCESS_CODE` | random on every start | the code clients log in with; exactly 16 ASCII characters without spaces. Use a random value, not a word or phrase |
| `ALCHEMY_API_KEY` | required | Polygon RPC, plus the `mempool` and `logs` subscriptions |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | off | Telegram notifications; both are needed |
| `POLYGON_MIN_GAS_GWEI` | `30` | minimum priority fee for on-chain transactions |
| `MEMPOOL_IDLE_SECONDS` | `3600` | `mempool` only: release the mempool after this long without a follower signal |
| `FOLLOWER_ACTIVITY_POLL_SECONDS` | `30` | `mempool` only: activity-API poll interval while idle |
| `ACTIVITY_POLL_FAILURES_BEFORE_RESUME` | `3` | `mempool` only: consecutive poll failures before the mempool is resumed |

Wallet keys are not configured here. A client sends one when it starts a
session, and sessions are held in memory only.

## Project structure

Everything lives under `source/`:

| Path | Contents |
|---|---|
| `index.ts` | entry point: HTTP server, key generation, socket server |
| `routes/` | HTTP routes, request handling, copy-trade option validation |
| `global/session.ts` | in-memory sessions and the strategy running on each |
| `services/` | Polymarket client, shared market data, mempool, on-chain log and RTDS feeds, socket server |
| `strategies/` | strategy implementations, and `registry.ts`, which lists them |
| `monitor/` | logging, Telegram messages, claim reports |
| `utils/`, `models/`, `abi/` | helpers, shared types, contract ABIs |
| `scripts/` | analysis and measurement tools |
| `test/` | tests and fixtures |
| `patches/` | dependency fixes applied by `patch-package` after install |

To add a strategy, implement `TradeStrategy` (most extend `BaseTradeStrategy`),
add its name to `STRATEGY_TYPES` in `strategies/types.ts`, and register it in
`strategies/registry.ts`.

## Strategies

| `strategyType` | What it does |
|---|---|
| `copy-trade` | copies the trades of chosen wallets; see [copy-trade parameters](#copy-trade-parameters) |
| `paired-arbitrage` | buys both outcomes of a market when the pair costs less than its $1 payout after fees |
| `momentum` | buys the side the reference price has moved towards since the window opened |
| `oracle-market-maker` | quotes BTC and ETH markets around a fair value derived from Chainlink and Binance prices |
| `complete-set-maker` | builds Up + Down pairs in BTC and ETH markets with maker bids, limiting unpaired shares |
| `settlement-sweep` | sweeps asks on the winning side around the close; see [late settlement sweep](#late-settlement-sweep) |
| `resolution-lock` | buys outcomes that are already decided or nearly so; see [resolution-lock](#resolution-lock) |

Short names such as `copy`, `paired`, `sweep` and `lock` also work; the full list
is in `strategies/registry.ts`.

`GET /api/trade/strategies` returns every strategy with its full default
options. For all strategies except `copy-trade`, omitted options take those
defaults, including `dryRun: true`; send `"dryRun": false` to trade live.

## HTTP API

| Endpoint | Decrypted payload | Purpose |
|---|---|---|
| `GET /` | none | health check |
| `GET /api/trade/strategies` | none | list strategies and default options |
| `POST /api/session/login` | not encrypted: `password` | get the encryption key |
| `POST /api/session/start` | `privateKey` | open a session; returns `sessionKey` |
| `POST /api/session/stop` | `sessionKey` | stop the strategy and close the session |
| `POST /api/trade/start` | `sessionKey`, `strategyType`, `tradeOptions` | start a strategy, replacing any running one |
| `POST /api/trade/options` | `sessionKey`, `tradeOptions` | update the running strategy |
| `POST /api/trade/stop` | `sessionKey` | stop the strategy, keep the session |
| `POST /api/trade/status` | `sessionKey` | balance, profit, options and diagnostics |
| `POST /api/trade/claim` | `sessionKey` | claim all redeemable positions now |

Except for login, each `POST` body is `{ "data": "<encrypted payload>" }`.
Failures return status 500 with `{ "error": "<message>" }`, including invalid
parameters.

### Authentication

1. Derive a password from the access code with PBKDF2-SHA256 (100,000
   iterations), salted with the Unix time rounded down to 5 minutes. The client
   and server clocks must therefore agree.
2. Post it to `/api/session/login`. The response holds the encryption key,
   wrapped with AES-256-GCM.
3. Encrypt each payload with AES-256-CBC, using that key and the access code as
   the IV.

The key changes on every server start, and so does the access code unless
`ACCESS_CODE` is set. After a restart, log in and open the session again.

```js
import { createCipheriv, createDecipheriv, pbkdf2Sync } from "node:crypto";

const BASE_URL = "http://localhost:3330";
const accessCode = "ACCESS_CODE"; // printed by the server at startup

const post = async (path, body) => {
  const response = await fetch(BASE_URL + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
};

// Log in and unwrap the encryption key
const now = Math.floor(Date.now() / 1000);
const password = pbkdf2Sync(accessCode, String(now - (now % 300)), 100000, 32, "sha256")
  .toString("hex")
  .toUpperCase();
const login = await post("/api/session/login", {
  password: Buffer.from(password).toString("base64"),
});
const bytes = value => Buffer.from(value, "base64");
const wrappingKey = pbkdf2Sync(accessCode, bytes(login.salt), 100000, 32, "sha256");
const decipher = createDecipheriv("aes-256-gcm", wrappingKey, bytes(login.nonce));
decipher.setAuthTag(bytes(login.tag));
const key = decipher.update(login.encryptedKey, "base64", "utf8") + decipher.final("utf8");

// Encrypt a payload; the ciphertext is base64-encoded twice
const encrypt = payload => {
  const cipher = createCipheriv("aes-256-cbc", key, accessCode);
  const text = cipher.update(JSON.stringify(payload), "utf8", "base64") + cipher.final("base64");
  return Buffer.from(text).toString("base64");
};

// Open a session, then start a strategy in dry-run mode
const { sessionKey } = await post("/api/session/start", {
  data: encrypt({ privateKey: process.env.PRIVATE_KEY }),
});
await post("/api/trade/start", {
  data: encrypt({
    sessionKey,
    strategyType: "resolution-lock",
    tradeOptions: { slugPrefixes: ["btc-updown-5m"], dryRun: true },
  }),
});
```

The server itself speaks plain HTTP. Wallet keys pass through this API, so keep
the ports on a private network or put a TLS proxy in front, and treat the
access code as a secret.

## Production

Run it under pm2 from the `source` directory:

```bash
pm2 start 'npm run start:prod' --name mpms
```

- `start:prod` does not watch files. Avoid `npm start` for live trading: any
  source edit restarts it and drops every session.
- Sessions do not survive a restart, so strategies must be started again.
- Logs are written daily to `source/log/mpms-<date>.log`. They can contain RPC
  URLs, which include the Alchemy key; check them before sharing.

## Scripts

Run these from `source`. None of them places orders.

| Command | Purpose |
|---|---|
| `npm run analyze:market-maker` | analyze a market-making wallet (`-- --wallet=0x... --markets=120`) |
| `npm run analyze:complete-set-maker` | analyze `complete-set-maker` runs from the server logs (`-- --log=<path>`) |
| `npm run analyze:settlement-sweep` | analyze wallets that trade late settlement |
| `npm run analyze:resolution-lock` | analyze wallets that buy near-decided outcomes |
| `npx tsx scripts/find-funds.ts --address=0x...` | show which tokens and contracts hold an account's funds |
| `npx tsx scripts/measure-lead-lag.ts --minutes=15` | measure how far Binance leads the Polymarket book |
| `npx tsx scripts/measure-pair-arb.ts --minutes=60 --prefix=btc-updown-5m` | measure how often both outcomes cost less than $1 |

## Tests

```bash
npm test                               # the main suite
npx tsx test/resolution-lock.test.ts   # one file
npx tsc --noEmit                       # type check
```

- End each test file with `process.exit(0)`. The logger keeps Node running, so a
  file without it hangs `npm test`.
- `npm test` leaves out `cfg-check`, `copy-trade-idle-mempool`,
  `copy-trade-options` and `max-single-trade`.
- Tests write to the same `log/` files as the server.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `ALCHEMY_API_KEY is required in .env` | the key is missing, or the server was not started from `source` |
| `invalid login password.` | wrong access code (it changes on every start unless `ACCESS_CODE` is set), or the clocks disagree |
| `invalid data parameter.` | payload encrypted with an old key; log in again |
| `invalid session key.` | the server restarted or the session was stopped; start a new session |
| `Unsupported strategyType '...'` | `strategyType` is not one of the names under [Strategies](#strategies) or their short forms |
| `JSON-RPC request to https://polygon.drpc.org failed with status 400` | the SDK is using its default RPC, whose free plan rejects batches of more than 10 calls; pass it the Alchemy URL, as `services/polymarket.ts` does |

## copy-trade session API

The copy-trade endpoints use the same encrypted `data` request field as the
session start/stop endpoints.

- `POST /api/trade/start` starts copy trading for a session. It requires
  `strategyType`.
  Calling it again replaces the running strategy and applies the new options.
- `POST /api/trade/options` updates a running strategy's options. It
  restarts the copy-trade strategy when `mode`, `signalSource` or
  `followingSlugPrefixes` changes.
- `POST /api/trade/stop` stops the session's strategy.
- `POST /api/trade/status` returns its state and current options.

The decrypted start and options payloads have this shape. `tradeOptions` may be
a JSON string (as used by the existing client) or an object:

```json
{
  "sessionKey": "SESSION_KEY",
  "strategyType": "copy-trade",
  "tradeOptions": {
    "followingAddresses": "0x1111111111111111111111111111111111111111",
    "followingSlugPrefixes": ["btc-updown-5m"],
    "mode": "taker",
    "signalSource": "logs+rtds",
    "sizingMode": "usdc",
    "tradeMultiplier": 0.1,
    "maxSingleTradeUsdcSize": 30,
    "slippage": 0.02,
    "makerOrderTtlSeconds": 5,
    "claimSeconds": 200,
    "maxLossUsdc": 50,
    "riskCheckSeconds": 15
  }
}
```

The options route requires a running copy-trade. Other option changes are
applied to the existing strategy instance. Its response includes `restarted`.
The stop and status decrypted payload only requires `sessionKey`. Every
`tradeOptions` field is described under [copy-trade parameters](#copy-trade-parameters).

`POST /api/trade/claim` claims all currently claimable positions for the
session's Polymarket client. Its decrypted payload only requires `sessionKey`.

## copy-trade parameters

Both the start and the options route validate `tradeOptions` as a whole object,
so send the complete set every time. An optional field left out of an options
update goes back to its default instead of keeping its current value: leaving
out `maxLossUsdc`, for example, turns the loss limit off.

| Parameter | Required | Default | Accepted values |
|---|---|---|---|
| `followingAddresses` | yes | | comma-separated wallet addresses |
| `followingSlugPrefixes` | yes | | non-empty array of market slug prefixes |
| `tradeMultiplier` | yes | | greater than 0 |
| `maxSingleTradeUsdcSize` | yes | | 0 or more; 0 means no cap |
| `slippage` | yes | | 0 or more, in price units |
| `makerOrderTtlSeconds` | yes | | greater than 0 |
| `claimSeconds` | yes | | greater than 0; values below 120 act as 120 |
| `mode` | no | `taker` | `taker`, `maker` |
| `signalSource` | no | `mempool` | `mempool`, `logs`, `rtds`, `logs+rtds` |
| `sizingMode` | no | `shares` | `shares`, `usdc` |
| `maxLossUsdc` | no | `0` (off) | 0 or more |
| `riskCheckSeconds` | no | `15` | 1 or more |

### Who and what to copy

**`followingAddresses`**: the wallets to copy, as one comma-separated string.
`followingAddress` is accepted as an alias. Each entry must be a `0x` address;
they are lowercased. Changing it on a running session re-points the signal
feeds without a restart.

**`followingSlugPrefixes`**: a follower trade is copied only when its market
slug starts with one of these prefixes. The same prefixes drive the shared price
poller, which only understands the crypto up/down families: slugs containing
`-5m`, `-15m` or `-4h`, and slugs ending in `up-or-down` (hourly) or
`up-or-down-on` (daily). Any other prefix fails at start. Prices are polled for
the current window and the next two, so a follower trade in any other window is
skipped for lack of a price. Changing it restarts the strategy.

**`signalSource`**: how follower trades are detected; see
[copy-trade signal sources](#copy-trade-signal-sources).

### How big each copy is

**`sizingMode`**: what a copy follows. There are exactly two values.

- `shares` (default) copies the follower's share count times `tradeMultiplier`.
- `usdc` copies the USDC the follower spent times `tradeMultiplier`.

They agree while the book is still at the follower's price and differ once it
has moved. Suppose the follower buys 1,000 shares at 0.01 for $10, with
`tradeMultiplier` 0.5, `maxSingleTradeUsdcSize` 6 and `slippage` 0.04:

| Best ask when the copy is sent | `shares` | `usdc` |
|---|---|---|
| still 0.01 | 500 shares for $5.00 | $5.00, about 500 shares |
| risen to 0.02 | targets 500 shares ($10); the $6 cap cuts it to 300 shares for $6.00 | $5.00, about 250 shares |

In `shares` mode a moved price costs more, up to the cap; in `usdc` mode it buys
fewer shares for the same spend. How SELLs are sized in each mode is under
[copy-trade sizing and loss limit](#copy-trade-sizing-and-loss-limit).

**`tradeMultiplier`**: scales every copy. Share counts are rounded to 0.1 share
and USDC amounts are rounded down to the cent.

**`maxSingleTradeUsdcSize`**: the most one copied order may be worth, in USDC
before the taker fee; 0 disables it. It applies to BUYs in both modes and to
SELLs in `shares` mode.

Fills are merged per market outcome, buys netted against sells, before an order
is placed. An order below the market's minimum size, or a BUY below $1, is not
sent; the signal is kept and added to the next one for the same outcome. When
the cap is what made it too small, the signal is dropped instead, since more
signals cannot lift it over a cap.

### How orders are placed

**`mode`**:

- `taker` (default) crosses the book at once. A BUY is limited to the best ask
  plus `slippage` (at most 0.99), a SELL to the best bid minus `slippage` (at
  least 0.01), rounded to the market tick. In `shares` mode this is a
  good-till-cancelled limit order, so any unfilled remainder rests on the book
  at that price. A taker BUY in `usdc` mode is fill-and-kill and never rests.
- `maker` posts a post-only order at the follower's own fill price, moved one
  tick inside the book if that price would cross, and never at a worse price
  than the follower's. If the book moves and the order would cross on arrival,
  it is re-priced once and otherwise skipped; it never falls back to taking
  liquidity. Orders are cancelled after `makerOrderTtlSeconds`.

Changing `mode` restarts the strategy.

**`slippage`**: how far past the best price a taker order may go, in absolute
price units: 0.02 means two cents, not 2%. Maker orders ignore it. On cheap
tokens it is a large relative move: 0.04 on a 0.01 token allows paying five
times the price, which is where `usdc` sizing or a smaller `slippage` matters.

**Taker fees**: Polymarket charges takers a fee on top of each order's
notional. On a `btc-updown-5m` fill it was 0.07 × price × (1 − price) per
share, which is about 7% of the notional on a 1¢ token, 3.5% at 50¢ and almost
nothing near 99¢. Copies are sized from the follower's figures before fees, so
a copy's fee comes on top of `tradeMultiplier` times his notional, as his did.

**`makerOrderTtlSeconds`**: how long a maker order rests before it is
cancelled. It is required even in taker mode. A cancellation whose result is
uncertain keeps being retried in the background until it is confirmed.

### Claiming and risk

**`claimSeconds`**: the interval of the loop that redeems resolved positions
and refreshes the reported balance. Values below 120 act as 120. It is read on
every round, so an update applies without a restart.

**`maxLossUsdc`** and **`riskCheckSeconds`**: the hard loss limit and how often
equity is re-measured; see
[copy-trade sizing and loss limit](#copy-trade-sizing-and-loss-limit). Both can
be changed on a running session. Enabling the limit that way takes its baseline
at the next check, not at the session's start.

### Environment variables

The `mempool` idle settings are listed under [Configuration](#configuration).

## shared copy-trade feeds

All active copy-trade sessions share one Alchemy mempool WebSocket and one
market-data cache. The mempool service routes each transaction only to the
strategies following an address found in its calldata, while the market-data
service polls the union of all active slug prefixes. Starting additional wallet
sessions therefore does not create additional mempool subscriptions or price
polling loops. The mempool WebSocket starts lazily with the first running
copy-trade and closes immediately after the last copy-trade stops.

After `MEMPOOL_IDLE_SECONDS` without a follower signal for a configured market,
an individual strategy releases its mempool listener and polls Polymarket's
public activity API every `FOLLOWER_ACTIVITY_POLL_SECONDS`. Matching activity
wakes the mempool listener. After `ACTIVITY_POLL_FAILURES_BEFORE_RESUME`
consecutive polling failures, the listener resumes as a safety fallback.

## copy-trade signal sources

`signalSource` chooses how a followed wallet's trades are detected. It defaults to `mempool`, so
existing sessions behave as before, and changing it restarts the strategy.

| `signalSource` | Sees a follower fill | Cost |
|---|---|---|
| `mempool` | before the settlement transaction is mined | streams every Polymarket exchange transaction; the expensive option |
| `logs` | at block inclusion | Alchemy log subscription filtered to the followers' own `OrderFilled` events, so billing scales with their trades |
| `rtds` | about 0.7s after inclusion | Polymarket's free public trade feed, plus one receipt read per follower trade |
| `logs+rtds` | whichever reports first | both; each covers an outage of the other |

Measured over about 5,400 live trades, RTDS arrived after the on-chain log in 99.9% of cases, by
0.7s at the median and 1.3s at p99. For comparison, `data-api /activity` showed a trade 17s after
inclusion at the median and 30s at p90 even when polled every second, which is why the mempool's
idle-mode polling is slow to react.

Both feeds decode fills from the V2 exchange's `OrderFilled` event. A wallet's own fill is the log
that names it as the indexed `maker`, whether it made or took the trade; a log naming it as `taker`
belongs to its counterparty. RTDS only reports that a followed wallet traded, so the strategy reads
that transaction's receipt and decodes it the same way. Fills are keyed by transaction hash and log
index, so a fill reported by both feeds is copied once.

Like the mempool, both feeds are shared by every active copy-trade session and close once the last
session using them stops. Only `mempool` idles; `MEMPOOL_IDLE_SECONDS` and the activity-polling
settings do not apply to the other sources.

## copy-trade sizing and loss limit

`sizingMode` decides what a copy follows. Both multiply by `tradeMultiplier`, and BUYs in both
respect `maxSingleTradeUsdcSize`.

- `shares` (default): the follower's share count. When the USDC cap binds on a taker BUY, the
  order is priced at the deepest ask it actually needs, not at the slippage bound, so a cap is
  never applied as if every share cost the worst allowed price.
- `usdc`: the USDC the follower spent. A taker BUY is a fill-and-kill market order for exactly
  that notional, filled at the best asks up to the slippage bound. Like the follower's own figure
  it is before fees, so the exchange's taker fee is charged on top. A price that moved after the
  follower's fill buys fewer shares instead of costing more. A maker BUY rests at the maker price
  sized to the same amount.

SELLs copy the follower's shares times `tradeMultiplier` in both modes, which at his price is the
same fraction of his trade. In `shares` mode they are capped by `maxSingleTradeUsdcSize` like
buys. In `usdc` mode they are not, because the cap bounds what an entry may spend and capping an
exit would strand the position. They are capped instead at the shares the wallet holds on-chain,
because a USDC-sized position can be smaller than the follower's fraction and a sell rejected for
balance stops the strategy.

`maxLossUsdc` is a hard loss limit; 0 disables it. At start the strategy measures equity from the
chain before its first copy: collateral plus every position it opens, marked at the live book's
mid, or at the on-chain payout once the market has settled. It refuses to start if that read fails.
Equity is re-measured every `riskCheckSeconds` (default 15) and after every order. Once it falls
`maxLossUsdc` below the start, the strategy cancels every open order on the account, stops, and
stays stopped until it is started again by hand.

Two limits of that measurement: a loss taken between checks can overshoot the limit by at most one
check interval's worth of orders, and positions held before the session are not counted, so
redeeming an older winner during the session raises equity and delays the stop by that amount.

## late settlement sweep

`settlement-sweep` reproduces the observed late taker pattern on crypto up/down
markets. It records the Chainlink TWAP stream value at each market boundary,
waits until the closing boundary value is published, determines the winner, and
sweeps asks with FAK buys during the short post-close trading window. The
strategy reconstructs the market's trailing TWAP from Polymarket RTDS
Chainlink reference-price samples.

Start it through `/api/trade/start` with `strategyType` set to
`settlement-sweep`. Safe example options:

```json
{
  "strategyType": "settlement-sweep",
  "tradeOptions": {
    "slugPrefixes": ["btc-updown-5m", "eth-updown-5m"],
    "sweepStartSeconds": 0,
    "sweepEndSeconds": 12,
    "sweepIntervalMs": 100,
    "maxEntryPrice": 0.97,
    "maxMarketUsdcSize": 50,
    "maxOpenUsdcExposure": 200,
    "enablePreCloseEntry": true,
    "preCloseStartSeconds": 15,
    "preCloseMaxEntryPrice": 0.95,
    "preCloseLockSigmas": 5,
    "dryRun": true
  }
}
```

Keep `dryRun: true` until logs show timely opening and terminal Chainlink
samples for the configured assets. Pre-close entry is not equivalent to the
fully determined post-close path; it uses Binance plus a
conservative volatility guard and therefore still carries prediction risk.

Historical wallet analysis can be rerun with
`npm run analyze:settlement-sweep` from the `source` directory.

## resolution-lock

`resolution-lock` reproduces the wallet family that buys crypto up/down outcomes once the winner is
effectively already decided, and pays up to ~0.99 for them. Every fill it places is a taker fill,
which is what on-chain `OrderFilled` classification shows those wallets doing too.

Crypto up/down markets resolve "Up" when Chainlink's TWAP data stream at the closing boundary is
greater than or equal to its value at the opening boundary. That stream is published directly, so
this strategy subscribes to `prices.crypto.chainlink.twap` and reads both boundary values off it
rather than re-averaging Chainlink spot into an approximation of it.

It has three entry phases, each independently switchable:

- **settled** (always on) — after the window closes, the boundary TWAP sample is published and the
  winner is a fact. The strategy sweeps asks with FAK buys during the short post-close trading
  window. This phase carries no prediction risk at all.
- **locked** (`enablePreCloseLock`) — before the close, the settlement TWAP is already partly
  determined. Because the stream is a trailing mean over `twapWindowSeconds`, its closing value
  differs from its current value only by the spot rolling into the window against the spot rolling
  out, and the roll-out half is entirely in the past. Only the roll-in half is unknown, it is
  diluted by `remaining / window`, and it is bounded by an adverse move away from the spot Binance
  already shows. An entry is taken only when that whole bound stays on one side of the opening
  value. This is a bound, not a certainty: it holds unless spot moves further than
  `adverseMoveBpsPerSqrtSecond * sqrt(remaining) * preCloseLockSigmas` against the position.
- **consensus** (`enableConsensusEntry`) — buys at `consensusMinPrice` and above when the book
  already treats the outcome as settled, provided the oracle direction agrees. This is the
  highest-capacity and lowest-edge phase, and it is the one that can lose.

Start it through `/api/trade/start` with `strategyType` set to `resolution-lock`. Safe
example options:

```json
{
  "strategyType": "resolution-lock",
  "tradeOptions": {
    "slugPrefixes": ["btc-updown-5m", "eth-updown-5m"],
    "twapWindowSeconds": 60,
    "postCloseStartSeconds": 1,
    "postCloseEndSeconds": 15,
    "postCloseMaxEntryPrice": 0.995,
    "minEntryPrice": 0.5,
    "maxMarketUsdcSize": 200,
    "maxOpenUsdcExposure": 600,
    "enablePreCloseLock": false,
    "enableConsensusEntry": false,
    "dryRun": true
  }
}
```

Keep `dryRun: true` until the logs show a baseline and a settled direction for each configured
window. The post-close phase is the default because it is the only one that needs no forecast;
enable `enablePreCloseLock` only after the `pre-close skip ... reason=not-locked` lines show the
bound behaving sensibly for your assets.

Historical wallet analysis can be rerun with `npm run analyze:resolution-lock` from the `source`
directory. It splits each wallet's fills into the same three phases and scores them separately, so
the risk-free share of their edge is visible on its own.
