const DEFAULT_WALLET = "0xeebde7a0e019a63e6b476eb425505b7b3e6eba30";
const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";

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
};

type MarketAnalysis = {
  slug: string;
  asset: "btc" | "eth";
  conditionId: string;
  winner: number | null;
  fills: number;
  makerFills: number;
  takerFills: number;
  buyFills: number;
  sellFills: number;
  shares: [number, number];
  cost: [number, number];
  avgPrice: [number, number];
  pairedShares: number;
  pairedAverageCost: number;
  grossPnl: number | null;
  estimatedTakerFees: number;
  grossPnlAfterEstimatedFees: number | null;
  elapsed: number[];
  fillSizes: number[];
  notional: number;
};

const numberArg = (name: string, fallback: number): number => {
  const entry = process.argv.find(argument => argument.startsWith(`--${name}=`));
  if (!entry)
    return fallback;
  const value = Number(entry.slice(name.length + 3));
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`--${name} must be positive.`);
  return Math.floor(value);
};

const stringArg = (name: string, fallback: string): string => {
  const entry = process.argv.find(argument => argument.startsWith(`--${name}=`));
  return entry ? entry.slice(name.length + 3) : fallback;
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

const mapConcurrent = async <T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await mapper(values[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

const getWinner = (market: any): number | null => {
  const prices = Array.isArray(market?.outcomePrices)
    ? market.outcomePrices.map(Number)
    : JSON.parse(String(market?.outcomePrices ?? "[]")).map(Number);
  if (!market?.closed || prices.length !== 2)
    return null;
  const winner = prices.findIndex((price: number) => price >= 0.999);
  return winner >= 0 ? winner : null;
};

const analyzeMarket = async (wallet: string, discoveryTrade: Trade): Promise<MarketAnalysis> => {
  const marketParam = encodeURIComponent(discoveryTrade.conditionId);
  const userParam = encodeURIComponent(wallet);
  const allUrl = `${DATA_API}/trades?user=${userParam}&market=${marketParam}&takerOnly=false&limit=10000&offset=0`;
  const takerUrl = `${DATA_API}/trades?user=${userParam}&market=${marketParam}&takerOnly=true&limit=10000&offset=0`;
  const gammaUrl = `${GAMMA_API}/markets/slug/${encodeURIComponent(discoveryTrade.slug)}`;
  const [allTrades, takerTrades, market] = await Promise.all([
    fetchJson<Trade[]>(allUrl),
    fetchJson<Trade[]>(takerUrl),
    fetchJson<any>(gammaUrl),
  ]);

  const takerHashes = new Set(takerTrades.map(trade => trade.transactionHash.toLowerCase()));
  const winner = getWinner(market);
  const shares: [number, number] = [0, 0];
  const cost: [number, number] = [0, 0];
  let estimatedTakerFees = 0;
  let makerFills = 0;
  let takerFills = 0;
  let buyFills = 0;
  let sellFills = 0;
  let notional = 0;
  const fillSizes: number[] = [];
  const elapsed: number[] = [];
  const start = Number(discoveryTrade.slug.match(/-(\d+)$/)?.[1] ?? 0);

  for (const trade of allTrades) {
    const direction = trade.side === "BUY" ? 1 : -1;
    const index = Number(trade.outcomeIndex);
    if (index !== 0 && index !== 1)
      continue;
    shares[index] += direction * Number(trade.size);
    cost[index] += direction * Number(trade.size) * Number(trade.price);
    notional += Number(trade.size) * Number(trade.price);
    fillSizes.push(Number(trade.size));
    elapsed.push(Number(trade.timestamp) - start);
    if (trade.side === "BUY") buyFills++;
    else sellFills++;
    if (takerHashes.has(trade.transactionHash.toLowerCase())) {
      takerFills++;
      estimatedTakerFees += Number(trade.size) * 0.07 * Number(trade.price) * (1 - Number(trade.price));
    } else {
      makerFills++;
    }
  }

  const avgPrice: [number, number] = [
    shares[0] === 0 ? 0 : cost[0] / shares[0],
    shares[1] === 0 ? 0 : cost[1] / shares[1],
  ];
  const pairedShares = Math.min(Math.max(0, shares[0]), Math.max(0, shares[1]));
  const pairedAverageCost = avgPrice[0] + avgPrice[1];
  const grossPnl = winner == null ? null : shares[winner] - cost[0] - cost[1];

  return {
    slug: discoveryTrade.slug,
    asset: discoveryTrade.slug.startsWith("btc-") ? "btc" : "eth",
    conditionId: discoveryTrade.conditionId,
    winner,
    fills: allTrades.length,
    makerFills,
    takerFills,
    buyFills,
    sellFills,
    shares,
    cost,
    avgPrice,
    pairedShares,
    pairedAverageCost,
    grossPnl,
    estimatedTakerFees,
    grossPnlAfterEstimatedFees: grossPnl == null ? null : grossPnl - estimatedTakerFees,
    elapsed,
    fillSizes,
    notional,
  };
};

const summarize = (markets: MarketAnalysis[]) => {
  const resolved = markets.filter(market => market.winner != null);
  const fills = sum(markets.map(market => market.fills));
  const makerFills = sum(markets.map(market => market.makerFills));
  const takerFills = sum(markets.map(market => market.takerFills));
  const grossPnl = sum(resolved.map(market => market.grossPnl ?? 0));
  const takerFees = sum(resolved.map(market => market.estimatedTakerFees));
  const fillSizes = markets.flatMap(market => market.fillSizes);
  const elapsed = markets.flatMap(market => market.elapsed);
  const pairedCosts = markets.filter(market => market.pairedShares > 0).map(market => market.pairedAverageCost);
  const netMarkets = resolved.map(market => market.grossPnlAfterEstimatedFees ?? 0);
  const elapsedBuckets = Array.from({ length: 10 }, (_, index) => {
    const lower = index * 30;
    const bucketFills = markets.flatMap(market => market.elapsed.map((time, fillIndex) => ({
      time,
      size: market.fillSizes[fillIndex],
    }))).filter(fill => fill.time >= lower && fill.time < lower + 30);
    return {
      seconds: `${lower}-${lower + 29}`,
      fills: bucketFills.length,
      shares: round(sum(bucketFills.map(fill => fill.size)), 2),
    };
  });

  return {
    markets: markets.length,
    resolvedMarkets: resolved.length,
    firstMarket: markets.at(-1)?.slug,
    lastMarket: markets[0]?.slug,
    fills,
    makerFills,
    takerFills,
    makerFillRate: round(fills === 0 ? 0 : makerFills / fills, 4),
    buyFills: sum(markets.map(market => market.buyFills)),
    sellFills: sum(markets.map(market => market.sellFills)),
    notional: round(sum(markets.map(market => market.notional)), 2),
    estimatedTakerFees: round(takerFees, 2),
    grossPnlBeforeFeesAndRebates: round(grossPnl, 2),
    grossPnlAfterEstimatedTakerFeesBeforeRebates: round(grossPnl - takerFees, 2),
    profitableMarketRate: round(resolved.length === 0 ? 0 : netMarkets.filter(pnl => pnl > 0).length / resolved.length, 4),
    pnlPerResolvedMarket: {
      p10: round(quantile(netMarkets, 0.10), 2),
      median: round(quantile(netMarkets, 0.50), 2),
      p90: round(quantile(netMarkets, 0.90), 2),
      mean: round(resolved.length === 0 ? 0 : sum(netMarkets) / resolved.length, 2),
    },
    fillSizeShares: {
      p10: round(quantile(fillSizes, 0.10), 2),
      median: round(quantile(fillSizes, 0.50), 2),
      p90: round(quantile(fillSizes, 0.90), 2),
      p99: round(quantile(fillSizes, 0.99), 2),
    },
    fillElapsedSeconds: {
      p10: round(quantile(elapsed, 0.10), 1),
      median: round(quantile(elapsed, 0.50), 1),
      p90: round(quantile(elapsed, 0.90), 1),
    },
    pairedAverageCost: {
      p10: round(quantile(pairedCosts, 0.10), 4),
      median: round(quantile(pairedCosts, 0.50), 4),
      p90: round(quantile(pairedCosts, 0.90), 4),
      belowOneRate: round(pairedCosts.length === 0 ? 0 : pairedCosts.filter(cost => cost < 1).length / pairedCosts.length, 4),
    },
    elapsedBuckets,
  };
};

const main = async () => {
  const wallet = stringArg("wallet", DEFAULT_WALLET).toLowerCase();
  const maxMarkets = numberArg("markets", 120);
  const concurrency = numberArg("concurrency", 8);
  const discovery = await fetchJson<Trade[]>(
    `${DATA_API}/trades?user=${encodeURIComponent(wallet)}&takerOnly=false&limit=10000&offset=0`,
  );
  const byCondition = new Map<string, Trade>();
  for (const trade of discovery) {
    if (!/^(btc|eth)-updown-5m-\d+$/.test(trade.slug))
      continue;
    if (!byCondition.has(trade.conditionId))
      byCondition.set(trade.conditionId, trade);
  }
  const selected = [...byCondition.values()]
    .sort((left, right) => right.timestamp - left.timestamp)
    .slice(0, maxMarkets);
  if (selected.length === 0)
    throw new Error("No BTC/ETH 5-minute markets found in the discovery window.");

  process.stderr.write(`Analyzing ${selected.length} BTC/ETH 5-minute markets for ${wallet}...\n`);
  const analyses = await mapConcurrent(selected, concurrency, async (trade, index) => {
    const analysis = await analyzeMarket(wallet, trade);
    if ((index + 1) % 20 === 0)
      process.stderr.write(`Completed ${index + 1}/${selected.length}\n`);
    return analysis;
  });
  const output = {
    wallet,
    generatedAt: new Date().toISOString(),
    combined: summarize(analyses),
    btc: summarize(analyses.filter(market => market.asset === "btc")),
    eth: summarize(analyses.filter(market => market.asset === "eth")),
    markets: analyses.map(market => ({
      slug: market.slug,
      winner: market.winner,
      fills: market.fills,
      makerFillRate: round(market.fills === 0 ? 0 : market.makerFills / market.fills, 4),
      shares: market.shares.map(value => round(value, 2)),
      avgPrice: market.avgPrice.map(value => round(value, 4)),
      pairedAverageCost: round(market.pairedAverageCost, 4),
      grossPnlAfterEstimatedFees: round(market.grossPnlAfterEstimatedFees, 2),
    })),
  };
  console.log(JSON.stringify(output, null, 2));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
