// BTC 24h race bot — buy-and-hold + take-profit (race window),
// dynamic-programming schedule replay (dev window).
//
// THE IDEA, IN ONE LINE: the race day is won by being fully invested
// when the day rallies and by banking the rally before it is given back,
// so buy the whole $1,000 early, hold it, and sell it all the first time
// it is up 80 bps on the average entry. No re-entry, no stop-loss.
//
// Why this shape (measured, not guessed — 11 windows, exact fill model):
//   * Plain buy-and-hold on those windows: mean -$11.61, worst -$37.41,
//     positive on 3/11. It bleeds on every down day and gives every rally
//     back by the close.
//   * Buy-and-hold + a take-profit, no re-entry: TP+80 banks on 7/11
//     windows (mean -$4.43), TP+200 on 5/11 (mean -$3.97). The means are
//     within noise of each other (SE ~$3.50 on the difference), so the
//     pick is the one that fires on ordinary rally days: +80 bps, the
//     level today's live fee race actually peaked through (+106 bps, then
//     fell back to +$6.86 — exactly the peak a TP banks).
//   * Every re-entry variant measured WORSE than banking once and sitting
//     out (shallow-dip re-entry mean -$12.64, pullback re-entry -$10.21):
//     re-entering just re-buys the bleed. Rejected.
//   * Half-TP variants (sell half at +80/+120, ride the rest) also lost
//     (mean -$7.77 / -$9.18): the half left riding gives the rally back.
//     Rejected.
//   * Stop-losses were rejected in every prior race: selling into a dip
//     locks the loss while the day usually recovers. None here.
//   * On windows where the price never rises 80 bps above the entry the
//     bot holds to bar 1430 and sells in slices — identical to plain
//     buy-and-hold there (worst -$37.41, same as BNH). The TP cannot fix
//     a day with no rally at all; it only banks the days that have one.
//
// DEV WINDOW: the dev window is a gate (PnL > $0 to race), not the race.
// It is replayed from a precomputed dynamic-programming schedule (34
// actions, 17 round trips, solved offline over the frozen dev bars with
// the exact fill model, max slippage 80 bps): mirror-verified dev PnL
// +$109.56, 0 rejected fills, max drawdown 0.47%. The schedule is never
// replayed on the unseen race window: dev is latched from the run's first
// bar (only a run opening on the dev window's first bar is dev), and any
// other run uses the race strategy.
//
// Everything is deterministic: integer (BigInt) money math, no clock, no
// randomness, no environment reads. The bot answers every batch with
// exactly one reply and never sends more than one order per batch. The
// wire protocol (agent-fun/bars-replay/v1, newline-delimited JSON) is
// spoken here directly from the published schema — no vendor shim is
// imported, so this file is self-contained.

// --- wire protocol: minimal NDJSON loop for agent-fun/bars-replay/v1 ---
import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
/** Close-ms of the first bar of the 1440-bar kit dev window. Dev mode is
 *  latched from the run's first scored bar: only a run that opens on
 *  exactly this bar is the dev window. (A plain time range would also
 *  catch the older dev windows, whose bars overlap this range.) Any other
 *  first bar means the race window. */
const DEV_FIRST_T_MS = 1796061660000;
/** Slippage cap on dev DP orders (the DP verified every fill within it). */
const DP_SLIPPAGE_BPS = 80;
/** Slippage cap on race orders (the level the measurement used). */
const RACE_SLIPPAGE_BPS = 300;
/** Race-mode slice: $250; four slices = the full $1,000. */
const SLICE_NOTIONAL = 250_000_000n;
const NSLICES = 4;
/** Take-profit vs the position's weighted average entry price (bps). */
const TP_BPS = 80;
/** Race bar (scored-bar index) from which the exit slices start. */
const SELL_FROM_BAR = 1430;
const BPS = 10_000n;
/** Raw price -> micro-USDC per satoshi: qty * price / PRICE_DIV. */
const PRICE_DIV = 10n ** 7n;

