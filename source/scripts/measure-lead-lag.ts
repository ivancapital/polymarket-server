/**
 * Measures how far ahead of Polymarket a direct Binance feed actually is.
 *
 * The whole lead-lag thesis rests on one number nobody has measured: when BTC moves on Binance, how
 * long before the Polymarket book reprices? If that delay is a few hundred milliseconds there is a
 * real, capturable edge. If it is tens of milliseconds, no strategy running from a VPS over the
 * public internet can act on it, and the thesis is true but useless to us.
 *
 * It also answers a second, more embarrassing question. The strategy currently reads Binance
 * through Polymarket's own websocket (`prices.crypto.binance`) - the same vendor whose book it is
 * trying to anticipate. If that relay is not meaningfully faster than the book it feeds, then the
 * strategy has never had a lead at all, whatever its fair value said.
 *
 * Three clocks, one process, so the comparison is apples to apples:
 *   A  Binance direct       wss://stream.binance.com  bookTicker
 *   B  Polymarket's relay   subscribe(prices.crypto.binance)
 *   C  Polymarket book      subscribe(market) for the live btc-updown-5m pair
 *
 * Read-only. No wallet, no key, no orders.
 *
 *   npx tsx scripts/measure-lead-lag.ts --minutes=15
 */
import WebSocket from "ws";
import axios from "axios";
import { createPublicClient, production } from "@polymarket/client";

const numberArg = (name: string, fallback: number): number => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  const v = hit ? Number(hit.slice(name.length + 3)) : NaN;
  return Number.isFinite(v) ? v : fallback;
};

type Sample = { t: number; v: number };

/** Rolling series with a bounded window, so a long run cannot grow without limit. */
class Series {
  private points: Sample[] = [];
  constructor(private readonly keepMs: number) {}
  push(t: number, v: number): void {
    this.points.push({ t, v });
    const cutoff = t - this.keepMs;
    while (this.points.length > 1 && this.points[0].t < cutoff)
      this.points.shift();
  }
  /** Value as of `t`, or null when the series has nothing that old. */
  at(t: number): number | null {
    let found: number | null = null;
    for (const p of this.points) {
      if (p.t > t)
        break;
      found = p.v;
    }
    return found;
  }
  /** First time at or after `from` when the value has moved `delta` in `sign`'s direction. */
  crossedAfter(from: number, base: number, delta: number, sign: number): number | null {
    for (const p of this.points) {
      if (p.t < from)
        continue;
      if (sign > 0 ? p.v >= base + delta : p.v <= base - delta)
        return p.t;
    }
    return null;
  }
  get last(): Sample | null { return this.points.at(-1) ?? null; }
  get size(): number { return this.points.length; }
}

