import assert from "assert";
import { limitOrderSizeByUsdc } from "../utils/tradeSize";

assert.equal(limitOrderSizeByUsdc(10, 0.51, 30), 10);
assert.equal(limitOrderSizeByUsdc(100, 0.51, 30), 58.8);
assert.equal(limitOrderSizeByUsdc(200, 0.30, 30), 100);
assert.equal(limitOrderSizeByUsdc(10, 0.50, 0.04), 0);
assert.equal(limitOrderSizeByUsdc(123.4, 0.50, 0), 123.4);

for (const price of [0.01, 0.07, 0.30, 0.51, 0.99]) {
  const size = limitOrderSizeByUsdc(10_000, price, 30);
  assert.ok(size * price <= 30 + 1e-9, `notional exceeded cap at price=${price}`);
}

assert.throws(() => limitOrderSizeByUsdc(10, 0, 30));
assert.throws(() => limitOrderSizeByUsdc(10, 0.5, -1));

console.log("max single trade tests passed");
