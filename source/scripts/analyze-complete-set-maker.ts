import * as fs from "fs";
import * as path from "path";

const DEFAULT_LOG_DIRECTORY = "./log";

type QuotePlan = {
  slug: string;
  elapsed: number;
  fair: [number, number];
  bestBid: [number, number];
  bestAsk: [number, number];
  quoted: [boolean, boolean];
  /** Top-of-ladder intended bid per outcome, or null when that leg is not quotable. */
  planTop: [number | null, number | null];
  quotedPair: number | null;
  budget: number;
  held: [number, number];
  dryRun: boolean;
};

type MarketClose = {
  slug: string;
  shares: [number, number];
  paired: number;
  unpaired: number;
  combinedCost: number;
  lockedEdge: number;
  takerSpend: number;
};

type TakerAttempt = {
  slug: string;
  reason: "pair-completion" | "value";
  amount: number;
  dryRun: boolean;
};

const stringArg = (name: string, fallback: string): string => {
  const entry = process.argv.find(argument => argument.startsWith(`--${name}=`));
  return entry ? entry.slice(name.length + 3) : fallback;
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

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

const round = (value: number, digits = 4): number => Number(value.toFixed(digits));

const readLogs = (target: string): string[] => {
  const stats = fs.statSync(target);
  const files = stats.isDirectory()
    ? fs.readdirSync(target).filter(name => name.endsWith(".log")).map(name => path.join(target, name))
    : [target];
  if (files.length === 0)
    throw new Error(`No .log files found in ${target}.`);
  return files.flatMap(file => fs.readFileSync(file, "utf8").split(/\r?\n/));
};

/** Plan entries look like `0.47x10.0/2L`, or the literal `none` when a leg is not quotable. */
const parsePlanTop = (entry: string): number | null => {
  const price = Number(entry.trim().split("x")[0]);
  return Number.isFinite(price) ? price : null;
};

const QUOTE_PLAN = /quote plan slug=(\S+) elapsed=(-?\d+)s fair=\[([\d.]+),([\d.]+)\] book=\[(-?[\d.]+)\/(-?[\d.]+),(-?[\d.]+)\/(-?[\d.]+)\] plan=\[([^,\]]+),([^\]]+)\] quotedPair=(\S+) budget=([\d.]+) held=\[([\d.]+),([\d.]+)\] combinedCost=([\d.]+)(?: reserve=[\d.]+)?(?: unpairedCap=[\d.]+)? dryRun=(\w+)/;
const MARKET_CLOSE = /market closed slug=(\S+) shares=\[([\d.]+),([\d.]+)\] paired=([\d.]+) unpaired=([\d.]+) combinedCost=([\d.]+) lockedEdge=(-?[\d.]+) takerSpend=([\d.]+)/;
const TAKER = /taker (pair-completion|value) slug=(\S+) .*?amount=([\d.]+) dryRun=(\w+)/;
const BASELINE = /settlement baseline slug=(\S+)/;

