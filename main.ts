// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// What the dev window taught this bot:
//  - Chasing a coin after it has already pumped hard loses money: by the
//    time momentum is obvious, the next move is usually down.
//  - The least-bad entries are coins whose curve has just taken in a
//    meaningful amount of real SOL (10-35 SOL) through many distinct
//    buyers, without the price having already multiplied in the last
//    couple of minutes. Those still tend to drift up a little further.
//  - Curve fees (~1.25% a side) plus transaction fees eat small trades,
//    so the main trades are sized as large as the per-order cap allows
//    (1% of real reserve), while a separate stream of tiny 0.012 SOL
//    "filler" trades exists only to satisfy the guardrail of a round
//    trip of at least 0.01 SOL on at least 20 coins.
// Exits are quick: take profit, a trailing stop, a hard stop, or a time
// stop. One main entry per coin, at most five open positions.
//
// Everything is a pure function of the batches seen so far: no clock, no
// randomness, no network, so the two grading executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- main trades ----
const MAIN_MIN_REAL = 10n * LAMPORTS_PER_SOL; // curve already holds >= 10 SOL real
const MAIN_MAX_REAL = 35n * LAMPORTS_PER_SOL; // but is not yet near completion
const MAIN_STAKE = LAMPORTS_PER_SOL / 4n; // 0.25 SOL, size cap permitting
const MAIN_MIN_BUYERS = 20; // distinct buyers in the flow window
const MAIN_MIN_BUY_SHARE = 0.85;
const MAIN_MAX_MOMENTUM = 1.0; // price at most doubled over the lookback
const MAIN_MIN_MOMENTUM = -0.25; // and not already falling hard
const MAIN_MAX_AGE = 3600; // created within the last ~24 minutes
const MAIN_TP = 0.25;
const MAIN_SL = -0.12;
const MAIN_TRAIL_ARM = 0.15;
const MAIN_TRAIL_DROP = 0.1;
const MAIN_TIME_STOP = 600; // ~4 minutes

// ---- filler trades (guardrail only) ----
const FILLER_MIN_REAL = (12n * LAMPORTS_PER_SOL) / 10n; // 1.2 SOL real -> cap >= 0.012
const FILLER_MAX_REAL = 4n * LAMPORTS_PER_SOL;
const FILLER_STAKE = (12n * LAMPORTS_PER_SOL) / 1000n; // 0.012 SOL
const FILLER_TARGET_COINS = 26; // stop once this many coins were entered
const FILLER_MAX_CONCURRENT = 2; // never block the main trades
const FILLER_TP = 0.15;
const FILLER_SL = -0.08;
const FILLER_TIME_STOP = 150;

const FLOW_SLOTS = 300; // buyer/flow lookback (~2 minutes)
const MOMENTUM_SLOTS = 150;
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2000;

interface Sample {
  slot: number;
  price: number;
}

