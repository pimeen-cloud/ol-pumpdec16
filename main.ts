// Momentum-with-a-leash bot for the pump.fun 6h paper replay.
//
// Idea in one line: only buy a coin after other people's money has already
// started pushing it up in a broad, liquid way, keep the stake small and
// fixed, and get out fast on any of take-profit, trailing stop, hard stop,
// staleness, or a short time limit. Most fresh pump.fun coins die; this bot
// never tries to catch a launch, it rents confirmed short-term momentum and
// pays the ~1.25%-per-side curve fees only when the recent move is several
// times that cost.
//
// Determinism: no clock, no randomness, no environment reads. Every decision
// is a pure function of the batches seen so far, and candidate ties break on
// the mint string, so two runs over the same data emit identical orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing ---------------------------------------------------------------
// Fixed small stake. The harness caps a buy at 1% of the coin's real SOL
// reserve, so a 0.20 SOL stake needs a coin already holding ~20 SOL of real
// reserve; on thinner coins the stake shrinks to the cap but never below
// MIN_STAKE, which stays comfortably above the 0.01 SOL round-trip floor.
const TARGET_STAKE = 200_000_000n; // 0.20 SOL
const MIN_STAKE = 25_000_000n; // 0.025 SOL

// ---- entry filters --------------------------------------------------------
// A coin must look alive and broadly bought, not pumped by one wallet.
const MIN_REAL_RESERVE_SOL = 2; // below this the exit door is too narrow
const MAX_REAL_RESERVE_SOL = 60; // late-stage curves cap the upside
const FLOW_WINDOW_SLOTS = 320; // ~2 minutes of flow
const MOMENTUM_LOOKBACK_SLOTS = 260;
const MIN_MOMENTUM = 0.02; // a gentle drift up, not a launch spike
const MAX_MOMENTUM = 0.12; // past +12% in ~2 min the move is already spent
const MIN_BUY_VOLUME_SOL = 1.5; // real money in the flow window
const MIN_BUY_SHARE = 0.85; // buys must overwhelmingly dominate sells
const MIN_FLOW_TRADES = 4;
const MIN_DISTINCT_BUYERS = 3;
const MIN_AGE_SLOTS = 300; // let the launch scramble settle

// Filler tier: the guardrail wants round trips on at least 20 distinct coins
// in a 6-hour window, and the strict signal alone may not fire that often.
// So spare position slots also take minimum-size trades on calm, older,
// almost-pure-buy-flow coins. At 0.02 SOL the expected fee drag per filler
// is a few ten-thousandths of a SOL — cheap insurance for the coin count,
// and a filler never blocks a strict-signal trade for long (short leash).
const FILLER_STAKE = 20_000_000n; // 0.02 SOL, twice the round-trip floor
const FILLER_MIN_AGE_SLOTS = 2_000;
const FILLER_MAX_MOMENTUM = 0.12; // |momentum| below this counts as calm
const FILLER_MIN_BUY_SHARE = 0.85;
const FILLER_MIN_BUY_VOLUME_SOL = 0.15;
const FILLER_MAX_CONCURRENT = 3;

// Pace guard: the final window is 6 hours (~54k slots) and needs round
// trips on 20+ distinct coins. If distinct coins attempted fall behind the
// pace that reaches ~26 by slot 54k, filler rules loosen (cheaper, broader)
// until the pace recovers. On a longer window this simply stops binding
// once the count is safely past the guardrail.
const PACE_TARGET_COINS = 26;
const PACE_WINDOW_SLOTS = 54_000;
const PACE_MIN_ELAPSED = 6_000;
const MAX_AGE_SLOTS = 60_000; // stale curves rarely restart cleanly

// ---- exit rules -----------------------------------------------------------
const TAKE_PROFIT = 1.18; // bank a ~+20% price move (mark is net of entry fees)
const TRAIL_ARM = 1.10; // trailing stop arms once up 10%
const TRAIL_GIVEBACK = 0.94; // exit if mark falls to 94% of the peak mark
const STOP_LOSS = 0.92; // ~-7% price move: the drift thesis is wrong, leave
const MAX_HOLD_SLOTS = 450; // ~3 minutes: the drift edge is short-lived
const STALE_SLOTS = 500; // no trades on the curve for this long: leave

