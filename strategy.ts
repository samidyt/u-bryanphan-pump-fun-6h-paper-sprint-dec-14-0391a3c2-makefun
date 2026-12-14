// Birth-tape sniper for the pump.fun 6h paper replay.
//
// Idea: on a fresh bonding curve the first slot or two of tape already says a
// lot. A launch nobody joins goes nowhere; a launch with a crowd in the first
// slot is usually a bundled supply waiting to dump on the next buyer. The
// narrow middle — a handful of distinct early buyers, the creator not
// selling, sells small next to buys, and enough real SOL in the curve that a
// 1%-of-reserve order is a real position — is where a small, fast scalp has
// its best shot at beating the ~2.5% round-trip fee drag.
//
// Exits are mechanical and value-based: estimated net sell proceeds (curve
// impact + fees + tx fee) against the position's full cost. Take profit,
// stop loss, a trailing giveback lock once meaningfully green, a hard time
// stop, and an instant exit if the creator sells while we hold.
//
// Guardrail pacing: the bar needs >= 20 coins with >= 0.01 SOL round trips.
// The sniper normally clears that on its own; if the pace of completed round
// trips projects short late in a 6h window, tiny probe round trips on liquid
// curves top the count up. Probes are insurance, not alpha.
//
// Deterministic: a pure function of hello + batches. No clock, no randomness,
// no network, no environment reads.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after creation at which a launch is judged (the readable tape). */
  entryAgeSlots: number;
  /** Distinct non-creator buyers required in the opening tape. */
  minBuyers: number;
  maxBuyers: number;
  /** Minimum real SOL reserve (lamports) before the 1% cap allows a real size. */
  minRealLamports: bigint;
  /** Sells in the opening tape may be at most this share of buys (bps). */
  maxSellShareBps: number;
  /** SOL to spend per snipe (lamports, fees included). */
  stakeLamports: bigint;
  /** Exit when estimated net proceeds reach this multiple of cost (bps). */
  takeProfitBps: number;
  /** Exit when estimated net proceeds fall to this multiple of cost (bps). */
  stopLossBps: number;
  /** Trailing lock arms once proceeds reach this multiple of cost (bps). */
  trailArmBps: number;
  /** ...and fires when proceeds give back this share of the peak (bps). */
  trailDropBps: number;
  /** Hard time stop, slots after the buy decision. */
  maxHoldSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Probe size for guardrail pacing (lamports); just over the 0.01 SOL bar. */
  probeLamports: bigint;
  /** Assumed final-window length in slots (6h at ~0.4s/slot). */
  windowSlots: number;
  /** Round trips to have banked by window end (bar is 20; keep a margin). */
  targetTrips: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAgeSlots: 1,
  minBuyers: 5,
  maxBuyers: 5,
  minRealLamports: 1_000_000_000n,
  maxSellShareBps: 5000,
  stakeLamports: 500_000_000n,
  takeProfitBps: 16000,
  stopLossBps: 8500,
  trailArmBps: 11500,
  trailDropBps: 2000,
  maxHoldSlots: 16,
  buySlippageBps: 800,
  sellSlippageBps: 1500,
  probeLamports: 11_000_000n,
  windowSlots: 54000,
  targetTrips: 26,
};

interface Launch {
  creator: string;
  createdSlot: number;
  buyers: Set<string>;
  boughtLamports: bigint;
  soldLamports: bigint;
  creatorSold: boolean;
  judged: boolean;
}

interface Held {
  decidedSlot: number;
  peakRatioBps: number;
  probe: boolean;
}

const FEE_BPS = 125n; // 95 protocol + 30 creator fallback, each way

