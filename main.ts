// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// Idea: most bonding-curve coins die quietly; the ones that pay are in a
// live buying frenzy right now. So this bot only buys a coin while fresh
// buy flow is demonstrably overwhelming sell flow, many distinct wallets
// are participating, and the price is already moving up but has not yet
// gone fully parabolic. It then rides with a trailing stop and cuts fast
// when flow flips, the creator sells, or time runs out.
//
// Wire summary: after the hello message, every batch carries one slot of
// events plus fills/marks/account; we answer each batch with orders
// (possibly none). Orders fill two slots later, so entries demand enough
// momentum to survive that latency, and slippage caps reject fills that
// chased too far. Everything is deterministic: decisions depend only on
// batch contents and slot numbers, never on the clock or randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (v2, after dev dry-run: v1 chased late pumps and bled) ----
// Lessons baked in: only coins that already pulled real reserve in, only
// at/near their peak (breakout, not a bounce), only moderate fresh
// momentum (a coin already up hugely in 30 slots is exit liquidity), and
// exits patient enough to let winners run past the fee hurdle.
const MIN_REAL_SOL = 12; // below this the curve is too thin and fragile
const MAX_REAL_SOL = 40; // bigger curves mean-revert; upside is elsewhere
const FLOW_WINDOW = 50; // slots of flow that count as "right now"
const MOMENTUM_LOOKBACK = 30; // slots back for the price-change check
const MIN_BUY_SOL = 1.2; // gross buys inside the flow window
const MIN_NET_SOL = 0.8; // buys minus sells inside the flow window
const MIN_BUY_SHARE = 0.62; // buys / (buys + sells) in the window
const MIN_BUYS = 8;
const MIN_BUYERS = 6; // distinct wallets buying in the window
const MAX_TOP_BUYER_SHARE = 0.5; // one wallet dominating = dump risk
const MIN_MOMENTUM = 0.02; // price up at least this over the lookback
const MAX_MOMENTUM = 0.28; // already up more than this: too late to chase
const MAX_OFF_PEAK = 0.04; // only buy breakouts, not falling knives
const TARGET_SIZE_SOL = 0.3; // desired position, still capped by reserve
const MIN_SIZE_SOL = 0.02; // never send dust (tx fees would eat it)
const TAKE_PROFIT = 0.3; // hard exit at +30% over entry cost
const TRAIL_ARM = 0.12; // trailing stop arms after +12%
const TRAIL_GIVEBACK = 0.08; // ...and exits 8% below the peak mark
const STOP_LOSS = -0.16; // hard exit at -16% (tighter stops get shaken out)
const SOFT_TIME_STOP = 100; // slots without progress: leave, flow is stale
const HARD_TIME_STOP = 350; // slots max hold, strong winners excepted
const REBUY_COOLDOWN = 1800; // slots before the same mint can be retried
const MAX_ENTRIES_PER_MINT = 2;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1200; // exits value certainty over price
const PACE_SLOTS_PER_COIN = 1800; // 20 distinct coins inside ~36k slots

interface TradeTick {
  slot: number;
  sol: number; // signed: positive buy, negative sell
  user: string;
}

interface PriceTick {
  slot: number;
  price: number;
}

interface Coin {
  mint: string;
  creator: string | null;
  firstSlot: number;
  lastSlot: number;
  trades: TradeTick[];
  prices: PriceTick[];
  peakPrice: number;
  creatorSold: boolean;
  entries: number;
  lastExitSlot: number;
  // open-position bookkeeping (valid while we hold / await a fill)
  entrySlot: number;
  entryPrice: number;
  peakSinceEntry: number;
  exitSent: boolean;
}

const coins = new Map<string, Coin>();
const roundTripped = new Set<string>(); // mints bought at least once
let startSlot = -1;
let ordersSent = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      firstSlot: slot,
      lastSlot: slot,
      trades: [],
      prices: [],
      peakPrice: 0,
      creatorSold: false,
      entries: 0,
      lastExitSlot: -1_000_000,
      entrySlot: -1,
      entryPrice: 0,
      peakSinceEntry: 0,
      exitSent: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / 1e9 : 0;
}