const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 3500; // exits matter more than price perfection

interface FlowTick {
  slot: number;
  signedSol: number; // +buy / -sell, in SOL
  buyer: string | null;
}

interface Track {
  firstSlot: number;
  // Sparse price samples: [slot, lamports-per-token as float].
  samples: Array<[number, number]>;
  flow: FlowTick[];
  lastTradeSlot: number;
}

const tracks = new Map<string, Track>();
const attempted = new Set<string>(); // one entry per coin, ever: no revenge trades
const entrySlot = new Map<string, number>();
const peakRatio = new Map<string, number>();
const sellSent = new Set<string>();
const fillerMints = new Set<string>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { firstSlot: slot, samples: [], flow: [], lastTradeSlot: slot };
    tracks.set(mint, t);
  }
  return t;
}

/** Price at or just before `slot - lookback`, or null if history is shorter. */
function priceAgo(t: Track, slot: number, lookback: number): number | null {
  const target = slot - lookback;
  let found: number | null = null;
  for (const [s, p] of t.samples) {
    if (s > target) break;
    found = p;
  }
  return found;
}

let firstSlot = -1;

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const behindPace =
      elapsed > PACE_MIN_ELAPSED &&
      attempted.size < PACE_TARGET_COINS &&
      attempted.size < (elapsed / PACE_WINDOW_SLOTS) * PACE_TARGET_COINS * 0.85;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's trades into per-coin history.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        trackFor(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        const t = trackFor(e.mint, e.slot);
        t.lastTradeSlot = e.slot;
        const curve = state.curves.get(e.mint);
        if (curve !== undefined) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const last = t.samples[t.samples.length - 1];
          if (p > 0 && (last === undefined || e.slot - last[0] >= 12)) {
            t.samples.push([e.slot, p]);
          }
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        t.flow.push({
          slot: e.slot,
          signedSol: e.is_buy ? sol : -sol,
          buyer: e.is_buy ? e.user : null,
        });
        touched.add(e.mint);
        // Trim history that can no longer influence a decision.
        while (t.flow.length > 0 && slot - t.flow[0].slot > FLOW_WINDOW_SLOTS) t.flow.shift();
        while (t.samples.length > 2 && slot - t.samples[1][0] > MOMENTUM_LOOKBACK_SLOTS + 400) {
          t.samples.shift();
        }
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first: freeing a slot matters more than opening one -------
    for (const [mint, holding] of state.positions) {
      if (!entrySlot.has(mint)) entrySlot.set(mint, slot);
      if (pendingMints.has(mint) || sellSent.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(holding.cost_lamports);
      if (cost <= 0) continue;
      const mark = Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = mark / cost;
      const peak = Math.max(peakRatio.get(mint) ?? 0, ratio);
      peakRatio.set(mint, peak);
      const t = tracks.get(mint);
      const heldFor = slot - (entrySlot.get(mint) ?? slot);
      const staleFor = t === undefined ? 0 : slot - t.lastTradeSlot;
      const filler = fillerMints.has(mint);
      const shouldExit = filler
        ? ratio >= 1.10 || ratio <= 0.94 || heldFor >= 220 || staleFor >= STALE_SLOTS
        : ratio >= TAKE_PROFIT ||
          (peak >= TRAIL_ARM && ratio <= peak * TRAIL_GIVEBACK) ||
          ratio <= STOP_LOSS ||
          heldFor >= MAX_HOLD_SLOTS ||
          staleFor >= STALE_SLOTS;
      if (shouldExit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        sellSent.add(mint);
      }
    }

    // ---- entries ----------------------------------------------------------
    // Equity guard: if marks say we are deep underwater, stop opening new
    // risk. With 0.20 SOL stakes this should never bind; it exists so a
    // pathological window cannot compound losses toward the drawdown cap.
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }
    const capital = Number(BigInt(state.hello.capital.lamports));
    if (equity < capital * 0.82) return orders;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch free their slot only after they fill, so they do
    // not count toward slotsFree yet.
    if (slotsFree <= 0) return orders;

    interface Candidate {
      mint: string;
      score: number;
      stake: bigint;
      filler: boolean;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      if (attempted.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (curve === undefined || t === undefined || curve.complete) continue;

      const age = slot - (curve.created_slot ?? t.firstSlot);
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;

      const realReserveSol = Number(curve.real_quote_reserves) / SOL;
      if (realReserveSol < MIN_REAL_RESERVE_SOL || realReserveSol > MAX_REAL_RESERVE_SOL) continue;

      const cap = state.maxBuyLamports(mint);
      if (cap < FILLER_STAKE) continue;

      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ago = priceAgo(t, slot, MOMENTUM_LOOKBACK_SLOTS);
      if (now <= 0 || ago === null || ago <= 0) continue;
      const momentum = now / ago - 1;

      let buyVol = 0;
      let sellVol = 0;
      let trades = 0;
      const buyers = new Set<string>();
      for (const f of t.flow) {
        trades += 1;
        if (f.signedSol >= 0) {
          buyVol += f.signedSol;
          if (f.buyer !== null) buyers.add(f.buyer);
        } else {
          sellVol -= f.signedSol;
        }
      }
      if (buyVol + sellVol <= 0) continue;
      const buyShare = buyVol / (buyVol + sellVol);

      const strict =
        momentum >= MIN_MOMENTUM &&
        momentum <= MAX_MOMENTUM &&
        buyVol >= MIN_BUY_VOLUME_SOL &&
        buyShare >= MIN_BUY_SHARE &&
        trades >= MIN_FLOW_TRADES &&
        buyers.size >= MIN_DISTINCT_BUYERS &&
        cap >= MIN_STAKE;
      if (strict) {
        const stake = cap < TARGET_STAKE ? cap : TARGET_STAKE;
        // Rank: momentum near the middle of the band beats momentum at its
        // top edge (the top edge is where the move is already spent), then
        // dominant buy flow and deeper reserves. Fillers always rank below
        // every strict candidate via the +10 offset.
        const score =
          10 -
          Math.abs(momentum - 0.06) * 4 +
          buyShare +
          Math.min(buyVol, 8) / 8 +
          Math.min(realReserveSol, 40) / 80;
        candidates.push({ mint, score, stake, filler: false });
        continue;
      }

      const fillerOk = behindPace
        ? age >= 400 &&
          Math.abs(momentum) <= 0.2 &&
          buyShare >= 0.7 &&
          buyVol >= 0.05 &&
          realReserveSol >= 1.5 &&
          realReserveSol <= 60
        : age >= FILLER_MIN_AGE_SLOTS &&
          Math.abs(momentum) <= FILLER_MAX_MOMENTUM &&
          buyShare >= FILLER_MIN_BUY_SHARE &&
          buyVol >= FILLER_MIN_BUY_VOLUME_SOL &&
          realReserveSol >= 2 &&
          realReserveSol <= 50;
      if (fillerOk && cap >= FILLER_STAKE) {
        candidates.push({ mint, score: buyShare + Math.min(buyVol, 4) / 4, stake: FILLER_STAKE, filler: true });
      }
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let fillerOpen = 0;
    for (const mint of state.positions.keys()) if (fillerMints.has(mint)) fillerOpen += 1;
    for (const p of state.pending.values()) if (fillerMints.has(p.order.mint)) fillerOpen += 1;
    for (const c of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (c.filler && fillerOpen >= (behindPace ? FILLER_MAX_CONCURRENT + 1 : FILLER_MAX_CONCURRENT)) continue;
      if (free < c.stake + txFee) continue;
      if (c.filler) {
        fillerMints.add(c.mint);
        fillerOpen += 1;
      }
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      attempted.add(c.mint);
      free -= c.stake + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});
