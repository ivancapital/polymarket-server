import { OrderSide, createSecureClient, forkEnvironmentConfig, production } from "@polymarket/client";
import type { AssetType, EnvironmentContracts, SecureClient } from "@polymarket/client";
import { fetchBalanceAllowance, fetchMarketInfo, resolveConditionByToken } from "@polymarket/client/actions";
import { signerFrom } from "@polymarket/client/ethers-v5";
import { BigNumber, constants, Contract, providers, utils, Wallet } from "ethers";
import { ClaimResult, Market, PositionInfo, PositionSummary, ProfitSummary, TradeSignal } from "../models/trade";
import axios from "axios";
import { logger } from "../monitor/logger";
import { usdcAbi } from "../abi/usdcAbi";
import { ctfAbi } from "../abi/ctfAbi";
import { exchangeAbi } from "../abi/exchangeAbi";
import { bigNumberToNumber, decodeTransaction, formatToken, formatUsdc, getMinGasPriceWei, getMinPriorityFeeWei, tokenToNumber } from '../utils/contract';
import { normalizePriceToTick } from '../utils/utilsHelper';
import { formatUnits } from 'ethers/lib/utils';
import { classifyPositionResolution, getRedemptionIndexSets, normalizeTokenId } from '../utils/positionResolution';
import { sharedMarketData } from './market-data';

export type CryptoReferenceSource = "chainlink" | "binance";

/** Trailing windows published by Chainlink's TWAP data streams. */
export type ChainlinkTwapWindow = 30 | 60;

export type CryptoPriceTick = {
  symbol: string;
  timestamp: number;
  value: number;
};

const ALCHEMY_RPC = "https://polygon-mainnet.g.alchemy.com/v2";
const ALCHEMY_WS = "wss://polygon-mainnet.g.alchemy.com/v2";
const POLYMARKET_ENVIRONMENT = production as typeof production & {
  contracts: EnvironmentContracts;
};
const POLYMARKET_CONTRACTS = POLYMARKET_ENVIRONMENT.contracts;
const LEGACY_USDC_E = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';

const MATIC_CONTRACTS = {
  exchange: POLYMARKET_CONTRACTS.standardExchange,
  negRiskAdapter: POLYMARKET_CONTRACTS.negRiskAdapter,
  negRiskExchange: POLYMARKET_CONTRACTS.negRiskExchange,
  collateral: POLYMARKET_CONTRACTS.collateralToken,
  conditionalTokens: POLYMARKET_CONTRACTS.conditionalTokens,
} as const;

class PolygonJsonRpcProvider extends providers.JsonRpcProvider {
  async getFeeData(): Promise<providers.FeeData> {
    const feeData = await super.getFeeData();
    const minPriorityFee = getMinPriorityFeeWei();
    const maxPriorityFeePerGas = !feeData.maxPriorityFeePerGas || feeData.maxPriorityFeePerGas.lt(minPriorityFee)
      ? minPriorityFee
      : feeData.maxPriorityFeePerGas;

    const baseFee = feeData.lastBaseFeePerGas || feeData.gasPrice || BigNumber.from(0);
    const requiredMaxFee = baseFee.mul(2).add(maxPriorityFeePerGas);
    const maxFeePerGas = !feeData.maxFeePerGas || feeData.maxFeePerGas.lt(requiredMaxFee)
      ? requiredMaxFee
      : feeData.maxFeePerGas;

    return {
      ...feeData,
      maxFeePerGas,
      maxPriorityFeePerGas,
    };
  }
}

/**
 * A settled market that Polymarket's market index has not published yet.
 *
 * `canRedeem` reads `payoutDenominator` straight from the ConditionalTokens contract, so it turns
 * true the moment the outcome is reported. The SDK's redemption resolves the market through the
 * markets API instead, and that lags the chain by minutes for a five-minute market - long enough
 * that a claim attempted right after settlement finds nothing and throws. Observed on two claims
 * roughly ninety seconds after settlement; both condition IDs resolved normally once queried later.
 *
 * This is a wait, not an error. The payout is already on-chain and the position stays redeemable.
 */
export const isMarketNotIndexedError = (error: unknown): boolean => {
  const message = String((error as any)?.message ?? error).toLowerCase();
  return message.includes("no market found for");
};

export interface RedeemParams {
  conditionId: string;  // The market condition ID (bytes32)
  indexSets: number[];  // Array of index sets (usually [1, 2] for binary markets)
  collateralToken: string; // Collateral used when the CTF position ID was created
  /**
   * True when every held outcome for this condition lost. Such a redemption pays out nothing, so it
   * goes through the legacy ConditionalTokens call purely to clear the dust balance. Anything that
   * actually pays must go through the SDK instead, or the proceeds arrive as unusable USDC.e.
   */
  zeroPayoutOnly?: boolean;
}

/**
 * Slug, held outcomes, shares and payout of one market's redemption, for claim reporting. The payout
 * comes from the on-chain payout ratio, not from market prices, so it is what the redemption pays.
 */
const describeClaim = (
  positions: PositionInfo[],
): Pick<ClaimResult, "slug" | "heldOutcomes" | "winningOutcome" | "shares" | "payout"> => ({
  slug: positions.find(position => position.slug)?.slug,
  heldOutcomes: [...new Set(positions.map(position => position.outcome))],
  winningOutcome: positions.find(position => position.winningOutcome)?.winningOutcome,
  shares: positions.reduce((sum, position) => sum + (position.shares ?? 0), 0),
  payout: positions.reduce((sum, position) => sum + (position.shares ?? 0) * (position.payoutPerShare ?? 0), 0),
});

export class PolyMarketClient {
  private client: SecureClient;
  private exchangeContract: Contract;
  private provider: providers.JsonRpcProvider;
  private wallet: Wallet;
  private rpcUrl: string;
  private wsUrl: string;
  private exchangeWsProvider: providers.WebSocketProvider;
  private ctfContract: Contract;
  private readonly marketSubscriptionId = Symbol("polymarket-client-market-data");
  private claimOperation: Promise<ClaimResult[]> = null;
  constructor(options: any) {
    const alchemyApiKey = process.env.ALCHEMY_API_KEY?.trim();
    if (!alchemyApiKey)
      throw new Error("ALCHEMY_API_KEY is required in .env");

    this.rpcUrl = `${ALCHEMY_RPC}/${alchemyApiKey}`;
    this.wsUrl = `${ALCHEMY_WS}/${alchemyApiKey}`;
    // The SDK's ethers adapter delegates transaction fee population to this
    // provider, so enforce Polygon's priority-fee floor here for approvals too.
    this.provider = new PolygonJsonRpcProvider(this.rpcUrl);
    this.wallet = new Wallet(options.privateKey, this.provider);
  }

