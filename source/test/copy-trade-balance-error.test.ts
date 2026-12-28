import assert from "assert";
import { CopyTrade, isInsufficientBalanceError } from "../strategies/copy-trade";

assert.equal(isInsufficientBalanceError(
  new Error("not enough balance / allowance: the balance is not enough -> balance: 0"),
), true);
assert.equal(isInsufficientBalanceError({
  response: { data: { error: "insufficient balance" } },
}), true);
assert.equal(isInsufficientBalanceError(new Error("temporary network failure")), false);

const fakeTrade: any = {
  running: true,
  stoppedReason: "",
  stop(reason: string) {
    this.running = false;
    this.stoppedReason = reason;
  },
};
assert.equal(
  (CopyTrade.prototype as any).stopForInsufficientBalance.call(
    fakeTrade,
    new Error("not enough balance / allowance"),
    "test",
  ),
  true,
);
assert.equal(fakeTrade.running, false);
assert.equal(fakeTrade.stoppedReason, "insufficient balance or allowance");

console.log("copy trade balance error tests passed");
process.exit(0);
