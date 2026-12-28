import assert from "node:assert/strict";
import { ClaimReporter, formatClaimFailureMessage, formatClaimMessage } from "../monitor/claim-report";
import { sendTelegramMessage } from "../monitor/notify";
import type { ClaimResult } from "../models/trade";

const context = {
  strategy: "copy-trade",
  address: "0xme",
  balanceBefore: 100,
  balanceAfter: 150,
  legacyUsdcE: 0,
  startBalance: 120,
};

const won: ClaimResult = {
  conditionId: "0xa",
  marketQuestion: "Bitcoin Up or Down - September 13, 8:15PM-8:20PM ET",
  success: true,
  transactionHash: "0x1234567890abcdef",
  slug: "btc-updown-5m-1789344900",
  heldOutcomes: ["Up"],
  winningOutcome: "Up",
  shares: 50,
  payout: 50,
};

const lost: ClaimResult = {
  conditionId: "0xb",
  marketQuestion: "Bitcoin Up or Down - September 13, 8:20PM-8:25PM ET",
  success: true,
  transactionHash: "0xfedcba9876543210",
  slug: "btc-updown-5m-1789345200",
  heldOutcomes: ["Down"],
  winningOutcome: "Up",
  shares: 120,
  payout: 0,
};

const gasFailure: ClaimResult = {
  conditionId: "0xc",
  marketQuestion: "Bitcoin Up or Down",
  success: false,
  slug: "btc-updown-5m-1789345500",
  error: "insufficient funds for gas * price + value",
};

const testWinnerAndLoserAreBothReported = () => {
  assert.deepEqual(formatClaimMessage([won, lost], context)?.split("\n"), [
    "[MPS CLAIM] strategy=copy-trade",
    "address=0xme",
    "redeemed 2 position(s), 170.00 shares",
    "payout: 50.00 pUSD",
    "Balance: 150.00 pUSD (+50.00)",
    "profit=+30.00 since start",
    "- btc-updown-5m-1789344900: Up won 50.00 sh -> 50.00 pUSD tx 0x12345678",
    "- btc-updown-5m-1789345200: Down lost 120.00 sh -> 0.00 pUSD tx 0xfedcba98",
  ]);
};

/** A redeemed loser pays nothing and leaves the balance alone, and is still worth a message. */
const testAllLostIsStillAnnounced = () => {
  const message = formatClaimMessage([lost], { ...context, balanceAfter: 100 })!;
  assert.match(message, /payout: 0\.00 pUSD \(all lost\)/);
  assert.match(message, /Balance: 100\.00 pUSD \(\+0\.00\)/);
};

const testQuietWhenNothingWasRedeemed = () => {
  assert.equal(formatClaimMessage([], context), null);
  assert.equal(formatClaimMessage([gasFailure], context), null);
};

const testLegacyCollateralIsCalledOut = () => {
  assert.match(
    formatClaimMessage([won], { ...context, legacyUsdcE: 3 })!,
    /legacy USDC\.e: 3\.00 \(not usable as collateral\)/,
  );
};

const testLongClaimsAreTruncated = () => {
  const many = Array.from({ length: 7 }, (_, index) => ({ ...won, slug: `btc-updown-5m-${index}` }));
  const lines = formatClaimMessage(many, context)!.split("\n");
  assert.equal(lines.filter(line => line.startsWith("- ")).length, 5);
  assert.equal(lines[lines.length - 1], "...and 2 more");
};

/** Waiting for settlement or for the market index is not a fault and must not raise an alert. */
const testOnlyRealFailuresAlert = () => {
  const waiting: ClaimResult[] = [
    { conditionId: "0xd", marketQuestion: "m", success: false, error: "Market not finalized" },
    { conditionId: "0xe", marketQuestion: "m", success: false, error: "Market not indexed yet; will retry" },
  ];
  assert.equal(formatClaimFailureMessage(waiting, context), null);
  assert.deepEqual(formatClaimFailureMessage([...waiting, gasFailure], context)?.split("\n"), [
    "[MPS CLAIM FAILING] strategy=copy-trade",
    "address=0xme",
    "1 position(s) could not be redeemed",
    "Balance: 150.00 pUSD",
    "btc-updown-5m-1789345500: insufficient funds for gas * price + value",
  ]);
};

/** Claims are announced every time; a persistent failure at most every 30 minutes. */
const testFailureAlertIsRateLimited = () => {
  const sent: string[] = [];
  let now = 0;
  const reporter = new ClaimReporter(message => sent.push(message), () => now);

  reporter.report([gasFailure], context);
  now = 10 * 60_000;
  reporter.report([won, gasFailure], context);
  assert.deepEqual(sent.map(message => message.split("\n")[0]), [
    "[MPS CLAIM FAILING] strategy=copy-trade",
    "[MPS CLAIM] strategy=copy-trade",
  ]);

  now = 31 * 60_000;
  reporter.report([gasFailure], context);
  assert.equal(sent.length, 3);
  assert.match(sent[2], /^\[MPS CLAIM FAILING\]/);
};

const testClaimCycleReportsTheClaimsOwnBalanceChange = async () => {
  const sent: string[] = [];
  const reads = [
    { collateral: 100, legacyUsdcE: 0, total: 100 },
    { collateral: 150, legacyUsdcE: 0, total: 150 },
  ];
  const client: any = {
    getCollateralBalances: async () => reads.shift(),
    claimAllClaimablePositions: async () => [won],
    getWalletAddress: () => "0xme",
  };
  const { results, balance } = await new ClaimReporter(message => sent.push(message))
    .claimAndReport(client, "copy-trade", 120);
  assert.equal(balance, 150);
  assert.deepEqual(results, [won], "the caller still gets every result");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Balance: 150\.00 pUSD \(\+50\.00\)/);
};

/** A manual claim with no running strategy has no start balance to measure profit against. */
const testProfitLineNeedsAStartBalance = () => {
  const manual = formatClaimMessage([won], { ...context, strategy: "manual", startBalance: undefined })!;
  assert.match(manual, /^\[MPS CLAIM\] strategy=manual/);
  assert.doesNotMatch(manual, /profit=/);
};

/** Without a bot configured, nothing is sent and nothing reaches the network. */
const testTelegramSkipsWhenUnconfigured = async () => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_BOT_TOKEN;
  assert.equal(await sendTelegramMessage("[MPS TEST]"), false);
  if (token != null)
    process.env.TELEGRAM_BOT_TOKEN = token;
};

const main = async () => {
  testWinnerAndLoserAreBothReported();
  testAllLostIsStillAnnounced();
  testQuietWhenNothingWasRedeemed();
  testLegacyCollateralIsCalledOut();
  testLongClaimsAreTruncated();
  testOnlyRealFailuresAlert();
  testFailureAlertIsRateLimited();
  await testClaimCycleReportsTheClaimsOwnBalanceChange();
  testProfitLineNeedsAStartBalance();
  await testTelegramSkipsWhenUnconfigured();
  console.log("claim report tests passed");
  process.exit(0);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
