// Near-graduation momentum paper bot for the pump.fun 6h paper sprint.
// Protocol shape: the harness sends one hello, then one batch per slot
// window; each batch carries events, marks, fills and the account, and the
// bot answers with orders for that batch. Orders decided on a batch fill a
// few slot steps later, so every buy carries a slippage guard: if the curve
// ran away during the latency, the order is refused instead of chasing.
//
// Strategy sketch (final parameters after the v1 local test): the reserve
// band is narrowed to 52-90 SOL, the stake ceiling drops to 0.6 SOL, and
// the filler gets smaller and less eager, because the wider v1 settings
// concentrated risk in the largest curves and spent fees on filler churn.
// - Main positions: curves already close to graduation (large real SOL
//   reserve) that still show fresh net buy flow from several distinct
//   buyers inside a short slot window. Stake is capped by the harness
//   order cap (1% of real reserve) and by a fixed SOL ceiling.
// - Exits are mechanical: take profit, stop loss, and a time stop counted
//   in slot units, so no position can sit open forever.
// - One filler position may use the last open slot when the round-trip
//   pace falls behind the guardrail schedule; fillers are tiny, short and
//   only taken on younger mid-reserve curves with positive flow.
// Paper only: no real funds, no wallet, deterministic decisions only.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const sol = (n: number): bigint => BigInt(Math.round(n * 1e9));

// ---- final parameters ----
const MAIN_MAX_POSITIONS = 4;
const MAIN_RESERVE_MIN_SOL = 52;
const MAIN_RESERVE_MAX_SOL = 90;
const MAIN_FLOW_MIN_SOL = 3;
const MAIN_BUYERS_MIN = 4;
const FLOW_WINDOW_SLOTS = 300;
const MAIN_STAKE_MAX_SOL = 0.6;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 500;
const RETRY_COOLDOWN_SLOTS = 50;
const MAIN_TAKE_PROFIT_BPS = 16_000; // sell at +60% of cost
const MAIN_STOP_LOSS_BPS = 7_800; // sell at -22% of cost
const MAIN_TIME_STOP_SLOTS = 9_000;

const FILLER_STAKE_SOL = 0.01;
const FILLER_AGE_MIN_SLOTS = 600;
const FILLER_AGE_MAX_SLOTS = 20_000;
const FILLER_RESERVE_MIN_SOL = 5;
const FILLER_RESERVE_MAX_SOL = 40;
const FILLER_FLOW_MIN_SOL = 1;
const FILLER_TAKE_PROFIT_BPS = 11_500; // +15%
const FILLER_STOP_LOSS_BPS = 8_800; // -12%
const FILLER_HOLD_SLOTS = 600;
const PACE_TARGET_ROUND_TRIPS = 26;
const PACE_LEAD = 2;
const PACE_WINDOW_SLOTS = 54_000; // about six hours of slot time
const PACE_URGENT_AFTER_SLOTS = 25_000;
const PACE_URGENT_FLOOR = 22;
const ROUND_TRIP_MIN_LAMPORTS = sol(0.01);

type Kind = 'main' | 'filler';

interface FlowTick {
  slot: number;
  signedLamports: bigint;
  buyer: string | null;
}

interface OpenMeta {
  kind: Kind;
  entrySlot: number;
  costLamports: bigint;
}

const flowByMint = new Map<string, FlowTick[]>();
const metaByMint = new Map<string, OpenMeta>();
const intentByMint = new Map<string, Kind>();
const cooldownUntilSlot = new Map<string, number>();
const finishedMints = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;

function recordFlow(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const amount = BigInt(event.sol_amount);
    const tick: FlowTick = {
      slot: event.slot,
      signedLamports: event.is_buy ? amount : -amount,
      buyer: event.is_buy ? event.user : null,
    };
    const ticks = flowByMint.get(event.mint);
    if (ticks) ticks.push(tick);
    else flowByMint.set(event.mint, [tick]);
  }
}

