import WebSocket from "ws";
import fs from "fs";
import path from "path";

const BTC_UP_TOKEN_ID = "92197188743182897941307969814360959050409383951281186921987102302243839926479";
const BTC_DOWN_TOKEN_ID = "10989669978655229201174172939886497253198145769712826226302940211079515659640";

const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

// Where to save orderbook snapshots (JSONL: one JSON object per line)
const OUTPUT_FILE = path.join(process.cwd(), "btc-updown-orderbook.jsonl");

// Simple helper to append a line safely
function appendLine(obj) {
  const line = JSON.stringify(obj);
  fs.appendFile(OUTPUT_FILE, line + "\n", (err) => {
    if (err) console.error("[FILE] Error writing:", err);
  });
}

// function subscribeAssets(ids) {
//   if (!ids.length) return;
//   const msg = {
//     type: "market",
//     assets_ids: ids,
//     custom_feature_enabled: true,
//   };
//   ws.send(JSON.stringify(msg));
//   ids.forEach((id) => activeAssetIds.add(id));
//   console.log("[WS] Subscribed assets:", ids);
// }

// function unsubscribeAssets(ids) {
//   if (!ids.length) return;
//   const msg = {
//     assets_ids: ids,
//     operation: "unsubscribe",
//   };
//   ws.send(JSON.stringify(msg));
//   ids.forEach((id) => activeAssetIds.delete(id));
//   console.log("[WS] Unsubscribed assets:", ids);
// }

export function startSubscribeOrderBook() {
  const ws = new WebSocket(WS_URL);

  ws.on("open", () => {
    console.log("[WS] Connected to Polymarket market channel");

    const subMsg = {
      type: "market",
      assets_ids: [BTC_UP_TOKEN_ID, BTC_DOWN_TOKEN_ID],
      // optional: enable extra events like best_bid_ask
      custom_feature_enabled: true,
    };

    ws.send(JSON.stringify(subMsg));
    console.log("[WS] Subscription sent:", subMsg);
  });

  ws.on("message", (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (e) {
      console.error("[WS] Failed to parse message:", e);
      return;
    }

    const eventType = data.event_type;

    // Filter only full orderbook snapshots
    if (eventType === "best_bid_ask") {
      console.log(`best_bid ${data.best_bid} best_ask ${data.best_ask} ${data.asset_id}`);
    }
    // if (eventType === "book") {
    //   // Example data shape (simplified):
    //   // {
    //   //   event_type: "book",
    //   //   asset_id: "0x..",
    //   //   bids: [[price, size], ...],
    //   //   asks: [[price, size], ...],
    //   //   ts: 1710001234
    //   // }

    //   const record = {
    //     ts: data.ts || Date.now(),
    //     asset_id: data.asset_id,
    //     bids: data.bids,
    //     asks: data.asks,
    //   };

    //   appendLine(record);

    //   console.log(
    //     `[BOOK] asset=${record.asset_id} bids=${record.bids.length} asks=${record.asks.length}`
    //   );
    //}

    // You can also inspect other event types if you want:
    // - price_change
    // - last_trade_price
    // - best_bid_ask
  });

  ws.on("error", (err) => {
    console.error("[WS] Error:", err.message);
  });

  ws.on("close", (code, reason) => {
    console.log("[WS] Closed:", code, reason.toString());
    // Optional: reconnect logic if you want this to run forever
    // setTimeout(start, 3000);
  });

  // Optional: keepalive PINGs
  const pingIntervalMs = 10000;
  const interval = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping();
    } else {
      clearInterval(interval);
    }
  }, pingIntervalMs);
}