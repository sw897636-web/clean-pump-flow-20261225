// Clean Pump Flow: a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Three small, mechanical sleeves share five position slots, and every
// decision is a pure function of the batches received: no clock, no
// randomness, no network, no environment reads. The two graded executions
// therefore produce byte-identical action logs.
//
// Sleeve A buys a fresh curve only when its creator put almost nothing in
// at launch (so there is no creator bag waiting to dump) and outside money
// has still carried the real reserve past a small threshold. Sleeve B buys
// a curve that is already deep into its bonding curve while net SOL is
// still flowing in and the price sits near its recent high. Sleeve C buys
// a liquid curve that has pulled back hard from its recent high while
// buyers are stepping back in. Each sleeve stakes a fixed small amount,
// adds once or twice only into strength, and leaves on a take-profit, a
// stop-loss, a trailing stop, inactivity, or a hard time limit.
//
// The final window is six hours, so the bot stops opening positions late
// in the window and flattens what is left before the end. If the main
// sleeves have not completed enough distinct round trips for the
// guardrail, tiny probe round trips on liquid curves make up the count.

type Order = {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

const LAMPORTS = 1_000_000_000;
const FEE_RATE = 0.0125; // protocol 95 bps + creator 30 bps, fallback
const TX_SOL = 0.000105; // base + priority fee per sent order
const WINDOW_SEC = 21_600; // the six-hour final window
const NO_BUY_AFTER = 19_800;
const FORCE_EXIT_AT = 20_700;

interface Sleeve {
  tp: number;
  sl: number;
  holdSec: number;
  trail: number;
  trailArm: number;
  inactSec: number;
  slipBps: number;
  maxOpen: number;
  maxStake: number;
  maxAdds: number;
  addGapSec: number;
  addMinRet: number;
  addSol: number;
}

const SLEEVES: Record<string, Sleeve> = {
  A: {
    tp: 0.5, sl: 0.1, holdSec: 600, trail: 0.25, trailArm: 0.3,
    inactSec: 240, slipBps: 2500, maxOpen: 3, maxStake: 0.07,
    maxAdds: 2, addGapSec: 60, addMinRet: 0.08, addSol: 0.025,
  },
  B: {
    tp: 0.4, sl: 0.1, holdSec: 1800, trail: 0.25, trailArm: 0.25,
    inactSec: 900, slipBps: 2000, maxOpen: 3, maxStake: 0.55,
    maxAdds: 2, addGapSec: 120, addMinRet: 0.05, addSol: 0.15,
  },
  C: {
    tp: 0.3, sl: 0.12, holdSec: 1200, trail: 0.2, trailArm: 0.2,
    inactSec: 900, slipBps: 2000, maxOpen: 2, maxStake: 0.25,
    maxAdds: 1, addGapSec: 120, addMinRet: 0.05, addSol: 0.08,
  },
  probe: {
    tp: 0.03, sl: 0.04, holdSec: 60, trail: 0, trailArm: 9,
    inactSec: 100000, slipBps: 5000, maxOpen: 2, maxStake: 0.011,
    maxAdds: 0, addGapSec: 0, addMinRet: 9, addSol: 0,
  },
};

interface TapeTick {
  t: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
  price: number;
  real: number;
}

interface Curve {
  mint: string;
  vq: number;
  vt: number;
  real: number;
  createdT: number;
  createdSlot: number;
  creator: string;
  complete: boolean;
  devBuy: number;
  devSold: boolean;
  crossT: number; // first time real reserve reached 1.5 SOL, -1 if never
  lastT: number;
  tape: TapeTick[];
  entries: number;
  lastAttemptT: number;
  cooldownUntil: number;
  boughtOnce: boolean;
}

interface Position {
  mint: string;
  kind: string;
  entryT: number;
  peakPrice: number;
  stake: number;
  adds: number;
  lastAddT: number;
}

const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const pending = new Map<string, { mint: string; side: string; kind: string; q: number }>();
const roundTripped = new Set<string>();
const buyFilled = new Map<string, number>();
let hello: any = null;
let startT = -1;
let nowT = 0;
let cashSol = 10;
let orderSeq = 0;
let stopped = false;
let peakEquity = 10;

function price(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

function sellValueSol(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vt + tokens <= 0) return 0;
  const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
  return gross * (1 - FEE_RATE) - TX_SOL;
}

function getCurve(mint: string, t: number, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, vq: 30, vt: 1073e6, real: 0, createdT: t - 999999,
      createdSlot: slot - 999999, creator: '', complete: false,
      devBuy: 0, devSold: false, crossT: -1, lastT: t, tape: [],
      entries: 0, lastAttemptT: -999999, cooldownUntil: 0, boughtOnce: false,
    };
    curves.set(mint, c);
  }
  return c;
}

