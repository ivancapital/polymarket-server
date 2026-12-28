import assert from 'node:assert/strict';
import { BigNumber } from 'ethers';
import { classifyPositionResolution, getRedemptionIndexSets, normalizeTokenId } from '../utils/positionResolution';
import { isMarketNotIndexedError } from '../services/polymarket';

function test(name: string, run: () => void): void {
  run();
  console.log(`PASS ${name}`);
}

test('a resolved losing position is redeemable for balance cleanup', () => {
  const resolution = classifyPositionResolution(
    ['Up', 'Down'],
    0,
    BigNumber.from(1),
    [BigNumber.from(0), BigNumber.from(1)],
  );

  assert.deepEqual(resolution, {
    isResolved: true,
    canClaim: true,
    hasPayout: false,
    winningOutcome: 'Down',
  });
});

test('a winning position is redeemable and has a payout', () => {
  const resolution = classifyPositionResolution(
    ['Up', 'Down'],
    1,
    BigNumber.from(1),
    [BigNumber.from(0), BigNumber.from(1)],
  );

  assert.equal(resolution.canClaim, true);
  assert.equal(resolution.hasPayout, true);
  assert.equal(resolution.winningOutcome, 'Down');
});

test('an unresolved position is not redeemable', () => {
  const resolution = classifyPositionResolution(
    ['Up', 'Down'],
    0,
    BigNumber.from(0),
    [BigNumber.from(0), BigNumber.from(0)],
  );

  assert.equal(resolution.isResolved, false);
  assert.equal(resolution.canClaim, false);
  assert.equal(resolution.hasPayout, false);
  assert.equal(resolution.winningOutcome, undefined);
});

test('token IDs compare in canonical decimal form', () => {
  assert.equal(normalizeTokenId('0x2a'), '42');
  assert.equal(normalizeTokenId('42'), '42');
});

test('redemption index sets are derived from held outcomes', () => {
  assert.deepEqual(getRedemptionIndexSets([2, 0, 2, 1]), [1, 2, 4]);
});

test('a settled market missing from the index is a wait, not a claim failure', () => {
  // The SDK throws this when the payout is already on-chain but the markets API has not published
  // the settled market yet. Treating it as a failure sent the claim down the legacy path, which
  // pays out unusable USDC.e; it must be deferred to the next claim cycle instead.
  assert.equal(isMarketNotIndexedError(
    { name: 'UserInputError', message: 'No market found for condition 0x3e72388ab7084364' },
  ), true);
  assert.equal(isMarketNotIndexedError(new Error('No market found for market 4059524')), true);
  // Real failures must not be swallowed by the same branch.
  assert.equal(isMarketNotIndexedError(new Error('insufficient funds for gas')), false);
  assert.equal(isMarketNotIndexedError(new Error('Market not finalized')), false);
  assert.equal(isMarketNotIndexedError(null), false);
});

process.exit(0);