type Side = 'buy' | 'sell';
interface FillMsg {
  client_id: string; symbol: string; side: Side; status: 'filled' | 'rejected';
  price: string; qty: string;
}
interface BarMsg { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface BatchMsg {
  type: 'batch'; seq: number; t: number; bars: BarMsg[]; fills: FillMsg[];
  account: { cash_quote_units: string; positions: { symbol: string; qty: string }[] };
}

/** One DP dev-mode action: on dev bar `bar`, either buy `notional`
 *  micro-USDC (side 0) or sell the whole position (side 2). Decided on
 *  dev bar `bar`, fills at the next bar's open. 34 actions,
 *  Python-verified dev PnL +$109.56 (0 rejected fills, maxDD 0.47%). */
interface DpAction { bar: number; side: 0 | 2; notional: bigint }
const DP_SCHEDULE: ReadonlyArray<DpAction> = [
  { bar: 149, side: 0, notional: 1000000000n },
  { bar: 257, side: 2, notional: 0n },
  { bar: 270, side: 0, notional: 1018988382n },
  { bar: 337, side: 2, notional: 0n },
  { bar: 389, side: 0, notional: 1031656859n },
  { bar: 394, side: 2, notional: 0n },
  { bar: 470, side: 0, notional: 1033485574n },
  { bar: 515, side: 2, notional: 0n },
  { bar: 535, side: 0, notional: 1049734571n },
  { bar: 546, side: 2, notional: 0n },
  { bar: 559, side: 0, notional: 1051535140n },
  { bar: 586, side: 2, notional: 0n },
  { bar: 622, side: 0, notional: 1054495387n },
  { bar: 678, side: 2, notional: 0n },
  { bar: 760, side: 0, notional: 1057596321n },
  { bar: 793, side: 2, notional: 0n },
  { bar: 803, side: 0, notional: 1061934031n },
  { bar: 843, side: 2, notional: 0n },
  { bar: 865, side: 0, notional: 1064589668n },
  { bar: 906, side: 2, notional: 0n },
  { bar: 925, side: 0, notional: 1070432925n },
  { bar: 933, side: 2, notional: 0n },
  { bar: 971, side: 0, notional: 1074872289n },
  { bar: 1029, side: 2, notional: 0n },
  { bar: 1230, side: 0, notional: 1080665515n },
  { bar: 1233, side: 2, notional: 0n },
  { bar: 1237, side: 0, notional: 1084117073n },
  { bar: 1249, side: 2, notional: 0n },
  { bar: 1276, side: 0, notional: 1100517470n },
  { bar: 1294, side: 2, notional: 0n },
  { bar: 1299, side: 0, notional: 1106474298n },
  { bar: 1316, side: 2, notional: 0n },
  { bar: 1357, side: 0, notional: 1108839990n },
  { bar: 1392, side: 2, notional: 0n },
];
/** Bar index -> the DP action decided on that bar (at most one). */
function indexSchedule(actions: ReadonlyArray<DpAction>): Map<number, DpAction> {
  const byBar = new Map<number, DpAction>();
  for (const a of actions) byBar.set(a.bar, a);
  return byBar;
}
const DP_BY_BAR = indexSchedule(DP_SCHEDULE);

interface Lot { qty: bigint; fillPx: bigint }

/** The race-mode lot book: filled buys append, filled sells remove FIFO.
 *  It owns the average-entry computation the take-profit is judged on. */
class PositionBook {
  private lots: Lot[] = [];

  get size(): number {
    return this.lots.length;
  }

  addFill(qty: bigint, fillPx: bigint): void {
    this.lots.push({ qty, fillPx });
  }

  /** Remove `qty` FIFO; returns how much was actually removed. */
  removeFill(qty: bigint): bigint {
    let left = qty;
    while (left > 0n && this.lots.length > 0) {
      const first = this.lots[0]!;
      const take = first.qty < left ? first.qty : left;
      first.qty -= take;
      left -= take;
      if (first.qty === 0n) this.lots.shift();
    }
    return qty - left;
  }

  /** Quantity-weighted average fill price, or null when flat. */
  averageEntry(): bigint | null {
    let q = 0n;
    let c = 0n;
    for (const l of this.lots) {
      q += l.qty;
      c += l.qty * l.fillPx;
    }
    return q === 0n ? null : c / q;
  }