const parse = (lines: string[]) => {
  const plans: QuotePlan[] = [];
  const closes: MarketClose[] = [];
  const takers: TakerAttempt[] = [];
  const baselines = new Set<string>();
  const problems = new Map<string, number>();

  for (const line of lines) {
    const plan = QUOTE_PLAN.exec(line);
    if (plan) {
      plans.push({
        slug: plan[1],
        elapsed: Number(plan[2]),
        fair: [Number(plan[3]), Number(plan[4])],
        bestBid: [Number(plan[5]), Number(plan[7])],
        bestAsk: [Number(plan[6]), Number(plan[8])],
        quoted: [plan[9].trim() !== "none", plan[10].trim() !== "none"],
        planTop: [parsePlanTop(plan[9]), parsePlanTop(plan[10])],
        quotedPair: plan[11] === "n/a" ? null : Number(plan[11]),
        budget: Number(plan[12]),
        held: [Number(plan[13]), Number(plan[14])],
        dryRun: plan[16] === "true",
      });
      continue;
    }
    const close = MARKET_CLOSE.exec(line);
    if (close) {
      closes.push({
        slug: close[1],
        shares: [Number(close[2]), Number(close[3])],
        paired: Number(close[4]),
        unpaired: Number(close[5]),
        combinedCost: Number(close[6]),
        lockedEdge: Number(close[7]),
        takerSpend: Number(close[8]),
      });
      continue;
    }
    const taker = TAKER.exec(line);
    if (taker) {
      takers.push({
        slug: taker[2],
        reason: taker[1] as TakerAttempt["reason"],
        amount: Number(taker[3]),
        dryRun: taker[4] === "true",
      });
      continue;
    }
    const baseline = BASELINE.exec(line);
    if (baseline) {
      baselines.add(baseline[1]);
      continue;
    }
    for (const marker of [
      "cancellation failed",
      "passive quote skipped",
      "reference feed unavailable",
      "persistent Binance/Chainlink divergence",
      "order refresh failed",
      "order-book fetch failed",
      "market preparation failed",
      "retaining state with unresolved live orders",
      "quote cycle failed",
    ]) {
      if (line.includes(marker))
        problems.set(marker, (problems.get(marker) ?? 0) + 1);
    }
  }

  return { plans, closes, takers, baselines, problems };
};

