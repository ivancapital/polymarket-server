import type { PolyMarketClient } from "../services/polymarket";

export const STRATEGY_TYPES = [
  "copy-trade",
  "paired-arbitrage",
  "momentum",
  "oracle-market-maker",
  "complete-set-maker",
  "settlement-sweep",
  "resolution-lock",
] as const;

export type StrategyType = typeof STRATEGY_TYPES[number];
export type StrategyOptions = Record<string, unknown>;

export interface TradeStrategy<TOptions = any> {
  getStrategyType(): StrategyType;
  isRunning(): boolean;
  getStartBalance(): number;
  getProfit(): number;
  getOptions(): TOptions;
  getStatus?(): Record<string, unknown>;
  updateOptions(options: TOptions): void;
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
}

export interface StrategyDefinition<TOptions = any> {
  type: StrategyType;
  parseOptions(value: unknown): TOptions;
  getDefaultOptions(): TOptions;
  requiresRestart(current: TOptions, next: TOptions): boolean;
  create(client: PolyMarketClient, options: TOptions): TradeStrategy<TOptions>;
}