  /** EOA configured as the account/funder and owner of collateral and positions. */
  getWalletAddress = () => (this.wallet.address).toLowerCase();

  /** EOA that signs orders and pays gas for direct-to-chain transactions. */
  getSignerAddress = () => this.wallet.address.toLowerCase();

  async startService() {    
    // Authenticate the EOA wallet and derive its L2 credentials with nonce 0.
    try {
      // This application explicitly uses the signer EOA as its account/funder.
      this.client = await createSecureClient({
        // The SDK's default RPC (polygon.drpc.org) rejects batches of more than 10 calls on its
        // free plan, and the trading-approval check sends more than that in a single batch.
        environment: forkEnvironmentConfig({ name: production.name, rpc: this.rpcUrl }),
        signer: signerFrom(this.wallet),
        wallet: this.wallet.address,
        nonce: 0,
      });
      this.ctfContract = new Contract(MATIC_CONTRACTS.conditionalTokens, ctfAbi, this.wallet);
      await this.client.setupTradingApprovals();

      const balance = await fetchBalanceAllowance(this.client, { assetType: "COLLATERAL" as AssetType });
      const balanceInNumber = bigNumberToNumber(balance.balance, 6);

      logger.info(
        `client created! account=${this.wallet.address} (${this.client.account.walletType}) ` +
        `signer=${this.wallet.address} balance=`,
        balanceInNumber,
      );

      //cancel all open orders
      await this.client.cancelAll();

      return { address: this.getWalletAddress(), balance: balanceInNumber };
    } catch (e) {
      logger.error(`startService error `, e);
      throw e;
    }
  }

  async stopService() {
    this.unsubScribeAllMarkets();

    if (this.exchangeContract) {
      this.exchangeContract.removeAllListeners();
      this.exchangeContract = null;
    }

    if (this.exchangeWsProvider) {
      await this.exchangeWsProvider.destroy();
      this.exchangeWsProvider = null;
    }

    if (this.client)
      await this.client.closeSubscriptions();
  }

  async subScribeMarkets(slugPrefixes: string[]): Promise<void> {
    await sharedMarketData.subscribe(this.marketSubscriptionId, slugPrefixes);
  }

  unsubScribeAllMarkets(): void {
    sharedMarketData.unsubscribe(this.marketSubscriptionId);
  }

  /**
   * Raw price-feed value: `BUY` returns the best BID and `SELL` the best ASK. Read quotes through
   * `getBestBid` / `getBestAsk` in `utils/quotes` rather than choosing a side here.
   */
  getPriceByAssetId(assetId: string, side: string): number {
    return sharedMarketData.getPriceByAssetId(assetId, side);
  }

  async getMarketByAssetId(assetId: string, fetch: boolean = false): Promise<Market> {
    return sharedMarketData.getMarketByAssetId(assetId, fetch);
  }

  async getMarketBySlug(slug: string): Promise<Market> {
    return sharedMarketData.getMarketBySlug(slug);
  }

  async getAllPositionsBySlug(conditionId: string): Promise<any[]> {
    const all: any[] = [];
    const limit = 500;
    let offset = 0, length = 0;

    do {
      const url = `https://data-api.polymarket.com/v1/market-positions?status=CLOSED&sortBy=TOTAL_PNL&sortDirection=DESC&market=${conditionId}&limit=${limit}&offset=${offset}`;
      const batch = await axios.get(url);

      if (batch.data.length > 0) {
        if (batch.data.length > 0) all.push(...batch.data[0].positions);
        if (batch.data.length > 1) all.push(...batch.data[1].positions);

        const length1 = batch.data.length > 0 ? batch.data[0].positions.length : 0;
        const length2 = batch.data.length > 1 ? batch.data[1].positions.length : 0;
        length = length1 + length2;

        if (length1 == limit || length2 == limit)
          offset += limit;
        else
          break;
      } else {
        break;
      }

    } while (true);

    return all;
  }

  async getWinningOutcomeIndex(conditionId: string): Promise<number | null> {
    const den = await this.ctfContract.payoutDenominator(conditionId);
    if (den.eq(0))
      return null;  // not resolved
    
    const n0 = await this.ctfContract.payoutNumerators(conditionId, 0);
    const n1 = await this.ctfContract.payoutNumerators(conditionId, 1);
    if (n0.gt(0)) return 0;  // outcome 0 won
    if (n1.gt(0)) return 1;  // outcome 1 won

    return null;
  }

  async getAllTrades(address: string, conditionId: string, maxTrades: number = 5000): Promise<any[]> {
    const all: any[] = [];
    const limit = 500;
    let cursor = 0, length = 0;

    do {
      try {
        var url = `https://data-api.polymarket.com/trades?&takerOnly=false&user=${address}&market=${conditionId}&limit=${limit}&offset=${cursor}`;
        const batch = await axios.get(url);

        const filteredTrades = batch.data.map(({
          icon,
          eventSlug,
          pseudonym,
          bio,
          profileImage,
          profileImageOptimized,
          ...trade
        }: any) => trade);

        all.push(...filteredTrades);
        length = batch.data.length;
        cursor += length;
      } catch (error) {
        logger.error(`[getAllTrades] error url=${url}`);
        return all;
      }

    } while (length > 0);

    return all;
  }

  async analyzeProfit(slug: string, address: string): Promise<ProfitSummary> {
    const market = await this.getMarketBySlug(slug);
    const trades = await this.getAllTrades(address, market.conditionId);
    const resolvedIndex = await this.getWinningOutcomeIndex(market.conditionId);
    const summary: ProfitSummary = {
      address,
      slug: market.slug,
      conditionId: market.conditionId,
      outcome: market.outcomes[resolvedIndex],
      upBoughtSize: 0,
      upBoughtUsdcSize: 0,
      upBoughtPnl: 0,
      downBoughtSize: 0,
      downBoughtUsdcSize: 0,
      downBoughtPnl: 0,
      totalPnl: 0,
      maxUsdcSize: 0
    }

    if (trades.length == 0 || resolvedIndex == null)
      return summary;

    var usdcTotal = 0, costMax = 0;
    var usdcSizes: number[] = [0, 0];
    var sizes: number[] = [0, 0];
    for (const trade of trades) {
      const usdcSize = trade.size * trade.price;
      if (trade.side == "BUY") {
        usdcSizes[trade.outcomeIndex] += usdcSize;
        sizes[trade.outcomeIndex] += trade.size;
        usdcTotal += usdcSize;
        costMax = Math.max(costMax, usdcTotal);
      } else {
        usdcSizes[trade.outcomeIndex] -= usdcSize;
        sizes[trade.outcomeIndex] -= trade.size;
        usdcTotal -= usdcSize;
      }
    }

    summary.upBoughtSize = sizes[0];
    summary.upBoughtUsdcSize = usdcSizes[0];
    summary.upBoughtPnl = resolvedIndex == 0 ? sizes[0] - usdcSizes[0] : -usdcSizes[0];
    summary.downBoughtSize = sizes[1];
    summary.downBoughtUsdcSize = usdcSizes[1];
    summary.downBoughtPnl = resolvedIndex == 1 ? sizes[1] - usdcSizes[1] : -usdcSizes[1];
    summary.totalPnl = summary.upBoughtPnl + summary.downBoughtPnl;
    summary.maxUsdcSize = costMax;

    return summary;
  }  

