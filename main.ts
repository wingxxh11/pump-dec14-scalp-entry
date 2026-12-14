// Selective post-bundle momentum scalp for the pumpfun-replay/v2 paper sprint.
//
// Protocol recap (hello / batch / orders / slot): the harness sends one hello, then a
// batch per slot carrying that slot's events, marks and fills; we answer each batch
// with orders that fill two slots later. Score is net PnL on a forward 6h window,
// prize only when PnL > 0, guardrail: a round trip of at least 0.01 SOL on at
// least 20 distinct coins and max drawdown at most 50%.
//
// Idea: most new curves die. The ones that keep attracting net buy flow after the
// first bundle wave, with real SOL reserve already deep enough that our capped
// order (1% of real reserve) is meaningful, carry the right tail. So we wait out
// the sniper bundle, demand proven buy dominance and a moderate price lift (not
// already vertical), take one capped position, then protect it with a hard stop,
// a trailing exit once it runs, a take-profit, and a confirm-or-leave timer so
// capital recycles into fresh candidates instead of sitting in dead coins.
// Deterministic: no clock, no randomness, decisions only from batch state.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MIN_AGE_SLOTS = 100; // skip the create-slot bundle wave
const MAX_AGE_SLOTS = 3000; // stale curves rarely restart
const MIN_REAL_SOL = 10; // reserve depth so the 1% cap is a real stake
const MIN_TRADES = 12; // proven activity, not one whale print
const MIN_BUY_SHARE = 0.6; // net flow dominance so far
const MOM_LO = 1.5; // price vs create price: lifted but not vertical
const MOM_HI = 4.0;
const STAKE_CAP_SOL = 0.6;
const MIN_STAKE_SOL = 0.05;

// Exit rules, as ratios to entry price.
const STOP = 0.88;
const TAKE = 1.3;
const TRAIL_ARM = 1.15;
const TRAIL_DROP = 0.8; // exit when price falls to 80% of peak after arming
const CONFIRM_SLOTS = 300; // if it has not confirmed by then, leave
const CONFIRM_RATIO = 1.05;
const MAX_HOLD_SLOTS = 6000;

// Pyramid adds: the 1%-of-reserve cap keeps the first stake small; once price
// confirms and the reserve has deepened, add capped legs on the same mint.
const MAX_ADDS = 0; // measured worse on grade-local (v5 -0.18 vs v4 +0.16): adds stay off
const ADD_RATIO = 1.1; // first add at +10%, second at +25% vs entry price
const ADD_GAP_SLOTS = 50;
const ADD_CAP_SOL = 0.35;

interface Track {
  createdSlot: number;
  firstPrice: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  lastPrice: number;
  peakPrice: number;
  entered: boolean;
  entrySlot: number;
  entryPrice: number;
  entryPeak: number;
  sold: boolean;
  addsDone: number;
  lastAddSlot: number;
}