function windowFlow(mint: string, nowSlot: number): { net: bigint; buyers: number } {
  const ticks = flowByMint.get(mint);
  if (!ticks) return { net: 0n, buyers: 0 };
  const cutoff = nowSlot - FLOW_WINDOW_SLOTS;
  let drop = 0;
  while (drop < ticks.length && ticks[drop].slot < cutoff) drop += 1;
  if (drop > 0) ticks.splice(0, drop);
  let net = 0n;
  const buyers = new Set<string>();
  for (const tick of ticks) {
    net += tick.signedLamports;
    if (tick.buyer !== null) buyers.add(tick.buyer);
  }
  return { net, buyers: buyers.size };
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        metaByMint.set(fill.mint, {
          kind: intentByMint.get(fill.mint) ?? 'main',
          entrySlot: fill.slot,
          costLamports: BigInt(fill.quote_lamports),
        });
      } else {
        // Refused or failed buy (for example the slippage guard tripped):
        // wait out the cooldown before trying this mint again.
        cooldownUntilSlot.set(fill.mint, fill.slot + RETRY_COOLDOWN_SLOTS);
      }
      intentByMint.delete(fill.mint);
    } else if (fill.status === 'filled') {
      const meta = metaByMint.get(fill.mint);
      if (meta && meta.costLamports >= ROUND_TRIP_MIN_LAMPORTS) roundTrips += 1;
      metaByMint.delete(fill.mint);
      finishedMints.add(fill.mint); // no re-entry after an exit
    }
  }
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const pending of state.pending.values()) mints.add(pending.order.mint);
  return mints;
}

function countOpen(state: BotState, kind: Kind): number {
  let count = 0;
  for (const mint of state.positions.keys()) {
    if ((metaByMint.get(mint)?.kind ?? 'main') === kind) count += 1;
  }
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && intentByMint.get(pending.order.mint) === kind) {
      count += 1;
    }
  }
  return count;
}

function positionValueBps(state: BotState, mint: string): bigint | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports <= 0n) return null;
  if (curve.virtual_token_reserves <= 0n) return null;
  const value =
    (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  return (value * 10_000n) / holding.cost_lamports;
}

function exitOrders(state: BotState, batch: Batch, busy: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (busy.has(mint) || holding.token_amount <= 0n) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue; // harness flattens completed curves
    const meta = metaByMint.get(mint);
    const kind = meta?.kind ?? 'main';
    const heldSlots = batch.slot - (meta?.entrySlot ?? batch.slot);
    const valueBps = positionValueBps(state, mint);
    const takeProfit = kind === 'main' ? MAIN_TAKE_PROFIT_BPS : FILLER_TAKE_PROFIT_BPS;
    const stopLoss = kind === 'main' ? MAIN_STOP_LOSS_BPS : FILLER_STOP_LOSS_BPS;
    const timeStop = kind === 'main' ? MAIN_TIME_STOP_SLOTS : FILLER_HOLD_SLOTS;
    const shouldExit =
      heldSlots >= timeStop ||
      (valueBps !== null && (valueBps >= BigInt(takeProfit) || valueBps <= BigInt(stopLoss)));
    if (!shouldExit) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
      client_id: state.clientId(),
    });
    busy.add(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  netFlow: bigint;
  reserveLamports: bigint;
}

function mainCandidates(state: BotState, batch: Batch, busy: Set<string>): Candidate[] {
  const found: Candidate[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete || busy.has(mint) || finishedMints.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    if ((cooldownUntilSlot.get(mint) ?? -1) > batch.slot) continue;
    const reserve = curve.real_quote_reserves;
    if (reserve < sol(MAIN_RESERVE_MIN_SOL) || reserve > sol(MAIN_RESERVE_MAX_SOL)) continue;
    const flow = windowFlow(mint, batch.slot);
    if (flow.net < sol(MAIN_FLOW_MIN_SOL) || flow.buyers < MAIN_BUYERS_MIN) continue;
    found.push({ mint, netFlow: flow.net, reserveLamports: reserve });
  }
  found.sort((a, b) =>
    a.netFlow === b.netFlow ? (a.mint < b.mint ? -1 : 1) : a.netFlow > b.netFlow ? -1 : 1,
  );
  return found;
}