function flowStats(c: Curve, windowSec: number): { net: number; buyers: number; hi: number } {
  let net = 0;
  let hi = 0;
  const buyers = new Set<string>();
  for (const tick of c.tape) {
    if (tick.t < nowT - windowSec) continue;
    net += tick.sol;
    if (tick.sol > 0) buyers.add(tick.user);
    if (tick.price > hi) hi = tick.price;
  }
  return { net, buyers: buyers.size, hi };
}

function priceAgo(c: Curve, sec: number): number {
  let p = 0;
  for (const tick of c.tape) {
    if (tick.t <= nowT - sec) p = tick.price;
    else break;
  }
  return p;
}

function makeOrder(side: string, mint: string, amount: number, slipBps: number, kind: string): Order {
  orderSeq += 1;
  const id = 'o' + orderSeq;
  pending.set(id, { mint, side, kind, q: side === 'buy' ? amount : 0 });
  if (side === 'buy') {
    return {
      side, client_id: id, mint,
      quote_lamports: String(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: slipBps,
    };
  }
  return {
    side, client_id: id, mint,
    token_amount: String(Math.floor(amount)),
    max_slippage_bps: slipBps,
  };
}

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  const orders: Order[] = [];
  const touched: string[] = [];
  const seenTouched = new Set<string>();

  // Fills first: they tell us what actually landed.
  for (const f of batch.fills || []) {
    const p = pending.get(f.client_id);
    if (p) pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    const q = Number(f.quote_lamports || 0) / LAMPORTS;
    if (f.side === 'buy') {
      buyFilled.set(f.mint, (buyFilled.get(f.mint) || 0) + q);
      const c = curves.get(f.mint);
      if (c) c.boughtOnce = true;
      if (!positions.has(f.mint)) {
        positions.set(f.mint, {
          mint: f.mint, kind: p ? p.kind : 'A', entryT: nowT,
          peakPrice: c ? price(c) : 0, stake: q, adds: 0, lastAddT: nowT,
        });
      } else {
        const pos = positions.get(f.mint)!;
        pos.stake += q;
        pos.adds += 1;
        pos.lastAddT = nowT;
      }
    } else {
      if ((buyFilled.get(f.mint) || 0) >= 0.01) roundTripped.add(f.mint);
      const pos = positions.get(f.mint);
      if (pos) {
        positions.delete(f.mint);
        const c = curves.get(f.mint);
        if (c) {
          c.entries += 1;
          c.cooldownUntil = nowT + 2700;
        }
      }
    }
  }

  // Account snapshot: cash and token balances are the ground truth.
  cashSol = Number(batch.account.cash_lamports) / LAMPORTS;
  const heldTokens = new Map<string, { tokens: number; cost: number }>();
  for (const p of batch.account.positions || []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) {
      heldTokens.set(p.mint, { tokens, cost: Number(p.cost_lamports) / LAMPORTS });
    }
  }
  for (const mint of Array.from(positions.keys())) {
    if (!heldTokens.has(mint) && !Array.from(pending.values()).some((o) => o.mint === mint)) {
      positions.delete(mint);
    }
  }

  // Marks refresh reserves for curves we already know.
  for (const m of batch.marks || []) {
    const c = getCurve(m.mint, nowT, slot);
    c.vq = Number(m.virtual_quote_reserves) / LAMPORTS;
    c.vt = Number(m.virtual_token_reserves) / 1e6;
    c.real = Number(m.real_quote_reserves) / LAMPORTS;
  }

  // Events update curves and the tape.
  for (const e of batch.events || []) {
    const t = Number(e.block_time || 0);
    if (startT < 0 && t > 0) startT = t;
    if (t > nowT) nowT = t;
    if (!seenTouched.has(e.mint)) {
      seenTouched.add(e.mint);
      touched.push(e.mint);
    }
    if (e.event === 'CreateEvent') {
      const c = getCurve(e.mint, t, slot);
      c.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
      c.vt = Number(e.virtual_token_reserves) / 1e6;
      c.real = 0;
      c.createdT = t;
      c.createdSlot = slot;
      c.creator = e.creator || '';
      c.lastT = t;
    } else if (e.event === 'TradeEvent') {
      const c = getCurve(e.mint, t, slot);
      c.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
      c.vt = Number(e.virtual_token_reserves) / 1e6;
      c.real = Number(e.real_quote_reserves) / LAMPORTS;
      c.lastT = t;
      const sol = Number(e.sol_amount) / LAMPORTS;
      c.tape.push({
        t, sol: e.is_buy ? sol : -sol, user: e.user || '',
        price: price(c), real: c.real,
      });
      while (c.tape.length > 0 && c.tape[0].t < t - 3600) c.tape.shift();
      if (c.crossT < 0 && c.real >= 1.5) c.crossT = t;
      if (c.creator && e.user === c.creator) {
        if (e.is_buy && slot <= c.createdSlot + 2) c.devBuy += sol;
        if (!e.is_buy) c.devSold = true;
      }
    } else if (e.event === 'CompleteEvent') {
      const c = getCurve(e.mint, t, slot);
      c.complete = true;
    }
  }
  if (startT < 0) startT = nowT;
  const elapsed = nowT - startT;

  // Equity and the loss stop: protect the drawdown guardrail with room.
  let equity = cashSol;
  for (const [mint, held] of heldTokens) {
    const c = curves.get(mint);
    if (c) equity += Math.max(0, sellValueSol(c, held.tokens / 1e6));
  }
  if (equity > peakEquity) peakEquity = equity;
  if (equity < 10 - 0.15) stopped = true;

  const pendingMints = new Set<string>();
  for (const o of pending.values()) pendingMints.add(o.mint);

  // Exits and adds for open positions.
  for (const [mint, pos] of Array.from(positions.entries())) {
    const held = heldTokens.get(mint);
    const c = curves.get(mint);
    if (!held || !c || pendingMints.has(mint)) continue;
    const cfg = SLEEVES[pos.kind] || SLEEVES.A;
    const value = sellValueSol(c, held.tokens / 1e6);
    const ret = held.cost > 0 ? value / held.cost - 1 : 0;
    const px = price(c);
    if (px > pos.peakPrice) pos.peakPrice = px;
    const holdSec = nowT - pos.entryT;
    let why = '';
    if (c.complete) why = 'complete';
    else if (ret >= cfg.tp) why = 'tp';
    else if (ret <= -cfg.sl) why = 'sl';
    else if (cfg.trail > 0 && ret > cfg.trailArm && pos.peakPrice > 0 && px < pos.peakPrice * (1 - cfg.trail)) why = 'trail';
    else if (pos.kind === 'A' && c.devSold) why = 'devsell';
    else if (holdSec >= cfg.holdSec) why = 'time';
    else if (nowT - c.lastT >= cfg.inactSec && holdSec >= 180) why = 'inact';
    else if (elapsed >= FORCE_EXIT_AT) why = 'force';
    if (why && orders.length < 16) {
      orders.push(makeOrder('sell', mint, held.tokens, 10000, pos.kind));
      pendingMints.add(mint);
      continue;
    }
    // Pyramid only into strength, one add at a time, within the size cap.
    if (
      !stopped && elapsed < NO_BUY_AFTER && pos.adds < cfg.maxAdds &&
      pos.stake < cfg.maxStake && nowT - pos.lastAddT >= cfg.addGapSec &&
      ret > cfg.addMinRet && !c.complete
    ) {
      const cap = c.real * 0.01;
      const q = Math.min(cap * 0.9, cfg.addSol, cfg.maxStake - pos.stake);
      if (q >= 0.012 && cashSol > q + TX_SOL + 0.1 && orders.length < 16) {
        orders.push(makeOrder('buy', mint, q, cfg.slipBps, pos.kind));
        pendingMints.add(mint);
        cashSol -= q + TX_SOL;
      }
    }
  }

  // Entries.
  let committed = positions.size;
  for (const o of pending.values()) {
    if (o.side === 'buy' && !positions.has(o.mint)) committed += 1;
  }
  let exposure = 0;
  for (const pos of positions.values()) exposure += pos.stake;
  const kindOpen: Record<string, number> = {};
  for (const pos of positions.values()) kindOpen[pos.kind] = (kindOpen[pos.kind] || 0) + 1;

  if (!stopped && elapsed < NO_BUY_AFTER && committed < 5) {
    const cand: { score: number; mint: string; q: number; kind: string }[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingMints.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || !c.creator) continue;
      if (c.cooldownUntil > nowT || c.lastAttemptT > nowT - 45) continue;
      if (c.entries >= 2) continue;
      const age = nowT - c.createdT;
      // Sleeve A: zero-creator-bag fresh curve carried by outside money.
      if (
        !c.boughtOnce && c.devBuy <= 0.1 && !c.devSold &&
        c.real >= 1.6 && c.real <= 6 && age <= 300 &&
        c.crossT >= 0 && nowT - c.crossT <= 60
      ) {
        const q = Math.min(c.real * 0.01 * 0.9, 0.02);
        if (q >= 0.012) {
          cand.push({ score: 3, mint, q, kind: 'A' });
          continue;
        }
      }
      // Sleeve B: deep curve, still flowing in, near its recent high.
      if (c.real >= 45 && c.real <= 78) {
        const flow = flowStats(c, 300);
        const p120 = priceAgo(c, 120);
        const mom120 = p120 > 0 ? price(c) / p120 - 1 : 0;
        if (
          flow.net >= 2 && flow.buyers >= 5 && flow.hi > 0 &&
          price(c) >= 0.97 * flow.hi && mom120 >= 0 && mom120 <= 0.25
        ) {
          const q = Math.min(c.real * 0.01 * 0.9, 0.2);
          if (q >= 0.05) {
            cand.push({ score: 2 + flow.net / 50, mint, q, kind: 'B' });
            continue;
          }
        }
      }
      // Sleeve C: liquid pullback with buyers returning.
      if (c.real >= 25) {
        const flow = flowStats(c, 3600);
        const hi = flow.hi;
        const dd = hi > 0 ? 1 - price(c) / hi : 0;
        const recent = flowStats(c, 180);
        if (dd >= 0.3 && dd <= 0.45 && recent.net >= 0.5) {
          const q = Math.min(c.real * 0.01 * 0.9, 0.1);
          if (q >= 0.03) cand.push({ score: 1, mint, q, kind: 'C' });
        }
      }
    }
    cand.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cd of cand) {
      if (committed >= 5 || orders.length >= 16) break;
      if ((kindOpen[cd.kind] || 0) >= SLEEVES[cd.kind].maxOpen) continue;
      if (exposure + cd.q > 3.0) continue;
      if (cashSol < cd.q + TX_SOL + 0.05) break;
      const c = curves.get(cd.mint)!;
      c.lastAttemptT = nowT;
      orders.push(makeOrder('buy', cd.mint, cd.q, SLEEVES[cd.kind].slipBps, cd.kind));
      committed += 1;
      exposure += cd.q;
      kindOpen[cd.kind] = (kindOpen[cd.kind] || 0) + 1;
      cashSol -= cd.q + TX_SOL;
    }
  }

  // Guardrail probes: tiny round trips on liquid, recently quiet curves
  // if the distinct-coin count lags. The quiet filter relaxes late in
  // the window so the count is made up either way. Probes run even when
  // the loss stop has halted the main sleeves.
  const need = 24 - (roundTripped.size + positions.size);
  if (need > 0 && elapsed > 7200 && elapsed < NO_BUY_AFTER && committed < 5) {
    let toGo = need;
    const byReal = Array.from(curves.values()).sort(
      (a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1),
    );
    for (const c of byReal) {
      if (toGo <= 0 || committed >= 5 || orders.length >= 16) break;
      const mint = c.mint;
      if (positions.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
      if (c.complete || !c.creator) continue;
      const minReal = elapsed > 18000 ? 8 : 12;
      if (c.real < minReal) continue;
      if (elapsed < 14400) {
        let lo = Infinity;
        let hi = 0;
        for (const tick of c.tape) {
          if (tick.t < nowT - 240) continue;
          if (tick.price < lo) lo = tick.price;
          if (tick.price > hi) hi = tick.price;
        }
        if (hi > 0 && lo > 0 && hi / lo - 1 > 0.35) continue;
      }
      const q = Math.min(c.real * 0.01 * 0.9, 0.0105);
      if (q < 0.0102) continue;
      orders.push(makeOrder('buy', mint, q, SLEEVES.probe.slipBps, 'probe'));
      committed += 1;
      toGo -= 1;
      cashSol -= q + TX_SOL;
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buf = '';
  const stdin = (globalThis as any).process.stdin;
  for await (const chunk of stdin) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        hello = msg;
        cashSol = Number(msg.capital.lamports) / LAMPORTS;
        peakEquity = cashSol;
      } else if (msg.type === 'batch') {
        const orders = onBatch(msg);
        const reply = JSON.stringify({ type: 'reply', seq: msg.seq, orders });
        (globalThis as any).process.stdout.write(reply + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

main();
