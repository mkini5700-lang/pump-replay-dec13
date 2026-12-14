// Pump.fun 6h Free Paper Replay (Dec 13): "paced completion ride".
//
// Two sleeves, because the final window is only 6 hours while the dev
// window is 24: a selective core that earns, and a pacing sleeve that
// guarantees the 20-coin minimum bar on fresh data.
//
// Core sleeve. Measured on the dev window: 1222 coins, 35 complete the
// bonding curve at 85 SOL of real reserves. Coins that reach 40 SOL of
// real reserves quickly (within 500 slots of creation) with broad,
// buy-heavy, organic flow are the survivors worth riding; slow grinds
// to 40 SOL and whale-driven crossings mostly dump, and loosening the
// reserve threshold to 35 or 30 SOL turns the dev result negative.
// The bot buys such a coin once, at the 1%-of-real-reserve order cap
// (about 0.4 SOL at the 40 SOL crossing), then pyramids 0.2 SOL every
// 5 slots while the price holds at or above the first fill, up to
// 1.2 SOL invested per coin. Exits bank the move instead of riding to
// the rug: take profit +15% against the first fill, stop loss -4%,
// trailing stop once up 10% (sell 4% below the peak), 4000-slot time
// exit, instant exit if the creator sells. The core alone grades at
// about +0.93 SOL on dev with 14 coins; without its 3 best coins it
// still keeps about +0.42 SOL, so the edge is not one lucky coin.
//
// Pacing sleeve. Fourteen core coins in 24h of dev data means roughly
// 4 in a 6h final window: far below the 20-coin bar, and an entry
// under the bar ranks below every entry that meets it. So when the
// distinct-coin count lags a pace of 26 coins over the first 5 hours
// (block time from the event stream, never the wall clock), the bot
// opens one tiny 0.011 SOL probe round trip and sells it as soon as
// the buy lands. The first version probed only mature curves with
// 8-25 SOL of reserves whose creator had not sold; slicing the dev
// window into four 6h quarters showed that pool is nearly empty in a
// fresh window (7, 12, 20 and 22 coins per quarter, under the bar in
// three of four). The probe pool is therefore wider and younger:
// 3-30 SOL of reserves, at least 200 slots old, at least 3 trades,
// creator sales allowed. That still cannot touch a core candidate
// (those sit at 40+ SOL inside 500 slots), one position slot is
// reserved for probes, and every quarter slice then reaches 26+
// coins at a total probe cost of about 0.01-0.02 SOL. If the pace
// still lags after 80% of the pacing window, the pool widens once
// more (1-40 SOL, 50 slots, 2 trades) rather than miss the bar.
//
// Deterministic: no clock, no randomness, no network. BigInt lamports
// for money; floats only for price ratios. Iteration is over
// insertion-ordered maps fed by the batch stream, so two runs on the
// same data produce the same action log.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// Core entry gates.
const CORE_RQ_MIN = 40_000_000_000n; // 40 SOL of real reserves
const CORE_RQ_MAX = 84_000_000_000n; // stay clear of the completion edge
const CORE_MAX_AGE = 500; // slots from creation to the crossing
const CORE_MIN_TRADES = 10;
const CORE_MIN_BUYERS = 5; // distinct non-creator buyers
const CORE_MAX_SINGLE_BUY = 8_000_000_000n; // no whale-driven crossing
const CORE_MIN_PRICE_MULT = 1.15; // price vs creation price
// Buy SOL must be at least 1.5x sell SOL, checked in integer math.
const CORE_BS_NUM = 3n;
const CORE_BS_DEN = 2n;

// Core sizing and exits.
const CORE_FIRST_BUY = 400_000_000n; // 0.4 SOL, further capped at 1% of reserves
const CORE_ADD_BUY = 200_000_000n; // 0.2 SOL pyramid adds
const CORE_MAX_INVESTED = 1_200_000_000n; // 1.2 SOL per coin at most
const CORE_ADD_EVERY = 5; // slots between adds
const CORE_MAX_POSITIONS = 4; // fifth slot is reserved for probes
const TAKE_PROFIT = 1.15;
const STOP_LOSS = 0.96;
const TRAIL_ARM = 1.1;
const TRAIL_DROP = 0.04;
const MAX_HOLD_SLOTS = 4000;
const BUY_SLIPPAGE_BPS = 500;
const CASH_BUFFER = 200_000_000n; // keep 0.2 SOL uncommitted

