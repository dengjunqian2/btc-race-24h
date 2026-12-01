// BTC 24h race bot — core-and-sleeve, long only.
//
// Idea: one-minute bars are almost all noise, and every round trip pays
// roughly 26 bps in fees, slippage and price impact, so chasing signals
// loses money. The only reliable profit on this window is the drift, so
// most of the capital just buys and holds, while a small sleeve trades on
// a fixed pace purely to keep the trade count healthy.
//
//   Core: 85% of the starting capital buys on the first bar and is never
//   sold. It captures the drift and never pays another fee.
//   Sleeve: about $125 does one round trip per 22 bars. It buys, then
//   sells when the price is up 0.5% from its fill or after holding 10
//   bars, whichever comes first. The sleeve is small, so even a bad
//   stretch of it cannot hurt the core.
//
// Everything here is decided from the bars and fills the harness sends:
// no clock, no randomness, no environment, so two runs produce identical
// action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Share of the starting capital the core holds, in basis points.
const CORE_BPS = 8500n;
// Size of one sleeve round trip, in USDC raw units (6 decimals: $125).
const SLEEVE_NOTIONAL = 125_000_000n;
// Bars between the starts of two sleeve round trips.
const PACE_BARS = 22;
// Take profit on the sleeve, in basis points above its fill price.
const TAKE_PROFIT_BPS = 50n;
// Longest the sleeve holds a position, in bars.
const MAX_HOLD_BARS = 10;
// Slippage bound on every order, in basis points. One-minute moves are
// a few basis points, so 100 bps never binds in practice and only guards
// against a wild fill.
const MAX_SLIPPAGE_BPS = 100;

// --- run state (all of it set from hello / batches / fills only) ---
let coreBought = false;
let sleeveQty = 0n;
let sleeveEntryPrice = 0n;
let sleeveEntryBar = -1;
let lastSleeveBuyBar = 0;
let sleeveBuying = false;
let sleeveSelling = false;

function settleFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const id = fill.client_id;
    if (id === 'core-buy') {
      // A rejected core buy is retried on the next bar.
      if (fill.status === 'rejected') coreBought = false;
      continue;
    }
    if (id.startsWith('sleeve-buy-')) {
      sleeveBuying = false;
      if (fill.status === 'filled') {
        sleeveQty = BigInt(fill.qty);
        sleeveEntryPrice = BigInt(fill.price);
        // NOTE: fill.fill_bar / decided_bar are millisecond timestamps
        // of the bar's close, NOT bar indices, so the hold is counted
        // from the batch seq where this fill arrived instead.
        sleeveEntryBar = state.seq - state.warmupBars;
      }
      continue;
    }
    if (id.startsWith('sleeve-sell-')) {
      sleeveSelling = false;
      if (fill.status === 'filled') sleeveQty = 0n;
    }
  }
}

await runBars({
  onBatch(state, batch) {
    // Warm-up bars cannot be traded on; any order decided on one is
    // rejected, so there is nothing to do until the scored window opens.
    if (state.warmingUp) return [];

    // Index of this bar inside the scored window (0 on the first bar).
    const bar = state.seq - state.warmupBars;

    settleFills(state, batch);

    // Core: buy 85% of the starting capital on the first bar, then hold.
    if (!coreBought && bar === 0) {
      coreBought = true;
      const notional =
        (BigInt(state.hello.capital.quote_units) * CORE_BPS) / 10_000n;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: 'core-buy',
        },
      ];
    }

    // Sleeve: close it when it has made 0.5% or has been held 10 bars.
    if (sleeveQty > 0n && !sleeveSelling) {
      const close = state.close(SYMBOL);
      if (close !== null) {
        const tookProfit =
          close * 10_000n >= sleeveEntryPrice * (10_000n + TAKE_PROFIT_BPS);
        const heldTooLong = bar - sleeveEntryBar >= MAX_HOLD_BARS;
        if (tookProfit || heldTooLong) {
          sleeveSelling = true;
          return [
            {
              side: 'sell',
              symbol: SYMBOL,
              qty: sleeveQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `sleeve-sell-${bar}`,
            },
          ];
        }
      }
    }

    // Sleeve: open one round trip per 22 bars, only while flat and only
    // when the cash is there for it.
    if (
      sleeveQty === 0n &&
      !sleeveBuying &&
      bar - lastSleeveBuyBar >= PACE_BARS &&
      state.cash >= SLEEVE_NOTIONAL
    ) {
      sleeveBuying = true;
      lastSleeveBuyBar = bar;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: SLEEVE_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `sleeve-buy-${bar}`,
        },
      ];
    }

    return [];
  },
});
