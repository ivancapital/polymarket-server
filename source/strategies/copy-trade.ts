import * as fs from 'fs';
import { PolyMarketClient } from "../services/polymarket";
import { logger } from '../monitor/logger';
import { Market, TradeSignal } from "../models/trade";
import { OrderSide, OrderType } from "@polymarket/client";
import { delay, normalizePriceToTick } from "../utils/utilsHelper";
import {
  decodeMempoolInput,
  decodeV2OrderFilledFill,
  deriveV2FollowerFills,
  RawEventLog,
  V2FollowerFill,
} from '../utils/contract';
import { BUY_SIDE, SELL_SIDE } from '../models/enums';
import { sendTelegramMessage } from '../monitor/notify';
import { ClaimReporter } from '../monitor/claim-report';
import { limitOrderSizeByUsdc, planCappedBuy } from '../utils/tradeSize';
import { normalizeTokenId } from '../utils/positionResolution';
import { getBestAsk, getBestBid } from '../utils/quotes';
import { MempoolService, PendingTransaction, sharedMempool } from '../services/mempool';
import { FollowerLogService, sharedFollowerLogs, V2_EXCHANGE_ADDRESSES } from '../services/follower-logs';
import { RtdsTrade, RtdsTradeService, sharedRtdsTrades } from '../services/rtds-trades';
import type { CopyTradeSignalSource } from './copy-trade-signal-source';

const SIGNAL_DIR_NAME = './signal';
const MAX_TRANSACTION_COUNT = 2000;
const MAX_ERROR_COUNT = 10;
const MAX_REQUEST_HANDLE_COUNT = 50;
const MAX_DETECTED_QUEUE_COUNT = 500;
const MAX_FILLED_QUEUE_COUNT = 500;
const MIN_MARKETABLE_BUY_NOTIONAL = 1;
const MAX_SEEN_FILL_COUNT = 5000;
const RECEIPT_ATTEMPTS = 4;
const EQUITY_LOG_STEP_USDC = 1;
const DEFAULT_RISK_CHECK_SECONDS = 15;
const RECEIPT_RETRY_MS = 400;
const getPositiveEnvNumber = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const isInsufficientBalanceError = (error: unknown): boolean => {
  const candidate = error as any;
  const messages = [
    candidate?.message,
    candidate?.response?.data?.error,
    candidate?.response?.data?.message,
    candidate?.data?.error,
    candidate?.data?.message,
  ]
    .filter(value => typeof value === "string")
    .join(" ")
    .toLowerCase();

  return messages.includes("not enough balance") ||
    messages.includes("insufficient balance") ||
    messages.includes("balance / allowance");
};

export const isPostOnlyCrossError = (error: unknown): boolean => {
  const candidate = error as any;
  const message = [
    candidate?.message,
    candidate?.response?.data?.error,
    candidate?.response?.data?.message,
  ]
    .filter(value => typeof value === "string")
    .join(" ")
    .toLowerCase();
  return message.includes("post-only order") && message.includes("crosses book");
};

const isRequestTimeoutError = (error: unknown): boolean => {
  const candidate = error as any;
  return candidate?.name === "TransportError" ||
    String(candidate?.message ?? error).toLowerCase().includes("timed out");
};

export const getCopyTradeExecutionPrice = (
  mode: "maker" | "taker",
  sourcePrice: number,
  marketPrice: number,
  slippage: number,
  tickSize: number | string,
  side: string,
): number => {
  if (mode === "maker") {
    const tick = Number(tickSize);
    if (!Number.isFinite(marketPrice) || marketPrice <= 0 || !Number.isFinite(tick) || tick <= 0)
      throw new Error(`Cannot calculate passive maker price. marketPrice=${marketPrice} tickSize=${tickSize}`);

    // marketPrice is the crossing quote: best ask for our BUY and best bid for
    // our SELL. Stay one tick away from crossing while never using a price
    // worse than the followed fill.
    const passiveRoundingSide = side === BUY_SIDE ? SELL_SIDE : BUY_SIDE;
    const sourceLimit = normalizePriceToTick(sourcePrice, tickSize, passiveRoundingSide);
    const bookLimit = normalizePriceToTick(
      side === BUY_SIDE ? marketPrice - tick : marketPrice + tick,
      tickSize,
      passiveRoundingSide,
    );
    return side === BUY_SIDE
      ? Math.min(sourceLimit, bookLimit)
      : Math.max(sourceLimit, bookLimit);
  }

  const unroundedPrice = side === BUY_SIDE
    ? Math.min(0.99, marketPrice + slippage)
    : Math.max(0.01, marketPrice - slippage);
  return normalizePriceToTick(unroundedPrice, tickSize, side);
};

type MergedSignal = {
  hashes: string,
  tokenId: string,
  outcomeIndex: number,
  usdcSize: number,
  size: number,
  price: number,
};

type ParsedTradeSignal = TradeSignal & {
  role: "taker" | "maker";
  orderIndex: number;
};

/** How a merged follower signal becomes one of our orders, or why it does not. */
type CopyOrderPlan =
  | { kind: "limit"; size: number; price: number; detail: string }
  | { kind: "marketBuy"; usdc: number; price: number; detail: string }
  | { kind: "skip"; reason: string; discard: boolean };

type TrackedPosition = {
  conditionId: string;
  outcomeIndex: number;
  /** Last mark seen while the book was live; the fallback until the chain settles the market. */
  lastMark: number;
  /** $1 or $0 once the market has resolved on-chain. */
  settledMark?: number;
};

/** Fills already decoded from chain logs, queued alongside raw pending transactions. */
type DetectedFills = {
  hash: string;
  fills: V2FollowerFill[];
  via: "logs" | "rtds";
};

export { COPY_TRADE_SIGNAL_SOURCES } from './copy-trade-signal-source';
export type { CopyTradeSignalSource } from './copy-trade-signal-source';

export type CopyTradeOptions = {
  mode: "maker" | "taker";
  /** Defaults to `mempool`, so sessions created before this option keep their behavior. */
  signalSource?: CopyTradeSignalSource;
  /**
   * `shares` copies the follower's share count times `tradeMultiplier`. `usdc` copies the USDC he
   * spent times `tradeMultiplier`, so a price that moved after his fill buys fewer shares instead of
   * costing more. Defaults to `shares`, the original behavior.
   */
  sizingMode?: "shares" | "usdc";
  /**
   * Stop trading, cancel every open order and stay stopped once equity measured on-chain falls this
   * many USDC below where it started. 0 disables the limit.
   */
  maxLossUsdc?: number;
  riskCheckSeconds?: number;
  makerOrderTtlSeconds: number;
  followingAddresses: string;
  followingSlugPrefixes: string[];
  tradeMultiplier: number;
  maxSingleTradeUsdcSize: number;
  slippage: number;
  claimSeconds: number;
};

export class CopyTrade {
  private client: PolyMarketClient;
  private options: CopyTradeOptions;
  private detectedTxs: string[] = [];
  private detectedQueue: any[] = [];
  private detectedProcessing = false;
  private filledTxs: string[] = [];
  private filledQueue: [string, string][] = [];
  private filledProcessing = false;
  private matchedHashes: Map<string, string> = new Map<string, string>();
  private followingTrades: Map<string, TradeSignal> = new Map<string, TradeSignal>();
  private diffSizes: Map<string, number> = new Map<string, number>();
  private mergedSignals = new Map<string, MergedSignal>();
  private targetAddresses: string[];
  private roundCount: number = 0;
  private running: boolean = false;
  private errorCount: number = 0;
  private droppedDetectedTransactions: number = 0;
  private startBalance: number = 0;
  private lastBalance: number = 0;
  private releaseMempoolSubscription: (() => void) = null;
  private activityMonitorTimer: NodeJS.Timeout = null;
  private lastRelevantSignalAt: number = 0;
  private idleActivityStartTimestamp: number = 0;
  private idleActivityHashes: Set<string> = new Set<string>();
  private activityPollFailureCount: number = 0;
  private releaseFollowerFeeds: (() => void) = null;
  /** `txHash:logIndex` of every follower fill already queued, whichever feed reported it. */
  private readonly seenFillKeys = new Set<string>();
  private readonly seenFillTransactions = new Set<string>();
  private readonly receiptRequestedHashes = new Set<string>();
  private startingEquity: number | null = null;
  private lowestEquity: number | null = null;
  private lastLoggedEquity: number | null = null;
  private haltReason: string | null = null;
  private riskTimer: NodeJS.Timeout = null;
  private riskCheckInFlight: Promise<void> | null = null;
  /** Every token this session has ordered, valued on-chain by the loss limit. */
  private readonly trackedPositions = new Map<string, TrackedPosition>();
  private readonly claimReporter = new ClaimReporter();
  private readonly liveMakerOrderIds = new Set<string>();
  private readonly makerOrderTimers = new Map<string, NodeJS.Timeout>();
  private readonly mempoolIdleTimeoutMs = getPositiveEnvNumber("MEMPOOL_IDLE_SECONDS", 60 * 60) * 1000;
  private readonly followerActivityPollMs = getPositiveEnvNumber("FOLLOWER_ACTIVITY_POLL_SECONDS", 30) * 1000;
  private readonly activityPollFailureLimit = Math.max(
    1,
    Math.floor(getPositiveEnvNumber("ACTIVITY_POLL_FAILURES_BEFORE_RESUME", 3)),
  );
  
