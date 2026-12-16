// Post-bundle selective momentum scalp for pumpfun-replay/v2 (clean-room revision challenger).
//
// Entry (once per mint): coin at least MIN_AGE slots old (past the launch bundle),
// real SOL reserve at least MIN_REAL_SOL, cumulative buy volume share at least
// BUY_SHARE, and price momentum versus the create price inside [MOM_LO, MOM_HI].
// Stake is the per-batch order cap (100 bps of real reserve) up to STAKE_CAP_SOL,
// optionally split into TRANCHES consecutive-batch tranches of that size.
// Exit (all tokens, retried every batch until the sell actually fills):
// stop STOP, take TAKE, trailing stop armed at TRAIL_ARM with drop to
// TRAIL_DROP of the peak ratio, or a confirmation time-stop: after
// CONFIRM_SLOTS held, exit if the ratio is still below CONFIRM_RATIO.
// Guardrail pacing: at most MAX_OPEN committed positions; if the run is long
// and fewer than 20 distinct mints have been entered, entry filters relax so
// the min-distinct-mints guardrail can still be met. Deterministic: no clock,
// no randomness, iteration follows event/insertion order only.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  minAge: 100,
  maxAge: 2500,
  minRealSol: 10,
  buyShare: 0.6,
  momLo: 1.5,
  momHi: 4.0,
  stop: 0.88,
  take: 1.2,
  trailArm: 1.15,
  trailDrop: 0.9,
  confirmSlots: 300,
  confirmRatio: 1.05,
  maxOpen: 5,
  stakeCapSol: 0.5,
  tranches: 2,
  buySlippageBps: 1500,
  sellSlippageBps: 3000,
};

interface MintStats {
  createdSlot: number | null;
  createPrice: number;
  buyVol: bigint;
  sellVol: bigint;
}

