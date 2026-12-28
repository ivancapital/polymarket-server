/**
 * Read-only audit of where an account's money actually is.
 *
 * Polymarket's trading collateral is neither of the USDC tokens most people expect. The SDK's
 * `production.contracts.collateralToken` is a distinct ERC-20, and `getUsdcBalance()` reports the
 * SUM of that token and legacy bridged USDC.e while labelling the total "pUSD" - so a balance that
 * looks wrong may simply be money sitting in a token nothing here reads. This script checks every
 * place the funds could be and prints them separately.
 *
 * Needs only a public address and ALCHEMY_API_KEY. It never touches a private key and cannot move
 * anything.
 *
 *   npx tsx scripts/find-funds.ts --address=0x...
 */
import dotenv from "dotenv";
import axios from "axios";
import { Contract, providers, utils } from "ethers";
import { production } from "@polymarket/client";
import type { EnvironmentContracts } from "@polymarket/client";
import { ctfAbi } from "../abi/ctfAbi";

dotenv.config();

const CONTRACTS = (production as typeof production & { contracts: EnvironmentContracts }).contracts;

/**
 * Every dollar-denominated token the funds could be sitting in. The collateral token is whatever
 * the SDK currently declares; the other two are the tokens people actually deposit and are easy to
 * confuse with it. `getUsdcBalance()` in the service reads only the first two, so a balance held in
 * native USDC is invisible to the application.
 */