  constructor(
    client: PolyMarketClient,
    options: CopyTradeOptions,
    private readonly mempool: MempoolService = sharedMempool,
    private readonly followerLogs: FollowerLogService = sharedFollowerLogs,
    private readonly rtdsTrades: RtdsTradeService = sharedRtdsTrades,
  ) {
    if (!Number.isFinite(options.maxSingleTradeUsdcSize) || options.maxSingleTradeUsdcSize < 0)
      throw new Error(`maxSingleTradeUsdcSize must be zero or positive; received ${options.maxSingleTradeUsdcSize}`);
    if (!Number.isFinite(options.makerOrderTtlSeconds) || options.makerOrderTtlSeconds <= 0)
      throw new Error(`makerOrderTtlSeconds must be positive; received ${options.makerOrderTtlSeconds}`);

    this.client = client;
    this.options = options;
    this.targetAddresses = this.getTargetAddresses(options.followingAddresses);
  }

  getStrategyType(): "copy-trade" {
    return "copy-trade";
  }

  isRunning(): boolean {
    return this.running;
  }

  getStartBalance(): number {
    return this.startBalance;
  }

  getProfit(): number {
    return this.lastBalance - this.startBalance;
  }

  getOptions(): CopyTradeOptions {
    return {
      ...this.options,
      followingSlugPrefixes: [...this.options.followingSlugPrefixes],
    };
  }

  private getSignalSource(): CopyTradeSignalSource {
    return this.options.signalSource ?? "mempool";
  }

  private getSizingMode(): "shares" | "usdc" {
    return this.options.sizingMode ?? "shares";
  }

  /** The quote a copy trades against: the best ask for a BUY, the best bid for a SELL. */
  private getCrossingQuote(tokenId: string, side: string): number {
    return side === BUY_SIDE ? getBestAsk(this.client, tokenId) : getBestBid(this.client, tokenId);
  }

  getStatus(): Record<string, unknown> {
    const round = (value: number | null) => value == null ? null : Number(value.toFixed(2));
    return {
      signalSource: this.getSignalSource(),
      sizingMode: this.getSizingMode(),
      maxLossUsdc: this.options.maxLossUsdc ?? 0,
      startingEquity: round(this.startingEquity),
      lowestEquity: round(this.lowestEquity),
      maxDrawdown: this.startingEquity == null || this.lowestEquity == null
        ? null
        : round(this.startingEquity - this.lowestEquity),
      haltReason: this.haltReason,
      trackedPositions: this.trackedPositions.size,
    };
  }

  updateOptions(options: CopyTradeOptions): void {
    if (!Number.isFinite(options.makerOrderTtlSeconds) || options.makerOrderTtlSeconds <= 0)
      throw new Error(`makerOrderTtlSeconds must be positive; received ${options.makerOrderTtlSeconds}`);

    const previousTargetAddresses = this.targetAddresses;
    const nextTargetAddresses = this.getTargetAddresses(options.followingAddresses);
    const addressesChanged = !this.arraysEqual(this.targetAddresses, nextTargetAddresses);
    const releaseNextMempoolSubscription = this.running && addressesChanged && this.releaseMempoolSubscription
      ? this.subscribeToMempool(nextTargetAddresses)
      : null;

    const releasePreviousMempoolSubscription = addressesChanged
      ? this.releaseMempoolSubscription
      : null;
    const riskIntervalChanged = this.getRiskCheckMs(this.options) !== this.getRiskCheckMs(options);
    this.options = options;
    this.targetAddresses = nextTargetAddresses;
    if (riskIntervalChanged && this.riskTimer)
      this.scheduleRiskChecks();
    if (addressesChanged) {
      logger.info(
        `[CopyTrade] follower configuration changed old=${previousTargetAddresses.join(",")} ` +
        `new=${nextTargetAddresses.join(",")}`,
      );
    }
    if (addressesChanged && this.running && this.releaseFollowerFeeds) {
      // Subscribe the new set before releasing the old one so a wallet in both is never unwatched.
      const releasePreviousFeeds = this.releaseFollowerFeeds;
      this.releaseFollowerFeeds = this.subscribeToFollowerFeeds(nextTargetAddresses);
      releasePreviousFeeds();
    }
    if (releaseNextMempoolSubscription) {
      this.releaseMempoolSubscription = releaseNextMempoolSubscription;
      releasePreviousMempoolSubscription?.();
    } else if (addressesChanged) {
      // Do not let a newly followed wallet's older activity immediately wake
      // an already-idle strategy.
      this.idleActivityStartTimestamp = Math.floor(Date.now() / 1000);
      this.idleActivityHashes.clear();
    }
  }

  async start(): Promise<void> {
    if (this.running)
      return;

    this.running = true;
    try {
      const { followingAddresses } = this.options;
      logger.info(`monitoring ${followingAddresses} trader...`);
      logger.info(
        `[CopyTrade] follower configuration addresses=${this.targetAddresses.join(",")} ` +
        `slugPrefixes=${this.options.followingSlugPrefixes.join(",")} mode=${this.options.mode} ` +
        `signalSource=${this.getSignalSource()} ` +
        `makerOrderTtlSeconds=${this.options.makerOrderTtlSeconds}`,
      );

      this.startBalance = parseFloat(await this.client.getUsdcBalance());
      sendTelegramMessage(`[MPS START] address=${this.client.getWalletAddress()}%0Atarget=${followingAddresses}%0ABalance: ${this.startBalance.toFixed(2)} pUSD`);

      fs.mkdir(SIGNAL_DIR_NAME, { recursive: true }, error => {});

      await this.client.subScribeMarkets(this.options.followingSlugPrefixes);

      if (!this.running) {
        this.client.unsubScribeAllMarkets();
        return;
      }

      //this.client.subscribeOrderFilledEvent([this.options.followingAddress, this.client.getWalletAddress()], this.onOrderFilled);
      // The loss limit's baseline has to exist before the first copy, or a loss taken while it was
      // being measured would become part of the baseline itself.
      await this.startLossLimit();
      this.lastRelevantSignalAt = Date.now();
      if (this.getSignalSource() === "mempool") {
        this.releaseMempoolSubscription = this.subscribeToMempool(this.targetAddresses);
        this.scheduleActivityMonitor(this.mempoolIdleTimeoutMs);
        logger.info(
          `[CopyTrade] mempool status=MONITORING followers=${this.targetAddresses.length} ` +
          `idleTimeoutSeconds=${this.mempoolIdleTimeoutMs / 1000}`,
        );
      } else {
        this.releaseFollowerFeeds = this.subscribeToFollowerFeeds(this.targetAddresses);
        logger.info(
          `[CopyTrade] signal status=MONITORING source=${this.getSignalSource()} ` +
          `followers=${this.targetAddresses.length}`,
        );
      }

      void this.runTick();
    } catch (error) {
      this.running = false;
      this.client.unsubScribeAllMarkets();
      this.releaseMempoolSubscription?.();
      this.releaseMempoolSubscription = null;
      this.releaseFollowerFeeds?.();
      this.releaseFollowerFeeds = null;
      this.clearRiskTimer();
      await this.cancelAllMakerOrders("copy trade start failed");
      throw error;
    }
  }

  async stop(reason: string = ""): Promise<void> {
    this.running = false;
    this.client.unsubScribeAllMarkets();
    this.releaseMempoolSubscription?.();
    this.releaseMempoolSubscription = null;
    const releaseFollowerFeeds = this.releaseFollowerFeeds;
    this.releaseFollowerFeeds = null;
    releaseFollowerFeeds?.();
    this.clearActivityMonitor();
    this.clearRiskTimer();
    logger.info(`[CopyTrade] mempool status=STOPPED${reason ? ` reason=${reason}` : ""}`);
    this.detectedQueue.length = 0;
    this.filledQueue.length = 0;
    this.mergedSignals.clear();

    await this.cancelAllMakerOrders(reason || "copy trade stopped");

    sendTelegramMessage(
      `[MPS STOP] address=${this.client.getWalletAddress()}%0A` +
      `Balance: ${this.lastBalance.toFixed(2)} pUSD` +
      `${reason ? `%0Areason=${reason}` : ""}`,
    );
  }
  
