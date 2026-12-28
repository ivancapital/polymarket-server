import { Application, Request, Response } from 'express';
import { claimSessionPositions, getTradeStatus, login, startSession, startTrade, stopSession, stopTrade, updateTradeOptions } from './session';
import { decryptData } from '../utils/hash';
import { listTradeStrategies } from '../strategies/registry';

export const assignRoutes = (app: Application) => {
  app.get("/", async (req: Request, res: Response): Promise<Response> => {
    return res.status(200).send("*** mars trading server is running! ***");
  });

  // session
  app.post("/api/session/login", login);
  app.post("/api/session/start", startSession);
  app.post("/api/session/stop", stopSession);
  
  // trade
  app.get("/api/trade/strategies", (_req: Request, res: Response) =>
    res.status(200).send(listTradeStrategies()));
  app.post("/api/trade/start", startTrade);
  app.post("/api/trade/stop", stopTrade);
  app.post("/api/trade/status", getTradeStatus);
  app.post("/api/trade/options", updateTradeOptions);
  app.post("/api/trade/claim", claimSessionPositions);
};

export const decryptPayload = (payload: string) => {
  try {
    var decoded = Buffer.from(payload, 'base64').toString('binary');
    var decrypted = decryptData(decoded);

    return JSON.parse(decrypted);
  } catch {
    return null;
  }
}