// Pacing sleeve.
const PROBE_TARGET_COINS = 26;
const PROBE_PACE_SECS = 18_000; // reach the target inside 5 hours
const PROBE_BUY = 11_000_000n; // 0.011 SOL, just over the 0.01 round-trip bar
const PROBE_RQ_MIN = 3; // SOL of real reserves
const PROBE_RQ_MAX = 30; // below core territory, so probes never block it
const PROBE_MIN_AGE = 200; // slots since creation
const PROBE_MIN_TRADES = 3;
const PROBE_WIDE_AFTER = 0.8; // widen the pool late in the pacing window
const PROBE_WIDE_RQ_MIN = 1;
const PROBE_WIDE_RQ_MAX = 40;
const PROBE_WIDE_MIN_AGE = 50;
const PROBE_WIDE_MIN_TRADES = 2;
const PROBE_SLIPPAGE_BPS = 1000;
const PROBE_TIMEOUT_SLOTS = 2000; // forget a probe that never resolves
const MIN_ORDER = 10_000_000n; // 0.01 SOL

interface Coin {
  creator: string;
  createdSlot: number;
  sawCreate: boolean;
  firstPrice: number;
  lastPrice: number;
  realReserves: bigint;
  trades: number;
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  maxBuySol: bigint;
  creatorSold: boolean;
  complete: boolean;
  coreEntered: boolean;
}

interface Held {
  entryPrice: number; // implied price of the first fill
  peakRatio: number;
  buySlot: number;
  invested: bigint;
  lastAddSlot: number;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const probesInFlight = new Map<string, number>(); // mint -> order slot
const myCoins = new Set<string>(); // distinct mints with a filled order
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function freshCoin(
  creator: string,
  slot: number,
  sawCreate: boolean,
  price: number,
): Coin {
  return {
    creator,
    createdSlot: slot,
    sawCreate,
    firstPrice: price,
    lastPrice: price,
    realReserves: 0n,
    trades: 0,
    buyers: new Set<string>(),
    buySol: 0n,
    sellSol: 0n,
    maxBuySol: 0n,
    creatorSold: false,
    complete: false,
    coreEntered: false,
  };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fills: a buy fill fixes the entry price at what was actually
    // paid; a sell fill (or a harness close) ends the position. A
    // rejected or failed probe buy frees the pacing slot at once.
    for (const f of batch.fills) {
      if (f.status !== "filled") {
        if (probesInFlight.has(f.mint) && !held.has(f.mint)) {
          probesInFlight.delete(f.mint);
        }
        continue;
      }
      myCoins.add(f.mint);
      if (f.side === "buy") {
        const spent = BigInt(f.quote_lamports);
        const existing = held.get(f.mint);
        if (existing !== undefined) {
          existing.invested += spent;
        } else {
          const implied =
            f.token_amount !== "0"
              ? Number(spent) / Number(BigInt(f.token_amount))
              : 0;
          const curve = state.curves.get(f.mint);
          const curvePrice = curve
            ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
            : 0;
          held.set(f.mint, {
            entryPrice: implied > 0 ? implied : curvePrice,
            peakRatio: 1,
            buySlot: state.slot,
            invested: spent,
            lastAddSlot: state.slot,
            probe: probesInFlight.has(f.mint),
          });
        }
      } else {
        held.delete(f.mint);
        probesInFlight.delete(f.mint);
      }
    }
    // Drop positions the account no longer holds (completion closes),
    // and forget probes that have been in flight implausibly long.
    const pendingSellMints = new Set<string>();
    const pendingBuyMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSellMints.add(p.order.mint);
      else pendingBuyMints.add(p.order.mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSellMints.has(mint)) {
        held.delete(mint);
        probesInFlight.delete(mint);
      }
    }
    for (const [mint, orderSlot] of [...probesInFlight]) {
      if (
        state.slot - orderSlot > PROBE_TIMEOUT_SLOTS &&
        !held.has(mint) &&
        !pendingBuyMints.has(mint)
      ) {
        probesInFlight.delete(mint);
      }
    }

