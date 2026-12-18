// Pump.fun 6H Paper Sprint - Conservative Momentum Bot v2
// Very selective, quick profit-taking, tight stops for positive net PnL

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput, type Pubkey, type ChainEvent, type Mark } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS = 10_000;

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
  tookProfit: boolean;
  lastValue: number;
}

const keep = 40;

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
let firstTime: number | null = null;
let lastTime: number | null = null;

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
};

// Ultra-strict entry - only the very best momentum
const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
  // Only curves with decent but not excessive liquidity
  if (rqSol < 8 || rqSol > 25) return false;
  if (t.created === null || now - t.created < 150) return false; // More mature
  
  const from = now - 25;
  const mid = now - 12;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  
  if (buys < 8) return false; // More buys
  if (byUser.size < 12) return false; // Many distinct buyers
  const net = buySol - sellSol;
  if (net < 4) return false; // Strong net buying
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < 0.12 || up > 0.8) return false; // Clear uptrend, not parabolic
  if (last < high * 0.99) return false; // At or near high
  if (netNew <= 0 || netNew < 2.5 * netOld) return false; // Strong acceleration
  
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > 0.35 * buySol) return false; // No whale dominance
  
  // Check recent flow is strongly positive
  let recentNet = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - 8) break;
    recentNet += tr.buy ? tr.sol : -tr.sol;
  }
  if (recentNet < 1) return false; // Must have strong recent buying
  
  return true;
};

const flow = (t: Tape, now: number, w: number): number => {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
};

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        // Track fills if needed
      }
    }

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
        if (!e.is_buy && sol >= 500) bigSell.add(e.mint);
      }
    }

    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m: Mark) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits: quick profit target at 15%, hard stop at 12%, trailing after 20%
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      const ret = value / cost - 1;
      
      // Quick profit target: 15% gain
      if (!exit && ret >= 0.15 && !h.tookProfit) {
        h.tookProfit = true;
        exit = true;
      }
      // Hard stop: 12% loss
      if (!exit && ret <= -0.12) exit = true;
      // Trailing stop after 20% gain: trail 30% from peak
      if (!exit && h.tookProfit && h.peakValue >= cost * 1.2 && value < h.peakValue * 0.7) exit = true;
      // Fade: net flow turns negative over 8 slots
      if (!exit) {
        const t = tapeOf(mint);
        if (flow(t, now, 8) < -30) exit = true;
      }
      // Big sell pressure
      if (!exit && bigSell.has(mint)) exit = true;
      // Max hold: 300 slots
      if (!exit && now - h.opened > 300) exit = true;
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

    // Entries: extremely selective, max 1 position at a time
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

    // Only trade when we have NO positions and very low exposure
    if (slotsLeft > 0 && held.size === 0 && exposure === 0) {
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= 1 || now - t.lastExit < 300) continue; // Long cooldown
        
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        
        // Position: 0.1 SOL (larger since we're very selective)
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, 0.1, 0.5 - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.02) continue;
        
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 2000 });
        free -= amount + tx;
        exposure += amount;
        
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, tookProfit: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        
        // Only ONE entry per batch
        break;
      }
    }

    return orders;
  },
});