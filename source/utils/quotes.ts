import { BUY_SIDE, SELL_SIDE } from "../models/enums";

type PriceFeed = { getPriceByAssetId(assetId: string, side: string): number };

/**
 * Best bid and best ask from the shared price feed.
 *
 * Polymarket's price feed is keyed the opposite way from how it reads: `BUY` returns the best bid
 * and `SELL` the best ask, which was checked against live order books. Reading `BUY` as "the price
 * to buy at" priced taker buys off the bid, so they could not fill across a spread, and priced maker
 * buys off the ask, so the exchange rejected them as crossing. Strategies read quotes through these
 * two helpers so that mapping lives in exactly one place.
 *
 * Both return the feed's raw value: -1 when the token is not being polled and 0 when that side of
 * the book is empty.
 */
export const getBestBid = (feed: PriceFeed, tokenId: string): number =>
  feed.getPriceByAssetId(tokenId, BUY_SIDE);

export const getBestAsk = (feed: PriceFeed, tokenId: string): number =>
  feed.getPriceByAssetId(tokenId, SELL_SIDE);
