import WebSocket from "ws";
import { logger } from "../monitor/logger";

const RTDS_WS = "wss://ws-live-data.polymarket.com";
const PING_INTERVAL_MS = 5_000;
/** The feed carries every Polymarket trade (about 50 per second), so this much silence means it broke. */
const STALE_STREAM_MS = 30_000;

export type RtdsTrade = {
  proxyWallet: string;
  transactionHash: string;
  asset: string;
  side: string;
  size: number;
  price: number;
  slug: string;
  eventSlug?: string;
  outcome?: string;
  outcomeIndex?: number;
  timestamp?: number;
};

export type RtdsTradeListener = (trade: RtdsTrade) => void | Promise<void>;

/**
 * Polymarket's public real-time trade feed.
 *
 * It costs no RPC credits and reports a trade about 0.7s after the block that settled it. The
 * server can filter by market but not by wallet, so every trade on the platform is received and
 * routed to listeners by `proxyWallet`; unfiltered it runs at roughly 43 KB/s.
 */
export class RtdsTradeService {
  private readonly listenersByWallet = new Map<string, Set<RtdsTradeListener>>();
  private socket: WebSocket = null;
  private reconnectTimer: NodeJS.Timeout = null;
  private pingTimer: NodeJS.Timeout = null;
  private reconnectAttempt = 0;
  private running = false;
  private lastMessageAt = 0;

  subscribe(addresses: string[], listener: RtdsTradeListener): () => void {
    const normalized = new Set(
      addresses
        .map(address => address.trim().toLowerCase())
        .filter(address => /^0x[0-9a-f]{40}$/.test(address)),
    );
    if (normalized.size === 0)
      throw new Error("At least one follower address is required.");

    for (const address of normalized) {
      let listeners = this.listenersByWallet.get(address);
      if (!listeners) {
        listeners = new Set();
        this.listenersByWallet.set(address, listeners);
      }
      listeners.add(listener);
    }

    if (!this.running) {
      this.running = true;
      this.connect();
    }

    let released = false;
    return () => {
      if (released)
        return;
      released = true;

      for (const address of normalized) {
        const listeners = this.listenersByWallet.get(address);
        listeners?.delete(listener);
        if (listeners?.size === 0)
          this.listenersByWallet.delete(address);
      }

      if (this.listenersByWallet.size === 0)
        this.stop();
    };
  }

  stop(): void {
    const wasRunning = this.running;
    this.running = false;
    this.reconnectAttempt = 0;
    this.listenersByWallet.clear();
    this.clearPingTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners();
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)
        socket.close();
    }

    if (wasRunning)
      logger.info("[RtdsTrades] stopped; no followed wallets");
  }

  private connect(): void {
    if (!this.running)
      return;

    const socket = new WebSocket(RTDS_WS);
    this.socket = socket;
    socket.on("open", () => {
      socket.send(JSON.stringify({
        action: "subscribe",
        subscriptions: [{ topic: "activity", type: "trades" }],
      }));
      this.lastMessageAt = Date.now();
      this.startPingTimer(socket);
      logger.info("[RtdsTrades] connected; subscribed to activity trades");
    });
    socket.on("message", raw => this.handleMessage(raw));
    socket.on("error", error => {
      logger.error("[RtdsTrades] websocket error", error);
      if (this.socket === socket)
        socket.terminate();
    });
    socket.on("close", (code, reason) => {
      if (this.socket === socket) {
        this.socket = null;
        this.clearPingTimer();
      }
      if (!this.running)
        return;
      logger.warn(`[RtdsTrades] disconnected code=${code} reason=${reason.toString()}`);
      this.scheduleReconnect();
    });
  }

  private startPingTimer(socket: WebSocket): void {
    this.clearPingTimer();
    this.pingTimer = setInterval(() => {
      if (this.socket !== socket)
        return;
      if (Date.now() - this.lastMessageAt > STALE_STREAM_MS) {
        logger.warn(`[RtdsTrades] no messages for ${STALE_STREAM_MS / 1000}s; reconnecting`);
        socket.terminate();
        return;
      }
      if (socket.readyState === WebSocket.OPEN)
        socket.send("PING");
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private clearPingTimer(): void {
    if (!this.pingTimer)
      return;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private handleMessage(raw: WebSocket.RawData): void {
    this.lastMessageAt = Date.now();
    const text = raw.toString();
    if (!text.startsWith("{"))
      return;

    let message: any;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.topic !== "activity" || message.type !== "trades")
      return;
    const trade = message.payload as RtdsTrade;
    if (!trade?.proxyWallet || !trade.transactionHash)
      return;
    this.reconnectAttempt = 0;

    for (const listener of this.listenersByWallet.get(trade.proxyWallet.toLowerCase()) ?? []) {
      try {
        Promise.resolve(listener(trade)).catch(error =>
          logger.error("[RtdsTrades] async listener error", error));
      } catch (error) {
        logger.error("[RtdsTrades] listener error", error);
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer)
      return;
    const baseDelay = Math.min(30_000, 500 * Math.pow(2, this.reconnectAttempt++));
    const delayMs = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    logger.info(`[RtdsTrades] reconnecting in ${delayMs}ms`);
  }
}

export const sharedRtdsTrades = new RtdsTradeService();