  private async runTick() {
    // Read claimSeconds on every round so option updates apply without restart.
    this.lastBalance = this.startBalance;
    while (this.running) {
      try {
        // Reported from what was actually redeemed. Announcing any balance change as a claim
        // mislabelled every copied fill between two passes as "just claimed".
        const { balance } = await this.claimReporter.claimAndReport(this.client, "copy-trade", this.startBalance);
        this.lastBalance = balance;
        this.roundCount++;

      } catch (error) {
        logger.error(`[runTick] error `, error);
      }

      await delay(Math.max(120, this.options.claimSeconds) * 1000);
    }
  }

  isFollowingSlug(slug: string) {
    return this.options.followingSlugPrefixes.find(s => slug.startsWith(s)) ? true : false;
  }

  onOrderFilled = async (transactionHash: string, address: string) => {
    if (!this.running)
      return;

    if (this.filledQueue.length >= MAX_FILLED_QUEUE_COUNT)
      this.filledQueue.splice(0, this.filledQueue.length - MAX_FILLED_QUEUE_COUNT + 1);

    this.filledQueue.push([transactionHash, address]);
    void this.processNextOrderFilledMessage();
  }

  async processNextOrderFilledMessage() {
    if (this.filledProcessing || this.filledQueue.length === 0)
      return;

    this.filledProcessing = true;
    try {
      while (this.running && this.filledQueue.length > 0) {
        const tx = this.filledQueue.shift();
        try {
          await this.handleOrderFilledMessage(tx[0], tx[1]);
        } catch (error) {
          logger.error("[processNextOrderFilledMessage] error: ", error);
        }
      }
    } finally {
      this.filledProcessing = false;
    }
  }

  // addTrade(key: string, index: number, side: string, size: number, price: number) {
  //   var summary: TradeSummary;
    
  //   if (this.tradeSummary.has(key)) {
  //     summary = this.tradeSummary.get(key);
  //   } else {
  //     summary = {
  //       upTotalAmount: 0,
  //       upAvgPrice: 0,
  //       downTotalAmount: 0,
  //       downAvgPrice: 0,
  //     }
  //   }

  //   if (index == 0 && side == BUY_SIDE) {
  //     summary.upAvgPrice = (summary.upTotalAmount * summary.upAvgPrice + size * price) / (summary.upTotalAmount + size);
  //     summary.upTotalAmount += size;
  //   } else if (index == 0 && side == SELL_SIDE) {
  //     summary.upAvgPrice = (summary.upTotalAmount * summary.upAvgPrice - size * price) / (summary.upTotalAmount - size);
  //     summary.upTotalAmount -= size;
  //   } else if (index == 1 && side == BUY_SIDE) {
  //     summary.downAvgPrice = (summary.downTotalAmount * summary.downAvgPrice + size * price) / (summary.downTotalAmount + size);
  //     summary.downTotalAmount += size;
  //   } else if (index == 1 && side == SELL_SIDE) {
  //     summary.downAvgPrice = (summary.downTotalAmount * summary.downAvgPrice - size * price) / (summary.downTotalAmount - size);
  //     summary.downTotalAmount -= size;
  //   }

  //   return summary;
  // }

  async handleOrderFilledMessage(transactionHash: string, address: string) {
    try {
      // ignore if already handled
      if (this.filledTxs.includes(transactionHash))
        return;
          
      // add to executed hash array
      this.filledTxs.push(transactionHash);
      if (this.filledTxs.length > MAX_TRANSACTION_COUNT)
        this.filledTxs.splice(0, this.filledTxs.length - MAX_TRANSACTION_COUNT);

      // get transfers
      const { erc20Transfers, erc1155Transfers, blockNumber } = await this.client.getTransfers(transactionHash, address);
      const assetId = erc1155Transfers[0].tokenId;
      var market = await this.client.getMarketByAssetId(assetId);
      if (market == null || !this.isFollowingSlug(market.slug)) {
        return;
      }

      logger.info(`[onFilled] processing transaction... ${transactionHash} ${address}`);

      // calculate values
      const side = erc20Transfers[0].from == address ? BUY_SIDE : SELL_SIDE;
      var usdcSize = 0, size = 0, price = 0;
      
      for (const transfer of erc20Transfers)
        usdcSize += parseFloat(transfer.valueFormatted);
      for (const transfer of erc1155Transfers)
        size += parseFloat(transfer.value) / 1000000;

      price = usdcSize / size;
      const index = market.clobTokenIds.indexOf(assetId);
      const outcome = market.outcomes[index];
      const tickSize = market.orderPriceMinTickSize;
      const slippage = this.options.slippage;
      const marketPrice = this.getCrossingQuote(assetId, side);
      if (!(marketPrice > 0)) {
        logger.info(`[onFilled] ignore signal; no crossing quote on the book. ${side} ${outcome}`);
        return;
      }
      const executionPrice = getCopyTradeExecutionPrice(
        this.options.mode,
        price,
        marketPrice,
        slippage,
        tickSize,
        side,
      );
      const key = `${market.slug}_${side}`;

      if (!this.diffSizes.has(key))
        this.diffSizes.set(key, 0);
      var diffSize = this.diffSizes.get(key);

      if (size == 0) {
        logger.warn(`[onFilled] invalid size. ${side} ${outcome} size=${size.toFixed(2)} usdcSize=${usdcSize.toFixed(2)} price=${price} hash=${transactionHash}`);
        return;
      }

      // check if there is any missing trade
      if (this.targetAddresses.includes(address.toLowerCase())) {
        if (this.matchedHashes.has(transactionHash)) {
          var followingSize = Math.round(size * this.options.tradeMultiplier * 10) / 10;
          const oldDiff = diffSize;
          this.diffSizes.set(key, side == BUY_SIDE ? diffSize + followingSize : diffSize - followingSize);
          diffSize = this.diffSizes.get(key);

          const orderSize = this.limitSingleTradeSize(diffSize, executionPrice, `[onFilled] failed signal key=${key}`);
          const orderNotional = orderSize * executionPrice;
          if (orderSize < market.orderMinSize || (side == BUY_SIDE && orderNotional < MIN_MARKETABLE_BUY_NOTIONAL - 1e-9)) {
            logger.info(`[onFilled] keep to balance due to small order. key=${key} followingSize=${followingSize} oldDiff=${oldDiff} curDiff=${diffSize} orderSize=${orderSize} notional=${orderNotional.toFixed(2)}`);
            return;
          }

          logger.info(`[onFilled] executing failed signal mode=${this.options.mode} ${side} ${outcome} orgSize=${size.toFixed(1)} diffSize=${diffSize} orderSize=${orderSize} folSize=${followingSize.toFixed(1)} orgPrice=${price.toFixed(2)} folPrice=${executionPrice.toFixed(2)} hash=${transactionHash}`);

          const response = await this.executeCopyOrder({
            tokenId: assetId,
            price: executionPrice,
            side,
            size: orderSize,
            tickSize: tickSize,
            orderType: OrderType.GTC,
            // expiration,
            postOnly: this.options.mode === "maker",
          }, `[onFilled] failed signal key=${key}`);

          logger.info(`[onFilled] failed signal order response=`, response);

          this.matchedHashes.delete(transactionHash);
          this.diffSizes.delete(key);
        }

        this.followingTrades.set(transactionHash, {
          id: "",
          source: address,
          slug: market.slug,
          conditionId: "",
          assetId: market.clobTokenIds[index],
          outcome,
          outcomeIndex: index,
          side,
          usdcSize,
          size,
          price,
          timestamp: 0
        });

        logger.info(`[onFilled] trade saved. hash=${transactionHash} ${side} ${outcome} size=${size} price=${price} curDiff=${diffSize}`);
      } else {
        if (this.matchedHashes.has(transactionHash)) {
          const followingHash = this.matchedHashes.get(transactionHash);
          if (!this.followingTrades.has(followingHash)) {
            logger.info(`[onFilled] trade not found by hash. transactionHash=${transactionHash} followingHash=${followingHash} `);
            return;
          }

          const followingTrade = this.followingTrades.get(followingHash);
          const followingSize = Math.round(followingTrade.size * this.options.tradeMultiplier * 10) / 10;
          const sizeDiff = followingSize - size;
          const oldDiff = diffSize;
          diffSize = side == BUY_SIDE ? oldDiff + sizeDiff : oldDiff - sizeDiff;
          this.diffSizes.set(key, diffSize);

          const orderSize = this.limitSingleTradeSize(diffSize, executionPrice, `[onFilled] diff signal key=${key}`);
          const orderNotional = orderSize * executionPrice;
          if (orderSize < market.orderMinSize || (side == BUY_SIDE && orderNotional < MIN_MARKETABLE_BUY_NOTIONAL - 1e-9)) {
            logger.info(`[onFilled] keep to balance due to small order. key=${key} sizeDiff=${sizeDiff} oldDiff=${oldDiff} curDiff=${diffSize} orderSize=${orderSize} notional=${orderNotional.toFixed(2)}`);
            this.followingTrades.delete(followingHash);
            return;
          }

          logger.info(`[onFilled] executing diff signal mode=${this.options.mode} ${side} ${outcome} curDiff=${diffSize.toFixed(1)} orderSize=${orderSize.toFixed(1)} price=${executionPrice.toFixed(2)} hash=${transactionHash}`);

          const response = await this.executeCopyOrder({
            tokenId: assetId,
            price: executionPrice,
            side,
            size: orderSize,
            tickSize: tickSize,
            orderType: OrderType.GTC,
            postOnly: this.options.mode === "maker",
          }, `[onFilled] diff signal key=${key}`);

          logger.info(`[onFilled] diff order response=`, response);

          this.matchedHashes.delete(transactionHash);
          this.followingTrades.delete(followingHash);
          this.diffSizes.delete(key);
        }
      }
    } catch (error) {
      if (this.stopForInsufficientBalance(error, "handleOrderFilledMessage"))
        return;

      logger.error(`[handleOrderFilledMessage] error count=${++this.errorCount} `, error);
      sendTelegramMessage(`[MPS ERROR] address=${this.client.getWalletAddress()}%0A${error}%0Aerror count=${this.errorCount}`);

      if (this.errorCount > MAX_ERROR_COUNT) {
        logger.error(`[handleOrderFilledMessage] exit due to max error count. error count=${++this.errorCount} max error count=${MAX_ERROR_COUNT}`);
        sendTelegramMessage(`[MPS TERMINATION] address=${this.client.getWalletAddress()}%0Areached max error count. error count=${this.errorCount}`);
        process.exit(1);
      }
    }
  }

