import type { CopyTradeOptions } from "../strategies/copy-trade";
import { COPY_TRADE_SIGNAL_SOURCES } from "../strategies/copy-trade-signal-source";
import type { CopyTradeSignalSource } from "../strategies/copy-trade-signal-source";

const DEFAULT_RISK_CHECK_SECONDS = 15;

export const parseCopyTradeOptions = (value: any): CopyTradeOptions => {
  if (!value || typeof value !== "object")
    throw new Error("copyTradeOptions parameter is required.");

  const followingAddresses = typeof value.followingAddresses === "string"
    ? value.followingAddresses
    : value.followingAddress;
  if (typeof followingAddresses !== "string" || !followingAddresses.trim())
    throw new Error("followingAddresses parameter is required.");

  const addresses = followingAddresses
    .split(",")
    .map((address: string) => address.trim().toLowerCase())
    .filter(Boolean);
  if (addresses.length === 0 || addresses.some(address => !/^0x[0-9a-f]{40}$/.test(address)))
    throw new Error("followingAddresses must contain valid comma-separated wallet addresses.");

  if (!Array.isArray(value.followingSlugPrefixes) || value.followingSlugPrefixes.length === 0)
    throw new Error("followingSlugPrefixes must contain at least one slug prefix.");
  const followingSlugPrefixes = value.followingSlugPrefixes
    .map((prefix: unknown) => typeof prefix === "string" ? prefix.trim() : "")
    .filter(Boolean);
  if (followingSlugPrefixes.length === 0)
    throw new Error("followingSlugPrefixes must contain at least one valid slug prefix.");

  const tradeMultiplier = Number(value.tradeMultiplier);
  const maxSingleTradeUsdcSize = Number(value.maxSingleTradeUsdcSize);
  const slippage = Number(value.slippage);
  const claimSeconds = Number(value.claimSeconds);
  const makerOrderTtlSeconds = Number(value.makerOrderTtlSeconds);
  const mode = typeof value.mode === "string" ? value.mode.trim().toLowerCase() : "taker";
  const signalSource = typeof value.signalSource === "string" && value.signalSource.trim()
    ? value.signalSource.trim().toLowerCase()
    : "mempool";
  const sizingMode = typeof value.sizingMode === "string" && value.sizingMode.trim()
    ? value.sizingMode.trim().toLowerCase()
    : "shares";
  const maxLossUsdc = value.maxLossUsdc == null || value.maxLossUsdc === "" ? 0 : Number(value.maxLossUsdc);
  const riskCheckSeconds = value.riskCheckSeconds == null || value.riskCheckSeconds === ""
    ? DEFAULT_RISK_CHECK_SECONDS
    : Number(value.riskCheckSeconds);

  if (mode !== "maker" && mode !== "taker")
    throw new Error("mode must be either maker or taker.");
  if (!(COPY_TRADE_SIGNAL_SOURCES as readonly string[]).includes(signalSource))
    throw new Error(`signalSource must be one of ${COPY_TRADE_SIGNAL_SOURCES.join(", ")}.`);
  if (sizingMode !== "shares" && sizingMode !== "usdc")
    throw new Error("sizingMode must be either shares or usdc.");

  if (!Number.isFinite(tradeMultiplier) || tradeMultiplier <= 0)
    throw new Error("tradeMultiplier must be positive.");
  if (!Number.isFinite(maxSingleTradeUsdcSize) || maxSingleTradeUsdcSize < 0)
    throw new Error("maxSingleTradeUsdcSize must be zero or positive.");
  if (!Number.isFinite(slippage) || slippage < 0)
    throw new Error("slippage must be zero or positive.");
  if (!Number.isFinite(claimSeconds) || claimSeconds <= 0)
    throw new Error("claimSeconds must be positive.");
  if (!Number.isFinite(makerOrderTtlSeconds) || makerOrderTtlSeconds <= 0)
    throw new Error("makerOrderTtlSeconds must be positive.");
  if (!Number.isFinite(maxLossUsdc) || maxLossUsdc < 0)
    throw new Error("maxLossUsdc must be zero (disabled) or positive.");
  if (!Number.isFinite(riskCheckSeconds) || riskCheckSeconds < 1)
    throw new Error("riskCheckSeconds must be at least 1.");

  return {
    mode,
    signalSource: signalSource as CopyTradeSignalSource,
    sizingMode,
    makerOrderTtlSeconds,
    followingAddresses: addresses.join(","),
    followingSlugPrefixes,
    tradeMultiplier,
    maxSingleTradeUsdcSize,
    slippage,
    claimSeconds,
    maxLossUsdc,
    riskCheckSeconds,
  };
};

export const getDefaultCopyTradeOptions = () : CopyTradeOptions => {
  return {
    mode: "taker",
    signalSource: "mempool",
    sizingMode: "shares",
    makerOrderTtlSeconds: 5,
    followingAddresses: "address1",
    followingSlugPrefixes: ["btc-updown-5m"],
    tradeMultiplier: 0.1,
    maxSingleTradeUsdcSize: 100,
    slippage: 0.1,
    claimSeconds: 300,
    maxLossUsdc: 0,
    riskCheckSeconds: DEFAULT_RISK_CHECK_SECONDS,
  }
}

export const copyTradeOptionsRequireRestart = (
  current: CopyTradeOptions,
  next: CopyTradeOptions,
): boolean => {
  if (current.mode !== next.mode)
    return true;
  if ((current.signalSource ?? "mempool") !== (next.signalSource ?? "mempool"))
    return true;

  const currentPrefixes = [...current.followingSlugPrefixes].sort();
  const nextPrefixes = [...next.followingSlugPrefixes].sort();
  return currentPrefixes.length !== nextPrefixes.length ||
    currentPrefixes.some((prefix, index) => prefix !== nextPrefixes[index]);
};
