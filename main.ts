// Pump.fun 6H Paper Sprint - Conservative Momentum Bot v11
// v2 entry, partial profit at 20% (sell 50%), trail remainder (arm 10%, trail 25%), hard stop 12%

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
  partialTaken: boolean;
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

// v2 entry criteria (got 32% win rate)
const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
  if (rqSol < 5 || rqSol > 30) return false;
  if (t.created === null || now - t.created < 100) return false;
  
  const from = now - 20;
  const mid = now - 10;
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
  
  if (buys < 5) return false;
  if (byUser.size < 8) return false;
  const net = buySol - sellSol;
  if (net < 2) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < 0.08 || up > 1.0) return false;
  if (last < high * 0.98) return false;
  if (netNew <= 0 || netNew < 2 * netOld) return false;
  
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > 0.5 * buySol) return false;
  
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
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {}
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

    // Exits: partial profit at 20% (sell 50%), trail remainder (arm 10%, trail 25%), hard stop 12%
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
      
      // Partial profit at 20%: sell 50% of position
      if (!exit && !h.partialTaken && ret >= 0.20) {
        h.partialTaken = true;
        if (orders.length >= cap) continue;
        const sellAmount = BigInt(Math.floor(tokens / 2));
        if (sellAmount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellAmount, max_slippage_bps: 10_000 });
        }
        continue;
      }
      // Hard stop: 12% loss
      if (!exit && ret <= -0.12) exit = true;
      // Trailing stop on remainder: arm at 10% gain, trail 25% from peak
      if (!exit && h.partialTaken && h.peakValue >= cost * 1.10 && value < h.peakValue * 0.75) exit = true;
      // Trailing stop if no partial taken yet: arm at 15%, trail 30% (wider for full position)
      if (!exit && !h.partialTaken && h.peakValue >= cost * 1.15 && value < h.peakValue * 0.70) exit = true;
      // Fade: net flow turns negative
      if (!exit) {
        const t = tapeOf(mint);
        if (flow(t, now, 10) < -30) exit = true;
      }
      // Big sell pressure
      if (!exit && bigSell.has(mint)) exit = true;
      // Max hold: 400 slots
      if (!exit && now - h.opened > 400) exit = true;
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

    // Entries: v2 style, max 1 position at a time
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

    if (slotsLeft > 0 && held.size === 0 && exposure === 0) {
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= 1 || now - t.lastExit < 200) continue;
        
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        
        // Position: 0.1 SOL
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, 0.1, 0.5 - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.02) continue;
        
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 2000 });
        free -= amount + tx;
        exposure += amount;
        
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, partialTaken: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        break;
      }
    }

    return orders;
  },
});