import WebSocket from "ws";
import { production } from "@polymarket/client";
import type { EnvironmentContracts } from "@polymarket/client";
import { logger } from "../monitor/logger";

const ALCHEMY_WS = "wss://polygon-mainnet.g.alchemy.com/v2";
const ENVIRONMENT = production as typeof production & { contracts: EnvironmentContracts };
const EXCHANGE_ADDRESSES = [
  ENVIRONMENT.contracts.standardExchange,
  ENVIRONMENT.contracts.negRiskExchange,
];

export type PendingTransaction = {
  hash: string;
  input?: string;
  data?: string;
  to?: string;
  from?: string;
  [key: string]: unknown;
};

type PendingTransactionListener = (transaction: PendingTransaction) => void | Promise<void>;

export class MempoolService {
  private readonly listenersByCalldataAddress = new Map<string, Set<PendingTransactionListener>>();
  private socket: WebSocket = null;
  private reconnectTimer: NodeJS.Timeout = null;
  private reconnectAttempt = 0;
  private running = false;
  private subscriptionId: string = null;

  subscribe(calldataAddresses: string[], listener: PendingTransactionListener): () => void {
    if (!process.env.ALCHEMY_API_KEY?.trim())
      throw new Error("ALCHEMY_API_KEY is required in .env");

    const addresses = new Set(
      calldataAddresses
        .map(address => address.trim().toLowerCase().replace(/^0x/, ""))
        .filter(Boolean),
    );
    if (addresses.size === 0)
      throw new Error("At least one mempool calldata address is required.");

    for (const address of addresses) {
      let listeners = this.listenersByCalldataAddress.get(address);
      if (!listeners) {
        listeners = new Set();
        this.listenersByCalldataAddress.set(address, listeners);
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

      for (const address of addresses) {
        const listeners = this.listenersByCalldataAddress.get(address);
        listeners?.delete(listener);
        if (listeners?.size === 0)
          this.listenersByCalldataAddress.delete(address);
      }

      if (this.listenersByCalldataAddress.size === 0)
        this.stop();
    };
  }

  stop(): void {
    const wasRunning = this.running;
    this.running = false;
    this.subscriptionId = null;
    this.reconnectAttempt = 0;
    this.listenersByCalldataAddress.clear();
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
      logger.info("[Mempool] stopped; no active copy-trades");
  }

  private connect(): void {
    if (!this.running)
      return;
    const apiKey = process.env.ALCHEMY_API_KEY?.trim();
    if (!apiKey)
      throw new Error("ALCHEMY_API_KEY is required in .env");

    const socket = new WebSocket(`${ALCHEMY_WS}/${apiKey}`);
    this.socket = socket;
    socket.on("open", () => {
      socket.send(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_subscribe",
        params: [
          "alchemy_pendingTransactions",
          { toAddress: EXCHANGE_ADDRESSES, hashesOnly: false },
        ],
      }));
      logger.info("[Mempool] connected; subscribing to Polymarket exchanges", EXCHANGE_ADDRESSES);
    });
    socket.on("message", raw => this.handleMessage(raw));
    socket.on("error", error => {
      logger.error("[Mempool] websocket error", error);
      if (this.socket === socket)
        socket.terminate();
    });
    socket.on("close", (code, reason) => {
      if (this.socket === socket)
        this.socket = null;
      this.subscriptionId = null;
      if (!this.running)
        return;
      logger.warn(`[Mempool] disconnected code=${code} reason=${reason.toString()}`);
      this.scheduleReconnect();
    });
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: any;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      logger.warn("[Mempool] ignored invalid JSON", error);
      return;
    }

    if (message.id === 1 && typeof message.result === "string") {
      this.subscriptionId = message.result;
      this.reconnectAttempt = 0;
      logger.info(`[Mempool] subscribed id=${this.subscriptionId}`);
      return;
    }
    if (message.id === 1 && message.error) {
      logger.error("[Mempool] subscription rejected", message.error);
      this.socket?.terminate();
      return;
    }
    if (message.method !== "eth_subscription" || !message.params?.result?.hash)
      return;

    const transaction = message.params.result as PendingTransaction;
    const input = String(transaction.input || transaction.data || "").toLowerCase();
    const matchedListeners = new Set<PendingTransactionListener>();
    for (const [address, listeners] of this.listenersByCalldataAddress) {
      if (input.includes(address))
        listeners.forEach(listener => matchedListeners.add(listener));
    }

    for (const listener of matchedListeners) {
      try {
        Promise.resolve(listener(transaction)).catch(error =>
          logger.error("[Mempool] async listener error", error));
      } catch (error) {
        logger.error("[Mempool] listener error", error);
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
    logger.info(`[Mempool] reconnecting in ${delayMs}ms`);
  }
}

export const sharedMempool = new MempoolService();
