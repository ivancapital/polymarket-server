import assert from "assert";
import { BigNumber } from "ethers";
import { deriveV2FollowerFills } from "../utils/contract";

const TARGET = "0xc2ad03f79ca3f3c17d8c7de2612ce0c89b7d40ed";
const OTHER = "0x1111111111111111111111111111111111111111";
const TOKEN_UP = "101";
const TOKEN_DOWN = "202";
const units = (value: string | number) => BigNumber.from(Math.round(Number(value) * 1_000_000));
const order = ({
  maker = OTHER,
  signer = OTHER,
  tokenId = TOKEN_UP,
  makerAmount,
  takerAmount,
  side,
}: {
  maker?: string;
  signer?: string;
  tokenId?: string;
  makerAmount: string | number;
  takerAmount: string | number;
  side: 0 | 1;
}) => ({
  maker,
  signer,
  tokenId: BigNumber.from(tokenId),
  makerAmount: units(makerAmount),
  takerAmount: units(takerAmount),
  side,
});
const closeTo = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${actual} to equal ${expected}`);

// Incident tx 0x356918...: the followed wallet was a maker buying 200
// shares for 106 USDC. A later quote of 0.35 must not inflate this to 302.86.
{
  const makerOrder = order({
    maker: TARGET,
    makerAmount: 106,
    takerAmount: 200,
    side: 0,
  });
  const fills = deriveV2FollowerFills({
    takerOrder: order({ makerAmount: 200, takerAmount: 106, side: 1 }),
    makerOrders: [makerOrder],
    makerFillAmounts: [units(106)],
    takerFillAmount: units(200),
  }, [TARGET]);

  assert.equal(fills.length, 1);
  assert.equal(fills[0].role, "maker");
  closeTo(fills[0].size, 200);
  closeTo(fills[0].usdcSize, 106);
  closeTo(fills[0].price, 0.53);
}

// A taker BUY can match a BUY for the complementary outcome. The target pays
// the remainder of the $1 complete set: 5 - 1.9 = 3.1 USDC for 5 shares.
{
  const fills = deriveV2FollowerFills({
    takerOrder: order({ maker: TARGET, makerAmount: 3.1, takerAmount: 5, side: 0 }),
    makerOrders: [order({ tokenId: TOKEN_DOWN, makerAmount: 1.9, takerAmount: 5, side: 0 })],
    makerFillAmounts: [units(1.9)],
    takerFillAmount: units(3.1),
  }, [TARGET]);

  assert.equal(fills.length, 1);
  assert.equal(fills[0].role, "taker");
  closeTo(fills[0].size, 5);
  closeTo(fills[0].usdcSize, 3.1);
  closeTo(fills[0].price, 0.62);
}

// Incident tx 0xbafd...: four complementary maker fills produce exactly
// 100 target shares for 74.3137 USDC.
{
  const makerOrders = [
    order({ tokenId: TOKEN_DOWN, makerAmount: 26, takerAmount: 100, side: 0 }),
    order({ tokenId: TOKEN_DOWN, makerAmount: 1.25, takerAmount: 5, side: 0 }),
    order({ tokenId: TOKEN_DOWN, makerAmount: 5, takerAmount: 20, side: 0 }),
    order({ tokenId: TOKEN_DOWN, makerAmount: 3.475, takerAmount: 13.9, side: 0 }),
  ];
  const fills = deriveV2FollowerFills({
    takerOrder: order({ maker: TARGET, makerAmount: 74.3137, takerAmount: 100, side: 0 }),
    makerOrders,
    makerFillAmounts: [units(17.8438), units(0.715), units(5), units(2.1275)],
    takerFillAmount: units(74.3137),
  }, [TARGET]);

  assert.equal(fills.length, 1);
  closeTo(fills[0].size, 100);
  closeTo(fills[0].usdcSize, 74.3137);
  closeTo(fills[0].price, 0.743137);
}

// Every matching maker order is emitted; the old findIndex implementation
// silently discarded all matches after the first one.
{
  const fills = deriveV2FollowerFills({
    takerOrder: order({ makerAmount: 30, takerAmount: 15, side: 1 }),
    makerOrders: [
      order({ maker: TARGET, makerAmount: 5, takerAmount: 10, side: 0 }),
      order({ signer: TARGET, makerAmount: 10, takerAmount: 20, side: 0 }),
    ],
    makerFillAmounts: [units(5), units(10)],
    takerFillAmount: units(30),
  }, [TARGET]);

  assert.deepEqual(fills.map(fill => fill.orderIndex), [1, 2]);
  closeTo(fills.reduce((sum, fill) => sum + fill.size, 0), 30);
  closeTo(fills.reduce((sum, fill) => sum + fill.usdcSize, 0), 15);
}

console.log("V2 follower fill tests passed");
