// Pump.fun 6H paper sprint bot (paper money only, replay harness agent-fun/replay/v2).
//
// Hello, batch, orders, slot: this bot reads each batch of pump.fun events and returns
// orders for that slot. Strategy, from dissecting the kit's frozen dev window (24h) in
// four 6h folds plus three offset 6h windows with a local simulator, then verifying
// with the kit's grade-local: chasing early launch momentum loses heavily once the
// 2-slot fill latency and ~1.25% per-side curve fees are modelled, because fills land
// at the top of the launch spike and dead positions recycle into more losers. The
// least-bad, occasionally strongly positive profile is near-graduation momentum:
//   1. Main entries only on coins whose real reserve has reached 52-90 SOL (close to
//      the ~85 SOL bonding-curve completion) with at least 3 SOL of net buy flow and
//      4 unique buyers inside the last 300 slots. Stake is the per-batch cap (1% of
//      real reserve), at most 0.6 SOL, so size is meaningful only where the curve is
//      deep and a single loser cannot dominate the 10 SOL paper bankroll.
//   2. A tight buy slippage guard (200 bps): if the price ran during the 2-slot
//      latency the order is rejected for free instead of chasing; the coin can be
//      retried after a cooldown.
//   3. Asymmetric exits: take profit at +60% over average cost, stop at -22%,
//      time-stop at 9,000 slots; a curve completion closes the position in the
//      harness. Pyramiding, trailing stops, partial take-profits and re-entry were
//      all tested in the folds and were worse or unstable, so none are used.
// Guardrail insurance: ranking needs a >=0.01 SOL round trip on >=20 coins and
// drawdown <=50%. Main entries use at most 4 of the 5 position slots; the 5th is
// reserved for minimum-size (0.01 SOL) filler trades on older coins whenever the
// round-trip pace falls behind a 6h-window schedule, so the guardrail is met without
// giving fillers real size.
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Main entry
const FLOW_WINDOW_SLOTS = 300;
const MAIN_MIN_NET_FLOW = 3n * SOL;
const MAIN_MAX_AGE_SLOTS = 100_000;
const MAIN_MIN_REAL = 52n * SOL;
const MAIN_MAX_REAL = 90n * SOL;
const MAIN_MAX_STAKE = 600_000_000n;
const MAIN_MIN_UNIQUE_BUYERS = 4;
const MAIN_MAX_OPEN = 4;
const MIN_BUY = 10_000_000n;
const BUY_SLIPPAGE_BPS = 200;
const RETRY_COOLDOWN_SLOTS = 50;

// Main exit
const TAKE_PROFIT = 1.6;
const STOP_LOSS = 0.78;
const HOLD_SLOTS = 9_000;

// Guardrail filler
const FILLER_MIN_AGE_SLOTS = 600;
const FILLER_MAX_AGE_SLOTS = 20_000;
const FILLER_MIN_REAL = 5n * SOL;
const FILLER_MAX_REAL = 40n * SOL;
const FILLER_MAX_STAKE = 10_000_000n;
const FILLER_MIN_NET_FLOW = 1n * SOL;
const FILLER_TAKE_PROFIT = 1.15;
const FILLER_STOP_LOSS = 0.88;
const FILLER_HOLD_SLOTS = 600;
const PACE_TARGET = 26;
const PACE_HORIZON_SLOTS = 70_000;
const PACE_LEAD = 2;
const URGENT_AFTER_SLOTS = 25_000;
const URGENT_NEED = 22;

interface CoinTrack {
  createdSlot: number;
  recent: { slot: number; signed: bigint; user: string }[];
  recentNet: bigint;
}

interface PositionTrack {
  kind: 'main' | 'filler';
  entrySlot: number;
  buyLamports: bigint;
}