  async getTrades(address: string, slugPrefix: string[] = [], limit: number = 100) : Promise<TradeSignal[]> {
    try {
      const url = `https://data-api.polymarket.com/trades?&takerOnly=false&user=${address}&limit=${limit}&offset=0`
      const response = await axios.get(url);

      const signals: TradeSignal[] = [];
      for (const trade of response.data) {
        if (slugPrefix.length > 0 && !slugPrefix.find(s => trade.slug.startsWith(s)))
          continue;

        const signal: TradeSignal = {
          id: trade.transactionHash,
          source: address.toLowerCase(),
          slug: trade.eventSlug,
          conditionId: trade.conditionId,
          assetId: "",
          outcome: trade.outcome,
          outcomeIndex: trade.outcomeIndex,
          side: trade.side,
          usdcSize: 0,
          size: trade.size,
          price: parseFloat(trade.price),
          timestamp: trade.timestamp
        };

        signals.push(signal);
      }

      return signals;
    } catch (error: any) {
      logger.error(`[getTrades] error`, error.cause);
      throw error;
    }
  }

  async getActivities(
    address: string,
    slugPrefix: string[] = [],
    limit: number = 100,
    start?: number,
  ): Promise<TradeSignal[]> {
    try {
      const response = await axios.get("https://data-api.polymarket.com/activity", {
        params: {
          user: address,
          limit,
          offset: 0,
          type: "TRADE",
          ...(start == null ? {} : { start }),
        },
      });

      const signals: TradeSignal[] = [];
      for (const trade of response.data) {
        if (slugPrefix.length > 0 && !slugPrefix.find(s => trade.slug.startsWith(s)))
          continue;

        const signal: TradeSignal = {
          id: trade.transactionHash,
          source: address.toLowerCase(),
          slug: trade.slug,
          conditionId: trade.conditionId,
          assetId: "",
          outcome: trade.outcome,
          outcomeIndex: trade.outcomeIndex,
          side: trade.side,
          usdcSize: trade.usdcSize,
          size: trade.size,
          price: parseFloat(trade.price),
          timestamp: trade.timestamp
        };

        signals.push(signal);
      }

      return signals;
    } catch (error: any) {
      logger.error(`[getActivities] error`, error.cause);
      throw error;
    }
  }

  async subscribeOrderFilledEvent(followingAddresses: string[], callback: (hash: string, address: string) => void | Promise<void>): Promise<void> {
    logger.info(`👂 Listening to order filled event:`);

    if (!this.exchangeContract) {
      this.exchangeWsProvider = new providers.WebSocketProvider(this.wsUrl);
      this.exchangeContract = new Contract(MATIC_CONTRACTS.exchange, exchangeAbi, this.exchangeWsProvider);
    }

    const EVENT_NAME = "OrderFilled";
    this.exchangeContract.on(EVENT_NAME, async (...args) => {
      try {
        const event = args[args.length - 1]; // last argument is the event object
        const maker = event.args.maker.toLowerCase();
        const taker = event.args.taker.toLowerCase();

        if (followingAddresses.includes(maker)) {
          callback(event.transactionHash, maker);
          return;
        }

        if (followingAddresses.includes(taker)) {
          callback(event.transactionHash, taker);
          return;
        }

      } catch (error: any) {
        logger.error(`[subscribeOrderFilledEvent] error `, error);
      }
    });
  }

  async getBlockTime(blockNumber: number): Promise<number> {
    const block = await this.provider.getBlock(blockNumber);
    return block.timestamp;
  }

  /** Receipt of a mined transaction, or null while it is still pending. */
  async getTransactionReceipt(hash: string): Promise<providers.TransactionReceipt | null> {
    return await this.provider.getTransactionReceipt(hash);
  }

  async getTransfers(hash: string, filterAddress: string = "") {
    try {
      const receipt = await this.provider.getTransactionReceipt(hash);
      const transfers = decodeTransaction(receipt, filterAddress);

      return { blockNumber: receipt.blockNumber, ...transfers };
    } catch (error) {
      logger.error(`[getTransfers] error `, error);
    }
  }

  async getPrice(tokenId: string, side: string) {
    return await this.client.fetchPrice({ tokenId, side: side as OrderSide });
  }

  async getOrderBook(tokenId: string): Promise<any> {
    return await this.client.fetchOrderBook({ tokenId });
  }

  /** Maintain local CLOB books from a full snapshot followed by incremental price changes. */
  async subscribeOrderBooks(
    tokenIds: string[],
    callback: (tokenId: string, book: any, receivedAtMs: number) => void | Promise<void>,
  ): Promise<() => Promise<void>> {
    const normalized = [...new Set(tokenIds.map(String).filter(Boolean))];
    if (normalized.length === 0)
      throw new Error("At least one token ID is required.");

    const books = new Map<string, { bids: Map<string, string>; asks: Map<string, string> }>();
    const emit = async (tokenId: string) => {
      const book = books.get(tokenId);
      if (!book)
        return;
      await callback(tokenId, {
        bids: [...book.bids].map(([price, size]) => ({ price, size })),
        asks: [...book.asks].map(([price, size]) => ({ price, size })),
      }, Date.now());
    };

    const handle = await this.client.subscribe([{ topic: "market", tokenIds: normalized }]);
    let active = true;
    void (async () => {
      try {
        for await (const event of handle) {
          if (!active)
            break;
          const payload: any = event.payload;
          if (event.type === "book") {
            const tokenId = String(payload.tokenId);
            books.set(tokenId, {
              bids: new Map((payload.bids ?? []).map((level: any) => [String(level.price), String(level.size)])),
              asks: new Map((payload.asks ?? []).map((level: any) => [String(level.price), String(level.size)])),
            });
            await emit(tokenId);
          } else if (event.type === "price_change") {
            const touched = new Set<string>();
            for (const change of payload.priceChanges ?? []) {
              const tokenId = String(change.tokenId);
              const book = books.get(tokenId);
              if (!book)
                continue;
              const levels = String(change.side).toUpperCase() === "BUY" ? book.bids : book.asks;
              const price = String(change.price);
              Number(change.size) > 0 ? levels.set(price, String(change.size)) : levels.delete(price);
              touched.add(tokenId);
            }
            for (const tokenId of touched)
              await emit(tokenId);
          }
        }
      } catch (error) {
        if (active)
          logger.error("[subscribeOrderBooks] stream error", error);
      }
    })();

    return async () => {
      active = false;
      await handle.close();
    };
  }

