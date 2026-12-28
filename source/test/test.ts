import * as fs from 'fs';

import { ProfitSummary, TradeSignal } from "../models/trade";
import { logger } from '../monitor/logger';
import { PolyMarketClient } from '../services/polymarket';
import { delay, getFullSlugName, getTimeframeSeconds } from '../utils/utilsHelper';
import { OrderType } from '@polymarket/client';
import axios from 'axios';

export const analyzeTrades = async (client: PolyMarketClient, slugs: string[], address): Promise<void> => {
  for (const slug of slugs) {
    try {
      const market = await client.getMarketBySlug(slug);
      const trades = await client.getAllTrades(address, market.conditionId);
      const fileName = `trades_${slug}_${address}.csv`;

      saveTradesToFile(fileName, trades);

      console.log(`saving trades... ${fileName} trades=`, trades.length);
    } catch (error) {
      console.log(`[analyzeTrades] error`, error);
    }
  }
}

export const saveTradesToFile = (fileName: string, trades) => {
  for (const item of trades) {
    const signal: TradeSignal = {
      id: item.transactionHash,
      source: item.source ?? item.proxyWallet ?? item.user ?? "",
      slug: item.slug,
      conditionId: item.conditionId,
      assetId: "",
      outcome: item.outcome,
      outcomeIndex: item.outcomeIndex,
      side: item.side,
      usdcSize: item.size * item.price,
      size: item.size,
      price: item.price,
      timestamp: item.timestamp
    }

    var line = '';
    if (!fs.existsSync(fileName))
      line = `hash,slug,conditionId,user,outcome,side,usdcSize,size,price,timestamp\r\n`;

    line += `${signal.id},${signal.slug},${signal.conditionId},${item.proxyWallet},${signal.outcome},${signal.side},${signal.usdcSize},${signal.size},${signal.price},${signal.timestamp}\r\n`;

    fs.appendFileSync(fileName, line);  
  }
}

const roundByTimeframe = (slugPrefix: string, timestamp: number, timeframe: number) => {
  if (slugPrefix.includes("-4h"))
    return timestamp - ((timestamp - 3600) % timeframe); // 1 hour offset of 4h events
  else
    return timestamp - (timestamp % timeframe);
}

export const getClosedPositions = async(address: string, conditionId: string) => {
  const url = `https://data-api.polymarket.com/closed-positions?limit=10&sortDirection=ASC&user=${address}&market=${conditionId}`;
  const response = await axios.get(url);
  
  return response.data;
}

export const compareExecution = async(client: PolyMarketClient, slugPrefixes: string[], orgAddress: string, followingAddress: string, 
  start: number = 0, end: number = 0, count: number = 100): Promise<void> => {

  const now = Math.round(new Date().getTime() / 1000);
  for (const slugPrefix of slugPrefixes) {
    const timeframe = getTimeframeSeconds(slugPrefix);
    const startTime = start != 0 ? roundByTimeframe(slugPrefix, start, timeframe) : roundByTimeframe(slugPrefix, now, timeframe) - timeframe * count;
    const endTime = end != 0 ? roundByTimeframe(slugPrefix, end, timeframe) : Math.min(roundByTimeframe(slugPrefix, now, timeframe), startTime + timeframe * count);
    const fileName1 = `profit_summary_${slugPrefix}_${orgAddress}_${startTime}_${endTime}.csv`;
    const fileName2 = `profit_summary_${slugPrefix}_${followingAddress}_${startTime}_${endTime}.csv`;
    var index = 0;
    var totalPnl1 = 0, totalPnl2 = 0;    
    for (var time = startTime; time <= endTime; time += timeframe) {
      const slugName = getFullSlugName(slugPrefix, time);
      try {
        const summary1 = await client.analyzeProfit(slugName, orgAddress);
        const closedPositions1 = await getClosedPositions(orgAddress, summary1.conditionId);
        totalPnl1 += summary1.totalPnl;
        saveSummary(fileName1, summary1, closedPositions1);

        const summary2 = await client.analyzeProfit(slugName, followingAddress);
        const closedPositions2 = await getClosedPositions(followingAddress, summary2.conditionId);
        totalPnl2 += summary2.totalPnl;
        saveSummary(fileName2, summary2, closedPositions2);

        console.log(`${++index} ${slugName} ${orgAddress.substring(0, 6)} profit=${summary1.totalPnl.toFixed(1)} totalPnl=${totalPnl1.toFixed(1)}`);
        console.log(`${index} ${slugName} ${followingAddress.substring(0, 6)} profit=${summary2.totalPnl.toFixed(1)} totalPnl=${totalPnl2.toFixed(1)} ${Math.round(summary2.totalPnl / summary1.totalPnl * 100)}% \r\n`);
      } catch (error) {
        logger.error(`[compareExecution] error=`, error);
      }

      await delay(500);
    }
  }
}

export const analyzeProfit = async (client: PolyMarketClient, slugPrefixes: string[], address: string, start: number = 0, end: number = 0, count: number = 100): Promise<void> => {
  const now = Math.round(new Date().getTime() / 1000);
  for (const slugPrefix of slugPrefixes) {
    const timeframe = getTimeframeSeconds(slugPrefix);
    const startTime = start != 0 ? roundByTimeframe(slugPrefix, start, timeframe) : roundByTimeframe(slugPrefix, now, timeframe) - timeframe * count;
    const endTime = end != 0 ? roundByTimeframe(slugPrefix, end, timeframe) : Math.min(roundByTimeframe(slugPrefix, now, timeframe), startTime + timeframe * count);
    var index = 0;
    for (var time = startTime; time <= endTime; time += timeframe) {
      const slugName = getFullSlugName(slugPrefix, time);
      try {
        const summary = await client.analyzeProfit(slugName, address);
        const closedPositions = await getClosedPositions(address, summary.conditionId);
        saveSummary(`profit_summary_${slugPrefix}_${address}.csv`, summary, closedPositions);

        console.log(`${++index} ${address.substring(0, 6)} ${slugName} outcome=${summary.outcome} profit=${summary.totalPnl}`);
      } catch (error) {
        logger.error(`[analyzeProfit] error=`, error);
      }

      await delay(1000);
    }
  }
}