function fillerCandidate(state: BotState, batch: Batch, busy: Set<string>): Candidate | null {
  let best: Candidate | null = null;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || busy.has(mint) || finishedMints.has(mint)) continue;
    if (state.positions.has(mint) || curve.created_slot === null) continue;
    if ((cooldownUntilSlot.get(mint) ?? -1) > batch.slot) continue;
    const age = batch.slot - curve.created_slot;
    if (age < FILLER_AGE_MIN_SLOTS || age > FILLER_AGE_MAX_SLOTS) continue;
    const reserve = curve.real_quote_reserves;
    if (reserve < sol(FILLER_RESERVE_MIN_SOL) || reserve > sol(FILLER_RESERVE_MAX_SOL)) continue;
    const flow = windowFlow(mint, batch.slot);
    if (flow.net < sol(FILLER_FLOW_MIN_SOL)) continue;
    if (!best || flow.net > best.netFlow) {
      best = { mint, netFlow: flow.net, reserveLamports: reserve };
    }
  }
  return best;
}

function paceBehind(state: BotState, batch: Batch): boolean {
  const elapsed = Math.max(0, batch.slot - firstSlot);
  const open = state.committedPositionCount();
  if (elapsed > PACE_URGENT_AFTER_SLOTS && roundTrips + open < PACE_URGENT_FLOOR) return true;
  const expected = (PACE_TARGET_ROUND_TRIPS * elapsed) / PACE_WINDOW_SLOTS;
  return roundTrips + open < expected + PACE_LEAD;
}

function entryOrders(state: BotState, batch: Batch, busy: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxOpen = state.hello.caps.max_open_positions;
  let cash = state.freeCashLamports();
  const feeBuffer = state.txFeeLamports() * 4n;

  let mainOpen = countOpen(state, 'main');
  for (const candidate of mainCandidates(state, batch, busy)) {
    if (mainOpen >= MAIN_MAX_POSITIONS) break;
    if (state.committedPositionCount() + orders.length >= maxOpen) break;
    const capByReserve = candidate.reserveLamports / 100n; // 1% of real reserve
    let stake = capByReserve < sol(MAIN_STAKE_MAX_SOL) ? capByReserve : sol(MAIN_STAKE_MAX_SOL);
    const harnessCap = state.maxBuyLamports(candidate.mint);
    if (stake > harnessCap) stake = harnessCap;
    if (stake > cash - feeBuffer) stake = cash - feeBuffer;
    if (stake < sol(0.05)) continue;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
      client_id: state.clientId(),
    });
    intentByMint.set(candidate.mint, 'main');
    busy.add(candidate.mint);
    cash -= stake + state.txFeeLamports();
    mainOpen += 1;
  }

  const totalOpen = state.committedPositionCount() + orders.length;
  if (
    totalOpen < maxOpen &&
    countOpen(state, 'filler') === 0 &&
    paceBehind(state, batch)
  ) {
    const candidate = fillerCandidate(state, batch, busy);
    const stake = sol(FILLER_STAKE_SOL);
    if (candidate && stake <= cash - feeBuffer && stake <= state.maxBuyLamports(candidate.mint)) {
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: state.clientId(),
      });
      intentByMint.set(candidate.mint, 'filler');
      busy.add(candidate.mint);
    }
  }
  return orders;
}

await runBot({
  onHello(state: BotState): void {
    // The hello fixes capital, caps and fees for the whole run; nothing to
    // precompute beyond noting that the first batch sets the start slot.
    void state;
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    recordFlow(batch);
    applyFills(batch);
    const busy = pendingMints(state);
    const exits = exitOrders(state, batch, busy);
    const entries = entryOrders(state, batch, busy);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
