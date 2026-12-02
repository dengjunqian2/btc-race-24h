// BTC 24h race bot — core-only with a half-drawdown guard.
//
// Strategy (written from the competition spec, no earlier entry read):
// - Core: 85% of the $1,000 starting capital goes long CBBTC on the first
//   tradable bar and is otherwise held. The 24h race only requires at least
//   one trade, so there is no sleeve: the paced round trips a 4h race needs
//   only pay ~26 bps per trip and lose money on average here.
// - Guard: the core is sold in two legs against the trailing 120-bar high
//   of closes. Leg 1 sells half the core when the close falls 1.5% below
//   that high; leg 2 sells the rest at 3.0% below it. The bot buys back to
//   85% of equity only when the close recovers 2% above the latest exit
//   price, so it never buys back into the same slide. The guard is what
//   keeps a falling race window from costing the whole core: on the frozen
//   dev window it fires once near the end, and on the reversed (falling)
//   window it cuts the loss from about -$27 to about -$7.
//
// Everything is deterministic: every decision is a pure function of the
// bars and fills seen so far. No wall clock, no randomness, no network,
// no files outside the repository. All arithmetic is integer (BigInt) on
// the harness's u64 price units.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
/** Core target weight, in basis points of equity. */
const CORE_BPS = 8500n;
/** Trailing-high lookback, in bars. */
const GUARD_WINDOW = 120;
/** Leg 1: sell half the core this far below the trailing high (bps). */
const EXIT1_BPS = 150n;
/** Leg 2: sell the rest this far below the trailing high (bps). */
const EXIT2_BPS = 300n;
/** Re-enter only this far above the latest exit price (bps). */
const BOUNCE_BPS = 200n;
/** Max slippage on every order, in bps from the latest close. */
const MAX_SLIP_BPS = 200;
/** Smallest buy, $1 in quote units (USDC has 6 decimals). */
const MIN_NOTIONAL = 1_000_000n;

/** Every close seen so far, newest last, as u64 price units. */
const closes: bigint[] = [];
let orderNo = 0;
/** True once leg 1 has filled (half the core sold, rest still held). */
let coreHalf = false;
/** True once leg 2 has filled (whole core sold). */
let coreOut = false;
/** Close at the latest exit leg that filled. */
let exitPrice = 0n;
/** A core buy awaiting its fill: its client id, and whether it is a re-entry. */
let pendingBuy: { id: string; reentry: boolean } | null = null;
/** A guard sell awaiting its fill: its client id, leg, and decision close. */
let pendingSell: { id: string; leg: 1 | 2; price: bigint } | null = null;

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

/** Highest close of the last GUARD_WINDOW bars (0 before the first bar). */
function trailHigh(): bigint {
  let hi = 0n;
  const from = Math.max(0, closes.length - GUARD_WINDOW);
  for (let i = from; i < closes.length; i++) {
    const c = closes[i] as bigint;
    if (c > hi) hi = c;
  }
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Settle the previous batch's orders from their fills before deciding.
    // A rejected order just clears its pending slot, so the next batch
    // retries while its condition still holds.
    for (const f of batch.fills) {
      if (pendingBuy !== null && f.client_id === pendingBuy.id) {
        const wasReentry = pendingBuy.reentry;
        pendingBuy = null;
        if (f.status === 'filled' && wasReentry) {
          coreOut = false;
          coreHalf = false;
        }
      }
      if (pendingSell !== null && f.client_id === pendingSell.id) {
        const leg = pendingSell.leg;
        const price = pendingSell.price;
        pendingSell = null;
        if (f.status === 'filled') {
          exitPrice = price;
          if (leg === 1) coreHalf = true;
          else {
            coreOut = true;
            coreHalf = false;
          }
        }
      }
    }

    const close = state.close(SYM);
    if (close === null) return [];
    closes.push(close);
    if (state.warmingUp) return [];

    const coreQty = state.positions.get(SYM)?.qty ?? 0n;
    const hi = trailHigh();
    const orders: OrderInput[] = [];

    // Guard leg 1: half out 1.5% below the trailing high.
    if (!coreOut && !coreHalf && coreQty > 0n && pendingSell === null
      && close * 10000n < hi * (10000n - EXIT1_BPS)) {
      const id = nextId('gx1-');
      orders.push({ side: 'sell', symbol: SYM, qty: coreQty / 2n, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
      pendingSell = { id, leg: 1, price: close };
      return orders;
    }

    // Guard leg 2: the rest out 3.0% below the trailing high.
    if (coreHalf && !coreOut && coreQty > 0n && pendingSell === null
      && close * 10000n < hi * (10000n - EXIT2_BPS)) {
      const id = nextId('gx2-');
      orders.push({ side: 'sell', symbol: SYM, qty: coreQty, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
      pendingSell = { id, leg: 2, price: close };
      return orders;
    }

    // Guard re-entry: only after a 2% bounce above the latest exit price,
    // back to 85% of equity.
    if ((coreOut || coreHalf) && exitPrice > 0n && pendingBuy === null
      && close * 10000n > exitPrice * (10000n + BOUNCE_BPS)) {
      const target = (state.equity * CORE_BPS) / 10000n;
      const current = state.value(SYM, coreQty);
      const want = target > current ? target - current : 0n;
      const notional = want < state.cash ? want : state.cash;
      if (notional >= MIN_NOTIONAL) {
        const id = nextId('ge-');
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
        pendingBuy = { id, reentry: true };
        return orders;
      }
    }

    // Core buy: 85% of cash while no core is held and the guard has not
    // taken it out. This fires on the first tradable bar; a rejected first
    // buy retries because pendingBuy clears on the rejection fill.
    if (coreQty === 0n && !coreOut && !coreHalf && pendingBuy === null) {
      const notional = (state.cash * CORE_BPS) / 10000n;
      if (notional >= MIN_NOTIONAL) {
        const id = nextId('core-');
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
        pendingBuy = { id, reentry: false };
      }
    }

    return orders;
  },
});
