import { getFullSlugName, getTimeframeSeconds } from "../utils/utilsHelper";

const FUTURE_MARKET_COUNT = 2;

export const getDesiredMarketSlugs = (
  prefixes: string[],
  now: number,
  futureMarketCount: number = FUTURE_MARKET_COUNT,
): Set<string> => {
  const desiredSlugs = new Set<string>();

  for (const prefix of prefixes) {
    const timeframe = getTimeframeSeconds(prefix);
    if (timeframe <= 0)
      throw new Error(`Unsupported market slug prefix: ${prefix}`);

    const timestamp = prefix.includes("-4h")
      ? now - ((now - 3600) % timeframe)
      : now - (now % timeframe);
    for (let offset = 0; offset <= futureMarketCount; offset++)
      desiredSlugs.add(getFullSlugName(prefix, timestamp + offset * timeframe));
  }

  return desiredSlugs;
};
