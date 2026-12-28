
import * as fs from 'fs';

import { logger } from "../monitor/logger";

const NULL_PARAM = "null";

export const floorDate = (date: number, timeframe: number): number => {
  const seconds = date / 1000;
  return seconds - (seconds % timeframe);
}

export const epochToDate = epoch => {
  if (epoch < 10000000000) {  
    epoch *= 1000;
  }

  epoch = epoch + (new Date().getTimezoneOffset() * -1);
  
  return new Date(epoch);
}

export const getCurrentTimeString = () => convertDateToString(new Date());

export const convertDateToString = (dateTime: Date) => {
  const year = dateTime.getFullYear();
  const month = (dateTime.getMonth() + 1).toString().padStart(2, '0');
  const day = dateTime.getDate().toString().padStart(2, '0');
  const hours = dateTime.getHours().toString().padStart(2, '0');
  const minutes = dateTime.getMinutes().toString().padStart(2, '0');
  const seconds = dateTime.getSeconds().toString().padStart(2, '0');

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

export const isEmptyParam = (param: string) => param == "" || param.toLowerCase() == NULL_PARAM;

export const getTimeframeSeconds = (slugPrefix: string): number => {
  if (slugPrefix.includes("-5m")) return 5 * 60;
  if (slugPrefix.includes("-15m")) return 15 * 60;
  if (slugPrefix.endsWith("up-or-down")) return 60 * 60;
  if (slugPrefix.includes("-4h")) return 4 * 60 * 60;
  if (slugPrefix.endsWith("up-or-down-on")) return 24 * 60 * 60;``

  return 0;
}

export const getFullSlugName = (slugPrefix: string, timestamp: number): string => {
  if (slugPrefix.includes("-5m") || slugPrefix.includes("-15m") || slugPrefix.includes("-4h"))
    return `${slugPrefix}-${timestamp}`;
  if (slugPrefix.endsWith("up-or-down"))
    return `${slugPrefix}-${epochToPolymarketFormat(timestamp, `et`)}`;
  if (slugPrefix.endsWith("up-or-down-on"))
    return `${slugPrefix}-${epochToPolymarketFormat(timestamp, `utc`, true)}`;

  return "";
}

export const epochToPolymarketFormat = (
  epochSeconds: number,
  timezone: 'et' | 'pt' | 'utc' = 'et',
  onlyDate: boolean = false
): string => {
  const date = epochToDate(epochSeconds);
  
  // Get timezone offset
  let offset = 0;
  switch (timezone.toLowerCase()) {
    case 'et':
      offset = -5; // EST (or -4 for EDT, but simplified)
      break;
    case 'pt':
      offset = -8; // PST (or -7 for PDT, but simplified)
      break;
    case 'utc':
      offset = 0;
      break;
  }
  
  // Adjust for timezone
  const localDate = new Date(date.getTime() + offset * 60 * 60 * 1000);
  
  const months = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
  ];
  
  const month = months[localDate.getUTCMonth()];
  const day = localDate.getUTCDate();
  let hour = localDate.getUTCHours();
  const ampm = hour >= 12 ? 'pm' : 'am';
  hour = hour % 12 || 12;
  
  return onlyDate ? `${month}-${day}` : `${month}-${day}-${hour}${ampm}-${timezone.toLowerCase()}`;
}

export const delay = (ms: number) => {
  return new Promise (resolve => setTimeout(resolve, ms));
}

export const normalizePriceToTick = (price: number, tickSize: number | string, side: string): number => {
  const tick = Number(tickSize);
  if (!Number.isFinite(price) || !Number.isFinite(tick) || tick <= 0)
    throw new Error(`Invalid price or tick size. price=${price} tickSize=${tickSize}`);

  let precision = 0;
  while (precision < 10) {
    const scaledTick = tick * Math.pow(10, precision);
    if (Math.abs(scaledTick - Math.round(scaledTick)) < 1e-9)
      break;
    precision++;
  }

  const ratio = price / tick;
  const tickCount = side === "BUY"
    ? Math.ceil(ratio - 1e-9)
    : Math.floor(ratio + 1e-9);

  const normalized = Number((tickCount * tick).toFixed(precision));
  const minPrice = tick;
  const maxPrice = Number((1 - tick).toFixed(precision));
  return Math.min(maxPrice, Math.max(minPrice, normalized));
}

export const cloneData = (data: any) => {
  return JSON.parse(JSON.stringify(data));
}

export const createDir = (path: string) => {
  fs.mkdir(path, { recursive: true }, error => {
    if (error) {
      logger.error(`createDir error! ${path}`, error);
    }
  });
}

export const convertToBiananceTimeframeToString = (timeframe: number) => {
  switch (timeframe) {
    case 60: return '1m';
    case 300: return '5m';
    case 900: return '15m';
    case 1800: return '30m';
    case 3600: return '1h';
    case 7200: return '2h';
    case 14400: return '4h';
    case 21600: return '6h';
    case 43200: return '12h';
    case 86400: return '1d';
  }
}