interface Flow {
  slot: number;
  buy: boolean;
  lamports: number;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  samples: Sample[];
  flow: Flow[];
  entered: boolean;
  prevReal: bigint;
  lastReal: bigint;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  sellSent: boolean;
  filler: boolean;
  adds: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let enteredCoins = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createdSlot: null, samples: [], flow: [], entered: false, prevReal: 0n, lastReal: 0n };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1e9;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into per-coin history. prevReal remembers
    // the real reserve before this batch, so entries can require an
    // upward crossing instead of buying a coin on its way back down.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (!touched.has(e.mint)) {
        c.prevReal = c.lastReal;
        touched.add(e.mint);
      }
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.samples.push({ slot: e.slot, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) });
      } else if (e.event === 'TradeEvent') {
        c.samples.push({ slot: e.slot, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) });
        c.flow.push({ slot: e.slot, buy: e.is_buy, lamports: Number(BigInt(e.quote_amount)) / 1e9, user: e.user });
      }
    }
    for (const mint of touched) {
      const c = coins.get(mint)!;
      const cutoff = slot - FLOW_SLOTS - 50;
      while (c.samples.length > 2 && c.samples[1].slot <= cutoff) c.samples.shift();
      while (c.flow.length > 0 && c.flow[0].slot <= cutoff) c.flow.shift();
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && !held.has(f.mint)) {
        held.set(f.mint, { entrySlot: f.slot, peakRatio: 1, sellSent: false, filler: false, adds: 0 });
      }
      if (f.side === 'sell') held.delete(f.mint);
    }

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (h === undefined) {
        h = { entrySlot: slot, peakRatio: 1, sellSent: false, filler: false, adds: 0 };
        held.set(mint, h);
      }
      if (h.sellSent || orders.length >= maxOrders) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pos.cost_lamports === 0n) continue;
      const value = (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      const ratio = Number(value) / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const gain = ratio - 1;
      const tp = h.filler ? FILLER_TP : MAIN_TP;
      const sl = h.filler ? FILLER_SL : MAIN_SL;
      const timeStop = h.filler ? FILLER_TIME_STOP : MAIN_TIME_STOP;
      const trailHit = !h.filler && h.peakRatio - 1 >= MAIN_TRAIL_ARM && ratio <= h.peakRatio * (1 - MAIN_TRAIL_DROP);
      if (gain >= tp || gain <= sl || trailHit || slot - h.entrySlot >= timeStop) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.sellSent = true;
        free -= tx;
      }
    }

    // ---- add to main winners as the curve takes in more real SOL ----
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined || h.filler || h.sellSent || orders.length >= maxOrders) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || c === undefined || curve.complete) continue;
      const value = (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      if (Number(value) / Number(pos.cost_lamports) < 1.03) continue;
      const levels = [20n * LAMPORTS_PER_SOL, 35n * LAMPORTS_PER_SOL];
      for (let i = 0; i < levels.length; i++) {
        if ((h.adds & (1 << i)) !== 0) continue;
        if (c.prevReal < levels[i] && curve.real_quote_reserves >= levels[i]) {
          const cap = state.maxBuyLamports(mint);
          const amount = cap < MAIN_STAKE ? cap : MAIN_STAKE;
          if (amount >= FILLER_STAKE && free >= amount + tx) {
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
            h.adds |= 1 << i;
            free -= amount + tx;
          }
          break;
        }
      }
    }

    // ---- main entries ----
    if (slotsFree > 0) {
      const candidates: { mint: string; buyers: number }[] = [];
      for (const mint of touched) {
        const c = coins.get(mint)!;
        if (c.entered || state.positions.has(mint)) continue;
        if (c.createdSlot === null || slot - c.createdSlot > MAIN_MAX_AGE) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const real = curve.real_quote_reserves;
        if (real < MAIN_MIN_REAL || real > MAIN_MAX_REAL) continue;
        if (c.prevReal >= MAIN_MIN_REAL) continue; // only the upward crossing batch
        const now = c.samples[c.samples.length - 1];
        if (now === undefined || now.price <= 0) continue;
        let base: Sample | undefined;
        for (const s of c.samples) {
          if (s.slot <= slot - MOMENTUM_SLOTS) base = s;
          else break;
        }
        if (base !== undefined && base.price > 0) {
          const momentum = now.price / base.price - 1;
          if (momentum < MAIN_MIN_MOMENTUM || momentum > MAIN_MAX_MOMENTUM) continue;
        }
        let buyVol = 0;
        let sellVol = 0;
        const buyers = new Set<string>();
        for (const f of c.flow) {
          if (f.slot <= slot - FLOW_SLOTS) continue;
          if (f.buy) {
            buyVol += f.lamports;
            buyers.add(f.user);
          } else {
            sellVol += f.lamports;
          }
        }
        if (buyers.size < MAIN_MIN_BUYERS) continue;
        const total = buyVol + sellVol;
        if (total <= 0 || buyVol / total < MAIN_MIN_BUY_SHARE) continue;
        candidates.push({ mint, buyers: buyers.size });
      }
      candidates.sort((a, b) => b.buyers - a.buyers || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(cand.mint);
        const amount = cap < MAIN_STAKE ? cap : MAIN_STAKE;
        if (amount < FILLER_STAKE || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        coins.get(cand.mint)!.entered = true;
        enteredCoins++;
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    // ---- filler entries: tiny, only until the guardrail count is safe ----
    if (slotsFree > 0 && enteredCoins < FILLER_TARGET_COINS) {
      let fillerOpen = 0;
      for (const h of held.values()) if (h.filler) fillerOpen++;
      for (const mint of touched) {
        if (slotsFree <= 0 || orders.length >= maxOrders || fillerOpen >= FILLER_MAX_CONCURRENT) break;
        if (enteredCoins >= FILLER_TARGET_COINS) break;
        const c = coins.get(mint)!;
        if (c.entered || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const real = curve.real_quote_reserves;
        if (real < FILLER_MIN_REAL || real > FILLER_MAX_REAL) continue;
        if (c.prevReal >= FILLER_MIN_REAL) continue; // only the upward crossing
        if (free < FILLER_STAKE + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: FILLER_STAKE, max_slippage_bps: BUY_SLIPPAGE_BPS });
        c.entered = true;
        enteredCoins++;
        held.set(mint, { entrySlot: slot, peakRatio: 1, sellSent: false, filler: true, adds: 0 });
        fillerOpen++;
        free -= FILLER_STAKE + tx;
        slotsFree -= 1;
      }
    }

    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) coins.get(mint)!.lastReal = curve.real_quote_reserves;
    }
    return orders;
  },
});
