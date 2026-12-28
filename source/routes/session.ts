import { Request, Response } from "express";
import { createRequire } from "module";

import { logger } from '../monitor/logger';
import { ClaimReporter } from '../monitor/claim-report';
import { decryptPayload } from ".";
import {
  createSession,
  getTradeForSession,
  getSessionByKey,
  removeSession,
  startTradeForSession,
  stopTradeForSession,
  updateTradeOptionsForSession,
} from "../global/session";
import {
  getDefaultStrategyOptions,
  normalizeStrategyType,
  parseStrategyOptions,
} from "../strategies/registry";
import type { StrategyType } from "../strategies/types";
import { getIV, getKey, wrapKey } from "../utils/hash";

const require = createRequire(import.meta.url);
/** Shared by every manual claim so a persistent redemption failure is alerted at the normal rate. */
const manualClaimReporter = new ClaimReporter();

/** RPC errors quote the endpoint URL, which embeds the Alchemy key, so redact it before use. */
const getErrorMessage = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const alchemyApiKey = process.env.ALCHEMY_API_KEY?.trim();
  return alchemyApiKey ? message.split(alchemyApiKey).join("***") : message;
};

const getOptionsPayload = (value: unknown): unknown => {
  if (value == null)
    throw new Error("tradeOptions parameter is required.");
  return typeof value === "string" ? JSON.parse(value) : value;
};

const getRequestedStrategyType = (
  data: any,
  fallback: StrategyType = "copy-trade",
): StrategyType => normalizeStrategyType(data.strategyType ?? data.tradeType, fallback);

export const login = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.password) {
      return res.status(500).json({ error: "password parameter is required." });
    }
    
    var password = Buffer.from(req.body.password, 'base64').toString('binary');
    var hash = getHash(getIV());

    if (password != hash) {
      return res.status(500).json({ error: "invalid login password." });
    }

    return res.status(200).send(wrapKey(getKey(), getIV()));
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`login error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

const getHash = (password: string) => {
  const unixTimestamp = Math.floor(Date.now() / 1000);
  const rounded = unixTimestamp - (unixTimestamp % 300); // rounded by 5 mintues
  const CryptoJS = require('crypto-js');

  const hash = CryptoJS.PBKDF2(password, CryptoJS.enc.Utf8.parse(`${rounded}`), {
    keySize: 256 / 32, // 256-bit key / 32 bytes
    iterations: 100000,
    hasher: CryptoJS.algo.SHA256
  });

  return hash.toString(CryptoJS.enc.Hex).toUpperCase();
}

export const startSession = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data) {
      return res.status(500).json({ error: "data parameter is required." });
    }

    const data = decryptPayload(req.body.data.toString());

    if (!data) {
      return res.status(500).json({ error: "invalid data parameter." });
    }

    if (!data.privateKey) {
      return res.status(500).json({ error: "private key parameter is required." });
    }

    const options = { privateKey: data.privateKey };    
    const { sessionKey, address, balance } = await createSession(options);
    const trade = getTradeForSession(sessionKey);
    const strategyType = trade?.getStrategyType() ?? "";
    const tradeOptions = trade?.getOptions() ?? "";

    return res.status(200).send({
      sessionKey,
      address,
      status: {
        running: trade?.isRunning() ?? false,
        strategyType,
        balance,
        profit: trade?.getProfit() ?? 0,
        tradeOptions: JSON.stringify(tradeOptions),
        diagnostics: trade?.getStatus?.() ?? {},
      }
    });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`startSession error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

export const stopSession = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data) {
      return res.status(500).json({ error: "data parameter is required." });
    }

    const data = decryptPayload(req.body.data.toString());

    if (!data) {
      return res.status(500).json({ error: "invalid data parameter." });
    }
        
    if (!data.sessionKey) {
      return res.status(500).json({ error: "session key parameter is required." });
    }

    const success = await removeSession(data.sessionKey);

    return res.status(200).send({ success });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`stopSession error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

export const claimSessionPositions = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data)
      return res.status(500).json({ error: "data parameter is required." });

    const data = decryptPayload(req.body.data.toString());
    if (!data)
      return res.status(500).json({ error: "invalid data parameter." });
    if (!data.sessionKey)
      return res.status(500).json({ error: "session key parameter is required." });

    const session = getSessionByKey(data.sessionKey);
    if (!session)
      return res.status(500).json({ error: "invalid session key." });

    // Reported like the strategies' own claim cycles, so a manual claim reaches Telegram too.
    const { results } = await manualClaimReporter.claimAndReport(
      session,
      "manual",
      getTradeForSession(data.sessionKey)?.getStartBalance(),
    );
    return res.status(200).send({
      success: true,
      results,
    });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`claimSessionPositions error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

