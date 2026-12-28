import { logger } from "../monitor/logger";
import { sendTelegramMessage } from "../monitor/notify";
import { ClaimReporter } from "../monitor/claim-report";
import { PolyMarketClient } from "../services/polymarket";
import { delay } from "../utils/utilsHelper";
import type { StrategyType, TradeStrategy } from "./types";

export type BaseStrategyOptions = {
  slugPrefixes: string[];
  claimSeconds: number;
  dryRun: boolean;
};

export abstract class BaseTradeStrategy<TOptions extends BaseStrategyOptions>
implements TradeStrategy<TOptions> {
  protected running = false;
  protected startBalance = 0;
  protected lastBalance = 0;
  protected runVersion = 0;
  private readonly claimReporter = new ClaimReporter();

  constructor(
    protected readonly client: PolyMarketClient,
    protected options: TOptions,
  ) {}

  abstract getStrategyType(): StrategyType;

  isRunning(): boolean {
    return this.running;
  }

  getStartBalance(): number {
    return this.startBalance;
  }

  getProfit(): number {
    return this.lastBalance - this.startBalance;
  }

  getOptions(): TOptions {
    return {
      ...this.options,
      slugPrefixes: [...this.options.slugPrefixes],
    };
  }

  getStatus(): Record<string, unknown> {
    return {};
  }

  updateOptions(options: TOptions): void {
    this.options = {
      ...options,
      slugPrefixes: [...options.slugPrefixes],
    };
  }

  async start(): Promise<void> {
    if (this.running)
      return;

    const version = ++this.runVersion;
    this.running = true;
    try {
      this.startBalance = parseFloat(await this.client.getUsdcBalance());
      this.lastBalance = this.startBalance;
      await this.client.subScribeMarkets(this.options.slugPrefixes);
      if (!this.running || version !== this.runVersion)
        return;

      await this.onStart(version);
      void this.runClaimLoop(version);
      logger.info(
        `[${this.getStrategyType()}] started address=${this.client.getWalletAddress()} ` +
        `dryRun=${this.options.dryRun} prefixes=${this.options.slugPrefixes.join(",")}`,
      );
      sendTelegramMessage(
        `[MPS START] strategy=${this.getStrategyType()}%0A` +
        `address=${this.client.getWalletAddress()}%0A` +
        `dryRun=${this.options.dryRun}%0A` +
        `Balance: ${this.startBalance.toFixed(2)} pUSD`,
      );
    } catch (error) {
      this.running = false;
      this.runVersion++;
      await this.safeOnStop("strategy start failed");
      this.client.unsubScribeAllMarkets();
      throw error;
    }
  }

  async stop(reason: string = ""): Promise<void> {
    if (!this.running && this.runVersion === 0)
      return;

    this.running = false;
    this.runVersion++;
    let cleanupError: unknown = null;
    try {
      await this.onStop(reason || "strategy stopped");
    } catch (error) {
      cleanupError = error;
      logger.error(`[${this.getStrategyType()}] cleanup error`, error);
    }
    this.client.unsubScribeAllMarkets();

    // `onStop` cancels the orders the strategy knows about, but an order it lost track of - a
    // submission whose response never arrived, a cancel that did not land - is still live and still
    // escrowing collateral. Sweep the account before reading the balance so the reported figure is
    // the real one rather than one with money still tied up behind forgotten orders.
    let cancelled: number | null = null;
    try {
      const response: any = await this.client.cancelAllOrders();
      cancelled = Array.isArray(response?.canceled) ? response.canceled.length : null;
    } catch (error) {
      logger.warn(`[${this.getStrategyType()}] final cancel-all failed; balance may understate`, error);
    }

    try {
      this.lastBalance = parseFloat(await this.client.getUsdcBalance());
    } catch (error) {
      logger.warn(`[${this.getStrategyType()}] failed to refresh stop balance`, error);
    }

    // Positions outlive the run: a market that has not settled, or a winner not yet redeemed, is
    // real value the cash balance does not show. Reporting cash alone makes a stop look worse than
    // it is, so say how much is still outstanding.
    let openShares = 0;
    try {
      openShares = await this.client.getOutstandingShareCount();
    } catch (error) {
      logger.warn(`[${this.getStrategyType()}] failed to read outstanding positions`, error);
    }

    const stopStatus = cleanupError ? "STOP FAILED" : "STOP";
    logger.info(
      `[${this.getStrategyType()}] ${stopStatus.toLowerCase()} address=${this.client.getWalletAddress()}` +
      `${cancelled == null ? "" : ` cancelled=${cancelled}`}` +
      ` balance=${this.lastBalance.toFixed(2)} openShares=${openShares.toFixed(2)}` +
      `${reason ? ` reason=${reason}` : ""}`,
    );
    sendTelegramMessage(
      `[MPS ${stopStatus}] strategy=${this.getStrategyType()}%0A` +
      `address=${this.client.getWalletAddress()}%0A` +
      `${cancelled == null ? "" : `cancelled ${cancelled} open order(s)%0A`}` +
      `Balance: ${this.lastBalance.toFixed(2)} pUSD%0A` +
      `profit=${(this.lastBalance - this.startBalance).toFixed(2)} since start` +
      `${openShares > 0 ? `%0A${openShares.toFixed(2)} shares still held, awaiting settlement` : ""}` +
      `${reason ? `%0Areason=${reason}` : ""}`,
    );

    if (cleanupError)
      throw cleanupError;
  }

  protected abstract onStart(version: number): Promise<void>;

  protected abstract onStop(reason: string): Promise<void>;

  private async safeOnStop(reason: string): Promise<void> {
    try {
      await this.onStop(reason);
    } catch (error) {
      logger.error(`[${this.getStrategyType()}] cleanup error`, error);
    }
  }

  private async runClaimLoop(version: number): Promise<void> {
    while (this.running && version === this.runVersion) {
      await delay(Math.max(120, this.options.claimSeconds) * 1000);
      if (!this.running || version !== this.runVersion)
        break;

      try {
        const { balance } = await this.claimReporter.claimAndReport(
          this.client,
          this.getStrategyType(),
          this.startBalance,
        );
        this.lastBalance = balance;
      } catch (error) {
        logger.error(`[${this.getStrategyType()}] claim loop error`, error);
      }
    }
  }
}
