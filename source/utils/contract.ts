import { BigNumber, ethers, providers, utils } from "ethers";
import { ERC1155Transfer, ERC20Transfer } from "../models/contract";
import { Interface } from "ethers/lib/utils";

const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // ERC20 Transfer event signature
const ERC1155_TRANSFER_SINGLE_TOPIC = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'; // ERC1155 TransferSingle event signature
const ERC1155_TRANSFER_BATCH_TOPIC = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'; // ERC1155 TransferBatch event signature

// Minimal ABIs for calldata decoding (function selector + params)
const ERC20_ABI = [
  "function transfer(address to, uint256 amount)",
  "function transferFrom(address from, address to, uint256 amount)",
  "function approve(address spender, uint256 amount)",
];

const ERC1155_ABI = [
  "function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)",
  "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] values, bytes data)",
];

const LEGACY_MATCH_ORDERS_ABI = [
  "function matchOrders(tuple(uint256,address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint8,uint8,bytes) order, tuple(uint256,address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint8,uint8,bytes)[] orders, uint256 takerAmount, uint256 threshold, uint256[] tokenIds, uint256, uint256[])",
];

const V2_ORDER_TUPLE = "tuple(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder,bytes signature)";
const V2_MATCH_ORDERS_ABI = [
  `function matchOrders(bytes32 conditionId, ${V2_ORDER_TUPLE} takerOrder, ${V2_ORDER_TUPLE}[] makerOrders, uint256 takerFillAmount, uint256[] makerFillAmounts, uint256 takerFeeAmount, uint256[] makerFeeAmounts)`,
];

const ERC20_IFACE = new Interface(ERC20_ABI);
const ERC1155_IFACE = new Interface(ERC1155_ABI);
const V2_MATCH_ORDERS_IFACE = new Interface(V2_MATCH_ORDERS_ABI);
const LEGACY_MATCH_ORDERS_IFACE = new Interface(LEGACY_MATCH_ORDERS_ABI);

export const bigNumberToNumber = (value: BigNumber | string, decimals: number = 18): number => {
  try {
    if (typeof value === 'string' && isDecimalString(value)) {
      return parseFloat(value);
    }
    const bn = BigNumber.isBigNumber(value) ? value : BigNumber.from(value);
    return parseFloat(ethers.utils.formatUnits(bn, decimals));
  } catch (error) {
    console.error('Error converting BigNumber:', error);
    return 0;
  }
}

function isDecimalString(s: string): boolean {
  return typeof s === 'string' && s.includes('.');
}

export function bigNumberToString(value: BigNumber | string, decimals: number = 18): string {
  try {
    if (typeof value === 'string' && isDecimalString(value)) {
      return value;
    }
    const bn = BigNumber.isBigNumber(value) ? value : BigNumber.from(value);
    return ethers.utils.formatUnits(bn, decimals);
  } catch (error) {
    console.error('Error converting BigNumber:', error);
    return '0';
  }
}

export function usdcToNumber(value: BigNumber | string): number {
  return bigNumberToNumber(value, 6);
}

export function formatUsdc(value: BigNumber | string | number): string {
  let numValue: number;

  if (typeof value === 'number') {
    numValue = value;
  } else if (BigNumber.isBigNumber(value)) {
    numValue = usdcToNumber(value);
  } else if (typeof value === 'string' && isDecimalString(value)) {
    numValue = parseFloat(value);
  } else {
    numValue = usdcToNumber(value);
  }

  return `$${formatNumber(numValue, 2)}`;
}

export function formatNumber(value: number, decimals: number = 2): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function tokenToNumber(value: BigNumber | string): number {
  return bigNumberToNumber(value, 6);
}

export function formatToken(value: BigNumber | string | number, decimals: number = 4): string {
  let numValue: number;

  if (typeof value === 'number') {
    numValue = value;
  } else if (BigNumber.isBigNumber(value)) {
    numValue = tokenToNumber(value);
  } else if (typeof value === 'string' && isDecimalString(value)) {
    numValue = parseFloat(value);
  } else {
    numValue = tokenToNumber(value);
  }

  return formatNumber(numValue, decimals);
}