const TOKENS: Array<{ label: string; address: string; readByApp: boolean }> = [
  { label: "collateral (pUSD, SDK collateralToken)", address: CONTRACTS.collateralToken, readByApp: true },
  { label: "USDC.e (bridged, legacy)", address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", readByApp: true },
  { label: "USDC (native Polygon)", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", readByApp: false },
  { label: "USDT (Polygon)", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", readByApp: false },
];

const ERC20_ABI = [
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

const stringArg = (name: string, fallback: string): string => {
  const hit = process.argv.find(argument => argument.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const money = (value: number): string => `$${value.toFixed(6)}`;

const main = async (): Promise<void> => {
  const address = stringArg("address", "").trim();
  if (!utils.isAddress(address))
    throw new Error("Pass a wallet address: --address=0x...");

  const apiKey = process.env.ALCHEMY_API_KEY?.trim();
  if (!apiKey)
    throw new Error("ALCHEMY_API_KEY is required in .env");

  const provider = new providers.JsonRpcProvider(`https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`);

  console.log(`=== ACCOUNT ===`);
  console.log(`address            ${address}`);
  console.log(`collateral token   ${CONTRACTS.collateralToken}`);
  console.log(`conditional tokens ${CONTRACTS.conditionalTokens}`);

  // --- cash ---------------------------------------------------------------
  console.log(`\n=== CASH BALANCES ===`);
  let appVisible = 0;
  let total = 0;
  for (const token of TOKENS) {
    try {
      const contract = new Contract(token.address, ERC20_ABI, provider);
      const [raw, decimals, symbol] = await Promise.all([
        contract.balanceOf(address),
        contract.decimals(),
        contract.symbol().catch(() => "?"),
      ]);
      const value = Number(utils.formatUnits(raw, decimals));
      total += value;
      if (token.readByApp)
        appVisible += value;
      console.log(
        `  ${token.label.padEnd(42)} ${money(value).padStart(16)}  ${symbol}` +
        `${token.readByApp ? "" : "   <- NOT counted by getUsdcBalance()"}`,
      );
    } catch (error) {
      console.log(`  ${token.label.padEnd(42)} lookup failed: ${(error as Error).message}`);
    }
  }
  console.log(`  ${"".padEnd(42)} ${"-".padStart(16)}`);
  console.log(`  ${"reported by the app as pUSD".padEnd(42)} ${money(appVisible).padStart(16)}`);
  console.log(`  ${"actually held across all four".padEnd(42)} ${money(total).padStart(16)}`);

  // --- open positions -----------------------------------------------------
  // Money that left the cash balance but has not come back is either resting in an order or has
  // become conditional tokens. This is the second case: shares of an outcome, worth $1 each if that
  // outcome wins and $0 otherwise, redeemable only after the market resolves.
  console.log(`\n=== CONDITIONAL TOKEN POSITIONS (on-chain ERC-1155) ===`);
  const ctf = new Contract(CONTRACTS.conditionalTokens, ctfAbi, provider);
  const tokenIds = new Set<string>();
  let pageKey: string | undefined;
  do {
    const params = new URLSearchParams({ owner: address, withMetadata: "false", pageSize: "100" });
    params.append("contractAddresses[]", CONTRACTS.conditionalTokens);
    if (pageKey)
      params.set("pageKey", pageKey);
    const response = await fetch(
      `https://polygon-mainnet.g.alchemy.com/nft/v3/${apiKey}/getNFTsForOwner?${params}`,
      { headers: { accept: "application/json" } },
    );
    if (!response.ok)
      throw new Error(`Alchemy NFT request failed: ${response.status} ${response.statusText}`);
    const data: any = await response.json();
    for (const nft of data.ownedNfts ?? [])
      tokenIds.add(BigInt(String(nft.tokenId)).toString());
    pageKey = data.pageKey || undefined;
  } while (pageKey);

  if (tokenIds.size === 0) {
    console.log("  none - the wallet holds no outcome shares.");
  } else {
    const ids = [...tokenIds];
    const balances: any[] = await ctf.balanceOfBatch(ids.map(() => address), ids);
    let shares = 0;
    for (let index = 0; index < ids.length; index++) {
      const size = Number(utils.formatUnits(balances[index], 6));
      if (size <= 0)
        continue;
      shares += size;
      console.log(`  token ${ids[index]}  ${size.toFixed(2)} shares`);
    }
    console.log(`  ${shares.toFixed(2)} shares total (each redeems for $1.00 if its outcome won)`);
  }

  // --- what the exchange thinks -------------------------------------------
  // The authority on whether the abandoned orders ever traded. Fills here that postdate the run are
  // orders that filled after the process died.
  console.log(`\n=== RECENT FILLS (Polymarket data API) ===`);
  try {
    const { data } = await axios.get("https://data-api.polymarket.com/trades", {
      params: { user: address, takerOnly: false, limit: 100, offset: 0 },
    });
    const trades: any[] = Array.isArray(data) ? data : [];
    if (trades.length === 0) {
      console.log("  none reported.");
    } else {
      let spent = 0;
      for (const trade of trades.slice(0, 40)) {
        const when = new Date(Number(trade.timestamp) * 1000).toISOString().replace("T", " ").slice(0, 19);
        const size = Number(trade.size ?? 0);
        const price = Number(trade.price ?? 0);
        spent += size * price;
        console.log(
          `  ${when}  ${String(trade.side ?? "?").padEnd(4)} ${size.toFixed(2).padStart(9)} @ ` +
          `${price.toFixed(3)}  ${money(size * price).padStart(12)}  ${trade.slug ?? trade.title ?? ""}`,
        );
      }
      console.log(`  ${trades.length} fills returned; notional shown above ${money(spent)}`);
    }
  } catch (error) {
    console.log(`  lookup failed: ${(error as Error).message}`);
  }

  console.log(`\n=== POSITIONS (Polymarket data API) ===`);
  try {
    const { data } = await axios.get("https://data-api.polymarket.com/positions", {
      params: { user: address, limit: 100 },
    });
    const positions: any[] = Array.isArray(data) ? data : [];
    if (positions.length === 0) {
      console.log("  none reported.");
    } else {
      for (const position of positions.slice(0, 40)) {
        console.log(
          `  ${String(position.slug ?? position.title ?? "?").padEnd(34)} ` +
          `size=${Number(position.size ?? 0).toFixed(2).padStart(9)} ` +
          `avg=${Number(position.avgPrice ?? 0).toFixed(3)} ` +
          `value=${money(Number(position.currentValue ?? 0))} ` +
          `redeemable=${position.redeemable ?? "?"}`,
        );
      }
    }
  } catch (error) {
    console.log(`  lookup failed: ${(error as Error).message}`);
  }
};

main().then(
  () => process.exit(0),
  error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
