
export type Market = {
  id: string;
  question: string;
  conditionId: string;
  slug: string;
  startTime: string;
  endTime: string;
  outcomes: string[];
  outcomePrices: string[];
  clobTokenIds: string[];
  orderPriceMinTickSize: number;
  /**
   * Trading-status flags as the gamma feed reports them. All are optional and a missing value is
   * read as permissive, so a schema change upstream cannot silently stop the strategy quoting.
   *
   *  - `acceptingOrders` is the direct answer to "will the CLOB take an order right now".
   *  - `closed` means the market has ended; `active` false means it has been delisted or hidden.
   *    A settled market reports active=true, closed=true, so the two are not interchangeable.
   *  - `enableOrderBook` false means there is no CLOB for it at all.
   */
  acceptingOrders?: boolean;
  closed?: boolean;
  active?: boolean;
  enableOrderBook?: boolean;
  orderMinSize: number;
};

export type TradeSignal = {
  id: string;
  source: string,
  slug: string;
  conditionId: string;
  assetId: string;
  outcome: string;
  outcomeIndex: number;
  side: 'BUY' | 'SELL';
  usdcSize: number;
  size: number;
  price: number;
  timestamp: number;
};

export interface PositionInfo {
  market: string;
  marketQuestion?: string;
  assetId: string;
  side: string;
  size: string;
  sizeFormatted: string;
  /** Outcome represented by this ERC-1155 position token. */
  outcome: string;
  /** Zero-based outcome index used to derive the CTF singleton index set. */
  outcomeIndex: number;
  /** Final market outcome, when the condition has resolved. */
  winningOutcome?: string;
  /** Whether this particular position pays collateral on redemption. */
  hasPayout?: boolean;
  /** Collateral paid per share at settlement: 1 for a winner, 0 for a loser, a fraction for a split. */
  payoutPerShare?: number;
  /** Share count as a number; `size` keeps the raw on-chain amount. */
  shares?: number;
  slug?: string;
  /** Collateral address used to derive this CTF position ID. */
  collateralToken?: string;
  value?: string;
  valueFormatted?: string;
  isResolved?: boolean;
  canClaim?: boolean;
}

export interface PositionSummary {
  totalPositions: number;
  activePositions: number;
  resolvedPositions: number;
  claimablePositions: number;
  totalValue: number;
  positions: PositionInfo[];
}

export interface ClaimResult {
  conditionId: string;
  marketQuestion: string;
  success: boolean;
  transactionHash?: string;
  error?: string;
  amountClaimed?: string;
  slug?: string;
  /** Outcome(s) this wallet held in the market, e.g. "Up". */
  heldOutcomes?: string[];
  winningOutcome?: string;
  /** Shares redeemed across every outcome held in the market. */
  shares?: number;
  /** Collateral the redemption paid, from the on-chain payout ratio; 0 when every held outcome lost. */
  payout?: number;
}

export interface ProfitSummary {
  address: string,
  slug: string,
  conditionId: string,
  outcome: string,
  upBoughtSize: number,
  upBoughtUsdcSize: number,
  upBoughtPnl: number,
  downBoughtSize: number,
  downBoughtUsdcSize: number,
  downBoughtPnl: number,
  totalPnl: number,
  maxUsdcSize: number
}
