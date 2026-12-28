import { logger } from "../monitor/logger";
import { PolyMarketClient } from "../services/polymarket";
import type { CopyTrade, CopyTradeOptions } from "../strategies/copy-trade";
import { createTradeStrategy, strategyOptionsRequireRestart } from "../strategies/registry";
import type { StrategyType, TradeStrategy } from "../strategies/types";
import { getIV, getKey, merkleRoot } from "../utils/hash";

const KEY_LENGTH = 16;
const _sessions: Map<string, PolyMarketClient> = new Map<string, PolyMarketClient>();
const _trades: Map<string, TradeStrategy> = new Map<string, TradeStrategy>();
const _tradeOperations: Map<string, Promise<void>> = new Map<string, Promise<void>>();

export const createSession = async (options: any): Promise<any> => {
  const sessionKey = generateSessionKey(options);
  var client: PolyMarketClient = getSessionByKey(sessionKey);

  if (client != null)
    return { sessionKey, address: client.getWalletAddress(), balance: await client.getUsdcBalance() };

  client = new PolyMarketClient(options);
  const { address, balance } = await client.startService();

  _sessions.set(sessionKey, client);

  return { sessionKey, address, balance };
}

export const removeSession = async (sessionKey: string): Promise<boolean> => {
  var client = getSessionByKey(sessionKey);
  if (client == null)
    return false;

  await stopTradeForSession(sessionKey);
  await client.stopService();

  var address = client.getWalletAddress();
  _sessions.delete(sessionKey);
  logger.info(`session removed. address: ${address}`);

  return true;
}

const generateSessionKey = (options: any): string => {
  const iv = getIV();
  const key = getKey();

  return merkleRoot([iv, key, options.privateKey]).slice(0, KEY_LENGTH);
}

export const getSessionByKey = (sessionKey: string): PolyMarketClient => {
  if (_sessions.has(sessionKey)) {
    return _sessions.get(sessionKey);
  }

  return null;
}

const runTradeOperation = async <T>(sessionKey: string, operation: () => Promise<T>): Promise<T> => {
  const previous = _tradeOperations.get(sessionKey) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  _tradeOperations.set(sessionKey, tail);

  try {
    return await result;
  } finally {
    if (_tradeOperations.get(sessionKey) === tail)
      _tradeOperations.delete(sessionKey);
  }
};

export const startTradeForSession = async (
  sessionKey: string,
  strategyType: StrategyType,
  options: any,
): Promise<{ replaced: boolean; strategyType: StrategyType }> => runTradeOperation(sessionKey, async () => {
  const client = getSessionByKey(sessionKey);
  if (client == null)
    throw new Error("invalid session key.");

  const previousTrade = _trades.get(sessionKey);
  const replaced = previousTrade != null;
  if (previousTrade) {
    await previousTrade.stop(`replaced by ${strategyType}`);
    _trades.delete(sessionKey);
  }

  const trade = createTradeStrategy(strategyType, client, options);
  try {
    await trade.start();
    _trades.set(sessionKey, trade);
    logger.info(
      `trade strategy started. strategy=${strategyType} address=${client.getWalletAddress()} replaced=${replaced}`,
    );
    return { replaced, strategyType };
  } catch (error) {
    await trade.stop("strategy start failed");
    throw error;
  }
});

export const stopTradeForSession = async (sessionKey: string): Promise<boolean> =>
  runTradeOperation(sessionKey, async () => {
    const trade = _trades.get(sessionKey);
    if (!trade)
      return false;

    await trade.stop();
    _trades.delete(sessionKey);
    const client = getSessionByKey(sessionKey);
    logger.info(
      `trade strategy stopped. strategy=${trade.getStrategyType()} ` +
      `address=${client?.getWalletAddress() ?? "unknown"}`,
    );
    return true;
  });

export const updateTradeOptionsForSession = async (
  sessionKey: string,
  strategyType: StrategyType,
  options: any,
): Promise<{ restarted: boolean; strategyType: StrategyType; tradeOptions: any }> => runTradeOperation(sessionKey, async () => {
  const trade = _trades.get(sessionKey);
  if (!trade || !trade.isRunning())
    throw new Error("trade strategy is not running.");
  if (trade.getStrategyType() !== strategyType) {
    throw new Error(
      `Running strategy is ${trade.getStrategyType()}, not ${strategyType}. ` +
      `Start the new strategy to replace it.`,
    );
  }

  const client = getSessionByKey(sessionKey);
  const restarted = strategyOptionsRequireRestart(strategyType, trade.getOptions(), options);

  if (restarted) {
    await trade.stop("options require restart");
    _trades.delete(sessionKey);

    const nextTrade = createTradeStrategy(strategyType, client, options);
    try {
      await nextTrade.start();
      _trades.set(sessionKey, nextTrade);
    } catch (error) {
      await nextTrade.stop("strategy restart failed");
      throw error;
    }
  } else {
    trade.updateOptions(options);
  }

  logger.info(
    `trade strategy options updated. strategy=${strategyType} ` +
    `address=${client.getWalletAddress()} restarted=${restarted}`,
    options,
  );
  return { restarted, strategyType, tradeOptions: options };
});

export const getTradeForSession = (sessionKey: string): TradeStrategy =>
  _trades.get(sessionKey) ?? null;

// Compatibility exports for existing callers while the public API migrates to
// strategyType-aware lifecycle functions.
export const startCopyTradeForSession = async (
  sessionKey: string,
  options: CopyTradeOptions,
): Promise<{ replaced: boolean }> => startTradeForSession(sessionKey, "copy-trade", options);

export const stopCopyTradeForSession = stopTradeForSession;

export const updateCopyTradeOptionsForSession = async (
  sessionKey: string,
  options: CopyTradeOptions,
): Promise<{ restarted: boolean; tradeOptions: CopyTradeOptions }> =>
  updateTradeOptionsForSession(sessionKey, "copy-trade", options);

export const getCopyTradeForSession = (sessionKey: string): CopyTrade =>
  getTradeForSession(sessionKey) as CopyTrade;