  /**
   * Crypto up/down markets resolve against Chainlink's TWAP data stream (for example
   * `btc-usd-twap-60s`), not against its spot feed, so this subscribes to that stream directly
   * instead of re-averaging spot samples into an approximation of it.
   */
  async subscribeChainlinkTwap(
    windowSeconds: ChainlinkTwapWindow,
    symbols: string[],
    callback: (tick: CryptoPriceTick) => void | Promise<void>,
  ): Promise<() => Promise<void>> {
    const normalizedSymbols = [...new Set(symbols.map(symbol => symbol.trim().toLowerCase()).filter(Boolean))];
    if (normalizedSymbols.length === 0)
      throw new Error("At least one crypto price symbol is required.");

    const handle = await this.client.subscribe([{
      topic: "prices.crypto.chainlink.twap",
      windowSeconds,
      symbols: normalizedSymbols,
    }]);
    let active = true;
    void (async () => {
      try {
        for await (const event of handle) {
          if (!active)
            break;
          const payload = event.payload;
          const value = Number(payload.value);
          if (!Number.isFinite(value) || value <= 0)
            continue;
          await callback({
            symbol: payload.symbol.toLowerCase(),
            timestamp: Number(payload.timestamp),
            value,
          });
        }
      } catch (error) {
        if (active)
          logger.error(`[subscribeChainlinkTwap] stream error windowSeconds=${windowSeconds}`, error);
      }
    })();

    return async () => {
      active = false;
      await handle.close();
    };
  }

  async subscribeCryptoPrices(
    source: CryptoReferenceSource,
    symbols: string[],
    callback: (tick: CryptoPriceTick) => void | Promise<void>,
  ): Promise<() => Promise<void>> {
    const topic = source === "chainlink" ? "prices.crypto.chainlink" : "prices.crypto.binance";
    const normalizedSymbols = [...new Set(symbols.map(symbol => symbol.trim().toLowerCase()).filter(Boolean))];
    if (normalizedSymbols.length === 0)
      throw new Error("At least one crypto price symbol is required.");

    const handle = await this.client.subscribe([{ topic, symbols: normalizedSymbols }]);
    let active = true;
    void (async () => {
      try {
        for await (const event of handle) {
          if (!active)
            break;
          const payload = event.payload;
          const value = Number(payload.value);
          if (!Number.isFinite(value) || value <= 0)
            continue;
          await callback({
            symbol: payload.symbol.toLowerCase(),
            timestamp: Number(payload.timestamp),
            value,
          });
        }
      } catch (error) {
        if (active)
          logger.error(`[subscribeCryptoPrices] stream error source=${source}`, error);
      }
    })();

    return async () => {
      active = false;
      await handle.close();
    };
  }

  async executeOrder(options) {
    try {
      const price = normalizePriceToTick(options.price, options.tickSize, options.side);
      const response = await this.client.placeLimitOrder({
        tokenId: options.tokenId,
        price,
        side: options.side,
        size: options.size,
        postOnly: options.postOnly,
        expiration: options.expiration,
      });

      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      if (options.postOnly && message.includes("post-only order") && message.includes("crosses book"))
        logger.info(`[executeOrder] post-only price crossed the latest book; caller may retry`);
      else
        logger.error(`[executeOrder] error `, error);
      throw error;
    }
  }