export function getMinPriorityFeeWei(): ethers.BigNumber {
  const gwei = process.env.POLYGON_MIN_GAS_GWEI ? parseInt(process.env.POLYGON_MIN_GAS_GWEI, 10) : 30;
  return ethers.BigNumber.from(gwei).mul(ethers.BigNumber.from(10).pow(9));
}

export function getMinGasPriceWei(): ethers.BigNumber {
  const gwei = process.env.POLYGON_MIN_GAS_GWEI ? parseInt(process.env.POLYGON_MIN_GAS_GWEI, 10) + 5 : 35;
  return ethers.BigNumber.from(gwei).mul(ethers.BigNumber.from(10).pow(9));
}

export const decodeTransaction = (receipt: providers.TransactionReceipt, filterAddress: string = "") => {
  const erc20Transfers: ERC20Transfer[] = [];
  const erc1155Transfers: ERC1155Transfer[] = [];

  // Parse logs
  for (let i = 0; i < receipt.logs.length; i++) {
    const log = receipt.logs[i];
    
    if (log.topics.length === 0) {
      continue;
    }

    const eventSignature = log.topics[0];

    // Check for ERC20 Transfer
    if (eventSignature === ERC20_TRANSFER_TOPIC) {
      const transfer = decodeERC20Transfer(log, i, filterAddress);
      if (transfer) {
        erc20Transfers.push(transfer);
      }
    }
    // Check for ERC1155 TransferSingle
    else if (eventSignature === ERC1155_TRANSFER_SINGLE_TOPIC) {
      const transfer = decodeERC1155TransferSingle(log, i, filterAddress);
      if (transfer) {
        erc1155Transfers.push(transfer);
      }
    }
    // Check for ERC1155 TransferBatch
    else if (eventSignature === ERC1155_TRANSFER_BATCH_TOPIC) {
      const transfer = decodeERC1155TransferBatch(log, i, filterAddress);
      if (transfer) {
        erc1155Transfers.push(transfer);
      }
    }
  }

  return {
    erc20Transfers,
    erc1155Transfers
  }
}

const decodeERC20Transfer = (log: any, logIndex: number, filterAddress: string): ERC20Transfer | null => {
  try {
    // ERC20 Transfer has 3 topics: [signature, from, to]
    if (log.topics.length !== 3) {
      return null;
    }

    const from = ethers.utils.getAddress('0x' + log.topics[1].slice(26)).toLowerCase();
    const to = ethers.utils.getAddress('0x' + log.topics[2].slice(26)).toLowerCase();

    if (filterAddress != "" && from != filterAddress && to != filterAddress)
      return null;

    const value = BigNumber.from(log.data);

    // Try to format based on common token decimals
    let valueFormatted: string;
    
    // Check if it's USDC (6 decimals) or standard token (6 decimals on Polymarket)
    try {
      valueFormatted = formatToken(value);
    } catch {
      valueFormatted = value.toString();
    }

    return {
      type: 'ERC20',
      token: log.address,
      from,
      to,
      value: value.toString(),
      valueFormatted,
      logIndex,
    };
  } catch (error) {
    console.error('[decodeERC20Transfer] error:', error);
    return null;
  }
}

const decodeERC1155TransferSingle = (log: any, logIndex: number, filterAddress: string): ERC1155Transfer | null => {
  try {
    if (log.topics.length !== 4) {
      return null;
    }

    const operator = ethers.utils.getAddress('0x' + log.topics[1].slice(26));
    const from = ethers.utils.getAddress('0x' + log.topics[2].slice(26)).toLowerCase();
    const to = ethers.utils.getAddress('0x' + log.topics[3].slice(26)).toLowerCase();

    if (filterAddress != "" && from != filterAddress && to != filterAddress)
      return null;

    // Decode data (id and value)
    const decoded = ethers.utils.defaultAbiCoder.decode(['uint256', 'uint256'], log.data);
    const tokenId = decoded[0].toString();
    const value = decoded[1].toString();

    return {
      type: 'ERC1155_SINGLE',
      token: log.address,
      operator,
      from,
      to,
      tokenId,
      value,
      logIndex,
    };
  } catch (error) {
    console.error('[decodeERC1155TransferSingle] error:', error);
    return null;
  }
}