  onOrderDetected = (tx: PendingTransaction) => {
    if (!this.running)
      return;

    // check if duplicated
    if (this.detectedTxs.includes(tx.hash))
      return;

    this.detectedTxs.push(tx.hash);
    if (this.detectedTxs.length > MAX_TRANSACTION_COUNT)
      this.detectedTxs.splice(0, this.detectedTxs.length - MAX_TRANSACTION_COUNT);

    this.enqueueDetected(tx);
  }

  private enqueueDetected(item: PendingTransaction | DetectedFills): void {
    // Keep recent transactions and discard stale work if processing falls behind.
    if (this.detectedQueue.length >= MAX_DETECTED_QUEUE_COUNT) {
      const dropCount = this.detectedQueue.length - MAX_DETECTED_QUEUE_COUNT + 1;
      this.detectedQueue.splice(0, dropCount);
      this.droppedDetectedTransactions += dropCount;

      if (this.droppedDetectedTransactions === dropCount || this.droppedDetectedTransactions % 100 === 0)
        logger.warn(`[onOrderDetected] dropped ${this.droppedDetectedTransactions} stale detected transaction(s); queue limit=${MAX_DETECTED_QUEUE_COUNT}`);
    }

    this.detectedQueue.push(item);
    void this.processDetectedMessages();
  }

  /** A followed wallet's own fill, reported at block inclusion. */
  onFollowerLog = (log: RawEventLog): void => {
    if (!this.running)
      return;
    const fill = decodeV2OrderFilledFill(log, this.targetAddresses, V2_EXCHANGE_ADDRESSES);
    if (fill)
      this.onFillsDetected(log.transactionHash, [fill], "logs");
  }

  /**
   * RTDS only says that a followed wallet traded. The fills are read from the transaction receipt
   * with the same decoder the log feed uses, so both feeds describe a fill identically and a fill
   * reported by both is copied once. The receipt is skipped when the log feed already delivered the
   * transaction, which is the usual case because logs arrive first.
   */
  onFollowerTrade = async (trade: RtdsTrade): Promise<void> => {
    if (!this.running)
      return;
    const hash = String(trade.transactionHash).toLowerCase();
    if (trade.slug && !this.isFollowingSlug(trade.slug))
      return;
    if (this.receiptRequestedHashes.has(hash) || this.seenFillTransactions.has(hash))
      return;
    this.rememberKey(this.receiptRequestedHashes, hash);

    const fills = await this.fetchReceiptFills(hash);
    if (fills.length > 0 && this.running)
      this.onFillsDetected(hash, fills, "rtds");
  }

  private async fetchReceiptFills(hash: string): Promise<V2FollowerFill[]> {
    for (let attempt = 1; attempt <= RECEIPT_ATTEMPTS; attempt++) {
      try {
        const receipt = await this.client.getTransactionReceipt(hash);
        if (receipt) {
          return receipt.logs
            .map(log => decodeV2OrderFilledFill(log, this.targetAddresses, V2_EXCHANGE_ADDRESSES))
            .filter((fill): fill is V2FollowerFill => fill != null);
        }
      } catch (error) {
        logger.warn(`[CopyTrade] receipt fetch failed hash=${hash} attempt=${attempt}/${RECEIPT_ATTEMPTS}`, error);
      }
      if (attempt < RECEIPT_ATTEMPTS)
        await delay(RECEIPT_RETRY_MS);
    }
    logger.warn(`[CopyTrade] RTDS trade skipped; no receipt after ${RECEIPT_ATTEMPTS} attempts hash=${hash}`);
    return [];
  }

  private onFillsDetected(transactionHash: string, fills: V2FollowerFill[], via: DetectedFills["via"]): void {
    const hash = transactionHash.toLowerCase();
    const fresh = fills.filter(fill => {
      const key = `${hash}:${fill.orderIndex}`;
      if (this.seenFillKeys.has(key))
        return false;
      this.rememberKey(this.seenFillKeys, key);
      return true;
    });
    if (fresh.length === 0)
      return;

    this.rememberKey(this.seenFillTransactions, hash);
    logger.info(`[CopyTrade] follower fills detected via=${via} fills=${fresh.length} hash=${hash}`);
    this.enqueueDetected({ hash, fills: fresh, via });
  }

  private rememberKey(keys: Set<string>, key: string): void {
    keys.add(key);
    if (keys.size > MAX_SEEN_FILL_COUNT)
      keys.delete(keys.values().next().value);
  }

  async processDetectedMessages() {
    if (this.detectedProcessing)
      return;

    this.detectedProcessing = true;
    try {
      while (this.running && this.detectedQueue.length > 0) {
        const messages = this.detectedQueue.splice(0, Math.min(MAX_REQUEST_HANDLE_COUNT, this.detectedQueue.length));

        try {
          await this.handleDetectedMessages(messages);
        } catch (error) {
          logger.error("[processNextDetectedMessage] error:", error);
        }
      }
    } finally {
      this.detectedProcessing = false;
    }
  }

  private decodePendingFills(tx: PendingTransaction): V2FollowerFill[] {
    const result = decodeMempoolInput(tx);
    if (result.kind !== "matchOrdersV2")
      return [];
    return deriveV2FollowerFills(result.args, this.targetAddresses);
  }

  async parseSignals(tx): Promise<ParsedTradeSignal[]> {
    const fills = Array.isArray(tx.fills) ? tx.fills as V2FollowerFill[] : this.decodePendingFills(tx);
    const signals: ParsedTradeSignal[] = [];
    for (const fill of fills) {
      let market = await this.client.getMarketByAssetId(fill.tokenId);
      if (market == null) {
        try {
          market = await this.client.getMarketByAssetId(fill.tokenId, true);
        } catch (error) {
          logger.warn(
            `[onDetected] failed to resolve unknown token tokenId=${fill.tokenId} hash=${tx.hash}`,
            error,
          );
        }
      }
      if (market == null) {
        logger.warn(`[onDetected] ignored unknown token tokenId=${fill.tokenId} hash=${tx.hash}`);
        continue;
      }
      if (!this.isFollowingSlug(market.slug))
        continue;

      const index = market.clobTokenIds.indexOf(fill.tokenId);
      if (index < 0) {
        logger.warn(`[onDetected] token is missing from market slug=${market.slug} tokenId=${fill.tokenId} hash=${tx.hash}`);
        continue;
      }

      signals.push({
        id: tx.hash,
        source: fill.source,
        slug: market.slug,
        conditionId: market.conditionId,
        assetId: fill.tokenId,
        outcome: market.outcomes[index],
        outcomeIndex: index,
        side: fill.side === 0 ? BUY_SIDE : SELL_SIDE,
        usdcSize: fill.usdcSize,
        size: fill.size,
        price: fill.price,
        timestamp: Date.now() / 1000,
        role: fill.role,
        orderIndex: fill.orderIndex,
      });
    }

    return signals;
  }