const main = (): void => {
  const target = stringArg("log", DEFAULT_LOG_DIRECTORY);
  const { plans, closes, takers, baselines, problems } = parse(readLogs(target));
  if (plans.length === 0 && closes.length === 0)
    throw new Error(`No complete-set-maker activity found in ${target}.`);

  const dryRun = plans.length > 0 && plans.every(plan => plan.dryRun);
  console.log(`=== RUN ===`);
  console.log(`source            ${target}`);
  console.log(`mode              ${dryRun ? "DRY RUN (no orders placed)" : "LIVE"}`);
  console.log(`markets baselined ${baselines.size}`);
  console.log(`quote-plan lines  ${plans.length}`);

  // --- quoting behaviour -------------------------------------------------
  const bothLegs = plans.filter(plan => plan.quoted[0] && plan.quoted[1]);
  const oneLeg = plans.filter(plan => plan.quoted[0] !== plan.quoted[1]);
  const noLeg = plans.filter(plan => !plan.quoted[0] && !plan.quoted[1]);
  const pairPlans = plans.filter(plan => plan.quotedPair != null);
  const pairCosts = pairPlans.map(plan => plan.quotedPair!);
  const insideBudget = pairPlans.filter(plan => plan.quotedPair! <= plan.budget);

  console.log(`\n=== QUOTING ===`);
  console.log(`both legs quoted  ${bothLegs.length} (${(100 * bothLegs.length / plans.length).toFixed(1)}%)`);
  console.log(`one leg only      ${oneLeg.length} (${(100 * oneLeg.length / plans.length).toFixed(1)}%)`);
  console.log(`nothing quotable  ${noLeg.length} (${(100 * noLeg.length / plans.length).toFixed(1)}%)`);
  if (pairCosts.length > 0) {
    console.log(`quotedPair        p10 ${round(quantile(pairCosts, 0.1), 3)}  ` +
      `median ${round(quantile(pairCosts, 0.5), 3)}  p90 ${round(quantile(pairCosts, 0.9), 3)}`);
    console.log(`  within budget   ${insideBudget.length}/${pairCosts.length} ` +
      `(${(100 * insideBudget.length / pairCosts.length).toFixed(1)}%)`);
  }

  // Queue position is what decides whether a passive quote ever fills: a bid below the resting
  // best bid sits behind the whole queue and will only trade after everyone ahead of it.
  let atOrBetter = 0;
  let behind = 0;
  const shortfalls: number[] = [];
  for (const plan of plans) {
    for (const index of [0, 1]) {
      const top = plan.planTop[index];
      const bid = plan.bestBid[index];
      if (top == null || bid <= 0)
        continue;
      if (top >= bid - 1e-9)
        atOrBetter++;
      else {
        behind++;
        shortfalls.push(bid - top);
      }
    }
  }
  const quotedLegs = atOrBetter + behind;

  console.log(`\n=== QUEUE POSITION (why fills happen or don't) ===`);
  if (quotedLegs === 0)
    console.log("  no quoted legs had a resting best bid to compare against");
  else {
    console.log(`legs at/above best bid  ${atOrBetter}/${quotedLegs} (${(100 * atOrBetter / quotedLegs).toFixed(1)}%)`);
    console.log(`legs behind best bid    ${behind}/${quotedLegs} (${(100 * behind / quotedLegs).toFixed(1)}%)`);
    if (shortfalls.length > 0)
      console.log(`  shortfall when behind median ${round(quantile(shortfalls, 0.5), 3)}  ` +
        `p90 ${round(quantile(shortfalls, 0.9), 3)}`);
  }
  const spreads = plans
    .flatMap(plan => [0, 1].map(index => plan.bestAsk[index] - plan.bestBid[index]))
    .filter(spread => Number.isFinite(spread) && spread > 0 && spread < 1);
  if (spreads.length > 0)
    console.log(`book spread             median ${round(quantile(spreads, 0.5), 3)}  ` +
      `p90 ${round(quantile(spreads, 0.9), 3)}`);

  // --- realised economics -------------------------------------------------
  console.log(`\n=== FILLED MARKETS (${closes.length}) ===`);
  if (closes.length === 0) {
    console.log(dryRun
      ? "  none - expected in a dry run, nothing fills so no close summary is emitted."
      : "  none - the strategy quoted but never got filled. See QUOTING above for why.");
  } else {
    const withPairs = closes.filter(close => close.paired > 0);
    const profitable = withPairs.filter(close => close.combinedCost < 1);
    const combined = withPairs.map(close => close.combinedCost);
    const totalPaired = sum(closes.map(close => close.paired));
    const totalUnpaired = sum(closes.map(close => close.unpaired));
    const totalShares = totalPaired * 2 + totalUnpaired;

    console.log(`markets with pairs   ${withPairs.length}/${closes.length}`);
    console.log(`combinedCost         p10 ${round(quantile(combined, 0.1), 4)}  ` +
      `median ${round(quantile(combined, 0.5), 4)}  p90 ${round(quantile(combined, 0.9), 4)}`);
    console.log(`  below 1.00         ${profitable.length}/${withPairs.length} ` +
      `(${(100 * profitable.length / Math.max(1, withPairs.length)).toFixed(1)}%)`);
    console.log(`paired shares        ${round(totalPaired, 1)}`);
    console.log(`unpaired shares      ${round(totalUnpaired, 1)} ` +
      `(${(100 * totalUnpaired / Math.max(1, totalShares)).toFixed(1)}% of all shares)`);
    console.log(`\n--- EDGE DECOMPOSITION ---`);
    const locked = sum(closes.map(close => close.lockedEdge));
    const takerSpend = sum(closes.map(close => close.takerSpend));
    console.log(`locked pair edge     $${round(locked, 2)}   <- risk-free, the core thesis`);
    console.log(`taker spend          $${round(takerSpend, 2)}`);
    console.log(`residual at risk     ${round(totalUnpaired, 1)} shares (directional, resolves win/lose)`);
    console.log(`\nBenchmark: 0x3048d653 ran combinedCost median 0.954, 71% below 1.00, 12% unpaired.`);
  }

  // --- takers and problems -------------------------------------------------
  const completions = takers.filter(taker => taker.reason === "pair-completion");
  const values = takers.filter(taker => taker.reason === "value");
  console.log(`\n=== TAKER ACTIVITY ===`);
  console.log(`pair-completion   ${completions.length} attempts, $${round(sum(completions.map(t => t.amount)), 2)}`);
  console.log(`value             ${values.length} attempts, $${round(sum(values.map(t => t.amount)), 2)}`);

  console.log(`\n=== PROBLEMS ===`);
  if (problems.size === 0)
    console.log("  none");
  else
    for (const [marker, count] of [...problems].sort((left, right) => right[1] - left[1]))
      console.log(`  ${count.toString().padStart(5)}  ${marker}`);
};

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