interface Held {
  entrySlot: number; // slot of first buy fill
  entryPrice: number; // token-weighted curve price paid (fees excluded)
  tokens: bigint;
  peakRatio: number;
  exiting: boolean;
  tranchesLeft: number;
  decidedSlot: number;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, Held>();
const entered = new Set<string>();
let firstSlot = -1;
let distinctEntered = 0;
const tranchePlan = new Map<string, { left: number; decidedSlot: number }>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  return vToken === 0n ? 0 : Number(vQuote) / Number(vToken);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Fold this batch's events into per-mint entry statistics.
    const touched: string[] = [];
    const seenTouched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        stats.set(e.mint, {
          createdSlot: e.slot,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buyVol: 0n,
          sellVol: 0n,
        });
      } else if (e.event === 'TradeEvent') {
        let s = stats.get(e.mint);
        if (!s) {
          const c = state.curves.get(e.mint);
          s = {
            createdSlot: c?.created_slot ?? null,
            createPrice: c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0,
            buyVol: 0n,
            sellVol: 0n,
          };
          stats.set(e.mint, s);
        }
        if (e.is_buy) s.buyVol += BigInt(e.quote_amount);
        else s.sellVol += BigInt(e.quote_amount);
        if (!seenTouched.has(e.mint)) {
          seenTouched.add(e.mint);
          touched.push(e.mint);
        }
      }
    }

    // Fold fills: record entries, clear finished positions, allow re-entry
    // after a buy that never filled, and never treat a sell as done until
    // its fill arrives (rejected/failed sells are retried below).
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const tokens = BigInt(f.token_amount);
        const paid = BigInt(f.quote_lamports) - BigInt(f.fee_lamports);
        const px = tokens > 0n ? Number(paid) / Number(tokens) : 0;
        const h = held.get(f.mint);
        if (h) {
          const total = h.tokens + tokens;
          if (total > 0n && px > 0) {
            h.entryPrice =
              (h.entryPrice * Number(h.tokens) + px * Number(tokens)) / Number(total);
          }
          h.tokens = total;
        } else {
          held.set(f.mint, {
            entrySlot: f.slot,
            entryPrice: px,
            tokens,
            peakRatio: 1,
            exiting: false,
            tranchesLeft: (() => { const l = tranchePlan.get(f.mint)?.left ?? 0; tranchePlan.delete(f.mint); return l; })(),
            decidedSlot: f.decided_slot,
          });
        }
      } else if (f.side === 'buy' && f.status !== 'filled') {
        if (!state.positions.has(f.mint) && !held.has(f.mint)) entered.delete(f.mint);
      } else if (f.side === 'sell' && f.status === 'filled') {
        if (!state.positions.has(f.mint)) held.delete(f.mint);
      }
    }
    // Positions the harness closed itself (complete/flatten/writeoff).
    for (const mint of [...held.keys()]) {
      const h = held.get(mint)!;
      if (!state.positions.has(mint) && h.tokens > 0n && slot > h.entrySlot + 2) {
        let pendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
        }
        if (!pendingBuy) held.delete(mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuyMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuyMints.add(p.order.mint);
    }

    let freeCash = state.freeCashLamports();
    const stakeFor = (mint: string): bigint => {
      const cap = state.maxBuyLamports(mint);
      const stakeCap = BigInt(Math.round(P.stakeCapSol * 1e9));
      let stake = cap < stakeCap ? cap : stakeCap;
      if (stake > freeCash) stake = freeCash;
      return stake;
    };

    // Exits first, so a freed slot can rotate into a fresh entry.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !curve || h.entryPrice <= 0) continue;
      const ratio = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      if (!h.exiting) {
        if (ratio <= P.stop) h.exiting = true;
        else if (ratio >= P.take) h.exiting = true;
        else if (h.peakRatio >= P.trailArm && ratio <= h.peakRatio * P.trailDrop) h.exiting = true;
        else if (slot - h.entrySlot >= P.confirmSlots && ratio < P.confirmRatio) h.exiting = true;
      }
      if (h.exiting && !pendingSell.has(mint) && !curve.complete) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        pendingSell.add(mint);
        h.tranchesLeft = 0;
      }
    }

    // Scheduled extra tranches of an entry already decided (consecutive
    // batches, each within that batch's order cap), unless exiting.
    for (const [mint, h] of held) {
      if (h.tranchesLeft <= 0 || h.exiting || slot <= h.decidedSlot || slot - h.entrySlot > 10) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const stake = stakeFor(mint);
      if (stake < 20_000_000n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlippageBps });
      freeCash -= stake;
      h.tranchesLeft -= 1;
      h.decidedSlot = slot;
    }
    // Tranches for entries whose first buy has not filled yet.
    for (const mint of [...entered]) {
      if (held.has(mint)) continue;
      const t = tranchePlan.get(mint);
      if (!t || t.left <= 0 || slot <= t.decidedSlot || slot - t.decidedSlot > 10) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const stake = stakeFor(mint);
      if (stake < 20_000_000n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlippageBps });
      freeCash -= stake;
      t.left -= 1;
      t.decidedSlot = slot;
    }

    // Entries.
    const relax = slot - firstSlot > 70_000 && distinctEntered < 20;
    const minReal = relax ? 3 : P.minRealSol;
    const buyShareMin = relax ? 0.5 : P.buyShare;
    const momLo = relax ? 1.2 : P.momLo;
    let committed = state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (committed >= P.maxOpen) break;
      if (entered.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !curve || curve.complete) continue;
      if (s.createdSlot === null || slot - s.createdSlot < P.minAge) continue;
      if (!relax && slot - s.createdSlot > P.maxAge) continue;
      if (Number(curve.real_quote_reserves) / 1e9 < minReal) continue;
      const totVol = s.buyVol + s.sellVol;
      if (totVol === 0n || Number(s.buyVol) / Number(totVol) < buyShareMin) continue;
      if (s.createPrice <= 0) continue;
      const mom = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / s.createPrice;
      if (mom < momLo || mom > P.momHi) continue;
      const stake = stakeFor(mint);
      if (stake < 20_000_000n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlippageBps });
      freeCash -= stake;
      entered.add(mint);
      distinctEntered += 1;
      committed += 1;
      if (P.tranches > 1) tranchePlan.set(mint, { left: P.tranches - 1, decidedSlot: slot });
    }

    return orders;
  },
});
