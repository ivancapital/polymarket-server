import { logger } from "./logger";
import { sendTelegramMessage } from "./notify";
import type { ClaimResult } from "../models/trade";
import type { PolyMarketClient } from "../services/polymarket";

/**
 * Claim reporting, modelled on the sibling project mars-polytrade-lead.
 *
 * Every successful redemption is announced, winner or loser. A redeemed losing position pays
 * nothing and leaves the balance where it was, and reporting only balance moves let exactly those
 * pass in silence. Passes that redeem nothing stay quiet; the claim loop runs on a timer and most
 * passes find nothing to do.
 */

/** Waiting for settlement or for Polymarket's market index is a delay, not a fault. */
const NOT_READY = /not indexed|not finalized|not resolved|not settled|will retry/i;
/** A redemption that keeps failing must be heard about, but not once per claim cycle. */
const FAILURE_ALERT_EVERY_MS = 30 * 60_000;
const MAX_MARKET_LINES = 5;

export type ClaimReportContext = {
  strategy: string;
  address: string;
  /** Collateral read immediately before and after the claim pass. */
  balanceBefore: number;
  balanceAfter: number;
  legacyUsdcE?: number;
  /** Balance the running strategy started with; the profit line is left out when there is none. */
  startBalance?: number;
};

type ClaimClient = Pick<PolyMarketClient, "claimAllClaimablePositions" | "getCollateralBalances" | "getWalletAddress">;

const signed = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;

const describeMarket = (result: ClaimResult): string => {
  const held = result.heldOutcomes?.length ? result.heldOutcomes.join("+") : "position";
  const verdict = result.payout == null ? "" : result.payout > 0 ? " won" : " lost";
  const shares = result.shares == null ? "" : ` ${result.shares.toFixed(2)} sh`;
  const payout = result.payout == null ? "" : ` -> ${result.payout.toFixed(2)} pUSD`;
  const tx = result.transactionHash ? ` tx ${result.transactionHash.slice(0, 10)}` : "";
  return `- ${result.slug || result.marketQuestion}: ${held}${verdict}${shares}${payout}${tx}`;
};

/** The claim announcement, or null when the pass redeemed nothing. */
export const formatClaimMessage = (results: ClaimResult[], context: ClaimReportContext): string | null => {
  const redeemed = results.filter(result => result.success);
  if (redeemed.length === 0)
    return null;

  const shares = redeemed.reduce((sum, result) => sum + (result.shares ?? 0), 0);
  const payoutKnown = redeemed.every(result => result.payout != null);
  const payout = redeemed.reduce((sum, result) => sum + (result.payout ?? 0), 0);
  const legacy = context.legacyUsdcE ?? 0;
  const hasStart = context.startBalance != null && context.startBalance > 0;
  return [
    `[MPS CLAIM] strategy=${context.strategy}`,
    `address=${context.address}`,
    `redeemed ${redeemed.length} position(s), ${shares.toFixed(2)} shares`,
    payoutKnown
      ? `payout: ${payout.toFixed(2)} pUSD${payout < 0.005 ? " (all lost)" : ""}`
      : "payout: unknown",
    `Balance: ${context.balanceAfter.toFixed(2)} pUSD (${signed(context.balanceAfter - context.balanceBefore)})`,
    ...(legacy >= 0.01 ? [`legacy USDC.e: ${legacy.toFixed(2)} (not usable as collateral)`] : []),
    ...(hasStart ? [`profit=${signed(context.balanceAfter - context.startBalance!)} since start`] : []),
    ...redeemed.slice(0, MAX_MARKET_LINES).map(describeMarket),
    ...(redeemed.length > MAX_MARKET_LINES ? [`...and ${redeemed.length - MAX_MARKET_LINES} more`] : []),
  ].join("\n");
};

/** An alert for redemptions that genuinely failed, or null when every failure is only a wait. */
export const formatClaimFailureMessage = (results: ClaimResult[], context: ClaimReportContext): string | null => {
  const broken = results.filter(result => !result.success && !NOT_READY.test(result.error ?? ""));
  if (broken.length === 0)
    return null;

  const first = broken[0];
  return [
    `[MPS CLAIM FAILING] strategy=${context.strategy}`,
    `address=${context.address}`,
    `${broken.length} position(s) could not be redeemed`,
    `Balance: ${context.balanceAfter.toFixed(2)} pUSD`,
    `${first.slug || first.marketQuestion}: ${String(first.error ?? "unknown error").slice(0, 140)}`,
  ].join("\n");
};

export class ClaimReporter {
  private lastFailureAlertAt = -Infinity;

  constructor(
    private readonly send: (message: string) => unknown = sendTelegramMessage,
    private readonly now: () => number = Date.now,
  ) {}

  report(results: ClaimResult[], context: ClaimReportContext): void {
    const claim = formatClaimMessage(results, context);
    if (claim) {
      logger.info(`[claim] ${claim.replace(/\n/g, " | ")}`);
      void this.send(claim);
    }

    const failure = formatClaimFailureMessage(results, context);
    if (!failure)
      return;
    logger.warn(`[claim] ${failure.replace(/\n/g, " | ")}`);
    if (this.now() - this.lastFailureAlertAt < FAILURE_ALERT_EVERY_MS)
      return;
    this.lastFailureAlertAt = this.now();
    void this.send(failure);
  }

  /**
   * One claim cycle: redeems whatever has resolved and reports it. The balance is read on both
   * sides of the pass so the change shown is the claim's own.
   */
  async claimAndReport(
    client: ClaimClient,
    strategy: string,
    startBalance?: number,
  ): Promise<{ results: ClaimResult[]; balance: number }> {
    const before = (await client.getCollateralBalances()).collateral;
    const results = (await client.claimAllClaimablePositions()) ?? [];
    const after = await client.getCollateralBalances();
    this.report(results, {
      strategy,
      address: client.getWalletAddress(),
      balanceBefore: before,
      balanceAfter: after.collateral,
      legacyUsdcE: after.legacyUsdcE,
      startBalance,
    });
    return { results, balance: after.collateral };
  }
}
