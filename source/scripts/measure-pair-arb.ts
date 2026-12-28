/**
 * Measures how often the two legs of a complete set can be bought aggressively for less than the
 * $1.00 they redeem for, and how long each such window stays open.
 *
 * This is the question that decides whether a taker leg is worth building at all. The benchmark
 * trader takes 53.7% of his volume and gets a *better* average price taking (0.4672) than making
 * (0.4922), which only makes sense if he is lifting offers that are briefly mispriced. Our own
 * quote-plan logs never show it - the combined ask sits at exactly 1.010 in every snapshot - but
 * those logs are throttled to material changes, so an opportunity lasting a few hundred
 * milliseconds would never appear in them. This subscribes to the raw websocket feed and looks at
 * every tick.
 *
 * Read-only: a public client, no wallet, no key, no orders. Safe to run against production.
 *
 *   npx tsx scripts/measure-pair-arb.ts --minutes=60 --prefix=btc-updown-5m
 */
import { createPublicClient, production } from "@polymarket/client";
import axios from "axios";

type Level = { price: string; size: string };

const numberArg = (name: string, fallback: number): number => {
  const hit = process.argv.find(argument => argument.startsWith(`--${name}=`));
  const parsed = hit ? Number(hit.slice(name.length + 3)) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
};

const stringArg = (name: string, fallback: string): string => {
  const hit = process.argv.find(argument => argument.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

/** Best ask and the size resting on it, or null when that side of the book is empty. */
const bestAsk = (levels: Map<string, string>): { price: number; size: number } | null => {
  let best: { price: number; size: number } | null = null;
  for (const [price, size] of levels) {
    const p = Number(price), s = Number(size);
    if (!(p > 0) || !(s > 0))
      continue;
    if (!best || p < best.price)
      best = { price: p, size: s };
  }
  return best;
};

const main = async (): Promise<void> => {
  const minutes = numberArg("minutes", 60);
  const prefix = stringArg("prefix", "btc-updown-5m");
  const client = createPublicClient({ environment: production });

  // Follow whichever market is currently live, re-resolving as each five-minute window rolls.
  let tokens: [string, string] | null = null;
  let slug = "";
  const resolveCurrent = async (): Promise<void> => {
    const now = Math.floor(Date.now() / 1000);
    const start = now - (now % 300);
    const candidate = `${prefix}-${start}`;
    if (candidate === slug)
      return;
    try {
      const { data } = await axios.get(`https://gamma-api.polymarket.com/markets/slug/${candidate}`);
      const ids = Array.isArray(data.clobTokenIds) ? data.clobTokenIds : JSON.parse(data.clobTokenIds);
      slug = candidate;
      tokens = [String(ids[0]), String(ids[1])];
      books.clear();
      console.log(`\n--- now following ${slug}`);
    } catch {
      // The next window may not be published yet; try again on the following tick.
    }
  };

  const books = new Map<string, { bids: Map<string, string>; asks: Map<string, string> }>();
  let ticks = 0;
  let bothSided = 0;
  const combined: number[] = [];
  // An opportunity is a contiguous run of ticks with a sub-$1.00 combined ask.
  let openedAt = 0;
  let openedBest = 0;
  let openedSize = 0;
  const episodes: Array<{ ms: number; best: number; size: number }> = [];

  const onTick = (): void => {
    if (!tokens)
      return;
    const up = books.get(tokens[0]);
    const down = books.get(tokens[1]);
    if (!up || !down)
      return;
    const a = bestAsk(up.asks), b = bestAsk(down.asks);
    ticks++;
    if (!a || !b)
      return;
    bothSided++;
    const pair = a.price + b.price;
    combined.push(pair);

    if (pair < 1) {
      // Size the opportunity by the leg that runs out first - a complete set needs both.
      const size = Math.min(a.size, b.size);
      if (openedAt === 0) {
        openedAt = Date.now();
        openedBest = pair;
        openedSize = size;
      } else {
        openedBest = Math.min(openedBest, pair);
        openedSize = Math.max(openedSize, size);
      }
    } else if (openedAt !== 0) {
      episodes.push({ ms: Date.now() - openedAt, best: openedBest, size: openedSize });
      openedAt = 0;
    }
  };

  const deadline = Date.now() + minutes * 60_000;
  const started = Date.now();

  // The subscription is bound to a fixed set of token ids, so a five-minute rollover needs a new
  // one. Getting this wrong silently freezes the measurement: the stream stays open and healthy,
  // it is simply reporting on a market nobody trades any more.
  let handle: any = null;
  const resubscribe = async (): Promise<void> => {
    const previous = slug;
    await resolveCurrent();
    if (slug === previous && handle)
      return;
    if (handle)
      await handle.close().catch(() => {});
    handle = tokens ? await (client as any).subscribe([{ topic: "market", tokenIds: tokens }]) : null;
    if (!handle)
      return;
    const mine = handle;
    void (async () => {
      try {
        for await (const event of mine) {
          if (mine !== handle)
            break;
          const payload: any = event.payload;
          if (event.type === "book") {
            const tokenId = String(payload.tokenId);
            books.set(tokenId, {
              bids: new Map((payload.bids ?? []).map((l: Level) => [String(l.price), String(l.size)])),
              asks: new Map((payload.asks ?? []).map((l: Level) => [String(l.price), String(l.size)])),
            });
            onTick();
          } else if (event.type === "price_change") {
            for (const change of payload.priceChanges ?? []) {
              const book = books.get(String(change.tokenId));
              if (!book)
                continue;
              const levels = String(change.side).toUpperCase() === "BUY" ? book.bids : book.asks;
              Number(change.size) > 0
                ? levels.set(String(change.price), String(change.size))
                : levels.delete(String(change.price));
            }
            onTick();
          }
        }
      } catch {
        // A closed stream during rollover is expected; the replacement is already running.
      }
    })();
  };

  await resubscribe();
  const rollover = setInterval(() => { void resubscribe(); }, 5000);

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 30_000));
    const mins = ((Date.now() - started) / 60000).toFixed(1);
    console.log(`  ${mins}m  ticks=${ticks}  two-sided=${bothSided}  episodes=${episodes.length}  slug=${slug}`);
  }

  clearInterval(rollover);
  if (handle)
    await handle.close().catch(() => {});

  combined.sort((x, y) => x - y);
  const q = (p: number) => combined.length ? combined[Math.floor(p * (combined.length - 1))] : NaN;
  console.log(`\n=== ${minutes} MINUTES OF ${prefix} ===`);
  console.log(`book updates            ${ticks}`);
  console.log(`with both asks present  ${bothSided}`);
  console.log(`combined ask  p01 ${q(.01).toFixed(3)}  p05 ${q(.05).toFixed(3)}  median ${q(.5).toFixed(3)}  min ${q(0).toFixed(3)}`);
  const under = combined.filter(x => x < 1).length;
  console.log(`\nticks with ask+ask < 1.00:  ${under}/${bothSided} = ${(100 * under / Math.max(1, bothSided)).toFixed(2)}%`);

  if (episodes.length === 0) {
    console.log("\nNo sub-$1.00 window opened at any point. A taker leg has nothing to capture here.");
    return;
  }
  episodes.sort((x, y) => x.ms - y.ms);
  const med = episodes[Math.floor(episodes.length / 2)];
  const totalProfit = episodes.reduce((s, e) => s + (1 - e.best) * e.size, 0);
  console.log(`\nepisodes ${episodes.length}`);
  console.log(`  duration   median ${med.ms}ms   p90 ${episodes[Math.floor(.9 * episodes.length)].ms}ms   max ${episodes.at(-1)!.ms}ms`);
  console.log(`  best pair cost seen ${Math.min(...episodes.map(e => e.best)).toFixed(4)}`);
  console.log(`  theoretical maximum if every one were captured in full: $${totalProfit.toFixed(2)}`);
  console.log(`\nThat figure is an upper bound and nothing like an achievable number: it assumes zero`);
  console.log(`latency, the full resting size on both legs, and no competition for the same offers.`);
};

main().then(
  () => process.exit(0),
  error => { console.error(error instanceof Error ? error.message : error); process.exit(1); },
);
