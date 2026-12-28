// Profiles wallets that buy crypto up/down outcomes once the winner is effectively known, and
// separates the three entry phases `resolution-lock` reproduces: settled (after the window closed),
// locked (shortly before it closes) and consensus (the book already prices ~0.99).
// Module scope keeps these helpers from colliding with the other analysis scripts.
export {};

const DEFAULT_WALLETS = [
  "0xee65685de42f8de9a03b4c53ee77d56a20d2cfc9",
  "0x13f0bcec1e2e60ec9acc3bee4d2da2fe9694a50f",
  "0xa7614974faca5be9a1b809c978d0a8fc532a866b",
];
const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const RPC_URLS = [
  "https://polygon-bor-rpc.publicnode.com",
  "https://polygon.drpc.org",
  "https://1rpc.io/matic",
];

const TIMEFRAME_SECONDS: Record<string, number> = {
  "1m": 60,
  "2m": 120,
  "3m": 180,
  "5m": 300,
  "10m": 600,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "4h": 14_400,
};

type Trade = {
  side: "BUY" | "SELL";
  conditionId: string;
  size: number;
  price: number;
  timestamp: number;
  slug: string;
  outcome: string;
  outcomeIndex: number;
  transactionHash: string;
  name?: string;
};

type WindowedTrade = Trade & {
  asset: string;
  timeframe: string;
  end: number;
  /** Positive once the resolution window has already closed. */
  secondsAfterEnd: number;
};

/** The phase of `resolution-lock` that would have produced this fill. */
type Phase = "settled" | "locked" | "consensus";

const numberArg = (name: string, fallback: number): number => {
  const entry = process.argv.find(argument => argument.startsWith(`--${name}=`));
  if (!entry)
    return fallback;
  const value = Number(entry.slice(name.length + 3));
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`--${name} must be positive.`);
  return Math.floor(value);
};

const listArg = (name: string, fallback: string[]): string[] => {
  const entry = process.argv.find(argument => argument.startsWith(`--${name}=`));
  return entry
    ? entry.slice(name.length + 3).split(",").map(value => value.trim().toLowerCase()).filter(Boolean)
    : fallback;
};

const fetchJson = async <T>(url: string, attempts = 4): Promise<T> => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok)
        throw new Error(`${response.status} ${response.statusText}`);
      return await response.json() as T;
    } catch (error) {
      lastError = error;
      if (attempt < attempts)
        await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }
  throw lastError;
};

const quantile = (values: number[], percentile: number): number => {
  if (values.length === 0)
    return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = (sorted.length - 1) * percentile;
  const lower = Math.floor(index);
  const fraction = index - lower;
  return sorted[lower] + ((sorted[lower + 1] ?? sorted[lower]) - sorted[lower]) * fraction;
};

const round = (value: number | null, digits = 4): number | null => value == null
  ? null
  : Number(value.toFixed(digits));

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

let rpcCursor = 0;

const rpcCall = async (method: string, params: unknown[]): Promise<any> => {
  for (let attempt = 0; attempt < RPC_URLS.length * 2; attempt++) {
    const url = RPC_URLS[(rpcCursor++) % RPC_URLS.length];
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      const payload = await response.json() as any;
      if (payload?.result)
        return payload.result;
    } catch {
      // try the next endpoint
    }
  }
  return null;
};

const toWindowedTrade = (trade: Trade): WindowedTrade | null => {
  const match = /^([a-z0-9]+)-updown-([0-9a-z]+)-(\d+)$/.exec(trade.slug);
  const timeframe = match ? TIMEFRAME_SECONDS[match[2]] : undefined;
  if (!match || !timeframe)
    return null;
  const end = Number(match[3]) + timeframe;
  return {
    ...trade,
    asset: match[1],
    timeframe: match[2],
    end,
    secondsAfterEnd: trade.timestamp - end,
  };
};

const fetchTrades = async (wallet: string, maxTrades: number): Promise<Trade[]> => {
  const trades: Trade[] = [];
  for (let offset = 0; offset < maxTrades; offset += 500) {
    const page = await fetchJson<Trade[]>(
      `${DATA_API}/trades?user=${wallet}&limit=500&offset=${offset}`,
    );
    if (!Array.isArray(page) || page.length === 0)
      break;
    trades.push(...page);
    if (page.length < 500)
      break;
  }
  return trades;
};