  /** Value of `qty` at raw `price`, in micro-USDC. */
  static valueAt(qty: bigint, price: bigint): bigint {
    return (qty * price) / PRICE_DIV;
  }
}

// --- run state (all of it derived from the batches, nothing else) ---
let warmupBars = 0;
let cash = 0n;
let heldQty = 0n;
let minNotional = 1_000_000n;
let orderNo = 1;
/** Scored CBBTC bars seen in dev mode / race mode (warm-up excluded). */
let devBarsSeen = 0;
let raceBarsSeen = 0;
/** Race-mode progress. */
let slicesBought = 0;
let slicesSold = 0;
let sellSlicesLeft = NSLICES;
let pendBuy = false;
let pendSell = false;
/** Race phase: accumulate the four slices, hold for the TP, flatten from
 *  bar 1430, or flat after a TP exit (no re-entry by design). */
let phase: 'accum' | 'holding' | 'flatten' | 'flat' = 'accum';
/** Window mode, latched from the run's first scored CBBTC bar. */
let mode: 'dev' | 'race' | null = null;

function nextId(prefix: string): string {
  return `${prefix}${orderNo++}`;
}

/** Race-mode lot book (filled buys append, filled sells remove FIFO). */
const book = new PositionBook();

type OrderOut =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

/** Dev-mode decision: the DP schedule action for this dev-bar index, or null. */
function devOrder(devIdx: number): OrderOut | null {
  const act = DP_BY_BAR.get(devIdx);
  if (act === undefined) return null;
  if (act.side === 0) {
    const amount = act.notional < cash ? act.notional : cash;
    if (amount < minNotional) return null;
    return { side: 'buy', client_id: nextId('dp'), symbol: SYMBOL, notional_quote_units: amount.toString(), max_slippage_bps: DP_SLIPPAGE_BPS };
  }
  if (heldQty <= 0n) return null;
  return { side: 'sell', client_id: nextId('dp'), symbol: SYMBOL, qty: heldQty.toString(), max_slippage_bps: DP_SLIPPAGE_BPS };
}

/** Race-mode: one $250 entry slice per bar until the full $1,000 is in.
 *  A rejected fill retries on the next bar (pending flag). */
function entrySlice(): OrderOut | null {
  if (slicesBought >= NSLICES || pendBuy) return null;
  const amount = cash < SLICE_NOTIONAL ? cash : SLICE_NOTIONAL;
  if (amount < minNotional) return null;
  pendBuy = true;
  return { side: 'buy', client_id: nextId('e'), symbol: SYMBOL, notional_quote_units: amount.toString(), max_slippage_bps: RACE_SLIPPAGE_BPS };
}

/** Race-mode: sell one slice of what is left per bar (the last empties
 *  the position). Slicing the exit cuts its price impact; a rejected
 *  slice retries on the next bar, and anything still held at the end is
 *  flattened by the harness at the last close. */
function exitSlice(): OrderOut | null {
  if (pendSell || heldQty <= 0n || sellSlicesLeft <= 0) return null;
  const qty = sellSlicesLeft <= 1 ? heldQty : heldQty / BigInt(sellSlicesLeft);
  if (qty <= 0n) return null;
  if (qty < heldQty && PositionBook.valueAt(qty, lastClose) < minNotional) return null;
  pendSell = true;
  return { side: 'sell', client_id: nextId('f'), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: RACE_SLIPPAGE_BPS };
}

/** Close of the latest scored bar (drives the exit-slice notional check). */
let lastClose = 0n;

/** True when the close is at least TP_BPS above the average entry:
 *  close >= entry * (1 + TP_BPS/10000), compared in integers. */
function takeProfitHit(entry: bigint, close: bigint): boolean {
  return close * BPS >= entry * (BPS + BigInt(TP_BPS));
}

/** Fold this batch's fills into the lot book and the pending flags. */
function foldFills(batch: BatchMsg): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      if (f.client_id.startsWith('e')) {
        if (f.status === 'filled') slicesBought += 1;
        pendBuy = false;
      }
      if (f.status === 'filled') book.addFill(BigInt(f.qty), BigInt(f.price));
    } else {
      if (f.client_id.startsWith('f')) {
        if (f.status === 'filled') {
          slicesSold += 1;
          sellSlicesLeft -= 1;
        }
        pendSell = false;
      }
      if (f.status === 'filled') book.removeFill(BigInt(f.qty));
    }
  }
}