export const saveSummary = (fileName: string, summary: ProfitSummary, closedPositions) => {
  var line = '';
  if (!fs.existsSync(fileName))
    line = `slug,conditionId,outcome,upBoughtSize,upBoughtUsdcSize,upBoughtPnl,downBoughtSize,downBoughtUsdcSize,downBoughtPnl,totalPnl,maxUsdcSize,realUpBoughtSize,avgUpPrice,realUpPnl,curUpPrice,realDownBoughtSize,avgDownPrice,realDownPnl,curDownPrice,realTotalPnl\r\n`;
  
  var upPosition = closedPositions.find(p => p.outcomeIndex == 0);
  var downPosition = closedPositions.find(p => p.outcomeIndex == 1);

  if (!upPosition) {
    upPosition = {
      totalBought: 0,
      avgPrice: 0,
      realizedPnl: 0,
      curPrice: 0,
    }
  }

  if (!downPosition) {
    downPosition = {
      totalBought: 0,
      avgPrice: 0,
      realizedPnl: 0,
      curPrice: 0,
    }
  }

  line += `${summary.slug},${summary.conditionId},${summary.outcome},${summary.upBoughtSize},${summary.upBoughtUsdcSize},${summary.upBoughtPnl},${summary.downBoughtSize},${summary.downBoughtUsdcSize},${summary.downBoughtPnl},${summary.totalPnl},${summary.maxUsdcSize},${upPosition?.totalBought},${upPosition?.avgPrice},${upPosition?.realizedPnl},${upPosition?.curPrice},${downPosition?.totalBought},${downPosition?.avgPrice},${downPosition?.realizedPnl},${downPosition?.curPrice},${upPosition?.realizedPnl+downPosition?.realizedPnl}\r\n`;

  fs.appendFileSync(fileName, line); 
}

export const analyzePositions = async (client: PolyMarketClient, slugPrefixes: string[], start: number = 0, end: number = 0, count: number = 100, minPnl: number = 0): Promise<void> => {
  const now = Math.round(new Date().getTime() / 1000);
  for (const slugPrefix of slugPrefixes) {
    const timeframe = getTimeframeSeconds(slugPrefix);
    const startTime = start != 0 ? roundByTimeframe(slugPrefix, start, timeframe) : roundByTimeframe(slugPrefix, now, timeframe) - timeframe * count;
    const endTime = end != 0 ? roundByTimeframe(slugPrefix, end, timeframe) : Math.min(roundByTimeframe(slugPrefix, now, timeframe), startTime + timeframe * count);
    var index = 0;
    for (var time = startTime; time <= endTime; time += timeframe) {
      const slugName = getFullSlugName(slugPrefix, time);
      try {
        const market = await client.getMarketBySlug(slugName);
        const positions = await client.getAllPositionsBySlug(market.conditionId);

        for (const position of positions) {
          if (position.totalPnl >= minPnl)
            savePositions(`positions_${slugPrefix}_${startTime}_${endTime}.csv`, slugName, position);
        }

        console.log(`${++index} ${slugName} position count=${positions.length}`);
      } catch (error) {
        logger.error(`[analyzeProfit] error=`, error);
      }

      await delay(1000);
    }
  }
}

export const savePositions = (fileName: string, slug: string, position) => {
  var line = '';
  if (!fs.existsSync(fileName))
    line = `wallet,name,slug,conditionId,outcome,usdcSize,totalBought,avgPrice,currentValue,totalPnl\r\n`;
  
  line += `${position.proxyWallet},${position.name},${slug},${position.conditionId},${position.outcome},${position.totalBought * position.avgPrice},${position.totalBought},${position.avgPrice},${position.currentValue},${position.totalPnl}\r\n`;

  fs.appendFileSync(fileName, line); 
}

export const orderTest = async(client: PolyMarketClient) => {
  const slug = "btc-updown-5m-1786739100";
  const market = await client.getMarketBySlug(slug);
  const tickSize = market.orderPriceMinTickSize;
  const tokenId = market.clobTokenIds[1];
  const buyResponse = await client.executeOrder({
    tokenId: tokenId,
    price: 0.75,
    side: "BUY",
    size: 10,
    tickSize: tickSize,
    orderType: OrderType.GTC,
    postOnly: false      
  });
  // const buyResponse = await client.executeMarketOrder({
  //   tokenId: tokenId,
  //   side: "BUY",
  //   amount: 90,
  //   tickSize: tickSize,
  //   orderType: OrderType.FOK,
  //   postOnly: false
  // });

  console.log(`buyResponse`, buyResponse);

  // await delay(5 * 1000);

  // const sellResponse = await client.executeOrder({
  //   tokenId: tokenId,
  //   price: 0.41,
  //   side: "SELL",
  //   size: 5,
  //   tickSize: tickSize,
  //   orderType: OrderType.GTC,
  //   deferExec: false,
  //   postOnly: false
  // });
  // const sellResponse = await client.executeMarketOrder({
  //   tokenId: tokenId,
  //   side: "SELL",
  //   amount: 3.5,
  //   tickSize: tickSize,
  //   orderType: OrderType.FOK,
  //   postOnly: false      
  // });

  // console.log(`sellResponse`, sellResponse);
}

export const detectWhales = async(client: PolyMarketClient, slugs: string[]) => {
  for (const slug of slugs) {
     
  }
}
