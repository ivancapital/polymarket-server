import WebSocket from "ws";
import { production } from "@polymarket/client";
import type { EnvironmentContracts } from "@polymarket/client";
import { logger } from "../monitor/logger";
import { RawEventLog, V2_ORDER_FILLED_TOPIC } from "../utils/contract";

const ALCHEMY_WS = "wss://polygon-mainnet.g.alchemy.com/v2";
const ENVIRONMENT = production as typeof production & { contracts: EnvironmentContracts };
export const V2_EXCHANGE_ADDRESSES = [
  ENVIRONMENT.contracts.standardExchange,
  ENVIRONMENT.contracts.negRiskExchange,
].map(address => address.toLowerCase());

export type FollowerLogListener = (log: RawEventLog) => void | Promise<void>;

const toTopicAddress = (address: string): string => `0x${address.replace(/^0x/, "").padStart(64, "0")}`;

/**
 * Streams followed wallets' own V2 fills straight from the chain.
 *
 * Alchemy filters on the indexed `maker` topic, so it only delivers logs for followed wallets and
 * the cost scales with their trades instead of with all exchange traffic, which is what makes the
 * pending-transaction feed expensive. A wallet's own fill always names it as `maker` (see
 * `decodeV2OrderFilledFill`), so filtering one topic position is enough. Logs arrive at block
 * inclusion, measured at about 0.7s ahead of Polymarket's RTDS trade feed.
 */
export class FollowerLogService {
  private readonly listenersByAddress = new Map<string, Set<FollowerLogListener>>();
  private socket: WebSocket = null;
  private reconnectTimer: NodeJS.Timeout = null;
  private reconnectAttempt = 0;
  private running = false;
  private requestId = 0;
  private subscribeRequestId: number = null;
  private readonly pendingSubscribeRequestIds = new Set<number>();
  private subscriptionId: string = null;
  private subscribedAddresses = "";

  subscribe(addresses: string[], listener: FollowerLogListener): () => void {
    if (!process.env.ALCHEMY_API_KEY?.trim())
      throw new Error("ALCHEMY_API_KEY is required in .env");

    const normalized = new Set(
      addresses
        .map(address => address.trim().toLowerCase())
        .filter(address => /^0x[0-9a-f]{40}$/.test(address)),
    );
    if (normalized.size === 0)
      throw new Error("At least one follower address is required.");

    for (const address of normalized) {
      let listeners = this.listenersByAddress.get(address);
      if (!listeners) {
        listeners = new Set();
        this.listenersByAddress.set(address, listeners);
      }
      listeners.add(listener);
    }

    if (!this.running) {
      this.running = true;
      this.connect();
    } else {
      this.syncSubscription();
    }

    let released = false;
    return () => {
      if (released)
        return;
      released = true;

      for (const address of normalized) {
        const listeners = this.listenersByAddress.get(address);
        listeners?.delete(listener);
        if (listeners?.size === 0)
          this.listenersByAddress.delete(address);
      }

      if (this.listenersByAddress.size === 0)
        this.stop();
      else
        this.syncSubscription();
    };
  }

  stop(): void {
    const wasRunning = this.running;
    this.running = false;
    this.subscriptionId = null;
    this.subscribeRequestId = null;
    this.pendingSubscribeRequestIds.clear();
    this.subscribedAddresses = "";
    this.reconnectAttempt = 0;
    this.listenersByAddress.clear();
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
      logger.info("[FollowerLogs] stopped; no followed wallets");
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
      this.subscriptionId = null;
      this.subscribedAddresses = "";
      this.pendingSubscribeRequestIds.clear();
      logger.info("[FollowerLogs] connected");
      this.syncSubscription();
    });
    socket.on("message", raw => this.handleMessage(raw));
    socket.on("error", error => {
      logger.error("[FollowerLogs] websocket error", error);
      if (this.socket === socket)
        socket.terminate();
    });
    socket.on("close", (code, reason) => {
      if (this.socket === socket)
        this.socket = null;
      this.subscriptionId = null;
      if (!this.running)
        return;
      logger.warn(`[FollowerLogs] disconnected code=${code} reason=${reason.toString()}`);
      this.scheduleReconnect();
    });
  }

  /** Re-points the single subscription at the current follower set; Alchemy cannot edit a filter in place. */
  private syncSubscription(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN)
      return;

    const addresses = [...this.listenersByAddress.keys()].sort();
    const key = addresses.join(",");
    if (key === this.subscribedAddresses)
      return;

    if (this.subscriptionId) {
      socket.send(JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.requestId,
        method: "eth_unsubscribe",
        params: [this.subscriptionId],
      }));
      this.subscriptionId = null;
    }
    this.subscribedAddresses = key;
    if (addresses.length === 0)
      return;

    this.subscribeRequestId = ++this.requestId;
    this.pendingSubscribeRequestIds.add(this.subscribeRequestId);
    socket.send(JSON.stringify({
      jsonrpc: "2.0",
      id: this.subscribeRequestId,
      method: "eth_subscribe",
      params: [
        "logs",
        {
          address: V2_EXCHANGE_ADDRESSES,
          topics: [V2_ORDER_FILLED_TOPIC, null, addresses.map(toTopicAddress)],
        },
      ],
    }));
    logger.info(`[FollowerLogs] subscribing followers=${addresses.length}`);
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: any;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      logger.warn("[FollowerLogs] ignored invalid JSON", error);
      return;
    }

    if (message.id != null && this.pendingSubscribeRequestIds.has(message.id)) {
      this.pendingSubscribeRequestIds.delete(message.id);
      if (message.error) {
        logger.error("[FollowerLogs] subscription rejected", message.error);
        if (message.id === this.subscribeRequestId)
          this.socket?.terminate();
        return;
      }
      if (typeof message.result !== "string")
        return;
      if (message.id === this.subscribeRequestId) {
        this.subscriptionId = message.result;
        this.reconnectAttempt = 0;
        logger.info(`[FollowerLogs] subscribed id=${this.subscriptionId}`);
      } else {
        // A newer follower set replaced this request before it was acknowledged.
        this.socket?.send(JSON.stringify({
          jsonrpc: "2.0",
          id: ++this.requestId,
          method: "eth_unsubscribe",
          params: [message.result],
        }));
      }
      return;
    }
    if (message.method !== "eth_subscription")
      return;

    // Notifications are routed by maker address rather than subscription id, so a replaced
    // subscription's last in-flight logs still reach current listeners, which de-duplicate by log.
    const log = message.params?.result as RawEventLog;
    if (!Array.isArray(log?.topics) || log.topics.length < 3)
      return;
    if (log.removed) {
      logger.warn(`[FollowerLogs] ignored reorged log tx=${log.transactionHash} logIndex=${log.logIndex}`);
      return;
    }

    const maker = `0x${String(log.topics[2]).slice(26)}`.toLowerCase();
    for (const listener of this.listenersByAddress.get(maker) ?? []) {
      try {
        Promise.resolve(listener(log)).catch(error =>
          logger.error("[FollowerLogs] async listener error", error));
      } catch (error) {
        logger.error("[FollowerLogs] listener error", error);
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
    logger.info(`[FollowerLogs] reconnecting in ${delayMs}ms`);
  }
}

export const sharedFollowerLogs = new FollowerLogService();