const fetchWinners = async (slugs: string[]): Promise<Map<string, number | null>> => {
  const winners = new Map<string, number | null>();
  for (let index = 0; index < slugs.length; index += 20) {
    const batch = slugs.slice(index, index + 20);
    const query = batch.map(slug => `slug=${slug}`).join("&");
    try {
      const events = await fetchJson<any[]>(`${GAMMA_API}/events?${query}`);
      for (const event of events) {
        const market = event?.markets?.[0];
        if (!market?.closed)
          continue;
        const prices = JSON.parse(String(market.outcomePrices ?? "[]")).map(Number);
        if (prices.length !== 2)
          continue;
        winners.set(event.slug, prices[0] > 0.5 ? 0 : prices[1] > 0.5 ? 1 : null);
      }
    } catch {
      // leave the batch unresolved
    }
    for (const slug of batch) {
      if (!winners.has(slug))
        winners.set(slug, null);
    }
  }
  return winners;
};

/**
 * The exchange emits `OrderFilled(orderHash, maker, taker, ...)` once per matched order. The taker
 * order is recorded with the exchange itself as `taker`, so a fill where our wallet is the maker and
 * the exchange is the taker means the wallet crossed the book.
 */
const classifyFillRole = async (
  wallet: string,
  transactionHash: string,
): Promise<"taker" | "maker" | null> => {
  const receipt = await rpcCall("eth_getTransactionReceipt", [transactionHash]);
  if (!receipt?.logs)
    return null;
  let isMaker = false;
  for (const log of receipt.logs) {
    if (!Array.isArray(log.topics) || log.topics.length !== 4)
      continue;
    const maker = `0x${String(log.topics[2]).slice(26)}`.toLowerCase();
    const taker = `0x${String(log.topics[3]).slice(26)}`.toLowerCase();
    if (maker !== wallet)
      continue;
    if (taker === String(log.address).toLowerCase())
      return "taker";
    isMaker = true;
  }
  return isMaker ? "maker" : null;
};

/**
 * Assigns each fill to the phase that could have produced it. Anything at or after the close needed
 * no forecast; a near-close fill is reachable by a bounded pre-close lock; anything earlier could
 * only have come from trusting the book's own price.
 */
const classifyPhase = (trade: WindowedTrade, lockLeadSeconds: number): Phase => {
  if (trade.secondsAfterEnd >= 0)
    return "settled";
  return -trade.secondsAfterEnd <= lockLeadSeconds ? "locked" : "consensus";
};

const bucketTiming = (secondsAfterEnd: number): string => {
  if (secondsAfterEnd >= 20) return "after +20s";
  if (secondsAfterEnd >= 10) return "after +10..20s";
  if (secondsAfterEnd >= 5) return "after +5..10s";
  if (secondsAfterEnd >= 0) return "after 0..5s";
  const before = -secondsAfterEnd;
  if (before <= 5) return "0-5s before";
  if (before <= 15) return "5-15s before";
  if (before <= 30) return "15-30s before";
  if (before <= 60) return "30-60s before";
  if (before <= 120) return "60-120s before";
  return ">120s before";
};

const bucketPrice = (price: number): string => {
  if (price >= 0.99) return ">=0.99";
  if (price >= 0.97) return "0.97-0.99";
  if (price >= 0.95) return "0.95-0.97";
  if (price >= 0.90) return "0.90-0.95";
  if (price >= 0.75) return "0.75-0.90";
  if (price >= 0.50) return "0.50-0.75";
  return "<0.50";
};

const countBy = <T>(items: T[], key: (item: T) => string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const bucket = key(item);
    counts[bucket] = (counts[bucket] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1]));
};

const scoreGroup = (trades: WindowedTrade[], winners: Map<string, number | null>) => {
  const resolved = trades.filter(trade => winners.get(trade.slug) != null);
  const wins = resolved.filter(trade => winners.get(trade.slug) === trade.outcomeIndex);
  const stake = sum(resolved.map(trade => trade.size * trade.price));
  const payout = sum(wins.map(trade => trade.size));
  return {
    fills: trades.length,
    resolvedFills: resolved.length,
    winRate: round(resolved.length === 0 ? null : wins.length / resolved.length),
    stakeUsdc: round(stake, 2),
    grossPnlUsdc: round(payout - stake, 2),
    roi: round(stake === 0 ? null : (payout - stake) / stake),
    volumeWeightedEntryPrice: round(
      resolved.length === 0 ? null : stake / Math.max(1e-9, sum(resolved.map(trade => trade.size))),
    ),
  };
};