  async handleDetectedMessages(messages) {
    const deleteKeys = [];

    try {
      var txIndex = 0;
      var hasNewSignal = false;
      for (const tx of messages) {
        // parse input data
        const signals = await this.parseSignals(tx);
        if (signals.length > 0)
          this.markRelevantSignal();
        if (signals.length === 0)
          continue;

        logger.info(`[onDetected] processing transaction... ${++txIndex} of ${messages.length} ${tx.hash}`);
        for (const signal of signals) {
          if (!Number.isFinite(signal.price) || signal.price <= 0 || signal.price >= 1) {
            logger.warn(
              `[onDetected] ignored invalid exact fill source=${signal.source} role=${signal.role} ` +
              `orderIndex=${signal.orderIndex} size=${signal.size} usdcSize=${signal.usdcSize} ` +
              `price=${signal.price} hash=${tx.hash}`,
            );
            continue;
          }

          logger.info(
            `[onDetected] new signal source=${signal.source} role=${signal.role} orderIndex=${signal.orderIndex} ` +
            `${signal.side} ${signal.outcome} usdcSize=${signal.usdcSize.toFixed(6)} ` +
            `size=${signal.size.toFixed(6)} exactPrice=${signal.price.toFixed(6)} hash=${tx.hash}`,
          );

          // Merge signed shares and signed notional independently. Recomputing
          // shares from a quote or average price changes the follower's trade size.
          const key = `${signal.slug}_${signal.outcomeIndex}`;
          const merged = this.mergedSignals.get(key) ?? {
            hashes: "",
            tokenId: signal.assetId,
            outcomeIndex: signal.outcomeIndex,
            usdcSize: 0,
            size: 0,
            price: 0,
          };
          const direction = signal.side === BUY_SIDE ? 1 : -1;
          merged.usdcSize += direction * signal.usdcSize;
          merged.size += direction * signal.size;
          merged.price = Math.abs(merged.size) > 1e-9
            ? Math.abs(merged.usdcSize / merged.size)
            : 0;
          merged.hashes = `${merged.hashes}${merged.hashes === "" ? "" : ";"}${tx.hash}`;
          this.mergedSignals.set(key, merged);

          logger.info(
            `[onDetected] signal merged key=${key} netUsdc=${merged.usdcSize.toFixed(6)} ` +
            `netSize=${merged.size.toFixed(6)} averagePrice=${merged.price.toFixed(6)}`,
          );
          hasNewSignal = true;
          //await this.saveSignal(signal);
        }
      }

      if (!hasNewSignal)
        return;

      // execute merged signal
      for (const [key, value] of this.mergedSignals) {
        if (Math.abs(value.size) < 1e-9) {
          deleteKeys.push(key);
          continue;
        }

        const side = value.size > 0 ? BUY_SIDE : SELL_SIDE;
        const market = await this.client.getMarketByAssetId(value.tokenId);
        const outcome = market.outcomes[value.outcomeIndex];

        logger.info(`[onDetected] processing merged signal key=${key} ${side} ${outcome} merged usdcSize=${value.usdcSize.toFixed(2)} merged price=${value.price.toFixed(2)}`);

        // Taker mode crosses the book with the configured slippage. Maker mode
        // posts at the followed wallet's exact average fill price and never
        // silently falls back to taking liquidity.
        const marketPrice = this.getCrossingQuote(value.tokenId, side);
        // No ask to buy from, or no bid to sell to: there is nothing to trade against.
        if (!(marketPrice > 0)) {
          logger.info(
            `[onDetected] ignore merged signal; no crossing quote on the book ` +
            `(best ask for a BUY, best bid for a SELL). key=${key} ${side} ${outcome}`,
          );
          deleteKeys.push(key);
          continue;
        }
        const executionPrice = getCopyTradeExecutionPrice(
          this.options.mode,
          value.price,
          marketPrice,
          this.options.slippage,
          market.orderPriceMinTickSize,
          side,
        );

        const plan = await this.planCopyOrder(value, side, market, marketPrice, executionPrice, key);
        if (plan.kind === "skip") {
          logger.info(`[onDetected] ${plan.reason} key=${key}`);
          // Accumulating more signals cannot make an order executable when the configured cap itself
          // is below the market minimum, so a capped signal is dropped rather than carried.
          if (plan.discard)
            deleteKeys.push(key);
          continue;
        }

        logger.info(
          `[onDetected] executing merged signal mode=${this.options.mode} sizing=${this.getSizingMode()} ` +
          `${side} ${outcome} ${plan.detail} limitPrice=${plan.price.toFixed(2)} ` +
          `sourcePrice=${value.price.toFixed(2)} crossingQuote=${marketPrice.toFixed(3)}`,
        );

        // Tracked before the order goes out, so a fill whose response is lost still counts as equity.
        this.trackPosition(market, value.tokenId, value.outcomeIndex, marketPrice);
        const response = plan.kind === "marketBuy"
          ? await this.executeCopyMarketBuy(value.tokenId, plan.usdc, plan.price, `[onDetected] key=${key}`)
          : await this.executeCopyOrder({
            tokenId: value.tokenId,
            price: plan.price,
            side,
            size: plan.size,
            tickSize: market.orderPriceMinTickSize,
            orderType: OrderType.GTC,
            postOnly: this.options.mode === "maker",
          }, `[onDetected] key=${key}`);

        if (response.ok == true) {
          logger.info(`[onDetected] signal successfully executed. response= `, response);
        } else if (response.code === "post_only_would_cross") {
          logger.info(`[onDetected] maker signal skipped after book moved during retry. key=${key}`);
        } else if (response.code === "halted") {
          logger.info(`[onDetected] signal skipped; trading is halted. key=${key}`);
        } else {
          logger.error(`[onDetected] signal execution error. response= `, response);
        }

        deleteKeys.push(key);
        void this.enforceLossLimit();

        // save signal to file
        // const now = Date.now() / 1000;
        // const signal: TradeSignal = {
        //   id: value.hashes,
        //   slug: market.slug,
        //   conditionId: market.conditionId,
        //   assetId: value.tokenId,
        //   outcome,
        //   outcomeIndex: value.outcomeIndex,
        //   side: side,
        //   usdcSize: followingSize * adjustedPrice,
        //   size: followingSize ,
        //   price: adjustedPrice,
        //   timestamp: now
        // };

        // await this.saveSignal(signal);
      }
    } catch (error) {
      if (this.stopForInsufficientBalance(error, "handleDetectedMessages"))
        return;

      logger.error(`[handleDetectedMessages] error count=${++this.errorCount} `, error);
    }

    if (this.errorCount > MAX_ERROR_COUNT) {
      logger.error(`[handleDetectedMessages] exiting due to max error count. error count=${++this.errorCount} max error count=${MAX_ERROR_COUNT}`);
      sendTelegramMessage(`[MPS TERMINATION] address=${this.client.getWalletAddress()} reached max error count. error count=${this.errorCount}`);
      process.exit(1);
    }

    for (const key of deleteKeys) {
      this.mergedSignals.delete(key);
    }
  }

