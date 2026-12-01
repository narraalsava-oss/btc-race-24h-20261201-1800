// ZDIP — a snap-back bot for the 24h BTC race (btc-race-24h-20261201-1800).
//
// The idea, in one line: Bitcoin's 1-minute price snaps back to its slow
// mean far more often than it keeps falling, so buy the dips below that mean
// in tranches, and sell back at the mean. Three choices make it different
// from a plain dip-buyer:
//
//   1. The reference is a slow EMA of closes (360 bars = 6 hours), not a
//      rolling high. In a slow grind down the EMA falls WITH the price, so
//      the distance-to-mean shrinks and the bot stops buying: it never
//      averages down into a grind. In a sharp V-drop the EMA stays high, the
//      distance spikes, and the bot buys big.
//   2. Tranches are sized by how far below the mean the price is
//      (10/20/30/40% of equity at 80/150/220/300 bps below the EMA), so a
//      shallow dip costs little and a deep one deploys everything.
//   3. The exit is the mean itself: sell half the position when the close
//      climbs back to the EMA, sell the rest when the mean is reclaimed
//      again (or the trade goes stale / hits its take-profit). No
//      stop-loss: the position is small when the dip is shallow, and the
//      stagnation exit (500 bars with no new fill while underwater) plus the
//      1200-bar max hold cap the downside instead.
//
// Everything is deterministic: float64 EMA math in a fixed order, integer
// (BigInt) money math, no clock, no randomness, no environment reads. The
// bot answers every batch with exactly one reply and never sends more than
// one order per batch.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** The slow mean: EMA over 6 hours of 1-minute closes. */
const EMA_SPAN = 360;
/** Distance below the EMA (bps) at which each tranche fires. */
const TRANCHE_Z_BPS = [80, 150, 220, 300];
/** Share of equity each tranche spends, in percent. Sums to 100%. */
const TRANCHE_PCT = [10, 20, 30, 40];
/** Take-profit vs the episode's weighted average entry price (bps). */
const TP_BPS = 250;
/** Stagnation exit: bars since the last fill after which an underwater
 *  position is closed, even without a mean reversion. */
const STAG_BARS = 500;
/** Max hold: bars from the first fill of an episode. */
const MAX_HOLD_BARS = 1200;
/** Re-arm after an exit: wait this many bars AND for the price to be back
 *  near the mean (z below REARM_Z_BPS) before a new episode. */
const REARM_BARS = 240;
const REARM_Z_BPS = 50;
/** Slippage cap on every order, measured from the latest close (bps). */
const MAX_SLIPPAGE_BPS = 300;
const BPS = 10_000n;
const PRICE_DIV = 10n ** 7n; // raw price -> micro-USDC per satoshi

interface Lot {
  qty: bigint;
  fillPx: bigint; // raw fill price per satoshi
}

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): number | null {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return e.value;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    let sum = 0;
    for (const c of e.warm) sum += c;
    e.value = sum / e.span;
  }
  return e.value;
}

// --- episode state (one episode = one dip, from first tranche to exit) ---
const ema: Ema = { span: EMA_SPAN, warm: [], value: null };
const lots: Lot[] = [];
const trancheBought = TRANCHE_Z_BPS.map(() => false);
let barIndex = -1; // counts CBBTC bars seen (0-based, like the replay)
let firstFillBar: number | null = null;
let lastFillBar: number | null = null;
let lastExitBar = -1_000_000_000;
let armed = true;
let halfSold = false;

function avgEntry(): bigint | null {
  let q = 0n;
  let c = 0n;
  for (const l of lots) {
    q += l.qty;
    c += l.qty * l.fillPx;
  }
  return q === 0n ? null : c / q;
}

function resetEpisode(): void {
  lots.length = 0;
  for (let k = 0; k < trancheBought.length; k++) trancheBought[k] = false;
  firstFillBar = null;
  lastFillBar = null;
  lastExitBar = barIndex;
  armed = false;
  halfSold = false;
}

/** One tranche buy, if the cash covers the minimum notional. */
function trancheBuy(state: BarsState, k: number, close: bigint): BuyInput | null {
  trancheBought[k] = true;
  const equity = state.cash + (state.positions.get(SYMBOL)?.qty ?? 0n) * close / PRICE_DIV;
  let amount = (equity * BigInt(TRANCHE_PCT[k])) / 100n;
  if (amount > state.cash) amount = state.cash;
  if (amount < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // CBBTC absent this minute: nothing to do
    barIndex += 1;
    const close = BigInt(bar.c);

    // Fold this batch's fills into the lot book (filled buys append a lot,
    // filled sells remove FIFO; rejections change nothing).
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      if (f.side === 'buy') {
        lots.push({ qty: BigInt(f.qty), fillPx: BigInt(f.price) });
        if (firstFillBar === null) firstFillBar = barIndex;
        lastFillBar = barIndex;
      } else {
        let left = BigInt(f.qty);
        while (left > 0n && lots.length > 0) {
          const first = lots[0]!;
          const take = first.qty < left ? first.qty : left;
          first.qty -= take;
          left -= take;
          if (first.qty === 0n) lots.shift();
        }
      }
    }

    // Step the EMA on every bar, warm-up batches included, so the mean is
    // seeded by the time trading opens; send no order while warming up.
    const mean = emaStep(ema, Number(close));
    if (state.warmingUp) return [];
    if (mean === null) return []; // EMA still seeding (first 360 bars)

    // Distance below the mean, in bps (negative when above it).
    const z = ((mean - Number(close)) / mean) * 10_000;
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;

    if (heldQty > 0n) {
      const entry = avgEntry();
      const backAtMean = Number(close) >= mean;
      const atTakeProfit = entry !== null && close * BPS >= entry * (BPS + BigInt(TP_BPS));
      const stagnant =
        lastFillBar !== null && barIndex - lastFillBar >= STAG_BARS && entry !== null && close < entry;
      const tooLong = firstFillBar !== null && barIndex - firstFillBar >= MAX_HOLD_BARS;

      // Half out at the mean: bank part of the snap-back, let the rest ride
      // until the mean is reclaimed again (or the trade goes stale).
      if (backAtMean && !halfSold && !atTakeProfit) {
        halfSold = true;
        const half = heldQty / 2n;
        if (half > 0n && state.value(SYMBOL, half) >= BigInt(state.hello.fees.min_notional_quote_units)) {
          return [{ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
      }
      if (backAtMean || atTakeProfit || stagnant || tooLong) {
        resetEpisode();
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      // Still in the episode: a deeper dip fills the next tranche.
      for (let k = 0; k < TRANCHE_Z_BPS.length; k++) {
        if (!trancheBought[k] && z >= TRANCHE_Z_BPS[k]) {
          const order = trancheBuy(state, k, close);
          return order === null ? [] : [order];
        }
      }
      return [];
    }

    // Flat: re-arm only once the price is back near the mean.
    if (!armed) {
      if (barIndex - lastExitBar >= REARM_BARS && z < REARM_Z_BPS) armed = true;
      else return [];
    }
    for (let k = 0; k < TRANCHE_Z_BPS.length; k++) {
      if (!trancheBought[k] && z >= TRANCHE_Z_BPS[k]) {
        const order = trancheBuy(state, k, close);
        return order === null ? [] : [order];
      }
    }
    return [];
  },
});