const summarize = (trades: WindowedTrade[], winners: Map<string, number | null>, lockLeadSeconds: number) => {
  const timing = trades.map(trade => trade.secondsAfterEnd);
  const byPhase: Record<string, unknown> = {};
  for (const phase of ["settled", "locked", "consensus"] as Phase[]) {
    const group = trades.filter(trade => classifyPhase(trade, lockLeadSeconds) === phase);
    if (group.length > 0)
      byPhase[phase] = scoreGroup(group, winners);
  }
  const byTiming: Record<string, unknown> = {};
  for (const [bucket, group] of Object.entries(
    trades.reduce<Record<string, WindowedTrade[]>>((groups, trade) => {
      const key = bucketTiming(trade.secondsAfterEnd);
      (groups[key] ??= []).push(trade);
      return groups;
    }, {}),
  )) {
    const scored = scoreGroup(group, winners);
    byTiming[bucket] = { fills: scored.fills, winRate: scored.winRate, roi: scored.roi };
  }

  return {
    overall: scoreGroup(trades, winners),
    secondsAfterEnd: {
      p05: round(quantile(timing, 0.05), 1),
      p25: round(quantile(timing, 0.25), 1),
      median: round(quantile(timing, 0.5), 1),
      p75: round(quantile(timing, 0.75), 1),
      p95: round(quantile(timing, 0.95), 1),
      min: round(Math.min(...timing), 1),
      max: round(Math.max(...timing), 1),
    },
    byPhase,
    byEntryTiming: byTiming,
    byEntryPrice: countBy(trades, trade => bucketPrice(trade.price)),
  };
};

const analyzeWallet = async (
  wallet: string,
  maxTrades: number,
  sampleSize: number,
  roleSampleSize: number,
  lockLeadSeconds: number,
) => {
  const trades = await fetchTrades(wallet, maxTrades);
  const buys = trades
    .filter(trade => trade.side === "BUY")
    .map(toWindowedTrade)
    .filter((trade): trade is WindowedTrade => trade != null);

  const step = Math.max(1, Math.floor(buys.length / sampleSize));
  const sample: WindowedTrade[] = [];
  for (let index = 0; index < buys.length && sample.length < sampleSize; index += step)
    sample.push(buys[index]);

  const winners = await fetchWinners([...new Set(sample.map(trade => trade.slug))]);

  const roleStep = Math.max(1, Math.floor(buys.length / roleSampleSize));
  const roles = { taker: 0, maker: 0, unresolved: 0 };
  for (let index = 0, checked = 0; index < buys.length && checked < roleSampleSize; index += roleStep, checked++) {
    const role = await classifyFillRole(wallet.toLowerCase(), buys[index].transactionHash);
    if (role === "taker") roles.taker++;
    else if (role === "maker") roles.maker++;
    else roles.unresolved++;
  }

  // Fills per market show whether the wallet places one order or keeps re-sweeping fresh asks.
  const perMarket = new Map<string, number>();
  const perMarketNotional = new Map<string, number>();
  for (const trade of buys) {
    const key = `${trade.slug}|${trade.outcome}`;
    perMarket.set(key, (perMarket.get(key) ?? 0) + 1);
    perMarketNotional.set(key, (perMarketNotional.get(key) ?? 0) + trade.size * trade.price);
  }
  const notionals = [...perMarketNotional.values()];

  return {
    wallet,
    name: trades[0]?.name ?? null,
    totalTrades: trades.length,
    upDownBuys: buys.length,
    sellFills: trades.filter(trade => trade.side === "SELL").length,
    fillRole: roles,
    perMarket: {
      markets: perMarket.size,
      fillsPerMarketAverage: round(buys.length / Math.max(1, perMarket.size), 2),
      fillsPerMarketMax: Math.max(0, ...perMarket.values()),
      notionalUsdcMedian: round(quantile(notionals, 0.5), 2),
      notionalUsdcMax: round(Math.max(0, ...notionals), 2),
    },
    marketMix: Object.fromEntries(
      Object.entries(countBy(buys, trade => `${trade.asset}/${trade.timeframe}`)).slice(0, 12),
    ),
    sampled: summarize(sample, winners, lockLeadSeconds),
  };
};

const main = async () => {
  const wallets = listArg("wallets", DEFAULT_WALLETS);
  const maxTrades = numberArg("maxTrades", 4000);
  const sampleSize = numberArg("sample", 500);
  const roleSampleSize = numberArg("roleSample", 30);
  const lockLeadSeconds = numberArg("lockLead", 60);

  const results = [];
  for (const wallet of wallets)
    results.push(await analyzeWallet(wallet, maxTrades, sampleSize, roleSampleSize, lockLeadSeconds));

  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), lockLeadSeconds, results }, null, 2));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