  /**
   * Turns a merged follower signal into one order. BUYs in `usdc` sizing spend the follower's USDC
   * times `tradeMultiplier`; everything else copies his share count times `tradeMultiplier`, which
   * at his price is the same fraction of his trade.
   */
  private async planCopyOrder(
    value: MergedSignal,
    side: string,
    market: Market,
    marketPrice: number,
    executionPrice: number,
    key: string,
  ): Promise<CopyOrderPlan> {
    const multiplier = this.options.tradeMultiplier;
    const maxUsdc = this.options.maxSingleTradeUsdcSize;
    const context = `[onDetected] key=${key}`;

    if (side === BUY_SIDE && this.getSizingMode() === "usdc") {
      const requestedUsdc = Math.floor(Math.abs(value.usdcSize) * multiplier * 100 + 1e-9) / 100;
      const usdc = maxUsdc > 0 ? Math.min(requestedUsdc, maxUsdc) : requestedUsdc;
      const discard = usdc < requestedUsdc;
      if (discard)
        logger.info(
          `${context} capped order requestedUsdc=${requestedUsdc.toFixed(2)} usdc=${usdc.toFixed(2)} ` +
          `maxUsdc=${maxUsdc.toFixed(2)}`,
        );
      if (usdc < MIN_MARKETABLE_BUY_NOTIONAL - 1e-9)
        return { kind: "skip", reason: `keep signal; usdc=${usdc.toFixed(2)} is below the $${MIN_MARKETABLE_BUY_NOTIONAL} minimum`, discard };

      if (this.options.mode === "maker") {
        // A resting order at the maker price spends exactly size times price when it fills.
        const size = Math.floor((usdc / executionPrice + 1e-9) * 10) / 10;
        if (size < market.orderMinSize)
          return { kind: "skip", reason: `keep signal; size=${size.toFixed(1)} is below orderMinSize=${market.orderMinSize}`, discard };
        return {
          kind: "limit",
          size,
          price: executionPrice,
          detail: `requestedUsdc=${requestedUsdc.toFixed(2)} usdc=${usdc.toFixed(2)} size=${size.toFixed(1)}`,
        };
      }

      // The slippage bound only limits the price; the spend is fixed at `usdc`, so a book that moved
      // since the follower's fill buys fewer shares instead of costing more.
      const estimatedSize = usdc / marketPrice;
      if (estimatedSize < market.orderMinSize)
        return { kind: "skip", reason: `keep signal; ~${estimatedSize.toFixed(1)} shares is below orderMinSize=${market.orderMinSize}`, discard };
      return {
        kind: "marketBuy",
        usdc,
        price: executionPrice,
        detail: `requestedUsdc=${requestedUsdc.toFixed(2)} usdc=${usdc.toFixed(2)} estimatedSize=${estimatedSize.toFixed(1)}`,
      };
    }

    const requestedSize = Math.abs(Math.round(value.size * multiplier * 10) / 10);
    let price = executionPrice;
    let size: number | null = null;
    if (side === BUY_SIDE && this.options.mode === "taker" && maxUsdc > 0 &&
        requestedSize * executionPrice > maxUsdc + 1e-9) {
      // Capping at the slippage bound assumes every share costs that bound. Price the order at the
      // deepest ask it actually needs instead; the exchange still enforces the cap because nothing
      // fills above the limit.
      try {
        const book = await this.client.getOrderBook(value.tokenId);
        const planned = planCappedBuy(book?.asks ?? [], requestedSize, executionPrice, maxUsdc);
        if (planned) {
          price = planned.price;
          size = planned.size;
          logger.info(
            `${context} depth-priced capped order requestedSize=${requestedSize.toFixed(1)} ` +
            `size=${size.toFixed(1)} limitPrice=${price.toFixed(2)} slippageBound=${executionPrice.toFixed(2)} ` +
            `maxUsdc=${maxUsdc.toFixed(2)}`,
          );
        }
      } catch (error) {
        logger.warn(`${context} order book read failed; capping at the slippage bound`, error);
      }
    }
    const usdcSell = side === SELL_SIDE && this.getSizingMode() === "usdc";
    // The USDC cap bounds what an entry may spend. An exit only reduces exposure, so a USDC-sized
    // position is sold down to what the wallet holds rather than to a slice worth the cap.
    if (size == null)
      size = usdcSell ? requestedSize : this.limitSingleTradeSize(requestedSize, price, context);
    if (usdcSell)
      size = await this.clampSellToHoldings(value.tokenId, size, context);

    const discard = size < requestedSize;
    const notional = size * price;
    if (size < market.orderMinSize || (side === BUY_SIDE && notional < MIN_MARKETABLE_BUY_NOTIONAL - 1e-9))
      return {
        kind: "skip",
        reason: `keep followingSize due to small order. followingSize=${size.toFixed(2)} notional=${notional.toFixed(2)}`,
        discard,
      };
    return {
      kind: "limit",
      size,
      price,
      detail: `requestedSize=${requestedSize.toFixed(1)} followingSize=${size.toFixed(1)} notional=${notional.toFixed(2)}`,
    };
  }

  /**
   * USDC-sized buys can leave fewer shares than the follower's fraction, so a copied sell is capped
   * at what the wallet holds. A sell rejected for balance would otherwise stop the whole strategy.
   */
  private async clampSellToHoldings(tokenId: string, size: number, context: string): Promise<number> {
    try {
      const held = (await this.client.getShareBalances([tokenId])).get(normalizeTokenId(tokenId)) ?? 0;
      const clamped = Math.min(size, Math.floor((held + 1e-9) * 10) / 10);
      if (clamped < size)
        logger.info(
          `${context} sell clamped to holdings requestedSize=${size.toFixed(1)} held=${held.toFixed(2)} ` +
          `size=${clamped.toFixed(1)}`,
        );
      return clamped;
    } catch (error) {
      logger.warn(`${context} share balance read failed; selling the unclamped size`, error);
      return size;
    }
  }

  private async executeCopyMarketBuy(tokenId: string, usdc: number, maxPrice: number, context: string): Promise<any> {
    if (this.haltReason)
      return { ok: false, code: "halted", message: this.haltReason };
    const response = await this.client.executeMarketOrder({
      tokenId,
      amount: usdc,
      // `amount` is notional, as the follower's USDC figure is, and the taker fee is charged on top
      // exactly as it was on his fill. Passing `maxSpend` here squeezed the fee into the amount and
      // bought fewer shares than he did: 188 instead of 200 on a $2 copy of a 1c buy.
      maxPrice,
      side: OrderSide.BUY,
      orderType: OrderType.FAK,
    });
    // executeMarketOrder reports failures instead of throwing. Rethrow a balance failure so the caller
    // stops the strategy exactly as it does when a limit order is rejected for balance.
    const failure: any = response;
    if (!failure?.ok && isInsufficientBalanceError(failure?.error))
      throw failure.error;
    if (!failure?.ok)
      logger.warn(`[CopyTrade] market buy failed ${context}`, failure?.error ?? response);
    return response;
  }

  private trackPosition(market: Market, tokenId: string, outcomeIndex: number, initialMark: number): void {
    if (this.trackedPositions.has(tokenId))
      return;
    this.trackedPositions.set(tokenId, {
      conditionId: market.conditionId,
      outcomeIndex,
      lastMark: Number.isFinite(initialMark) && initialMark > 0 && initialMark < 1 ? initialMark : 0,
    });
  }

  private getRiskCheckMs(options: CopyTradeOptions): number {
    return Math.max(1, options.riskCheckSeconds ?? DEFAULT_RISK_CHECK_SECONDS) * 1000;
  }

  /**
   * Measures the baseline the loss limit compares against. It runs before the first copy and refuses
   * to start without one, because a limit with no baseline would silently never fire.
   */
  private async startLossLimit(): Promise<void> {
    const maxLossUsdc = this.options.maxLossUsdc ?? 0;
    if (maxLossUsdc > 0) {
      const equity = await this.measureEquity();
      if (equity == null)
        throw new Error("copy-trade loss limit could not read the starting balance; refusing to trade without it");
      this.startingEquity = equity;
      this.lowestEquity = equity;
      this.lastLoggedEquity = equity;
      logger.info(
        `[CopyTrade] risk baseline equity=${equity.toFixed(2)} maxLossUsdc=${maxLossUsdc} ` +
        `riskCheckSeconds=${this.getRiskCheckMs(this.options) / 1000}`,
      );
    } else {
      logger.warn("[CopyTrade] loss limit DISABLED (maxLossUsdc=0); nothing stops trading after losses");
    }
    // Scheduled even when disabled so enabling the limit through updateOptions needs no restart.
    this.scheduleRiskChecks();
  }

  private scheduleRiskChecks(): void {
    this.clearRiskTimer();
    this.riskTimer = setInterval(() => void this.enforceLossLimit(), this.getRiskCheckMs(this.options));
    this.riskTimer.unref?.();
  }

  private clearRiskTimer(): void {
    if (!this.riskTimer)
      return;
    clearInterval(this.riskTimer);
    this.riskTimer = null;
  }

  /** Serialized so the timer and a post-order check never measure at the same time. */
  private enforceLossLimit(): Promise<void> {
    if (!this.riskCheckInFlight)
      this.riskCheckInFlight = this.checkLossLimit().finally(() => {
        this.riskCheckInFlight = null;
      });
    return this.riskCheckInFlight;
  }

