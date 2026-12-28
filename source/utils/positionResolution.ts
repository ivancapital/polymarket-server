import { BigNumber } from 'ethers';

export const normalizeTokenId = (tokenId: string): string => BigNumber.from(tokenId).toString();

export const getRedemptionIndexSets = (outcomeIndexes: number[]): number[] =>
  [...new Set(outcomeIndexes)]
    .sort((left, right) => left - right)
    .map(index => {
      if (!Number.isInteger(index) || index < 0 || index >= 31)
        throw new Error(`Invalid outcome index: ${index}`);
      return 2 ** index;
    });

export interface PositionResolution {
  isResolved: boolean;
  canClaim: boolean;
  hasPayout: boolean;
  winningOutcome?: string;
}

export function classifyPositionResolution(
  outcomes: string[],
  heldOutcomeIndex: number,
  denominator: BigNumber,
  payoutNumerators: BigNumber[],
): PositionResolution {
  const isResolved = denominator.gt(0);
  const winningOutcomes = isResolved
    ? outcomes.filter((_, index) => payoutNumerators[index]?.gt(0))
    : [];

  const hasPayout = isResolved && (payoutNumerators[heldOutcomeIndex]?.gt(0) || false);

  return {
    isResolved,
    // With the position's original collateral address, redeemPositions burns
    // every supplied resolved balance even when its payout is zero.
    canClaim: isResolved,
    hasPayout,
    winningOutcome: winningOutcomes.length > 0 ? winningOutcomes.join(' / ') : undefined,
  };
}
