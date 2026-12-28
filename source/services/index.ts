import * as fs from 'fs';

import { logger } from '../monitor/logger';

export const TICK_DIR_NAME = './tick';
export const MAX_TICK_COUNT = 10;
export const MAX_BAR_COUNT = 1000;

fs.mkdir(TICK_DIR_NAME, { recursive: true }, error => {});

export const saveQuoteData = (exchange: string, tradeType: string, symbol: string, data: string) => {
  const date = new Date();
  const fileName = getFileName(exchange, tradeType, symbol, date);
  const line = `${date.getTime()},${data}\r\n`

  fs.appendFile(fileName, line, error => {
    if (error)
      logger.error(`tick save error! ${symbol} `, error);
  });
}

const getFileName = (exchangeCode:string, tradeType: string, symbol:string, date:Date) => {
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = date.getUTCDate().toString().padStart(2, '0');

  return `${TICK_DIR_NAME}/${exchangeCode}/${tradeType}/${symbol}/${exchangeCode}_${symbol}_${tradeType}_tick_${date.getUTCFullYear()}-${month}-${day}.csv`;
}