  private async checkLossLimit(): Promise<void> {
    const maxLossUsdc = this.options.maxLossUsdc ?? 0;
    if (!this.running || this.haltReason || maxLossUsdc <= 0)
      return;
    const equity = await this.measureEquity();
    if (equity == null || !this.running || this.haltReason)
      return;

    if (this.startingEquity == null) {
      this.startingEquity = equity;
      this.lowestEquity = equity;
      this.lastLoggedEquity = equity;
      logger.info(`[CopyTrade] risk baseline equity=${equity.toFixed(2)} maxLossUsdc=${maxLossUsdc}`);
      return;
    }
    this.lowestEquity = Math.min(this.lowestEquity ?? equity, equity);
    const drawdown = this.startingEquity - equity;
    if (Math.abs(equity - (this.lastLoggedEquity ?? equity)) >= EQUITY_LOG_STEP_USDC || drawdown >= maxLossUsdc) {
      this.lastLoggedEquity = equity;
      logger.info(
        `[CopyTrade] equity=${equity.toFixed(2)} drawdown=${drawdown.toFixed(2)} limit=${maxLossUsdc} ` +
        `lowest=${this.lowestEquity.toFixed(2)}`,
      );
    }
    if (drawdown < maxLossUsdc)
      return;

    await this.haltTrading(
      `loss limit reached: equity ${equity.toFixed(2)} is ${drawdown.toFixed(2)} below the ` +
      `${this.startingEquity.toFixed(2)} at start, limit ${maxLossUsdc}`,
    );
  }

  /**
   * Collateral plus every position this session opened, both read from the chain rather than from
   * the strategy's own records. A limit computed from the numbers the trading logic keeps fails in
   * exactly the case it exists for, when those numbers are wrong.
   */
  private async measureEquity(): Promise<number | null> {
    try {
      const tokenIds = [...this.trackedPositions.keys()];
      const [balances, shares] = await Promise.all([
        this.client.getCollateralBalances(),
        tokenIds.length > 0 ? this.client.getShareBalances(tokenIds) : Promise.resolve(new Map<string, number>()),
      ]);
      let equity = balances.collateral;
      for (const [tokenId, position] of this.trackedPositions) {
        const owned = shares.get(normalizeTokenId(tokenId)) ?? 0;
        if (owned > 0) {
          equity += owned * await this.markPosition(tokenId, position);
          continue;
        }
        // Redeemed or never filled, and the book is gone: nothing left to value or to wait for.
        if (getBestBid(this.client, tokenId) < 0 && getBestAsk(this.client, tokenId) < 0)
          this.trackedPositions.delete(tokenId);
      }
      return equity;
    } catch (error) {
      logger.warn("[CopyTrade] equity check failed; loss limit not evaluated", error);
      return null;
    }
  }

  /**
   * Mid of the live book while the market trades. Once the book is gone the chain decides: a settled
   * winner is worth $1 and a loser nothing. Carrying a settled loser at its last mid reports equity
   * that will never arrive, which is how complete-set-maker once lost $55 against a $30 limit.
   */
  private async markPosition(tokenId: string, position: TrackedPosition): Promise<number> {
    if (position.settledMark != null)
      return position.settledMark;
    const bid = getBestBid(this.client, tokenId);
    const ask = getBestAsk(this.client, tokenId);
    if (bid > 0 || ask > 0) {
      // With no bid the position cannot be sold, so an ask alone is marked at zero.
      const mark = bid > 0 && ask > 0 ? (bid + ask) / 2 : bid > 0 ? bid : 0;
      position.lastMark = mark;
      return mark;
    }
    try {
      const winner = await this.client.getWinningOutcomeIndex(position.conditionId);
      if (winner != null) {
        position.settledMark = winner === position.outcomeIndex ? 1 : 0;
        return position.settledMark;
      }
    } catch (error) {
      logger.warn(`[CopyTrade] resolution read failed conditionId=${position.conditionId}; using last mark`, error);
    }
    return position.lastMark;
  }

  private async haltTrading(reason: string): Promise<void> {
    if (this.haltReason)
      return;
    this.haltReason = reason;
    logger.error(
      `[CopyTrade] HALTED - ${reason}. Cancelling all orders and stopping. ` +
      `The strategy will not restart on its own.`,
    );
    try {
      await this.client.cancelAllOrders();
    } catch (error) {
      logger.error("[CopyTrade] halt could not cancel all orders", error);
    }
    await this.stop(reason).catch(error => logger.error("[CopyTrade] halt stop failed", error));
  }

  private limitSingleTradeSize(requestedSize: number, price: number, context: string): number {
    const limitedSize = limitOrderSizeByUsdc(
      requestedSize,
      price,
      this.options.maxSingleTradeUsdcSize,
    );

    if (limitedSize < requestedSize) {
      logger.info(
        `${context} capped order requestedSize=${requestedSize.toFixed(1)} ` +
        `limitedSize=${limitedSize.toFixed(1)} price=${price.toFixed(2)} ` +
        `maxUsdc=${this.options.maxSingleTradeUsdcSize.toFixed(2)}`,
      );
    }

    return limitedSize;
  }

  private async executeCopyOrder(options: any, context: string): Promise<any> {
    if (this.haltReason)
      return { ok: false, code: "halted", message: this.haltReason };
    let submittedOptions = options;
    let response: any;
    try {
      response = await this.client.executeOrder(submittedOptions);
    } catch (error) {
      if (!submittedOptions.postOnly || !isPostOnlyCrossError(error))
        throw error;

      const refreshedMarketPrice = this.getCrossingQuote(submittedOptions.tokenId, submittedOptions.side);
      if (!Number.isFinite(refreshedMarketPrice) || refreshedMarketPrice <= 0) {
        logger.info(`[CopyTrade] maker order skipped; no valid refreshed book price ${context}`);
        return { ok: false, code: "post_only_would_cross", message: String((error as any)?.message ?? error) };
      }

      const retryPrice = getCopyTradeExecutionPrice(
        "maker",
        Number(submittedOptions.price),
        refreshedMarketPrice,
        0,
        submittedOptions.tickSize,
        submittedOptions.side,
      );
      const retrySize = this.limitSingleTradeSize(
        Number(submittedOptions.size),
        retryPrice,
        `${context} post-only retry`,
      );
      if (retrySize <= 0) {
        logger.info(`[CopyTrade] maker order skipped; capped retry size is zero ${context}`);
        return { ok: false, code: "post_only_would_cross", message: "post-only retry size is zero" };
      }
      submittedOptions = { ...submittedOptions, price: retryPrice, size: retrySize };
      logger.info(
        `[CopyTrade] maker order crossed stale book; retrying once ` +
        `price=${retryPrice.toFixed(2)} size=${retrySize.toFixed(1)} ${context}`,
      );

      try {
        response = await this.client.executeOrder(submittedOptions);
      } catch (retryError) {
        if (!isPostOnlyCrossError(retryError))
          throw retryError;
        logger.info(`[CopyTrade] maker order skipped; book crossed again during retry ${context}`);
        return {
          ok: false,
          code: "post_only_would_cross",
          message: String((retryError as any)?.message ?? retryError),
        };
      }
    }

    if (!options.postOnly || !response?.ok || response.status !== "live")
      return response;

    if (!this.running) {
      await this.cancelMakerOrder(response.orderId, `${context} strategy already stopped`);
      return response;
    }

    this.trackMakerOrder(response.orderId, context);
    return response;
  }

  private trackMakerOrder(orderId: string, context: string): void {
    if (!orderId || this.liveMakerOrderIds.has(orderId))
      return;

    const makerOrderTtlMs = this.options.makerOrderTtlSeconds * 1000;
    this.liveMakerOrderIds.add(orderId);
    const timer = setTimeout(() => {
      void this.cancelMakerOrder(orderId, `${context} ttl expired`);
    }, makerOrderTtlMs);
    timer.unref?.();
    this.makerOrderTimers.set(orderId, timer);
    logger.info(
      `[CopyTrade] maker order resting orderId=${orderId} ttlSeconds=${this.options.makerOrderTtlSeconds} ${context}`,
    );
  }

  private async cancelMakerOrder(orderId: string, reason: string): Promise<void> {
    const timer = this.makerOrderTimers.get(orderId);
    if (timer) clearTimeout(timer);
    this.makerOrderTimers.delete(orderId);
    // Keep uncertain cancellations tracked. A DELETE timeout does not tell us
    // whether the CLOB processed the request before the response was lost.
    this.liveMakerOrderIds.add(orderId);

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await this.client.cancelOrder(orderId);
        const canceled = response?.canceled?.some?.(id => String(id) === orderId) === true;
        if (canceled || await this.isMakerOrderClosed(orderId)) {
          this.liveMakerOrderIds.delete(orderId);
          logger.info(`[CopyTrade] maker order cancellation confirmed orderId=${orderId} reason=${reason}`);
          return;
        }

        logger.warn(
          `[CopyTrade] maker order cancellation not confirmed orderId=${orderId} ` +
          `reason=${reason} attempt=${attempt}`,
        );
      } catch (error) {
        const closed = await this.isMakerOrderClosed(orderId);
        if (closed) {
          this.liveMakerOrderIds.delete(orderId);
          logger.info(
            `[CopyTrade] maker order already closed after uncertain cancellation ` +
            `orderId=${orderId} reason=${reason}`,
          );
          return;
        }

        const errorType = isRequestTimeoutError(error) ? "timeout" : "error";
        logger.warn(
          `[CopyTrade] maker order cancellation ${errorType} orderId=${orderId} ` +
          `reason=${reason} attempt=${attempt}/3; ${closed === false ? "order is still live" : "status is unknown"}`,
        );
      }

