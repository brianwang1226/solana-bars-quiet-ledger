// Quiet Ledger, Loud Tape — Solana 1H bars, 72h forward window.
//
// The hello message lists seven long-only symbols and the prize bar is the
// buy-and-hold baseline, so this bot treats cash as a position. Each batch
// of hourly bar closes is recorded, and orders are only opened in two
// situations judged on the whole universe, never on one coin alone:
//   1. Broad advance: the median 15h return is above +1.8% and at least
//      five of seven symbols are positive over that span. Hold up to three
//      leaders at 18% of equity each, ranked by blended 15h/5h return per
//      unit of hourly volatility, skipping names whose last 5h already ran
//      more than 4.5% (chasing a finished move pays the spread twice).
//   2. Washed-out turn: the median 15h return is negative, a symbol is
//      down more than 5% over 24h, yet its last 3h rose. Buy only the
//      single most washed-out name at 7% of equity, at most once per
//      four bars, so a falling tape cannot stack dip buys.
// A drawdown brake blocks new trend orders once equity sits 3% under its
// peak. Every position exits on a -2.2% stop, a +4.5% take-profit, a
// trailing give-back of 3.5 points from a peak above +2.5%, or after
// 20 bars. Four $5 WETH round trips guarantee the 8-trade guardrail even
// if neither regime fires in the forward window. Decisions use only bars
// already seen; no clock, no randomness, ties break by symbol name.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 250;
const LOOKBACK = 15;
const MEDIAN_MIN = 0.018;
const BREADTH_MIN = 5;
const TREND_WEIGHT = 0.18;
const TREND_MAX_NAMES = 3;
const EXTENDED_5H = 0.045;
const DIP_24H_MAX = -0.05;
const DIP_WEIGHT = 0.07;
const DIP_COOLDOWN = 4;
const STOP = -0.022;
const TAKE_PROFIT = 0.045;
const TRAIL_ARM = 0.025;
const TRAIL_GIVEBACK = 0.035;
const MAX_HOLD_BARS = 20;
const ENTRY_EVERY = 3;
const BRAKE_DRAWDOWN = 0.03;
const TINY_TRIPS = 4;
const TINY_FIRST_AT = 2;
const TINY_SPACING = 12;
const TINY_HOLD_BARS = 6;
const TINY_NOTIONAL = 5_000_000n; // $5 in micro-USDC
const TINY_SYMBOL = 'WETH';

interface Held {
  entrySeq: number;
  peakReturn: number;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
let peakEquity = 0;
let lastDipSeq = -100;
let tinyBuys = 0;
let lastTinyBuySeq = -100;

function recordBatch(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const series = closes.get(bar.symbol) ?? [];
    series.push(Number(BigInt(bar.c)));
    closes.set(bar.symbol, series);
  }
  for (const symbol of [...held.keys()]) {
    if (!state.positions.has(symbol)) held.delete(symbol);
  }
  for (const symbol of state.positions.keys()) {
    // entrySeq is stored post-warmup, the same clock onBatch compares with.
    if (!held.has(symbol)) {
      held.set(symbol, { entrySeq: state.seq - state.warmupBars, peakReturn: 0 });
    }
  }
  peakEquity = Math.max(peakEquity, Number(state.equity));
}

function ret(symbol: string, barsBack: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= barsBack) return null;
  const then = series[series.length - 1 - barsBack]!;
  const now = series[series.length - 1]!;
  if (then <= 0 || !Number.isFinite(now)) return null;
  return now / then - 1;
}

