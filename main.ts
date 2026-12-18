// Pump.fun 6H Paper Sprint - Momentum Strategy
// Optimized for pumpfun-forward-6h window with net_pnl scoring

import { LAMPORTS_PER_SOL, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

// Strategy parameters - tuned for 6h forward window (stricter entry, tighter risk)
const PARAMS = {
  window: 25,              // Entry window in slots
  minNetSol: 2.0,          // Net buy SOL over window (stricter)
  minBuys: 5,              // Buy trades in window (stricter)
  minBuyers: 6,            // Distinct buying wallets (stricter)
  minPriceUp: 0.08,        // Price rise from window start (stricter)
  maxPriceUp: 0.8,         // Max price rise (skip overextended, tighter)
  accel: 1.5,              // Newer-half net inflow >= older-half * accel (stricter)
  nearHigh: 0.95,          // Price near window high (stricter)
  maxBuyerShare: 0.7,      // Largest buyer's share of buy SOL (stricter)
  minRqSol: 5,             // Min real SOL at entry (stricter)
  maxRqSol: 30,            // Max real SOL at entry (tighter)
  minAge: 500,             // Slots since CreateEvent before entry (stricter)
  stakeSol: 1.0,           // Total SOL per position (smaller)
  minBuySol: 0.008,        // Smallest buy worth sending
  buySlipBps: 1200,        // Slippage on buys (bps)
  stopLoss: 0.12,          // Stop loss vs cost (tighter)
  trail: 0.3,              // Trailing stop from peak (tighter)
  trailArm: 0.02,          // Trail arms at cost * (1 + trailArm) (earlier)
  fadeWindow: 12,          // Fade detection window
  fadeNetSol: 300,         // Exit when net SOL < -fadeNetSol (tighter)
  bigSellSol: 500,         // Exit on single sell >= this SOL (tighter)
  maxHold: 600,            // Max slots held (shorter)
  cooldown: 120,           // Cooldown after exit
  maxEntries: 2,           // Max entries per curve
  pyramid: true,           // Pyramid into strength
  rideRqSol: 800,          // Hold if real SOL >= this (near completion)
  breakoutWindow: 0,       // Off
  breakoutNear: 1,
  maxChunkSol: 800,        // Max SOL per buy order
  holdIfUp: 800,           // Time limit doesn't apply if up this much
  initialSol: 0.02,        // First buy SOL (smaller)
  addSol: 0.1,             // Add-on buy SOL (smaller)
  addStep: 0.001,          // Price step for adds
  addIfUp: 0.05,           // Add only if position up this much (positive)
  addNetSol: 1.0,          // Add only if net SOL >= this
  maxMain: 2,              // Max momentum positions (fewer concurrent)
  targetCoins: 20,         // Target distinct coins
  targetFills: 200,        // Target total fills
  paceSecs: 12_000,        // Pacing window (secs)
  probeSol: 0.008,         // Probe round-trip size
  maxProbes: 0,            // Max concurrent probes (DISABLED)
  maxExposureSol: 3,       // Max exposure at cost (drawdown guard, tighter)
};

interface Signal { ok: boolean; }

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // false=buying, true=selling
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
const KEEP = Math.max(PARAMS.window, PARAMS.fadeWindow) + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function entrySignal(t: Tape, now: number, rqSol: number): Signal {
  const no = { ok: false };
  if (rqSol < PARAMS.minRqSol || rqSol > PARAMS.maxRqSol) return no;
  if (t.created === null || now - t.created < PARAMS.minAge) return no;
  const from = now - PARAMS.window;
  const mid = now - PARAMS.window / 2;
  let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
  let startPrice = -1, high = 0, last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) { startPrice = tr.price; continue; }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed; else netNew += signed;
    if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
    else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < PARAMS.minBuys || byUser.size < PARAMS.minBuyers) return no;
  const net = buySol - sellSol;
  if (net < PARAMS.minNetSol) return no;
  if (startPrice <= 0) return no;
  const up = last / startPrice - 1;
  if (up < PARAMS.minPriceUp || up > PARAMS.maxPriceUp) return no;
  if (last < high * PARAMS.nearHigh) return no;
  if (netNew <= 0 || netNew < PARAMS.accel * netOld) return no;
  let top = 0; for (const v of byUser.values()) if (v > top) top = v;
  if (top > PARAMS.maxBuyerShare * buySol) return no;
  return { ok: true };
}

function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

await runBot({
  async onBatch(state: BotState, batch: Batch): Promise<OrderInput[]> {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    // Track our fills and coins
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }

    // Process events
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= PARAMS.bigSellSol) bigSell.add(e.mint);
      }
    }

    // Trim old trades
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now; else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      const t = tapeOf(mint);
      const riding = rqSol >= PARAMS.rideRqSol;
      if (!exit && value < cost * (1 - PARAMS.stopLoss)) exit = true;
      if (!exit && !riding && h.peakValue >= cost * (1 + PARAMS.trailArm) && value < h.peakValue * (1 - PARAMS.trail)) exit = true;
      if (!exit && !riding && flow(t, now, PARAMS.fadeWindow) < -PARAMS.fadeNetSol) exit = true;
      if (!exit && !riding && bigSell.has(mint)) exit = true;
      if (!exit && now - h.opened > PARAMS.maxHold && value < cost * (1 + PARAMS.holdIfUp)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Probe round trips: sell as soon as buy lands
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) { if (!pendingByMint.has(mint)) probes.delete(mint); continue; }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // Entries and adds
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = PARAMS.maxMain - held.size;
    let exposure = 0;
    for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= PARAMS.maxEntries || now - t.lastExit < PARAMS.cooldown) continue;
        if (!entrySignal(t, now, rqSol).ok) continue;
        want = Math.min(PARAMS.initialSol, PARAMS.stakeSol);
      } else {
        if (!PARAMS.pyramid || h.exiting || !h.filled || h.invested >= PARAMS.stakeSol - PARAMS.minBuySol) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice * (1 + PARAMS.addStep)) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + PARAMS.addIfUp)) continue;
        if (flow(t, now, PARAMS.window) < PARAMS.addNetSol) continue;
        if (rqSol > PARAMS.maxRqSol) continue;
        want = Math.min(PARAMS.addSol, PARAMS.stakeSol - h.invested);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want, PARAMS.maxChunkSol, PARAMS.maxExposureSol - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < PARAMS.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: PARAMS.buySlipBps });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
        t.entries++; slotsLeft--; mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // Guardrail pacing: open probe when fills/coins lag pace
    if (probes.size < PARAMS.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PARAMS.paceSecs);
      const needCoins = myCoins.size < Math.ceil(PARAMS.targetCoins * pace);
      const needFills = myFills < Math.ceil(PARAMS.targetFills * pace);
      if (needCoins || needFills) {
        const minRq = (PARAMS.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= PARAMS.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PARAMS.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PARAMS.probeSol * LAMPORTS)), max_slippage_bps: PARAMS.buySlipBps });
          probes.set(mint, false);
          free -= PARAMS.probeSol + tx;
        }
      }
    }
    return orders;
  },
});