      if (attempt < 3)
        await delay(250 * attempt);
    }

    // Do not forget an order merely because the API was temporarily
    // unavailable. Keep retrying in the background until cancellation or fill
    // is confirmed; the timer is unref'ed and does not hold process shutdown.
    const retryTimer = setTimeout(() => {
      void this.cancelMakerOrder(orderId, `${reason} deferred retry`);
    }, 30_000);
    retryTimer.unref?.();
    this.makerOrderTimers.set(orderId, retryTimer);
    logger.warn(
      `[CopyTrade] maker order cancellation unresolved orderId=${orderId}; ` +
      `scheduled background retry in 30 seconds`,
    );
  }

  private async isMakerOrderClosed(orderId: string): Promise<boolean | null> {
    try {
      const order = await this.client.getOrder(orderId);
      const status = String(order?.status ?? "").toUpperCase();
      return status !== "LIVE" && status !== "ORDER_STATUS_LIVE";
    } catch (error) {
      const status = Number((error as any)?.status ?? (error as any)?.response?.status);
      // A missing order can no longer be canceled or filled as an open order.
      if (status === 404)
        return true;
      return null;
    }
  }

  private async cancelAllMakerOrders(reason: string): Promise<void> {
    for (const timer of this.makerOrderTimers.values())
      clearTimeout(timer);
    this.makerOrderTimers.clear();

    const orderIds = [...this.liveMakerOrderIds];
    this.liveMakerOrderIds.clear();
    await Promise.all(orderIds.map(orderId => this.cancelMakerOrder(orderId, reason)));
  }

  private stopForInsufficientBalance(error: unknown, context: string): boolean {
    if (!isInsufficientBalanceError(error))
      return false;

    if (this.running) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        `[CopyTrade] stopping immediately status=STOPPED reason=INSUFFICIENT_BALANCE ` +
        `context=${context} message=${message}`,
      );
      void this.stop("insufficient balance or allowance");
    }

    return true;
  }

  private subscribeToFollowerFeeds(addresses: string[]): () => void {
    const source = this.getSignalSource();
    const releases: Array<() => void> = [];
    try {
      if (source === "logs" || source === "logs+rtds")
        releases.push(this.followerLogs.subscribe(addresses, log => this.onFollowerLog(log)));
      if (source === "rtds" || source === "logs+rtds")
        releases.push(this.rtdsTrades.subscribe(addresses, trade => this.onFollowerTrade(trade)));
    } catch (error) {
      releases.forEach(release => release());
      throw error;
    }
    return () => releases.forEach(release => release());
  }

  private subscribeToMempool(addresses: string[]): () => void {
    // A fresh wrapper lets updateOptions overlap old/new address subscriptions
    // without removing an address that appears in both sets.
    return this.mempool.subscribe(addresses, transaction => this.onOrderDetected(transaction));
  }

  private markRelevantSignal(): void {
    this.lastRelevantSignalAt = Date.now();
    // Only the mempool source idles. Waking it from another source would silently restart the
    // expensive pending-transaction stream that source was chosen to avoid.
    if (this.getSignalSource() !== "mempool")
      return;
    if (this.releaseMempoolSubscription) {
      this.scheduleActivityMonitor(this.mempoolIdleTimeoutMs);
      return;
    }

    try {
      this.resumeMempool("relevant queued signal");
    } catch (error) {
      logger.error("[CopyTrade] failed to resume mempool after relevant signal", error);
      this.scheduleActivityMonitor(this.followerActivityPollMs);
    }
  }

  private scheduleActivityMonitor(delayMs: number): void {
    this.clearActivityMonitor();
    if (!this.running)
      return;

    this.activityMonitorTimer = setTimeout(() => {
      this.activityMonitorTimer = null;
      void this.runActivityMonitor();
    }, Math.max(0, delayMs));
    this.activityMonitorTimer.unref?.();
  }

  private clearActivityMonitor(): void {
    if (!this.activityMonitorTimer)
      return;
    clearTimeout(this.activityMonitorTimer);
    this.activityMonitorTimer = null;
  }

  private async runActivityMonitor(): Promise<void> {
    if (!this.running)
      return;

    if (this.releaseMempoolSubscription) {
      const idleForMs = Date.now() - this.lastRelevantSignalAt;
      if (idleForMs < this.mempoolIdleTimeoutMs) {
        this.scheduleActivityMonitor(this.mempoolIdleTimeoutMs - idleForMs);
        return;
      }
      this.enterIdleMempoolMode();
      return;
    }

    await this.pollFollowerActivity();
  }

  private enterIdleMempoolMode(): void {
    if (!this.running || !this.releaseMempoolSubscription)
      return;

    this.releaseMempoolSubscription();
    this.releaseMempoolSubscription = null;
    this.idleActivityStartTimestamp = Math.floor(Date.now() / 1000);
    this.idleActivityHashes.clear();
    this.activityPollFailureCount = 0;
    logger.info(
      `[CopyTrade] mempool status=IDLE reason=no-relevant-signal ` +
      `idleSeconds=${this.mempoolIdleTimeoutMs / 1000} ` +
      `followers=${this.targetAddresses.length} pollSeconds=${this.followerActivityPollMs / 1000}`,
    );
    this.scheduleActivityMonitor(this.followerActivityPollMs);
  }

  private async pollFollowerActivity(): Promise<void> {
    if (!this.running || this.releaseMempoolSubscription)
      return;

    try {
      const start = Math.max(0, this.idleActivityStartTimestamp - 1);
      const activityByFollower = await Promise.all(
        this.targetAddresses.map(address =>
          this.client.getActivities(address, this.options.followingSlugPrefixes, 100, start)),
      );

      if (!this.running || this.releaseMempoolSubscription)
        return;

      const activities = activityByFollower.flat();
      const newActivity = activities.find(signal =>
        signal.timestamp >= this.idleActivityStartTimestamp &&
        !this.idleActivityHashes.has(signal.id),
      );

      for (const signal of activities)
        this.idleActivityHashes.add(signal.id);

      if (newActivity) {
        this.resumeMempool(`follower activity ${newActivity.id}`);
        return;
      }

      this.activityPollFailureCount = 0;
    } catch (error) {
      this.activityPollFailureCount++;
      logger.warn(
        `[CopyTrade] follower activity poll failed ` +
        `(${this.activityPollFailureCount}/${this.activityPollFailureLimit})`,
        error,
      );

      if (this.activityPollFailureCount >= this.activityPollFailureLimit) {
        try {
          this.resumeMempool("activity polling fallback");
          return;
        } catch (resumeError) {
          logger.error("[CopyTrade] failed to resume mempool fallback", resumeError);
        }
      }
    }

    if (this.running && !this.releaseMempoolSubscription)
      this.scheduleActivityMonitor(this.followerActivityPollMs);
  }

  private resumeMempool(reason: string): void {
    if (!this.running || this.releaseMempoolSubscription)
      return;

    this.releaseMempoolSubscription = this.subscribeToMempool(this.targetAddresses);
    this.lastRelevantSignalAt = Date.now();
    this.idleActivityStartTimestamp = 0;
    this.idleActivityHashes.clear();
    this.activityPollFailureCount = 0;
    logger.info(
      `[CopyTrade] mempool status=MONITORING reason=${reason} followers=${this.targetAddresses.length}`,
    );
    this.scheduleActivityMonitor(this.mempoolIdleTimeoutMs);
  }

  private getTargetAddresses(followingAddresses: string): string[] {
    return followingAddresses
      .split(",")
      .map(address => address.trim().toLowerCase())
      .filter(Boolean)
      .map(address => address.startsWith("0x") ? address : `0x${address}`);
  }

  private arraysEqual(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }

  private async saveSignal(signal: TradeSignal) {
    var line = `${signal.id},${signal.slug},${signal.conditionId},${signal.outcome},${signal.side},${signal.usdcSize},${signal.size},${signal.price},${signal.timestamp}\r\n`;
    const date = new Date();
    const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
    const day = date.getUTCDate().toString().padStart(2, '0');
    const fileName = `${SIGNAL_DIR_NAME}/signal_${date.getUTCFullYear()}-${month}-${day}.csv`;

    fs.appendFile(fileName, line, error => {
      if (error)
        logger.error(`signal save error!`, error);
    });
  }
}
