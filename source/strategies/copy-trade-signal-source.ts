/**
 * Where copy-trade detects follower trades. This module has no runtime dependencies so option
 * parsing can validate the value without loading the strategy and its network services.
 *
 * `mempool` sees the settlement transaction before it is mined but streams all exchange traffic,
 * which is expensive. `logs` streams only the followers' own fills at block inclusion. `rtds` uses
 * Polymarket's free trade feed, about 0.7s later. `logs+rtds` runs both and copies whichever
 * reports a fill first, so each covers an outage of the other.
 */
export const COPY_TRADE_SIGNAL_SOURCES = ["mempool", "logs", "rtds", "logs+rtds"] as const;
export type CopyTradeSignalSource = typeof COPY_TRADE_SIGNAL_SOURCES[number];