const decodeERC1155TransferBatch = (log: any, logIndex: number, filterAddress: string): ERC1155Transfer | null => {
  try {
    if (log.topics.length !== 4) {
      return null;
    }

    const operator = ethers.utils.getAddress('0x' + log.topics[1].slice(26));
    const from = ethers.utils.getAddress('0x' + log.topics[2].slice(26)).toLowerCase();
    const to = ethers.utils.getAddress('0x' + log.topics[3].slice(26)).toLowerCase();

    if (filterAddress != "" && from != filterAddress && to != filterAddress)
      return null;

    // Decode data (ids and values arrays)
    const decoded = ethers.utils.defaultAbiCoder.decode(['uint256[]', 'uint256[]'], log.data);
    const tokenIds = decoded[0].map((id: BigNumber) => id.toString());
    const values = decoded[1].map((val: BigNumber) => val.toString());

    return {
      type: 'ERC1155_BATCH',
      token: log.address,
      operator,
      from,
      to,
      tokenIds,
      values,
      logIndex,
    };
  } catch (error) {
    console.error('[decodeERC1155TransferBatch] error:', error);
    return null;
  }
}

export const decodeMempoolInput: any = tx => {
  const data = (tx.input || tx.data || "0x").toString();
  if (!data || data === "0x") return { kind: "empty" };

  const tryDecode = (iface) => {
    try {
      const decoded = iface.parseTransaction({ data });
      return decoded ? { name: decoded.name, args: decoded.args } : null;
    } catch (e: any) {
      if (e.code !== "INVALID_ARGUMENT" && !e.message?.includes("no matching function")) throw e;
      return null;
    }
  };

  // let decoded = tryDecode(ERC20_IFACE);
  // if (decoded) return { kind: "ERC20", contract: tx.to, ...decoded };

  // decoded = tryDecode(ERC1155_IFACE);
  // if (decoded) return { kind: "ERC1155", contract: tx.to, ...decoded };

  let decoded = tryDecode(V2_MATCH_ORDERS_IFACE);
  if (decoded) return { kind: "matchOrdersV2", contract: tx.to, ...decoded };

  decoded = tryDecode(LEGACY_MATCH_ORDERS_IFACE);
  if (decoded) return { kind: "matchOrdersLegacy", contract: tx.to, ...decoded };

  return { kind: "unknown", selector: data.slice(0, 10) };
}

function summarizeMatchOrders(args) {
  if (!args || args.length < 7) return {};
  const [order, orders, takerAmount, threshold, tokenIds] = args;
  return {
    takerAmount: takerAmount?.toString?.() ?? String(takerAmount),
    threshold: threshold?.toString?.() ?? String(threshold),
    ordersCount: Array.isArray(orders) ? orders.length : 0,
    tokenIdsCount: Array.isArray(tokenIds) ? tokenIds.length : 0,
    tokenIdsSample: Array.isArray(tokenIds) ? tokenIds.slice(0, 5).map((id) => id?.toString?.() ?? String(id)) : [],
  };
}

type V2OrderLike = {
  maker: string;
  signer: string;
  tokenId: BigNumber | string;
  makerAmount: BigNumber | string;
  takerAmount: BigNumber | string;
  side: BigNumber | number;
};

export type V2FollowerFill = {
  source: string;
  role: "taker" | "maker";
  /** Index in [takerOrder, ...makerOrders]. */
  orderIndex: number;
  tokenId: string;
  side: 0 | 1;
  usdcSize: number;
  size: number;
  price: number;
};

const addressForTarget = (order: V2OrderLike, targets: Set<string>): string | null => {
  const maker = order.maker.toLowerCase();
  const signer = order.signer.toLowerCase();
  if (targets.has(maker)) return maker;
  if (targets.has(signer)) return signer;
  return null;
};

const orderSide = (order: V2OrderLike): 0 | 1 => {
  const side = BigNumber.isBigNumber(order.side) ? order.side.toNumber() : Number(order.side);
  if (side !== 0 && side !== 1)
    throw new Error(`Unsupported V2 order side: ${side}`);
  return side;
};