const tracks = new Map<string, Track>();
let firstSlot = -1;
let distinctEntered = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];

    // Fold this batch's events into per-mint tracks.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        tracks.set(e.mint, {
          createdSlot: e.slot,
          firstPrice: p,
          trades: 0,
          buyVol: 0,
          sellVol: 0,
          lastPrice: p,
          peakPrice: p,
          entered: false,
          entrySlot: -1,
          entryPrice: 0,
          entryPeak: 0,
          sold: false,
          addsDone: 0,
          lastAddSlot: -1,
        });
      } else if (e.event === 'TradeEvent') {
        let t = tracks.get(e.mint);
        if (!t) {
          // Mint first seen through a trade (created before the window): age from now.
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t = {
            createdSlot: e.slot,
            firstPrice: p,
            trades: 0,
            buyVol: 0,
            sellVol: 0,
            lastPrice: p,
            peakPrice: p,
            entered: false,
            entrySlot: -1,
            entryPrice: 0,
            entryPeak: 0,
            sold: false,
            addsDone: 0,
            lastAddSlot: -1,
          };
          tracks.set(e.mint, t);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.trades += 1;
        const q = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) t.buyVol += q;
        else t.sellVol += q;
        if (p > 0) {
          t.lastPrice = p;
          if (p > t.peakPrice) t.peakPrice = p;
          if (t.entered && !t.sold && p > t.entryPeak) t.entryPeak = p;
        }
      }
    }

    // Exits first: free position slots before considering new entries.
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      const t = tracks.get(mint);
      if (!t || !t.entered || t.sold || pendingSell.has(mint)) continue;
      if (holding.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || t.entryPrice <= 0) continue;
      if (p > t.entryPeak) t.entryPeak = p;
      const ratio = p / t.entryPrice;
      const held = batch.slot - t.entrySlot;
      const trailHit = t.entryPeak / t.entryPrice >= TRAIL_ARM && p <= t.entryPeak * TRAIL_DROP;
      const confirmFail = held >= CONFIRM_SLOTS && ratio < CONFIRM_RATIO;
      if (ratio <= STOP || ratio >= TAKE || trailHit || confirmFail || held >= MAX_HOLD_SLOTS) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 3000,
        });
        // Do not mark sold on issue: a rejected/failed sell must be retried
        // next batch. pendingSell already prevents duplicate sells while
        // this order is in flight, and a filled sell removes the position.
      }
    }

    // Pyramid adds on confirmed positions (same mint, no new position slot).
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      const t = tracks.get(mint);
      if (!t || !t.entered || t.sold || t.addsDone >= MAX_ADDS) continue;
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (holding.token_amount === 0n) continue;
      if (batch.slot - t.entrySlot < ADD_GAP_SLOTS) continue;
      if (t.lastAddSlot > 0 && batch.slot - t.lastAddSlot < ADD_GAP_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || t.entryPrice <= 0) continue;
      const need = ADD_RATIO + 0.15 * t.addsDone;
      if (p / t.entryPrice < need) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const stake = Math.min(ADD_CAP_SOL, capSol);
      if (stake < MIN_STAKE_SOL) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(stake * SOL)),
        max_slippage_bps: 1500,
      });
      t.addsDone += 1;
      t.lastAddSlot = batch.slot;
    }

    // Entries: one shot per mint, capped stake, position budget respected.
    const caps = state.hello.caps;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    // Sells decided this batch do not free a slot until they fill; stay conservative.
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const elapsed = batch.slot - firstSlot;
    // Guardrail pacing: if distinct round trips look short late in the window,
    // relax the flow filter so the 20-coin minimum is never the failure mode.
    const pacingRelax = elapsed > 20000 && distinctEntered < 24;

    if (slotsFree > 0) {
      // Deterministic candidate order: strongest buy share first, mint as tiebreak.
      const candidates: Array<{ mint: string; share: number; stake: number }> = [];
      for (const [mint, t] of tracks) {
        if (t.entered || t.sold) continue;
        const age = batch.slot - t.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        if (t.trades < MIN_TRADES) continue;
        const total = t.buyVol + t.sellVol;
        if (total <= 0) continue;
        const share = t.buyVol / total;
        if (share < (pacingRelax ? 0.55 : MIN_BUY_SHARE)) continue;
        if (t.firstPrice <= 0 || t.lastPrice <= 0) continue;
        const mom = t.lastPrice / t.firstPrice;
        if (mom < MOM_LO || mom > MOM_HI) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const stake = Math.min(STAKE_CAP_SOL, capSol);
        if (stake < MIN_STAKE_SOL) continue;
        candidates.push({ mint, share, stake });
      }
      candidates.sort((a, b) => b.share - a.share || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (freeCash < c.stake + 0.001) break;
        const t = tracks.get(c.mint);
        if (!t) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.stake * SOL)),
          max_slippage_bps: 1500,
        });
        t.entered = true;
        t.entrySlot = batch.slot;
        t.entryPrice = t.lastPrice;
        t.entryPeak = t.lastPrice;
        distinctEntered += 1;
        slotsFree -= 1;
        freeCash -= c.stake + 0.001;
      }
    }

    return orders;
  },
});