const coins = new Map<string, CoinTrack>();
const entered = new Set<string>();
const cooldownUntil = new Map<string, number>();
const positions = new Map<string, PositionTrack>();
const roundTrips = new Set<string>();
const pendingKind = new Map<string, { mint: string; kind: 'main' | 'filler'; side: 'buy' | 'sell' }>();
let firstSlot = -1;
let orderSeq = 0;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: {
      side: 'buy' | 'sell';
      mint: string;
      quote_lamports?: bigint;
      token_amount?: bigint;
      max_slippage_bps: number;
      client_id: string;
    }[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const fill of batch.fills) {
      const mine = pendingKind.get(fill.client_id);
      if (mine) pendingKind.delete(fill.client_id);
      if (fill.status === 'filled' && fill.side === 'buy' && mine) {
        const existing = positions.get(fill.mint);
        if (existing) {
          existing.buyLamports += BigInt(fill.quote_lamports);
        } else {
          positions.set(fill.mint, {
            kind: mine.kind,
            entrySlot: slot,
            buyLamports: BigInt(fill.quote_lamports),
          });
        }
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        const held = positions.get(fill.mint);
        if (held && held.buyLamports >= MIN_BUY) roundTrips.add(fill.mint);
        if (!state.positions.has(fill.mint)) positions.delete(fill.mint);
      } else if (fill.status === 'rejected' && mine?.side === 'buy') {
        if (!positions.has(fill.mint)) {
          entered.delete(fill.mint);
          cooldownUntil.set(fill.mint, slot + RETRY_COOLDOWN_SLOTS);
        }
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!coins.has(event.mint)) {
          coins.set(event.mint, { createdSlot: event.slot, recent: [], recentNet: 0n });
        }
      } else if (event.event === 'TradeEvent') {
        let track = coins.get(event.mint);
        if (!track) {
          track = { createdSlot: event.slot, recent: [], recentNet: 0n };
          coins.set(event.mint, track);
        }
        const signed = event.is_buy ? BigInt(event.sol_amount) : -BigInt(event.sol_amount);
        track.recent.push({ slot: event.slot, signed, user: event.user });
        track.recentNet += signed;
        while (track.recent.length > 0 && track.recent[0].slot < slot - FLOW_WINDOW_SLOTS) {
          track.recentNet -= track.recent.shift()!.signed;
        }
      }
    }

    const committed = state.committedPositionCount();
    let plannedBuys = 0;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    const sendBuy = (mint: string, amount: bigint, kind: 'main' | 'filler') => {
      const clientId = `b${++orderSeq}`;
      pendingKind.set(clientId, { mint, kind, side: 'buy' });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: clientId,
      });
      freeCash -= amount + txFee;
      plannedBuys += 1;
    };
    const sendSell = (mint: string, tokens: bigint, kind: 'main' | 'filler') => {
      const clientId = `b${++orderSeq}`;
      pendingKind.set(clientId, { mint, kind, side: 'sell' });
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: 5_000,
        client_id: clientId,
      });
      freeCash -= txFee;
    };

    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const track = positions.get(mint);
      const curve = state.curves.get(mint);
      if (!track || !curve || curve.complete || holding.token_amount === 0n) continue;
      const price = priceOf(curve);
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (price <= 0 || avgCost <= 0) continue;
      const age = slot - track.entrySlot;
      const tp = track.kind === 'filler' ? FILLER_TAKE_PROFIT : TAKE_PROFIT;
      const sl = track.kind === 'filler' ? FILLER_STOP_LOSS : STOP_LOSS;
      const hold = track.kind === 'filler' ? FILLER_HOLD_SLOTS : HOLD_SLOTS;
      const alreadySelling = [...state.pending.values()].some(
        (p) => p.order.side === 'sell' && p.order.mint === mint,
      );
      if (alreadySelling) continue;
      if (price >= avgCost * tp || price <= avgCost * sl || age >= hold) {
        sendSell(mint, holding.token_amount, track.kind);
      }
    }

    const elapsed = slot - firstSlot;
    const paceNeed = PACE_TARGET * Math.min(1, elapsed / PACE_HORIZON_SLOTS) + PACE_LEAD;
    const urgent = elapsed > URGENT_AFTER_SLOTS && roundTrips.size + positions.size < URGENT_NEED;
    const fillerWanted = roundTrips.size + positions.size < paceNeed || urgent;

    for (const event of batch.events) {
      if (orders.length >= maxOrders) break;
      if (event.event !== 'TradeEvent') continue;
      const mint = event.mint;
      if (entered.has(mint) || positions.has(mint) || state.positions.has(mint)) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const track = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!track || !curve || curve.complete) continue;
      const age = slot - track.createdSlot;
      const real = curve.real_quote_reserves;
      const cap = state.maxBuyLamports(mint);

      if (
        committed + plannedBuys < MAIN_MAX_OPEN &&
        age <= MAIN_MAX_AGE_SLOTS &&
        real >= MAIN_MIN_REAL &&
        real <= MAIN_MAX_REAL &&
        track.recentNet >= MAIN_MIN_NET_FLOW &&
        new Set(track.recent.filter((r) => r.signed > 0n).map((r) => r.user)).size >=
          MAIN_MIN_UNIQUE_BUYERS
      ) {
        const amount = cap < MAIN_MAX_STAKE ? cap : MAIN_MAX_STAKE;
        if (amount >= MIN_BUY && freeCash >= amount + txFee) {
          entered.add(mint);
          sendBuy(mint, amount, 'main');
          continue;
        }
      }

      if (
        fillerWanted &&
        committed + plannedBuys < state.hello.caps.max_open_positions &&
        age >= FILLER_MIN_AGE_SLOTS &&
        age <= FILLER_MAX_AGE_SLOTS &&
        real >= FILLER_MIN_REAL &&
        real <= FILLER_MAX_REAL &&
        track.recentNet >= (urgent ? 0n : FILLER_MIN_NET_FLOW)
      ) {
        const amount = cap < FILLER_MAX_STAKE ? cap : FILLER_MAX_STAKE;
        if (amount >= MIN_BUY && freeCash >= amount + txFee) {
          entered.add(mint);
          sendBuy(mint, amount, 'filler');
        }
      }
    }

    return orders;
  },
});