export const startTrade = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data)
      return res.status(500).json({ error: "data parameter is required." });

    const data = decryptPayload(req.body.data.toString());
    if (!data)
      return res.status(500).json({ error: "invalid data parameter." });
    if (!data.sessionKey)
      return res.status(500).json({ error: "session key parameter is required." });
    if (!data.strategyType)
      return res.status(500).json({ error: "strategy type parameter is required." });
    if (!getSessionByKey(data.sessionKey))
      return res.status(500).json({ error: "invalid session key." });

    const strategyType = normalizeStrategyType(data.strategyType);
    const options = parseStrategyOptions(strategyType, getOptionsPayload(data.tradeOptions));
    const { replaced } = await startTradeForSession(data.sessionKey, strategyType, options);
    return res.status(200).send({
      success: true,
      running: true,
      replaced,
      strategyType,
      tradeOptions: options,
    });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`startTrade error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

export const stopTrade = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data)
      return res.status(500).json({ error: "data parameter is required." });

    const data = decryptPayload(req.body.data.toString());
    if (!data)
      return res.status(500).json({ error: "invalid data parameter." });
    if (!data.sessionKey)
      return res.status(500).json({ error: "session key parameter is required." });
    if (!getSessionByKey(data.sessionKey))
      return res.status(500).json({ error: "invalid session key." });

    const trade = getTradeForSession(data.sessionKey);
    const strategyType = trade?.getStrategyType() ?? null;
    const stopped = await stopTradeForSession(data.sessionKey);
    return res.status(200).send({ success: true, running: false, stopped, strategyType });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`stopTrade error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

export const updateTradeOptions = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data)
      return res.status(500).json({ error: "data parameter is required." });

    const data = decryptPayload(req.body.data.toString());
    if (!data)
      return res.status(500).json({ error: "invalid data parameter." });
    if (!data.sessionKey)
      return res.status(500).json({ error: "session key parameter is required." });
    if (!getSessionByKey(data.sessionKey))
      return res.status(500).json({ error: "invalid session key." });
    if (data.tradeOptions == null)
      return res.status(500).json({ error: "tradeOptions parameter is required." });

    const trade = getTradeForSession(data.sessionKey);
    if (!trade)
      return res.status(500).json({ error: "trade strategy is not running." });
    const strategyType = getRequestedStrategyType(data, trade.getStrategyType());
    const options = parseStrategyOptions(strategyType, getOptionsPayload(data.tradeOptions));
    const { restarted, tradeOptions } = await updateTradeOptionsForSession(
      data.sessionKey,
      strategyType,
      options,
    );

    return res.status(200).send({
      success: true,
      running: true,
      restarted,
      strategyType,
      tradeOptions,
    });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`updateTradeOptions error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

export const getTradeStatus = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.data)
      return res.status(500).json({ error: "data parameter is required." });

    const data = decryptPayload(req.body.data.toString());
    if (!data)
      return res.status(500).json({ error: "invalid data parameter." });
    if (!data.sessionKey)
      return res.status(500).json({ error: "session key parameter is required." });
    const session = getSessionByKey(data.sessionKey);
    if (session == null)
      return res.status(500).json({ error: "invalid session key." });

    const trade = getTradeForSession(data.sessionKey);
    const balance = parseFloat(await session.getUsdcBalance());
    const strategyType = trade?.getStrategyType() ?? getRequestedStrategyType(data);
    const tradeOptions = trade?.getOptions() ?? getDefaultStrategyOptions(strategyType);
    const profit = trade ? balance - trade.getStartBalance() : 0;

    return res.status(200).send({
      success: true,
      balance,
      profit,
      running: trade?.isRunning() ?? false,
      strategyType,
      tradeOptions: JSON.stringify(tradeOptions),
      diagnostics: trade?.getStatus?.() ?? {},
    });
  } catch (error) {
    const message = getErrorMessage(error);
    logger.error(`getTradeStatus error => ${message}`);
    return res.status(500).json({ error: message });
  }
};

// Backward-compatible handler names for direct imports outside the router.
export const startCopyTrade = startTrade;
export const stopCopyTrade = stopTrade;
export const updateCopyTradeOptions = updateTradeOptions;
export const getCopyTradeStatus = getTradeStatus;