const takingAmount = (order: V2OrderLike, makingAmount: BigNumber): BigNumber => {
  const makerAmount = BigNumber.from(order.makerAmount);
  if (makerAmount.isZero())
    throw new Error("Cannot derive V2 fill from a zero makerAmount");
  return makingAmount.mul(BigNumber.from(order.takerAmount)).div(makerAmount);
};

const V2_ORDER_FILLED_ABI = [
  "event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint8 side, uint256 tokenId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee, bytes32 metadata, bytes32 builder)",
];
const V2_ORDER_FILLED_IFACE = new Interface(V2_ORDER_FILLED_ABI);
export const V2_ORDER_FILLED_TOPIC = V2_ORDER_FILLED_IFACE.getEventTopic("OrderFilled").toLowerCase();

/** An event log as delivered by a JSON-RPC subscription or read from a transaction receipt. */
export type RawEventLog = {
  address: string;
  topics: string[];
  data: string;
  logIndex: number | string;
  transactionHash: string;
  blockNumber?: number | string;
  removed?: boolean;
};

const toLogIndex = (value: number | string): number =>
  typeof value === "number" ? value : parseInt(String(value), String(value).startsWith("0x") ? 16 : 10);

/**
 * Decode a followed wallet's own fill from a V2 `OrderFilled` log.
 *
 * The exchange emits one `OrderFilled` per order a match touches, always naming that order's owner
 * as the indexed `maker`. For the taker's order the indexed `taker` is the exchange itself; for a
 * resting order it is the wallet that took it. So a wallet's own fill is always a log where it is the
 * maker, in either role, and a log naming it as `taker` is its counterparty's fill. Reading those
 * would copy the counterparty's side and size.
 *
 * `side` is the maker order's side. A BUY pays USDC (`makerAmountFilled`) for shares
 * (`takerAmountFilled`); a SELL is the reverse. Both amounts are gross of the separately reported
 * fee, matching the calldata-derived fills. `orderIndex` carries the log index, which identifies
 * the fill within its transaction.
 */
export const decodeV2OrderFilledFill = (
  log: RawEventLog,
  targetAddresses: Iterable<string>,
  exchangeAddresses: Iterable<string>,
): V2FollowerFill | null => {
  if (!log?.topics || log.topics.length !== 4 || String(log.topics[0]).toLowerCase() !== V2_ORDER_FILLED_TOPIC)
    return null;
  const exchanges = new Set([...exchangeAddresses].map(address => address.toLowerCase()));
  if (!exchanges.has(String(log.address).toLowerCase()))
    return null;

  const targets = new Set([...targetAddresses].map(address => address.trim().toLowerCase()));
  const parsed = V2_ORDER_FILLED_IFACE.parseLog({ topics: log.topics, data: log.data });
  const maker = String(parsed.args.maker).toLowerCase();
  if (!targets.has(maker))
    return null;

  const side = Number(parsed.args.side);
  if (side !== 0 && side !== 1)
    throw new Error(`Unsupported V2 OrderFilled side: ${side}`);
  const makerAmount = BigNumber.from(parsed.args.makerAmountFilled);
  const takerAmount = BigNumber.from(parsed.args.takerAmountFilled);
  const usdcRaw = side === 0 ? makerAmount : takerAmount;
  const sizeRaw = side === 0 ? takerAmount : makerAmount;
  if (usdcRaw.isZero() || sizeRaw.isZero())
    return null;

  const usdcSize = bigNumberToNumber(usdcRaw, 6);
  const size = bigNumberToNumber(sizeRaw, 6);
  return {
    source: maker,
    role: exchanges.has(String(parsed.args.taker).toLowerCase()) ? "taker" : "maker",
    orderIndex: toLogIndex(log.logIndex),
    tokenId: BigNumber.from(parsed.args.tokenId).toString(),
    side: side as 0 | 1,
    usdcSize,
    size,
    price: usdcSize / size,
  };
};

/**
 * Derive the exact gross fills belonging to followed wallets from V2 matchOrders
 * calldata. Both takerFillAmount and makerFillAmounts are expressed in each
 * order's maker asset, so a fill cannot be priced using the current order book.
 */