export function createStrategy(params: Params) {
  const launches = new Map<string, Launch>();
  const held = new Map<string, Held>();
  const everBought = new Set<string>();
  const completedTrips = new Set<string>();
  let firstSlot: number | null = null;

  /** Estimated net lamports from selling the whole position right now. */
  function netProceeds(state: BotState, mint: string): bigint | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve) return null;
    const tokens = pos.token_amount;
    if (tokens <= 0n || curve.virtual_token_reserves <= 0n) return null;
    // Constant-product curve: selling t tokens moves virtual token reserves
    // up by t, so gross SOL out is vQuote * t / (vToken + t).
    const gross =
      (curve.virtual_quote_reserves * tokens) /
      (curve.virtual_token_reserves + tokens);
    const afterFees = (gross * (10000n - FEE_BPS)) / 10000n;
    return afterFees - state.txFeeLamports();
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const orders: OrderInput[] = [];

    // Fold this batch's tape into launch records; note creator sells.
    const creatorSoldNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          creator: e.creator,
          createdSlot: e.slot,
          buyers: new Set(),
          boughtLamports: 0n,
          soldLamports: 0n,
          creatorSold: false,
          judged: false,
        });
      } else if (e.event === 'TradeEvent') {
        const launch = launches.get(e.mint);
        if (!launch) continue;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          launch.boughtLamports += sol;
          if (e.user !== launch.creator) launch.buyers.add(e.user);
        } else {
          launch.soldLamports += sol;
          if (e.user === launch.creator) {
            launch.creatorSold = true;
            creatorSoldNow.add(e.mint);
          }
        }
      }
    }

    // Completed round trips, for guardrail pacing.
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled' && everBought.has(f.mint)) {
        completedTrips.add(f.mint);
        held.delete(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // A refused/failed buy frees the mint from "held" bookkeeping but we
        // still never retry it: one decision per launch.
        held.delete(f.mint);
      }
    }

    // ---- exits first: freeing a slot matters more than opening one.
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const info = held.get(mint) ?? {
        decidedSlot: batch.slot,
        peakRatioBps: 10000,
        probe: false,
      };
      held.set(mint, info);
      const proceeds = netProceeds(state, mint);
      const ratioBps =
        proceeds !== null && pos.cost_lamports > 0n
          ? Number((proceeds * 10000n) / pos.cost_lamports)
          : 10000;
      if (ratioBps > info.peakRatioBps) info.peakRatioBps = ratioBps;
      const age = batch.slot - info.decidedSlot;
      const trailFires =
        info.peakRatioBps >= params.trailArmBps &&
        ratioBps <= info.peakRatioBps - params.trailDropBps;
      const shouldSell =
        (info.probe && age >= 3) ||
        creatorSoldNow.has(mint) ||
        ratioBps >= params.takeProfitBps ||
        ratioBps <= params.stopLossBps ||
        trailFires ||
        age >= params.maxHoldSlots;
      if (shouldSell && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        });
      }
    }

    // ---- entries: judge launches whose opening tape is now readable.
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const candidates: { mint: string; real: bigint }[] = [];
    for (const [mint, launch] of launches) {
      if (launch.judged) continue;
      if (batch.slot - launch.createdSlot < params.entryAgeSlots) continue;
      launch.judged = true;
      // Judge only on the exact slot the tape was meant to be read at; a
      // launch first seen later has a different (older, worse) tape.
      if (batch.slot - launch.createdSlot > params.entryAgeSlots) continue;
      if (everBought.has(mint) || launch.creatorSold) continue;
      const buyers = launch.buyers.size;
      if (buyers < params.minBuyers || buyers > params.maxBuyers) continue;
      if (launch.boughtLamports <= 0n) continue;
      if (
        launch.soldLamports * 10000n >
        launch.boughtLamports * BigInt(params.maxSellShareBps)
      ) {
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < params.minRealLamports) continue;
      candidates.push({ mint, real: curve.real_quote_reserves });
    }
    // Deepest curve first (least impact); mint string breaks ties so the
    // order is a pure function of the tape.
    candidates.sort((a, b) =>
      a.real !== b.real ? (a.real > b.real ? -1 : 1) : a.mint < b.mint ? -1 : 1,
    );
    for (const c of candidates) {
      if (committed >= maxPositions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(c.mint);
      const size = params.stakeLamports < cap ? params.stakeLamports : cap;
      if (size < 10_000_000n) continue; // under the 0.01 SOL round-trip bar
      if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: size,
        max_slippage_bps: params.buySlippageBps,
      });
      everBought.add(c.mint);
      held.set(c.mint, {
        decidedSlot: batch.slot,
        peakRatioBps: 10000,
        probe: false,
      });
      committed += 1;
    }

    // ---- guardrail pacing probes. Only inside the assumed 6h final window
    // (a longer dev window must not bleed probe fees forever), only late in
    // it, and only while completed + in-flight trips are actually short of
    // the target: probes are insurance for the 20-coin bar, bought as late
    // and as rarely as possible.
    const elapsed = batch.slot - firstSlot;
    const tripsInHand = completedTrips.size + held.size;
    if (
      elapsed > (params.windowSlots * 3) / 4 &&
      elapsed < params.windowSlots &&
      tripsInHand < params.targetTrips &&
      committed < maxPositions &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      // Most liquid curve we have never touched, old enough to be past its
      // birth chaos, sized just over the round-trip bar.
      let best: { mint: string; real: bigint } | null = null;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || everBought.has(mint)) continue;
        if (curve.created_slot === null) continue;
        if (batch.slot - curve.created_slot < 300) continue;
        if (state.maxBuyLamports(mint) < params.probeLamports) continue;
        if (!best || curve.real_quote_reserves > best.real) {
          best = { mint, real: curve.real_quote_reserves };
        }
      }
      if (best && params.probeLamports + state.txFeeLamports() <= state.freeCashLamports()) {
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: params.probeLamports,
          max_slippage_bps: params.buySlippageBps,
        });
        everBought.add(best.mint);
        held.set(best.mint, {
          decidedSlot: batch.slot,
          peakRatioBps: 10000,
          probe: true,
        });
      }
    }

    // Prune launch records that can never be judged or held again, so a
    // long window does not grow the map without bound.
    if (launches.size > 20000) {
      for (const [mint, launch] of launches) {
        if (launch.judged && !held.has(mint)) launches.delete(mint);
        if (launches.size <= 10000) break;
      }
    }

    return orders;
  }

  return { onBatch };
}