const main = async (): Promise<void> => {
  const minutes = numberArg("minutes", 15);
  const moveBps = numberArg("moveBps", 5);          // Binance move worth calling an event
  const bookMove = numberArg("bookMove", 0.005);    // Up-leg reprice that counts as a response

  const binance = new Series(60_000);
  const relay = new Series(60_000);
  const book = new Series(60_000);

  // --- A: Binance direct -----------------------------------------------------
  const bws = new WebSocket("wss://stream.binance.com:9443/ws/btcusdt@bookTicker");
  let binanceTicks = 0;
  bws.on("message", raw => {
    try {
      const m = JSON.parse(String(raw));
      const bid = Number(m.b), ask = Number(m.a);
      if (bid > 0 && ask > 0) { binance.push(Date.now(), (bid + ask) / 2); binanceTicks++; }
    } catch { /* ignore malformed frames */ }
  });
  bws.on("error", e => console.log(`binance ws error: ${(e as Error).message}`));
  await new Promise<void>(r => bws.once("open", () => r()));
  console.log("binance direct: connected");

  // --- B and C: Polymarket ---------------------------------------------------
  const client = createPublicClient({ environment: production });
  let relayTicks = 0, bookTicks = 0;

  const relayHandle: any = await (client as any).subscribe([
    { topic: "prices.crypto.binance", symbols: ["btcusdt"] },
  ]);
  void (async () => {
    try {
      for await (const ev of relayHandle) {
        const v = Number((ev.payload as any)?.value ?? (ev.payload as any)?.price);
        if (v > 0) { relay.push(Date.now(), v); relayTicks++; }
      }
    } catch { /* closed */ }
  })();
  console.log("polymarket relay: subscribed");

  let tokens: [string, string] | null = null;
  let slug = "";
  let bookHandle: any = null;
  const asks = new Map<string, Map<string, string>>();
  const bids = new Map<string, Map<string, string>>();
  const best = (m: Map<string, string> | undefined, low: boolean): number => {
    if (!m) return 0;
    let out = 0;
    for (const [p, s] of m) {
      const pn = Number(p), sn = Number(s);
      if (!(pn > 0) || !(sn > 0)) continue;
      if (out === 0 || (low ? pn < out : pn > out)) out = pn;
    }
    return out;
  };
  const emitBook = (): void => {
    if (!tokens) return;
    const bid = best(bids.get(tokens[0]), false), ask = best(asks.get(tokens[0]), true);
    if (bid > 0 && ask > 0) { book.push(Date.now(), (bid + ask) / 2); bookTicks++; }
  };
  const followCurrent = async (): Promise<void> => {
    const now = Math.floor(Date.now() / 1000);
    const candidate = `btc-updown-5m-${now - (now % 300)}`;
    if (candidate === slug && bookHandle) return;
    try {
      const { data } = await axios.get(`https://gamma-api.polymarket.com/markets/slug/${candidate}`);
      const ids = Array.isArray(data.clobTokenIds) ? data.clobTokenIds : JSON.parse(data.clobTokenIds);
      slug = candidate; tokens = [String(ids[0]), String(ids[1])];
      asks.clear(); bids.clear();
      if (bookHandle) await bookHandle.close().catch(() => {});
      bookHandle = await (client as any).subscribe([{ topic: "market", tokenIds: tokens }]);
      const mine = bookHandle;
      void (async () => {
        try {
          for await (const ev of mine) {
            if (mine !== bookHandle) break;
            const p: any = ev.payload;
            if (ev.type === "book") {
              const id = String(p.tokenId);
              bids.set(id, new Map((p.bids ?? []).map((l: any) => [String(l.price), String(l.size)])));
              asks.set(id, new Map((p.asks ?? []).map((l: any) => [String(l.price), String(l.size)])));
              emitBook();
            } else if (ev.type === "price_change") {
              for (const ch of p.priceChanges ?? []) {
                const id = String(ch.tokenId);
                const side = String(ch.side).toUpperCase() === "BUY" ? bids : asks;
                const m = side.get(id) ?? new Map<string, string>();
                Number(ch.size) > 0 ? m.set(String(ch.price), String(ch.size)) : m.delete(String(ch.price));
                side.set(id, m);
              }
              emitBook();
            }
          }
        } catch { /* rollover */ }
      })();
      console.log(`following ${slug}`);
    } catch { /* next window not published yet */ }
  };
  await followCurrent();
  const roll = setInterval(() => { void followCurrent(); }, 5000);

  // --- events ----------------------------------------------------------------
  // A Binance move of `moveBps` starts an event; we then look for the first Polymarket response.
  const lagsBook: number[] = [];
  const lagsRelay: number[] = [];
  let events = 0, noResponse = 0;
  const moveSizes: number[] = [];

  // A rolling lookback, not a fixed origin: the question is "has Binance moved sharply in the last
  // second", which is what a lead-lag signal would trade on. Measuring drift from a fixed anchor
  // instead answers "has BTC moved all session", which fires on nothing and then everything.
  const lookbackMs = numberArg("lookbackMs", 1000);
  let lastEventAt = 0;
  const scan = setInterval(() => {
    const nowTick = binance.last;
    if (!nowTick) return;
    const past = binance.at(nowTick.t - lookbackMs);
    if (past == null) return;
    const moved = (nowTick.v - past) / past * 10_000;
    moveSizes.push(Math.abs(moved));
    if (Math.abs(moved) < moveBps) return;
    // One event per lookback window, so a single sustained move is not counted many times.
    if (nowTick.t - lastEventAt < lookbackMs) return;
    lastEventAt = nowTick.t;

    const sign = Math.sign(moved);
    const t0 = nowTick.t;
    events++;
    // Up rises when BTC rises, so the book should move in the same direction.
    const bookBase = book.at(t0);
    const relayBase = relay.at(t0);
    setTimeout(() => {
      if (bookBase != null) {
        const hit = book.crossedAfter(t0, bookBase, bookMove, sign);
        hit != null ? lagsBook.push(hit - t0) : noResponse++;
      }
      if (relayBase != null) {
        const hit = relay.crossedAfter(t0, relayBase, relayBase * moveBps / 10_000, sign);
        if (hit != null) lagsRelay.push(hit - t0);
      }
    }, 4000);
  }, 50);

  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 30_000));
    console.log(`  binance=${binanceTicks} relay=${relayTicks} book=${bookTicks} events=${events} bookLags=${lagsBook.length}`);
  }

  clearInterval(scan); clearInterval(roll);
  bws.close();
  await relayHandle.close().catch(() => {});
  if (bookHandle) await bookHandle.close().catch(() => {});
  await new Promise(r => setTimeout(r, 4500));

  const stats = (a: number[], label: string): void => {
    if (!a.length) { console.log(`${label}: no measurable response`); return; }
    a.sort((x, y) => x - y);
    const q = (p: number) => a[Math.floor(p * (a.length - 1))];
    console.log(`${label}: n=${a.length}  p10 ${q(.1)}ms  median ${q(.5)}ms  p90 ${q(.9)}ms`);
  };
  console.log(`\n=== ${minutes} MINUTES ===`);
  console.log(`binance ticks ${binanceTicks}   relay ticks ${relayTicks}   book ticks ${bookTicks}`);
  moveSizes.sort((x, y) => x - y);
  const mq = (f: number) => moveSizes.length ? moveSizes[Math.floor(f * (moveSizes.length - 1))].toFixed(2) : "-";
  console.log(`observed ${lookbackMs}ms Binance moves (bps): median ${mq(.5)}  p90 ${mq(.9)}  p99 ${mq(.99)}  max ${mq(1)}`);
  console.log(`binance moves of >=${moveBps}bps: ${events}   with no book response within 4s: ${noResponse}`);
  stats(lagsRelay, "\nlag of POLYMARKET'S BINANCE RELAY behind Binance direct");
  stats(lagsBook, "lag of the POLYMARKET BOOK behind Binance direct");
  console.log(`\nThe book lag is the whole opportunity. The relay lag is how much of it the current`);
  console.log(`strategy throws away by reading Binance through Polymarket instead of directly.`);
};

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