// Fold this batch's events into per-coin flow/price history. Returns the
// mints that traded, i.e. the only ones worth evaluating for entry.
function ingest(state: BotState, batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const c = coinFor(e.mint, batch.slot);
    c.lastSlot = batch.slot;
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      continue;
    }
    if (e.event === 'CompleteEvent') continue;
    c.creator = e.creator;
    const sol = Number(BigInt(e.sol_amount)) / 1e9;
    c.trades.push({ slot: batch.slot, sol: e.is_buy ? sol : -sol, user: e.user });
    if (!e.is_buy && e.user === e.creator && sol > 0.15) c.creatorSold = true;
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      traded.push(e.mint);
    }
  }
  for (const mint of traded) {
    const c = coinFor(mint, batch.slot);
    const price = priceOf(state, mint);
    if (price > 0) {
      if (price > c.peakPrice) c.peakPrice = price;
      const last = c.prices[c.prices.length - 1];
      if (!last || batch.slot - last.slot >= 5) c.prices.push({ slot: batch.slot, price });
      else last.price = price;
    }
    // Prune history older than the windows we ever look at.
    const tradeCut = batch.slot - 400;
    while (c.trades.length > 0 && c.trades[0].slot < tradeCut) c.trades.shift();
    while (c.prices.length > 0 && c.prices[0].slot < tradeCut) c.prices.shift();
  }
  return traded;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  lastBigSellSlot: number;
}

function flowOf(c: Coin, slot: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let lastBigSellSlot = -1_000_000;
  const byBuyer = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot < slot - window) continue;
    if (t.sol > 0) {
      buySol += t.sol;
      buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol -= t.sol;
      if (-t.sol > 0.5) lastBigSellSlot = t.slot;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    lastBigSellSlot,
  };
}

function momentumOf(c: Coin, slot: number, price: number): number | null {
  // Oldest price tick at least MOMENTUM_LOOKBACK old, else the earliest we
  // have if the coin is younger than the lookback but not brand new.
  let base: PriceTick | null = null;
  for (const p of c.prices) {
    if (p.slot <= slot - MOMENTUM_LOOKBACK) base = p;
    else break;
  }
  if (!base && c.prices.length > 0 && slot - c.prices[0].slot >= 30) base = c.prices[0];
  if (!base || base.price <= 0) return null;
  return price / base.price - 1;
}

// How far behind the 20-coin guardrail pace are we? 0 = on pace,
// 1 = badly behind (loosen entry gates and accept smaller, weaker setups
// rather than miss the guardrail entirely).
function pacePressure(slot: number): number {
  if (startSlot < 0) return 0;
  const elapsed = slot - startSlot;
  const expected = Math.min(20, elapsed / PACE_SLOTS_PER_COIN);
  const have = roundTripped.size;
  if (have >= expected) return 0;
  return Math.min(1, (expected - have) / 4);
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
}