export const deriveV2FollowerFills = (args: any, targetAddresses: string[]): V2FollowerFill[] => {
  const targets = new Set(targetAddresses.map(address => address.trim().toLowerCase()).filter(Boolean));
  if (targets.size === 0 || !args?.takerOrder || !Array.isArray(args.makerOrders))
    return [];

  const takerOrder = args.takerOrder as V2OrderLike;
  const makerOrders = args.makerOrders as V2OrderLike[];
  const makerFillAmounts = Array.from(args.makerFillAmounts ?? []) as Array<BigNumber | string>;
  if (makerOrders.length !== makerFillAmounts.length)
    throw new Error(`Invalid V2 matchOrders fill arrays: orders=${makerOrders.length} fills=${makerFillAmounts.length}`);

  const fills: V2FollowerFill[] = [];
  const addFill = (
    order: V2OrderLike,
    source: string,
    role: "taker" | "maker",
    orderIndex: number,
    usdcRaw: BigNumber,
    sizeRaw: BigNumber,
  ) => {
    if (usdcRaw.isZero() || sizeRaw.isZero())
      return;
    const usdcSize = bigNumberToNumber(usdcRaw, 6);
    const size = bigNumberToNumber(sizeRaw, 6);
    fills.push({
      source,
      role,
      orderIndex,
      tokenId: BigNumber.from(order.tokenId).toString(),
      side: orderSide(order),
      usdcSize,
      size,
      price: usdcSize / size,
    });
  };

  const takerSource = addressForTarget(takerOrder, targets);
  if (takerSource) {
    const takerSide = orderSide(takerOrder);
    const takerTokenId = BigNumber.from(takerOrder.tokenId);
    let takerUsdc = BigNumber.from(0);
    let takerSize = BigNumber.from(0);

    for (let index = 0; index < makerOrders.length; index++) {
      const makerOrder = makerOrders[index];
      const making = BigNumber.from(makerFillAmounts[index]);
      if (making.isZero()) continue;
      const taking = takingAmount(makerOrder, making);
      const makerSide = orderSide(makerOrder);
      const sameToken = takerTokenId.eq(BigNumber.from(makerOrder.tokenId));

      // Opposite-side orders trade the same token. Same-side orders trade the
      // two complementary outcome tokens through a mint or merge.
      if ((takerSide !== makerSide) !== sameToken)
        throw new Error(`Invalid V2 match pair at maker index ${index}: sameToken=${sameToken} takerSide=${takerSide} makerSide=${makerSide}`);

      if (takerSide === 0) {
        if (makerSide === 1) {
          takerSize = takerSize.add(making);
          takerUsdc = takerUsdc.add(taking);
        } else {
          if (taking.lt(making))
            throw new Error(`Invalid V2 mint amounts at maker index ${index}`);
          takerSize = takerSize.add(taking);
          takerUsdc = takerUsdc.add(taking.sub(making));
        }
      } else if (makerSide === 0) {
        takerSize = takerSize.add(taking);
        takerUsdc = takerUsdc.add(making);
      } else {
        if (making.lt(taking))
          throw new Error(`Invalid V2 merge amounts at maker index ${index}`);
        takerSize = takerSize.add(making);
        takerUsdc = takerUsdc.add(making.sub(taking));
      }
    }

    const takerFillLimit = BigNumber.from(args.takerFillAmount);
    const executedMakerAmount = takerSide === 0 ? takerUsdc : takerSize;
    if (executedMakerAmount.gt(takerFillLimit))
      throw new Error(
        `Derived V2 taker fill exceeds calldata limit: executed=${executedMakerAmount.toString()} ` +
        `limit=${takerFillLimit.toString()}`,
      );

    addFill(takerOrder, takerSource, "taker", 0, takerUsdc, takerSize);
  }

  for (let index = 0; index < makerOrders.length; index++) {
    const makerOrder = makerOrders[index];
    const source = addressForTarget(makerOrder, targets);
    if (!source) continue;
    const making = BigNumber.from(makerFillAmounts[index]);
    if (making.isZero()) continue;
    const taking = takingAmount(makerOrder, making);
    const side = orderSide(makerOrder);
    addFill(
      makerOrder,
      source,
      "maker",
      index + 1,
      side === 0 ? making : taking,
      side === 0 ? taking : making,
    );
  }

  return fills;
};