  async cancelOrder(orderId: string) {
    try {
      return await this.client.cancelOrder({ orderId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.toLowerCase().includes("timed out"))
        logger.warn(`[cancelOrder] timeout orderId=${orderId}`);
      else
        logger.error(`[cancelOrder] error orderId=${orderId}`, error);
      throw error;
    }
  }

  async getOrder(orderId: string) {
    return await this.client.fetchOrder({ orderId });
  }

  /**
   * True when the exchange has restricted this account to closing existing positions.
   *
   * Polymarket flips this during maintenance and in other conditions where it will not accept
   * opening orders. A strategy that keeps quoting through it collects rejections, and worse, may be
   * left holding one leg of a pair it can no longer complete. Callers should pause rather than stop
   * - the restriction lifts on its own.
   */
  /**
   * Cancels every open order on the account, tracked or not.
   *
   * A strategy can only cancel the orders it still has ids for. Anything it lost track of stays
   * live and keeps escrowing collateral, so a clean shutdown sweeps the account rather than trusting
   * local bookkeeping - the same call `startService` makes on connect, for the same reason.
   */
  async cancelAllOrders(): Promise<any> {
    return await this.client.cancelAll();
  }

  /**
   * Total outcome shares still held across every position, from the chain.
   *
   * Cash alone understates the account after a run: unsettled markets and unredeemed winners are
   * real value the collateral balance does not show.
   */
  async getOutstandingShareCount(): Promise<number> {
    const balances = await this.getTokenBalancesFromAlchemy();
    let total = 0;
    for (const raw of balances.values())
      total += Number(formatUnits(raw, 6));
    return total;
  }

  async isClosedOnlyMode(): Promise<boolean> {
    return await this.client.fetchClosedOnlyMode();
  }

  /**
   * Every order the CLOB currently considers open for this account.
   *
   * `getOrder` answers `null` for an order the exchange has merely not finished propagating, which
   * is indistinguishable from one that is genuinely gone. This listing is the authority: an order
   * absent from `getOrder` but present here is alive and still escrowing collateral. A strategy
   * needs it to find orders it has lost track of, because an untracked live order holds real money
   * and nothing else will ever cancel it.
   */
  async listOpenOrders(maxPages: number = 10): Promise<any[]> {
    const orders: any[] = [];
    let page: any = await this.client.listOpenOrders().firstPage();
    for (let visited = 0; visited < maxPages && page; visited++) {
      orders.push(...(page.data ?? page.items ?? []));
      if (!page.nextCursor && !page.next_cursor)
        break;
      page = await this.client.listOpenOrders()
        .from(page.nextCursor ?? page.next_cursor)
        .firstPage();
    }
    return orders;
  }

  async executeMarketOrder(options) {
    try {
      const response = options.side === OrderSide.SELL
        ? await this.client.placeMarketOrder({
            tokenId: options.tokenId,
            shares: options.amount,
            ...(options.minPrice == null ? {} : { minPrice: options.minPrice }),
            side: OrderSide.SELL,
            orderType: options.orderType,
          })
        : await this.client.placeMarketOrder({
            tokenId: options.tokenId,
            amount: options.amount,
            ...(options.maxSpend == null ? {} : { maxSpend: options.maxSpend }),
            ...(options.maxPrice == null ? {} : { maxPrice: options.maxPrice }),
            side: OrderSide.BUY,
            orderType: options.orderType,
          });

      return response;
    } catch (error) {
      logger.error(`[executeMarketOrder] error `, error);
      return { ok: false, error }
    }
  }

  async getTokenBalancesFromAlchemy(): Promise<Map<string, BigNumber>> {
    const balances = new Map<string, BigNumber>();
    
    try {
      const alchemyApiKey = process.env.ALCHEMY_API_KEY;
      if (!alchemyApiKey) {
        throw new Error('ALCHEMY_API_KEY not set in .env');
      }

      const url = `https://polygon-mainnet.g.alchemy.com/nft/v3/${alchemyApiKey}/getNFTsForOwner`;
      const options = {
        method: 'GET',
        headers: {
          accept: 'application/json'
        }
      };

      const tokenIds = new Set<string>();
      let pageKey: string | undefined;
      do {
        const params = new URLSearchParams({
          owner: this.getWalletAddress(),
          withMetadata: 'false',
          pageSize: '100',
        });
        params.append('contractAddresses[]', MATIC_CONTRACTS.conditionalTokens);
        if (pageKey)
          params.set('pageKey', pageKey);

        const response = await fetch(`${url}?${params}`, options);
        if (!response.ok)
          throw new Error(`Alchemy NFT request failed: ${response.status} ${response.statusText}`);

        const data: any = await response.json();
        for (const nft of data.ownedNfts ?? [])
          tokenIds.add(normalizeTokenId(String(nft.tokenId)));
        pageKey = data.pageKey || undefined;
      } while (pageKey);

      if (tokenIds.size > 0) {
        const normalizedTokenIds = [...tokenIds];
        const batchSize = 100;
        for (let offset = 0; offset < normalizedTokenIds.length; offset += batchSize) {
          const batchTokenIds = normalizedTokenIds.slice(offset, offset + batchSize);
          const owners = batchTokenIds.map(() => this.getWalletAddress());
          const liveBalances: BigNumber[] = await this.ctfContract.balanceOfBatch(owners, batchTokenIds);

          for (let index = 0; index < batchTokenIds.length; index++) {
            if (liveBalances[index].gt(0))
              balances.set(batchTokenIds[index], liveBalances[index]);
          }
        }
      }

      logger.info(`   ✅ Found ${balances.size} tokens via Alchemy API`);
    } catch (error: any) {
      logger.error(`   ⚠️  Alchemy API failed: `, error);
      throw error;
    }

    return balances;
  }

  async getWalletTokenBalances(): Promise<Map<string, BigNumber>> {
    const balances = new Map<string, BigNumber>();
    
    try {
      // Get TransferSingle events where 'to' is our address
      const filterTo = this.ctfContract.filters.TransferSingle(null, null, this.getWalletAddress(), null, null);
      const eventsTo = await this.ctfContract.queryFilter(filterTo, 0, 'latest');

      // Get TransferSingle events where 'from' is our address
      const filterFrom = this.ctfContract.filters.TransferSingle(null, this.getWalletAddress(), null, null, null);
      const eventsFrom = await this.ctfContract.queryFilter(filterFrom, 0, 'latest');
      
      // Collect unique token IDs
      const tokenIds = new Set<string>();
      
      for (const event of eventsTo) {
        if (event.args && event.args.id) {
          tokenIds.add(event.args.id.toString());
        }
      }
      
      for (const event of eventsFrom) {
        if (event.args && event.args.id) {
          tokenIds.add(event.args.id.toString());
        }
      }
      
      // Get current balance for each token ID
      for (const tokenId of tokenIds) {
        try {
          const balance = await this.ctfContract.balanceOf(this.getWalletAddress(), tokenId);
          if (balance.gt(0)) {
            balances.set(tokenId, balance);
          }
        } catch (error) {
          logger.error(`  ⚠️  Could not fetch balance for token ${tokenId}`, error);
        }
      }
      
    } catch (error: any) {
      logger.error(`Error fetching token balances: `, error);
    }
    
    return balances;
  }

  async getAllPositionsInfo(): Promise<PositionSummary> {
    try {
      logger.info('📊 Fetching position information...\n');
      
      // Get all token balances from blockchain
      //const tokenBalances = await this.getWalletTokenBalances();
      const tokenBalances = await this.getTokenBalancesFromAlchemy();
      
      if (tokenBalances.size === 0) {
        logger.info('   No positions found.\n');
        return {
          totalPositions: 0,
          activePositions: 0,
          resolvedPositions: 0,
          claimablePositions: 0,
          totalValue: 0,
          positions: [],
        };
      }

      logger.info(`   Found ${tokenBalances.size} token(s) with balance\n`);

      const positionInfos: PositionInfo[] = [];
      let activeCount = 0;
      let resolvedCount = 0;
      let claimableCount = 0;
      let zeroPayoutCount = 0;
      let totalValue = 0;

      // Process each token balance
      let processedCount = 0;
      for (const [tokenId, balance] of tokenBalances) {
        processedCount++;
        logger.info(`   Processing token ${processedCount}/${tokenBalances.size}...`);
        
        try {
          let market: any = null;
          try {
            const url = `https://gamma-api.polymarket.com/markets?clob_token_ids=${tokenId}`;
            const response = await axios.get(url);
            market = response.data?.[0] ?? null;
          } catch (error) {
            logger.warn(`   Gamma lookup failed for token ${tokenId}; trying CLOB metadata`, error);
          }
          let conditionId: string;
          let outcomes: string[];
          let outcome: string;
          let outcomeIndex: number;
          let marketQuestion: string;
          let marketSlug: string = null;
          let isResolved = false;
          let currentPrice = 0;

          if (market) {
            outcomes = Array.isArray(market.outcomes) ? market.outcomes : JSON.parse(market.outcomes);
            const outcomePrices = Array.isArray(market.outcomePrices) ? market.outcomePrices : JSON.parse(market.outcomePrices);
            const clobTokenIds = Array.isArray(market.clobTokenIds) ? market.clobTokenIds : JSON.parse(market.clobTokenIds);
            const index = clobTokenIds.findIndex(id => normalizeTokenId(String(id)) === tokenId);

            if (index < 0 || outcomes[index] === undefined) {
              logger.warn(`   Skipping token ${tokenId}: incomplete Gamma market metadata`);
              continue;
            }

            conditionId = market.conditionId;
            outcome = outcomes[index];
            outcomeIndex = index;
            marketQuestion = market.question;
            marketSlug = market.slug;
            isResolved = market.closed || false;
            currentPrice = Number(outcomePrices[index]) || 0;
          } else {
            conditionId = await resolveConditionByToken(this.client, { tokenId });
            const marketInfo = await fetchMarketInfo(this.client, { conditionId });
            outcomes = marketInfo.tokens.map(item => item.outcome);
            outcomeIndex = marketInfo.tokens.findIndex(
              item => normalizeTokenId(item.tokenId) === tokenId,
            );
            const token = marketInfo.tokens[outcomeIndex];

            if (outcomeIndex < 0 || !token) {
              logger.warn(`   Skipping token ${tokenId}: CLOB returned incomplete market metadata`);
              continue;
            }

            outcome = token.outcome;
            marketQuestion = `Market ${conditionId}`;
          }
          
          const sizeFormatted = formatToken(balance.toString());
          const size = tokenToNumber(balance.toString());

          if (marketSlug) {
            const summary = await this.analyzeProfit(marketSlug, this.getWalletAddress());
            logger.info(`   slug=${marketSlug} price=${currentPrice} isResolved=${isResolved} profit=${summary.totalPnl}`);
          }
          
          // Check if can be redeemed
          let canClaim = false;
          let hasPayout = false;
          let payoutPerShare = 0;
          let winningOutcome: string | undefined;
          let collateralToken: string | undefined;
          if (conditionId) {
            try {
              const denominator = await this.ctfContract.payoutDenominator(conditionId);
              if (denominator.gt(0)) {
                const payoutNumerators: BigNumber[] = await Promise.all(
                  outcomes.map((_, index) => this.ctfContract.payoutNumerators(conditionId, index))
                );
                const resolution = classifyPositionResolution(
                  outcomes,
                  outcomeIndex,
                  denominator,
                  payoutNumerators,
                );
                isResolved = resolution.isResolved;
                winningOutcome = resolution.winningOutcome;
                hasPayout = resolution.hasPayout;
                payoutPerShare = (payoutNumerators[outcomeIndex]?.toNumber() ?? 0) / denominator.toNumber();
                collateralToken = await this.resolvePositionCollateral(
                  conditionId,
                  outcomeIndex,
                  tokenId,
                );
                canClaim = resolution.canClaim && collateralToken !== undefined;

                logger.info(
                  `   Resolved conditionId=${conditionId} heldOutcome=${outcome} ` +
                  `winningOutcome=${winningOutcome || 'Unknown'} hasPayout=${hasPayout} ` +
                  `collateral=${collateralToken || 'Unknown'}`
                );
              }
            } catch (error) {
              // Cannot determine, assume not claimable
              logger.error(`payoutDenominator error`, error);
            }
          }

          // Estimate value
          let value = '0';
          let valueFormatted = '$0.00';
          
          if (currentPrice > 0) {
            const estimatedValue = size * currentPrice;
            value = (estimatedValue * 1000000).toString();
            valueFormatted = formatUsdc(value);
            totalValue += estimatedValue;
          }

          positionInfos.push({
            market: conditionId || 'Unknown',
            marketQuestion,
            assetId: tokenId,
            side: 'BUY',
            size: balance.toString(),
            sizeFormatted,
            outcome,
            outcomeIndex,
            winningOutcome,
            hasPayout,
            payoutPerShare,
            shares: size,
            slug: marketSlug ?? undefined,
            collateralToken,
            value,
            valueFormatted,
            isResolved,
            canClaim,
          });

          if (isResolved) {
            resolvedCount++;
            if (canClaim) {
              claimableCount++;
            }
            if (!hasPayout) {
              zeroPayoutCount++;
            }
          } else {
            activeCount++;
          }

        } catch (error: any) {
          logger.error(`   Error processing token ${tokenId}: `, error);
        }
      }

      if (zeroPayoutCount > 0) {
        logger.info(
          `   Detected ${zeroPayoutCount} resolved zero-payout balance(s). ` +
          'They will be redeemed with their original collateral address to clear them.'
        );
      }

      return {
        totalPositions: tokenBalances.size,
        activePositions: activeCount,
        resolvedPositions: resolvedCount,
        claimablePositions: claimableCount,
        totalValue,
        positions: positionInfos,
      };

    } catch (error: any) {
      logger.error(`[getAllPositionsInfo] Error fetching positions: `, error);
      throw error;
    }
  }

  async getClaimablePositions(): Promise<PositionInfo[]> {
    const summary = await this.getAllPositionsInfo();
    return summary.positions.filter(p => p.canClaim);
  }

  private async resolvePositionCollateral(
    conditionId: string,
    outcomeIndex: number,
    tokenId: string,
  ): Promise<string | undefined> {
    const indexSet = 2 ** outcomeIndex;
    const collectionId = await this.ctfContract.getCollectionId(
      constants.HashZero,
      conditionId,
      indexSet,
    );
    const candidates = [...new Set([
      MATIC_CONTRACTS.collateral,
      LEGACY_USDC_E,
    ].map(address => address.toLowerCase()))];

    const derivedPositionIds = await Promise.all(
      candidates.map(collateral => this.ctfContract.getPositionId(collateral, collectionId))
    );
    const normalizedTokenId = normalizeTokenId(tokenId);
    const matchIndex = derivedPositionIds.findIndex(positionId => positionId.toString() === normalizedTokenId);

    return matchIndex >= 0 ? candidates[matchIndex] : undefined;
  }

  /**
   * Wallet balance of each dollar token this account can hold, kept separate.
   *
   * These are NOT interchangeable. Only `MATIC_CONTRACTS.collateral` - the SDK's declared
   * `collateralToken`, what the logs call pUSD - can back an order. `LEGACY_USDC_E` is the bridged
   * USDC.e that Polymarket used before the migration; holding it is holding a different ERC-20 that
   * the CLOB will not accept as collateral. Summing the two into one figure and calling the total
   * "pUSD" makes an account look funded when its tradeable balance is a fraction of the number
   * shown, so the breakdown is reported rather than a single total.
   */
  async getCollateralBalances(): Promise<{ collateral: number; legacyUsdcE: number; total: number }> {
    const abi = [
      "function balanceOf(address owner) view returns (uint256)",
      "function decimals() view returns (uint8)"
    ];
    const read = async (address: string): Promise<number> => {
      const token = new Contract(address, abi, this.provider);
      const [rawBalance, decimals] = await Promise.all([
        token.balanceOf(this.getWalletAddress()),
        token.decimals(),
      ]);
      return Number(formatUnits(rawBalance, decimals));
    };
    const [collateral, legacyUsdcE] = await Promise.all([
      read(MATIC_CONTRACTS.collateral),
      MATIC_CONTRACTS.collateral.toLowerCase() === LEGACY_USDC_E.toLowerCase()
        ? Promise.resolve(0)
        : read(LEGACY_USDC_E),
    ]);
    return { collateral, legacyUsdcE, total: collateral + legacyUsdcE };
  }

  /**
   * Spendable collateral only. Callers that report a balance to a human should prefer
   * `getCollateralBalances()` so the legacy USDC.e holding is visible instead of silently inflating
   * this number.
   */
  async getUsdcBalance() : Promise<string> {
    return (await this.getCollateralBalances()).collateral.toString();
  }

  /**
   * On-chain outcome-share balances for specific token ids.
   *
   * Reads the conditional-token contract directly rather than any local tally. A strategy that has
   * lost track of its own orders has also lost track of its own inventory, so a risk limit built on
   * internal counters fails in exactly the situation it exists for. This is the ground truth.
   */
  async getShareBalances(tokenIds: string[]): Promise<Map<string, number>> {
    const balances = new Map<string, number>();
    const ids = [...new Set(tokenIds.map(id => normalizeTokenId(String(id))))].filter(Boolean);
    if (ids.length === 0)
      return balances;

    const contract = this.ctfContract
      ?? new Contract(MATIC_CONTRACTS.conditionalTokens, ctfAbi, this.provider);
    const owners = ids.map(() => this.getWalletAddress());
    const raw: BigNumber[] = await contract.balanceOfBatch(owners, ids);
    for (let index = 0; index < ids.length; index++)
      balances.set(ids[index], Number(formatUnits(raw[index], 6)));
    return balances;
  }

  /** Human-readable balance line that never hides an untradeable USDC.e holding inside a total. */
  async formatBalances(): Promise<string> {
    const { collateral, legacyUsdcE } = await this.getCollateralBalances();
    const legacy = legacyUsdcE > 0
      ? ` (+ ${legacyUsdcE.toFixed(6)} legacy USDC.e, NOT usable as collateral)`
      : "";
    return `${collateral.toFixed(6)} pUSD${legacy}`;
  }

  async claimAllClaimablePositions(): Promise<ClaimResult[]> {
    if (this.claimOperation)
      return this.claimOperation;

    const operation = this.executeClaimAllClaimablePositions();
    this.claimOperation = operation;
    try {

      return await operation;
    } finally {
      if (this.claimOperation === operation)
        this.claimOperation = null;
    }
  }

  private async executeClaimAllClaimablePositions(): Promise<ClaimResult[]> {
    logger.info('\n🔍 Finding claimable positions...\n');
    
    const claimablePositions = await this.getClaimablePositions();
    
    if (!claimablePositions || claimablePositions.length === 0) {
      logger.info('✅ No claimable positions found.\n');
      logger.info(`***** Balance: ${await this.formatBalances()} *****\n`);
      return [];
    }

    logger.info(`\nFound ${claimablePositions.length} claimable position(s)!`);
    
    const results: ClaimResult[] = [];
    
    // Group by market (condition ID)
    const positionsByMarket = new Map<string, typeof claimablePositions>();
    
    for (const pos of claimablePositions) {
      const key = `${pos.market}:${pos.collateralToken}`;
      if (!positionsByMarket.has(key)) {
        positionsByMarket.set(key, []);
      }
      positionsByMarket.get(key)!.push(pos);
    }

    let successCount = 0;
    let failCount = 0;

    // Claim each market
    for (const positions of positionsByMarket.values()) {
      const conditionId = positions[0].market;
      const collateralToken = positions[0].collateralToken;
      const marketQuestion = positions[0].marketQuestion || conditionId;
      
      logger.info(`📋 Processing: ${marketQuestion}`);
      //console.log(`   Condition ID: ${conditionId}`);
      //console.log(`   Positions: ${positions.length}`);
      
      try {
        // Double-check if can redeem
        const isRedeemable = await this.canRedeem(conditionId);
        
        if (!isRedeemable) {
          logger.warn(`   ⚠️  Not redeemable (market not finalized)`);
          results.push({
            conditionId,
            marketQuestion,
            ...describeClaim(positions),
            success: false,
            error: 'Market not finalized',
          });
          failCount++;
          continue;
        }

        // Redeem both binary index sets. The CTF contract only acts on outcome
        // balances whose payout numerator is positive.
        //console.log(`   🔄 Claiming...`);
        
        const receipt = await this.redeemPosition({
          conditionId,
          indexSets: getRedemptionIndexSets(positions.map(position => position.outcomeIndex)),
          collateralToken,
          // Only when every held outcome here lost. If anything pays out, the SDK route must be
          // used so the proceeds arrive as pUSD rather than unusable legacy USDC.e.
          zeroPayoutOnly: positions.every(position => !position.hasPayout),
        });

        if (receipt) {
          logger.info(`   ✅ Claimed successfully!`);
          logger.info(`   📝 Tx: ${receipt.transactionHash}`);
          logger.info(`   ***** Balance: ${await this.formatBalances()} *****\n`);
          
          results.push({
            conditionId,
            marketQuestion,
            success: true,
            transactionHash: receipt.transactionHash,
            ...describeClaim(positions),
          });
          
          successCount++;
          
          // The amount paid is reported from the on-chain payout ratio; see describeClaim.
        } else {
          throw new Error('No receipt returned');
        }

      } catch (error: any) {
        // Not a failure: the chain has set the payout but Polymarket's market index has not caught
        // up, so the redemption cannot be routed yet. The position is safe and still redeemable;
        // the next claim cycle picks it up. Falling back to the direct ConditionalTokens call here
        // would "work" and pay the proceeds out as unusable legacy USDC.e, which is the whole
        // problem this routing exists to avoid.
        if (isMarketNotIndexedError(error)) {
          logger.info(
            `   ⏳ Settled market not indexed yet for condition ${conditionId}; ` +
            `deferring to the next claim cycle. Nothing is lost - the payout is already on-chain.`,
          );
          results.push({
            conditionId,
            marketQuestion,
            ...describeClaim(positions),
            success: false,
            error: 'Market not indexed yet; will retry',
          });
          continue;
        }
        logger.error(`   ❌ Failed: `, error);
        results.push({
          conditionId,
          marketQuestion,
          ...describeClaim(positions),
          success: false,
          error: error.message,
        });
        failCount++;
      }
    }

    return results;
  }

  async canRedeem(conditionId: string): Promise<boolean> {
    try {
      // Check if payout is set (market is resolved)
      const denominator = await this.ctfContract.payoutDenominator(conditionId);
      return denominator.gt(0);
    } catch (error) {
      logger.error(`Error checking redeem status:`, error);
      return false;
    }
  }

  async getGasOptions(): Promise<{
    maxPriorityFeePerGas?: BigNumber;
    maxFeePerGas?: BigNumber;
    gasPrice?: BigNumber;
  }> {
    try {
      const feeData = await this.provider.getFeeData();
      
      // Use EIP-1559 if supported (Polygon supports it)
      if (feeData.maxFeePerGas && feeData.maxPriorityFeePerGas) {
        const minPriority = getMinPriorityFeeWei();
        const priorityFee = feeData.maxPriorityFeePerGas.lt(minPriority)
          ? minPriority
          : feeData.maxPriorityFeePerGas;
        
        const baseFee = feeData.lastBaseFeePerGas || BigNumber.from('30000000000');
        const maxFeePerGas = baseFee.mul(2).add(priorityFee);
        
        return {
          maxPriorityFeePerGas: priorityFee,
          maxFeePerGas: maxFeePerGas,
        };
      }
    } catch (error) {
      // Fall through to legacy
    }
    
    // Legacy: use gasPrice (minimum 35 Gwei on Polygon)
    const gasPrice = await this.provider.getGasPrice();
    const minGasPriceWei = getMinGasPriceWei();
    const minGasPrice = gasPrice.lt(minGasPriceWei) ? minGasPriceWei : gasPrice;
    
    return { gasPrice: minGasPrice };
  }

  /**
   * Redeems a resolved position and receives the proceeds as spendable pUSD.
   *
   * Which token a redemption pays out is decided by *how* it is redeemed, and the two routes do not
   * pay the same thing:
   *
   *  - Polymarket's own settlement path, which the SDK's `redeemPositions` uses, credits the
   *    account in `collateralToken` - pUSD. On-chain these arrive as mints from the zero address.
   *  - Calling `redeemPositions` straight on the ConditionalTokens contract pays out whatever
   *    collateral the CTF position was minted against, and Polymarket's markets are still minted
   *    against legacy USDC.e. Those arrive as transfers from the CTF contract itself.
   *
   * This code used to take the second route, which quietly converted winnings into USDC.e - a token
   * the CLOB will not accept as collateral. An account could win and still be unable to trade,
   * because its balance had moved into the wrong asset. Wins are now redeemed through the SDK.
   *
   * The direct CTF call is kept only for zero-payout losers, which pay out nothing in any token and
   * are redeemed purely to clear the dust balance; the SDK route can reject those outright.
   */
  async redeemPosition(params: RedeemParams): Promise<any> {
    try {
      logger.info(`🔄 Redeeming position for condition: ${params.conditionId}...`);

      const balance = await this.wallet.getBalance();
      logger.info(`Wallet MATIC balance: ${utils.formatEther(balance)} MATIC`);
      if (balance.eq(0))
        throw new Error('No MATIC for gas fees. Please add MATIC to your wallet.');

      if (!params.zeroPayoutOnly) {
        const handle = await this.client.redeemPositions({ conditionId: params.conditionId });
        const outcome: any = await handle.wait();
        logger.info(`✅ Position redeemed successfully! proceeds credited as pUSD`);
        return { transactionHash: outcome?.transactionHash ?? outcome?.hash };
      }

      // Losing outcomes only: nothing is paid out, so the collateral address is immaterial and the
      // legacy path is the one that accepts them.
      const gasOptions = await this.getGasOptions();
      const tx = await this.ctfContract.redeemPositions(
        params.collateralToken,
        constants.HashZero,  // parentCollectionId (0x0 for simple positions)
        params.conditionId,
        params.indexSets,
        gasOptions
      );
      const receipt = await tx.wait();
      logger.info(`✅ Zero-payout balance cleared.`);
      return receipt;
    } catch (error: any) {
      // A market the index has not published yet is a wait, not a fault; the caller defers it to
      // the next claim cycle. Logging it as an error buries the ones that matter.
      if (!isMarketNotIndexedError(error))
        logger.error(`❌ Error redeeming position: `, error);
      throw error;
    }
  }

  async cancelAllPendingTransactions(gasGwei: number = 500): Promise<string[]> {
    const confirmedNonce = await this.provider.getTransactionCount(this.wallet.address, 'latest');
    const pendingNonce = await this.provider.getTransactionCount(this.wallet.address, 'pending');

    const pendingCount = pendingNonce - confirmedNonce;

    if (pendingCount <= 0) {
      console.log('\n✅ No pending transactions. Nothing to cancel.\n');
      return [];
    }

    console.log('\n❌ Cancel ALL Pending Transactions');
    console.log('==================================');
    console.log(`Wallet:     ${this.wallet.address}`);
    console.log(`Confirmed:  nonce ${confirmedNonce} (last mined)`);
    console.log(`Pending:    nonce ${pendingNonce} (next to use)`);
    console.log(`Pending txs: ${pendingCount} (nonces ${confirmedNonce} to ${pendingNonce - 1})`);
    console.log(`Gas:        ${gasGwei} Gwei per cancel tx`);
    console.log('==================================\n');

    const gasPrice = BigNumber.from(gasGwei).mul(BigNumber.from(10).pow(9));
    const hashes: string[] = [];

    for (let nonce = confirmedNonce; nonce < pendingNonce; nonce++) {
      const cancelTx = {
        to: this.wallet.address,
        value: BigNumber.from(0),
        data: '0x',
        gasLimit: 21000,
        nonce,
        gasPrice,
      };

      try {
        const sent = await this.wallet.sendTransaction(cancelTx);
        hashes.push(sent.hash);
        console.log(`  Nonce ${nonce}: ${sent.hash}`);
        console.log(`         https://polygonscan.com/tx/${sent.hash}`);
      } catch (error: any) {
        console.error(`  Nonce ${nonce}: failed - ${error.message}`);
      }
    }

    console.log(`\n✅ Sent ${hashes.length} cancel transaction(s).`);
    console.log('   Once they are mined, all those nonces are cleared and your originals will NOT execute.\n');
    return hashes;
  }

}