function evaluate(state: BotState, mint: string, slot: number, pressure: number): Candidate | null {
  const c = coins.get(mint);
  if (!c || c.creatorSold) return null;
  if (c.entries >= MAX_ENTRIES_PER_MINT) return null;
  if (slot - c.lastExitSlot < REBUY_COOLDOWN) return null;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return null;
  const real = realSolOf(state, mint);
  if (real < MIN_REAL_SOL * (1 - 0.5 * pressure) || real > MAX_REAL_SOL) return null;
  const price = priceOf(state, mint);
  if (price <= 0 || c.peakPrice <= 0) return null;
  if (price < c.peakPrice * (1 - MAX_OFF_PEAK)) return null;

  const flow = flowOf(c, slot, FLOW_WINDOW);
  const net = flow.buySol - flow.sellSol;
  const share = flow.buySol + flow.sellSol > 0 ? flow.buySol / (flow.buySol + flow.sellSol) : 0;
  const relax = 1 - 0.5 * pressure;
  if (flow.buySol < MIN_BUY_SOL * relax) return null;
  if (net < MIN_NET_SOL * relax) return null;
  if (share < MIN_BUY_SHARE - 0.1 * pressure) return null;
  if (flow.buys < Math.max(4, MIN_BUYS - 3 * pressure)) return null;
  if (flow.buyers < Math.max(3, MIN_BUYERS - 2 * pressure)) return null;
  if (flow.topBuyerShare > MAX_TOP_BUYER_SHARE + 0.15 * pressure) return null;
  if (slot - flow.lastBigSellSlot < 8) return null; // a whale just dumped

  const mom = momentumOf(c, slot, price);
  if (mom === null) return null;
  if (mom < MIN_MOMENTUM * relax || mom > MAX_MOMENTUM) return null;

  // Score: net flow relative to curve size, breadth of buyers, momentum
  // in a sweet band, and a bonus for a coin we have not round-tripped yet
  // (the guardrail counts distinct coins).
  const flowScore = net / Math.max(real, 1);
  const breadth = Math.min(flow.buyers, 20) / 20;
  const momScore = Math.min(mom, 0.8);
  const freshBonus = roundTripped.has(mint) ? 0 : 0.25;
  const score = flowScore * 2 + breadth * 0.5 + momScore + freshBonus;

  const capSol = Number(state.maxBuyLamports(mint)) / 1e9;
  const sizeSol = Math.min(TARGET_SIZE_SOL, capSol * 0.97);
  if (sizeSol < MIN_SIZE_SOL) return null;
  return { mint, score, sizeSol };
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

// Decide exits for everything we hold. Returns sell orders; a position is
// sold whole (splitting only pays the tx fee twice).
function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');
  for (const [mint, holding] of state.positions) {
    if (selling.has(mint)) continue;
    const c = coinFor(mint, batch.slot);
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    if (c.entryPrice <= 0) {
      // Position appeared without our bookkeeping (fill raced a restart of
      // tracking): anchor on cost per token.
      c.entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      c.entrySlot = batch.slot;
      c.peakSinceEntry = price;
    }
    if (price > c.peakSinceEntry) c.peakSinceEntry = price;
    const costPerToken = Number(holding.cost_lamports) / Number(holding.token_amount);
    const pnl = price / costPerToken - 1; // mark vs cost, before exit fees
    const heldSlots = batch.slot - c.entrySlot;

    let leave = false;
    if (c.creatorSold) leave = true;
    else if (pnl >= TAKE_PROFIT) leave = true;
    else if (pnl <= STOP_LOSS) leave = true;
    else if (c.peakSinceEntry / costPerToken - 1 >= TRAIL_ARM && price <= c.peakSinceEntry * (1 - TRAIL_GIVEBACK)) leave = true;
    else if (heldSlots >= SOFT_TIME_STOP && pnl < 0.05) leave = true;
    else if (heldSlots >= HARD_TIME_STOP && !(pnl > 0.2 && price > c.peakSinceEntry * 0.92)) leave = true;

    if (leave) {
      c.exitSent = true;
      c.lastExitSlot = batch.slot;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const traded = ingest(state, batch);

    // Record fills: a filled buy starts position bookkeeping and counts
    // toward the distinct-coin guardrail; a filled sell frees the mint.
    for (const f of batch.fills) {
      const c = coinFor(f.mint, batch.slot);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        roundTripped.add(f.mint);
        c.entrySlot = f.decided_slot;
        c.entryPrice = priceOf(state, f.mint);
        c.peakSinceEntry = c.entryPrice;
        c.exitSent = false;
      } else {
        c.lastExitSlot = batch.slot;
        c.entryPrice = 0;
        c.peakSinceEntry = 0;
      }
    }

    const orders: OrderInput[] = exits(state, batch);

    // Entries: only into free position slots, best score first, at most
    // two fresh buys per batch so one hot slot cannot fill the book with
    // correlated chases.
    const buying = pendingMints(state, 'buy');
    const pressure = pacePressure(batch.slot);
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // A sell sent this batch will free its slot soon, but do not count on
    // it yet: the harness counts positions at fill time, two slots later.
    if (slotsFree > 0) {
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        if (buying.has(mint) || state.positions.has(mint)) continue;
        const cand = evaluate(state, mint, batch.slot, pressure);
        if (cand) candidates.push(cand);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let freeCash = Number(state.freeCashLamports()) / 1e9;
      let placed = 0;
      for (const cand of candidates) {
        if (slotsFree <= 0 || placed >= 2) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const size = Math.min(cand.sizeSol, freeCash * 0.25);
        if (size < MIN_SIZE_SOL) continue;
        const lamports = BigInt(Math.floor(size * 1e9));
        if (lamports < LAMPORTS_PER_SOL / 100n) continue; // guardrail floor
        const c = coinFor(cand.mint, batch.slot);
        c.entries++;
        c.entrySlot = batch.slot;
        c.entryPrice = priceOf(state, cand.mint);
        c.peakSinceEntry = c.entryPrice;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: lamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= size;
        slotsFree--;
        placed++;
        ordersSent++;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