    // 2. Fold the batch's events into per-coin state.
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === "CreateEvent") {
        if (!coins.has(e.mint)) {
          const p = priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          );
          coins.set(e.mint, freshCoin(e.creator, state.slot, true, p));
        }
      } else if (e.event === "TradeEvent") {
        let c = coins.get(e.mint);
        if (c === undefined) {
          const p = priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          );
          c = freshCoin(e.creator, state.slot, false, p);
          coins.set(e.mint, c);
        }
        c.lastPrice = priceOf(
          BigInt(e.virtual_quote_reserves),
          BigInt(e.virtual_token_reserves),
        );
        c.realReserves = BigInt(e.real_quote_reserves);
        c.trades += 1;
        const amount = BigInt(e.sol_amount);
        if (e.is_buy) {
          c.buySol += amount;
          if (amount > c.maxBuySol) c.maxBuySol = amount;
          if (e.user !== c.creator) c.buyers.add(e.user);
        } else {
          c.sellSol += amount;
          if (e.user === c.creator) c.creatorSold = true;
        }
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 3. Exits. Probes sell immediately; core positions follow the
    // take-profit / stop / trail / time / creator-sold rules.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      const pos = state.positions.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pos === undefined || pos.token_amount === 0n) continue;
      if (pendingSellMints.has(mint)) continue;
      if (h.probe) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
        continue;
      }
      const price = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0 || h.entryPrice <= 0) continue;
      const ratio = price / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const c = coins.get(mint);
      const exit =
        (c !== undefined && c.creatorSold) ||
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * (1 - TRAIL_DROP)) ||
        state.slot - h.buySlot >= MAX_HOLD_SLOTS;
      if (exit) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
      }
    }

    // 4. Pyramid adds: only into strength, never past the per-coin cap.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.probe) continue;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
      if (h.invested >= CORE_MAX_INVESTED) continue;
      if (state.slot - h.lastAddSlot < CORE_ADD_EVERY) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || curve.complete || c === undefined) continue;
      if (c.creatorSold) continue;
      const price = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (h.entryPrice <= 0 || price / h.entryPrice < 1) continue;
      let size = CORE_ADD_BUY;
      const room = CORE_MAX_INVESTED - h.invested;
      if (size > room) size = room;
      const cap = state.maxBuyLamports(mint);
      if (size > cap) size = cap;
      const free = state.freeCashLamports() - CASH_BUFFER;
      if (size > free) size = free;
      if (size < MIN_ORDER) continue;
      h.lastAddSlot = state.slot;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    // 5. Core entries, checked on the batch that trades the coin.
    let committed = state.committedPositionCount();
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= maxOrders) break;
      if (committed >= CORE_MAX_POSITIONS) break;
      const mint = e.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      const c = coins.get(mint);
      if (c === undefined || !c.sawCreate || c.complete) continue;
      if (c.coreEntered || held.has(mint) || pendingBuyMints.has(mint)) continue;
      if (c.realReserves < CORE_RQ_MIN || c.realReserves > CORE_RQ_MAX) continue;
      if (state.slot - c.createdSlot > CORE_MAX_AGE) continue;
      if (c.trades < CORE_MIN_TRADES) continue;
      if (c.buyers.size < CORE_MIN_BUYERS) continue;
      if (c.maxBuySol > CORE_MAX_SINGLE_BUY) continue;
      if (c.creatorSold) continue;
      if (c.buySol * CORE_BS_DEN < c.sellSol * CORE_BS_NUM) continue;
      if (c.firstPrice <= 0 || c.lastPrice / c.firstPrice < CORE_MIN_PRICE_MULT) {
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let size = CORE_FIRST_BUY;
      const cap = state.maxBuyLamports(mint);
      if (size > cap) size = cap;
      const free = state.freeCashLamports() - CASH_BUFFER;
      if (size > free) size = free;
      if (size < MIN_ORDER) continue;
      c.coreEntered = true;
      committed += 1;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    // 6. Pacing probe: one at a time, only while the distinct-coin
    // count lags the 5-hour pace, on the most liquid eligible curve.
    if (
      orders.length < maxOrders &&
      probesInFlight.size === 0 &&
      firstBlockTime !== null &&
      lastBlockTime !== null &&
      state.committedPositionCount() +
        orders.filter((o) => o.side === "buy").length <
        state.hello.caps.max_open_positions
    ) {
      const pace = Math.min(
        1,
        (lastBlockTime - firstBlockTime) / PROBE_PACE_SECS,
      );
      const need = Math.ceil(PROBE_TARGET_COINS * pace);
      if (myCoins.size < need) {
        const wide = pace >= PROBE_WIDE_AFTER;
        const rqMin = wide ? PROBE_WIDE_RQ_MIN : PROBE_RQ_MIN;
        const rqMax = wide ? PROBE_WIDE_RQ_MAX : PROBE_RQ_MAX;
        const minAge = wide ? PROBE_WIDE_MIN_AGE : PROBE_MIN_AGE;
        const minTrades = wide ? PROBE_WIDE_MIN_TRADES : PROBE_MIN_TRADES;
        let bestMint: string | null = null;
        let bestReserves = 0n;
        for (const [mint, c] of coins) {
          if (held.has(mint) || myCoins.has(mint) || c.complete) continue;
          if (!c.sawCreate) continue;
          if (state.slot - c.createdSlot < minAge) continue;
          if (c.trades < minTrades) continue;
          const rqSol = Number(c.realReserves) / 1e9;
          if (rqSol < rqMin || rqSol > rqMax) continue;
          // Never probe a coin that could still become a core entry.
          if (rqSol >= 35 && state.slot - c.createdSlot <= 600) continue;
          if (c.realReserves > bestReserves) {
            bestReserves = c.realReserves;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          let size = PROBE_BUY;
          const cap = state.maxBuyLamports(bestMint);
          if (size > cap) size = cap;
          if (size >= MIN_ORDER) {
            probesInFlight.set(bestMint, state.slot);
            orders.push({
              side: "buy",
              mint: bestMint,
              quote_lamports: size,
              max_slippage_bps: PROBE_SLIPPAGE_BPS,
            });
          }
        }
      }
    }

    return orders;
  },
});