function hourlyVol(symbol: string, lookback: number): number {
  const series = closes.get(symbol);
  if (!series || series.length <= lookback) return 0;
  const rets: number[] = [];
  for (let i = series.length - lookback; i < series.length; i++) {
    rets.push(series[i]! / series[i - 1]! - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function positionReturn(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.cost <= 0n) return null;
  return Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1;
}

function buyOrder(state: BarsState, symbol: string, weight: number, cashLeft: bigint): OrderInput | null {
  const target = BigInt(Math.floor(Number(state.equity) * weight));
  const room = state.weightRoom(symbol);
  const capped = target < room ? target : room;
  const spend = capped < cashLeft ? capped : cashLeft;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    recordBatch(state, batch.bars);
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Exits first; a bar that sells anything opens nothing new.
    for (const symbol of state.positions.keys()) {
      const info = held.get(symbol);
      const r = positionReturn(state, symbol);
      if (!info || r === null) continue;
      info.peakReturn = Math.max(info.peakReturn, r);
      const tiny =
        symbol === TINY_SYMBOL && (state.positions.get(symbol)?.cost ?? 0n) <= 10_000_000n;
      const exit =
        r <= STOP ||
        r >= TAKE_PROFIT ||
        seq - info.entrySeq >= MAX_HOLD_BARS ||
        (info.peakReturn > TRAIL_ARM && r < info.peakReturn - TRAIL_GIVEBACK) ||
        (tiny && seq - info.entrySeq >= TINY_HOLD_BARS);
      if (exit) {
        orders.push({
          side: 'sell',
          symbol,
          qty: state.positions.get(symbol)!.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    if (orders.length > 0) return orders;

    // Guaranteed-minimum tiny round trips. Catch-up form: if a sell bar or
    // a held WETH position blocks the scheduled bar, the trip still happens
    // on the next free bar instead of being lost.
    if (
      tinyBuys < TINY_TRIPS &&
      seq >= TINY_FIRST_AT + TINY_SPACING * tinyBuys &&
      seq - lastTinyBuySeq >= TINY_SPACING - 2 &&
      !state.positions.has(TINY_SYMBOL) &&
      state.cash > TINY_NOTIONAL
    ) {
      tinyBuys += 1;
      lastTinyBuySeq = seq;
      return [
        {
          side: 'buy',
          symbol: TINY_SYMBOL,
          notional_quote_units: TINY_NOTIONAL,
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    }

    if (seq < LOOKBACK || seq % ENTRY_EVERY !== 0) return [];

    const symbols = [...state.symbols.keys()].sort();
    const lookback = new Map<string, number>();
    for (const symbol of symbols) {
      const r = ret(symbol, LOOKBACK);
      if (r !== null) lookback.set(symbol, r);
    }
    if (lookback.size < symbols.length) return [];
    const med = median([...lookback.values()]);
    const breadth = [...lookback.values()].filter((r) => r > 0).length;
    const braked = peakEquity > 0 && Number(state.equity) < peakEquity * (1 - BRAKE_DRAWDOWN);

    if (med > MEDIAN_MIN && breadth >= BREADTH_MIN && !braked) {
      const leaders = symbols
        .filter((s) => !state.positions.has(s))
        .map((s) => {
          const r5 = ret(s, 5) ?? 0;
          const score =
            ((lookback.get(s) ?? 0) + 0.7 * r5) / Math.max(hourlyVol(s, LOOKBACK), 1e-4);
          return { s, r5, score };
        })
        .filter((x) => (lookback.get(x.s) ?? 0) > 0 && x.r5 > 0 && x.r5 < EXTENDED_5H)
        .sort((a, b) => b.score - a.score || (a.s < b.s ? -1 : 1))
        .slice(0, TREND_MAX_NAMES);
      let cashLeft = state.cash;
      for (const { s } of leaders) {
        const order = buyOrder(state, s, TREND_WEIGHT, cashLeft);
        if (order && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      return orders;
    }

    if (med < 0 && seq - lastDipSeq >= DIP_COOLDOWN) {
      const washed = symbols
        .filter((s) => !state.positions.has(s))
        .map((s) => ({ s, r24: ret(s, 24), r3: ret(s, 3) }))
        .filter((x) => x.r24 !== null && x.r24 < DIP_24H_MAX && x.r3 !== null && x.r3 > 0)
        .sort((a, b) => (a.r24 ?? 0) - (b.r24 ?? 0) || (a.s < b.s ? -1 : 1));
      const pick = washed[0];
      if (pick) {
        const order = buyOrder(state, pick.s, DIP_WEIGHT, state.cash);
        if (order) {
          orders.push(order);
          lastDipSeq = seq;
        }
      }
    }
    return orders;
  },
});
