export const limitOrderSizeByUsdc = (
  requestedSize: number,
  price: number,
  maxUsdcSize: number,
  sizeDecimals: number = 1,
): number => {
  if (!Number.isFinite(requestedSize) || requestedSize <= 0)
    return 0;
  if (!Number.isFinite(price) || price <= 0)
    throw new Error(`Order price must be positive; received ${price}`);
  if (!Number.isFinite(maxUsdcSize) || maxUsdcSize < 0)
    throw new Error(`maxSingleTradeUsdcSize must be zero or positive; received ${maxUsdcSize}`);
  if (maxUsdcSize === 0)
    return requestedSize;

  const scale = Math.pow(10, sizeDecimals);
  const maxSize = Math.floor((maxUsdcSize / price + 1e-9) * scale) / scale;
  let limitedSize = Math.min(requestedSize, maxSize);

  // Protect the limit from floating-point edge cases at an exact boundary.
  if (limitedSize * price > maxUsdcSize + 1e-9)
    limitedSize = Math.max(0, (Math.floor(limitedSize * scale) - 1) / scale);

  return limitedSize;
};

type BookLevel = { price: string | number; size: string | number };

/**
 * Largest BUY within both the share target and the USDC cap, priced at the deepest ask level it
 * needs rather than at the slippage bound.
 *
 * Capping a limit order at the slippage bound assumes every share costs that bound. On a 1c token
 * with 4c of slippage that cut a 500-share copy to 120 shares while the book offered all 500 at 1c.
 * Pricing at the deepest level needed keeps the cap enforced by the exchange: nothing fills above
 * the limit, so size times limit still bounds the spend. Returns null when nothing is offered at or
 * below the bound.
 */
export const planCappedBuy = (
  asks: BookLevel[],
  requestedSize: number,
  limitPrice: number,
  maxUsdcSize: number,
  sizeDecimals: number = 1,
): { size: number; price: number } | null => {
  const scale = Math.pow(10, sizeDecimals);
  const levels = asks
    .map(level => ({ price: Number(level.price), size: Number(level.size) }))
    .filter(level =>
      Number.isFinite(level.price) && level.price > 0 && level.price <= limitPrice + 1e-9 &&
      Number.isFinite(level.size) && level.size > 0)
    .sort((left, right) => left.price - right.price);

  let available = 0;
  let best: { size: number; price: number } | null = null;
  for (const level of levels) {
    available += level.size;
    const reachable = Math.floor((Math.min(requestedSize, available) + 1e-9) * scale) / scale;
    const size = limitOrderSizeByUsdc(reachable, level.price, maxUsdcSize, sizeDecimals);
    if (best == null || size > best.size + 1e-9)
      best = { size, price: level.price };
    // Once the target is reachable, deeper levels only cost more per share and cannot raise the size.
    if (available >= requestedSize)
      break;
  }
  return best != null && best.size > 0 ? best : null;
};
