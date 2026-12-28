import { getDefaultCopyTradeOptions, parseCopyTradeOptions, copyTradeOptionsRequireRestart } from "../routes/trade-options";
import type { PolyMarketClient } from "../services/polymarket";
import { CopyTrade } from "./copy-trade";
import {
  getDefaultMomentumTradeOptions,
  MomentumTrade,
  momentumTradeOptionsRequireRestart,
  parseMomentumTradeOptions,
} from "./momentum-trade";
import {
  getDefaultPairedArbitrageOptions,
  PairedArbitrageTrade,
  pairedArbitrageOptionsRequireRestart,
  parsePairedArbitrageOptions,
} from "./paired-arbitrage";
import {
  getDefaultOracleMarketMakerOptions,
  OracleMarketMakerTrade,
  oracleMarketMakerOptionsRequireRestart,
  parseOracleMarketMakerOptions,
} from "./oracle-market-maker";
import {
  completeSetMakerOptionsRequireRestart,
  CompleteSetMakerTrade,
  getDefaultCompleteSetMakerOptions,
  parseCompleteSetMakerOptions,
} from "./complete-set-maker";
import {
  getDefaultSettlementSweepOptions,
  parseSettlementSweepOptions,
  SettlementSweepTrade,
  settlementSweepOptionsRequireRestart,
} from "./settlement-sweep";
import {
  getDefaultResolutionLockOptions,
  parseResolutionLockOptions,
  ResolutionLockTrade,
  resolutionLockOptionsRequireRestart,
} from "./resolution-lock";
import { STRATEGY_TYPES } from "./types";
import type { StrategyDefinition, StrategyType, TradeStrategy } from "./types";

const definitions: Record<StrategyType, StrategyDefinition<any>> = {
  "copy-trade": {
    type: "copy-trade",
    parseOptions: parseCopyTradeOptions,
    getDefaultOptions: getDefaultCopyTradeOptions,
    requiresRestart: copyTradeOptionsRequireRestart,
    create: (client, options) => new CopyTrade(client, options),
  },
  "paired-arbitrage": {
    type: "paired-arbitrage",
    parseOptions: parsePairedArbitrageOptions,
    getDefaultOptions: getDefaultPairedArbitrageOptions,
    requiresRestart: pairedArbitrageOptionsRequireRestart,
    create: (client, options) => new PairedArbitrageTrade(client, options),
  },
  momentum: {
    type: "momentum",
    parseOptions: parseMomentumTradeOptions,
    getDefaultOptions: getDefaultMomentumTradeOptions,
    requiresRestart: momentumTradeOptionsRequireRestart,
    create: (client, options) => new MomentumTrade(client, options),
  },
  "oracle-market-maker": {
    type: "oracle-market-maker",
    parseOptions: parseOracleMarketMakerOptions,
    getDefaultOptions: getDefaultOracleMarketMakerOptions,
    requiresRestart: oracleMarketMakerOptionsRequireRestart,
    create: (client, options) => new OracleMarketMakerTrade(client, options),
  },
  "complete-set-maker": {
    type: "complete-set-maker",
    parseOptions: parseCompleteSetMakerOptions,
    getDefaultOptions: getDefaultCompleteSetMakerOptions,
    requiresRestart: completeSetMakerOptionsRequireRestart,
    create: (client, options) => new CompleteSetMakerTrade(client, options),
  },
  "settlement-sweep": {
    type: "settlement-sweep",
    parseOptions: parseSettlementSweepOptions,
    getDefaultOptions: getDefaultSettlementSweepOptions,
    requiresRestart: settlementSweepOptionsRequireRestart,
    create: (client, options) => new SettlementSweepTrade(client, options),
  },
  "resolution-lock": {
    type: "resolution-lock",
    parseOptions: parseResolutionLockOptions,
    getDefaultOptions: getDefaultResolutionLockOptions,
    requiresRestart: resolutionLockOptionsRequireRestart,
    create: (client, options) => new ResolutionLockTrade(client, options),
  },
};

const aliases: Record<string, StrategyType> = {
  copy: "copy-trade",
  copytrade: "copy-trade",
  "copy-trade": "copy-trade",
  arbitrage: "paired-arbitrage",
  paired: "paired-arbitrage",
  "paired-trade": "paired-arbitrage",
  "paired-arbitrage": "paired-arbitrage",
  momentum: "momentum",
  "momentum-trade": "momentum",
  "market-maker": "oracle-market-maker",
  marketmaker: "oracle-market-maker",
  "oracle-mm": "oracle-market-maker",
  "oracle-market-maker": "oracle-market-maker",
  "complete-set": "complete-set-maker",
  completeset: "complete-set-maker",
  "set-maker": "complete-set-maker",
  "complete-set-maker": "complete-set-maker",
  sweep: "settlement-sweep",
  settlement: "settlement-sweep",
  "settlement-sweep": "settlement-sweep",
  lock: "resolution-lock",
  resolution: "resolution-lock",
  "resolution-lock": "resolution-lock",
};

export const normalizeStrategyType = (value: unknown, fallback: StrategyType = "copy-trade"): StrategyType => {
  if (value == null || String(value).trim() === "")
    return fallback;
  const normalized = String(value).trim().toLowerCase();
  const strategyType = aliases[normalized];
  if (!strategyType)
    throw new Error(`Unsupported strategyType '${value}'. Available strategies: ${STRATEGY_TYPES.join(", ")}.`);
  return strategyType;
};

export const getStrategyDefinition = (strategyType: StrategyType): StrategyDefinition<any> =>
  definitions[strategyType];

export const parseStrategyOptions = (strategyType: StrategyType, value: unknown): any =>
  getStrategyDefinition(strategyType).parseOptions(value);

export const getDefaultStrategyOptions = (strategyType: StrategyType): any =>
  getStrategyDefinition(strategyType).getDefaultOptions();

export const strategyOptionsRequireRestart = (
  strategyType: StrategyType,
  current: any,
  next: any,
): boolean => getStrategyDefinition(strategyType).requiresRestart(current, next);

export const createTradeStrategy = (
  strategyType: StrategyType,
  client: PolyMarketClient,
  options: any,
): TradeStrategy => getStrategyDefinition(strategyType).create(client, options);

export const listTradeStrategies = (): Array<{ strategyType: StrategyType; defaultOptions: string }> =>
  STRATEGY_TYPES.map(strategyType => ({
    strategyType,
    defaultOptions: JSON.stringify(getDefaultStrategyOptions(strategyType)),
  }));