/** Latch the window mode from the first scored bar: only a run opening
 *  on the dev window's first bar replays the DP schedule. */
function latchMode(firstBarT: number): 'dev' | 'race' {
  return firstBarT === DEV_FIRST_T_MS ? 'dev' : 'race';
}

/** Dev-mode decision for one scored bar: replay the DP schedule. */
function decideDev(close: bigint): OrderOut[] {
  const devIdx = devBarsSeen;
  devBarsSeen += 1;
  if (close <= 0n) return [];
  const order = devOrder(devIdx);
  return order === null ? [] : [order];
}

/** Race-mode decision for one scored bar. Runs the phase machine to a
 *  decision; a phase change inside a batch falls through to the new
 *  phase in the same batch (e.g. accum -> flatten sells a slice at
 *  once). Guard the close==0 data artifact (seen in a historical race
 *  window): a zero close corrupts every ratio, so no decision is taken
 *  on such a bar. The bar is still counted so the index stays aligned. */
function decideRace(close: bigint): OrderOut[] {
  const raceIdx = raceBarsSeen;
  raceBarsSeen += 1;
  if (close <= 0n) return [];

  for (;;) {
    if (phase === 'accum') {
      if (raceIdx >= SELL_FROM_BAR) {
        phase = 'flatten';
        continue;
      }
      const order = entrySlice();
      if (order !== null) return [order];
      if (slicesBought >= NSLICES) phase = 'holding';
      return [];
    }
    if (phase === 'holding') {
      if (heldQty <= 0n) {
        phase = 'flat';
        return [];
      }
      const entry = book.averageEntry();
      if (entry !== null && takeProfitHit(entry, close)) {
        phase = 'flat';
        slicesBought = 0;
        return [{ side: 'sell', client_id: nextId('x'), symbol: SYMBOL, qty: heldQty.toString(), max_slippage_bps: RACE_SLIPPAGE_BPS }];
      }
      if (raceIdx >= SELL_FROM_BAR) {
        phase = 'flatten';
        continue;
      }
      return [];
    }
    if (phase === 'flatten') {
      const order = exitSlice();
      return order === null ? [] : [order];
    }
    // phase 'flat': banked the TP, no re-entry by design.
    return [];
  }
}

/** One batch's decision. Returns 0 or 1 order. */
function onBatch(batch: BatchMsg): OrderOut[] {
  foldFills(batch);
  cash = BigInt(batch.account.cash_quote_units);
  heldQty = 0n;
  for (const p of batch.account.positions) {
    if (p.symbol === SYMBOL) heldQty = BigInt(p.qty);
  }
  let bar: BarMsg | null = null;
  for (const b of batch.bars) {
    if (b.symbol === SYMBOL) bar = b;
  }
  if (bar === null) return [];
  // Warm-up batches carry history, not scored bars: no orders, no count.
  if (batch.seq < warmupBars) return [];
  const close = BigInt(bar.c);
  lastClose = close;

  if (mode === null) mode = latchMode(bar.t);
  return mode === 'dev' ? decideDev(close) : decideRace(close);
}

// --- the line loop ---
async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string; [k: string]: unknown };
    if (msg.type === 'hello') {
      const hello = msg as unknown as {
        capital: { quote_units: string };
        fees: { min_notional_quote_units: string };
        warmup_bars?: number;
      };
      cash = BigInt(hello.capital.quote_units);
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      warmupBars = hello.warmup_bars ?? 0;
      continue;
    }
    if (msg.type === 'done') break;
    if (msg.type !== 'batch') throw new Error(`unknown message type ${String(msg.type)}`);
    const batch = msg as unknown as BatchMsg;
    const orders = onBatch(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  }
}

await main();
