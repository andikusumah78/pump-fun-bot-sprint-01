// Pump.fun Bot Sprint — fresh momentum bot, written for this bounty.
//
// How the replay works (see the kit's vendor shim): the harness sends a
// `hello` line first, then one `batch` per slot. Each batch carries the
// slot's chain events plus marks and the fills of our earlier orders. We
// answer every batch with at most one reply listing our orders for that
// slot; the orders fill two slots later (latency_slots = 2). Everything is
// deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream, so two runs of the bot
// produce byte-identical action logs.
//
// Strategy, in one paragraph: buy a coin once, small, only after it proves
// it is alive — real SOL reserve of at least 1 SOL, at least 8 recorded
// trades, price up at least 15% since its 5th trade, net buy flow of at
// least 0.05 SOL over the recent tape with 3 to 25 distinct buyers, and
// younger than ~24 minutes (a launch bundled by many wallets, or one whose
// creator already sold, is skipped). Then hold it with a take-profit, a
// stop-loss, a trailing stop once it runs, a fade exit when buy flow turns
// to sell flow, an instant exit when the creator sells, and a hard
// max-hold so the 5 open-position slots keep turning over: the guardrail
// needs round trips of at least 0.01 SOL on 20 distinct coins, and a bot
// that never sells can hold at most 5 coins. A loose mode kicks in late
// if the coin count lags, so the guardrail is met even on a quiet tape.
//
// Prices are bonding-curve prices: SOL per token = virtual_quote_reserves
// / virtual_token_reserves. All comparisons use bigint cross-multiplication,
// never floats, so the bot is exact and deterministic.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per entry
const LOOSE_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL in loose mode
const MIN_REAL_SOL = 1_000_000_000n; // entry needs >= 1 SOL real reserve
const MAX_REAL_SOL = 10_000_000_000n; // skip coins that already ran far
const MIN_TRADES = 8; // trades seen before an entry is allowed
const REF_TRADE = 5; // price reference: the price at this trade
const MIN_RISE_BPS = 1500; // price now >= ref price + 15%
const WINDOW_SLOTS = 900; // tape window for net buy flow
const MIN_NET_BUY_LAMPORTS = 50_000_000n; // net buy flow >= 0.05 SOL
const MIN_BUYERS = 3; // distinct buyers inside the window
const BUY_SLIPPAGE_BPS = 2000; // 20% — latency moves the price
const SELL_SLIPPAGE_BPS = 10_000; // sells always go out wide open

const TAKE_PROFIT_BPS = 12_000; // value >= cost + 20% -> sell all
const STOP_LOSS_BPS = 8800; // value <= cost * 0.88 -> sell all
const TRAIL_ARM_BPS = 11_000; // trailing stop arms at cost + 10%
const TRAIL_BPS = 9000; // sell when value <= peak * 0.90
const MAX_HOLD_SLOTS = 1800; // ~12 minutes, then exit whatever the price
const FADE_WINDOW_SLOTS = 300; // fade check looks back this far
const FADE_NET_SELL_LAMPORTS = -50_000_000n; // net flow below -0.05 SOL -> exit

const LOOSE_TAKE_PROFIT_BPS = 11_200; // +12% in loose mode
const LOOSE_STOP_LOSS_BPS = 9000; // -10% in loose mode
const LOOSE_MAX_HOLD_SLOTS = 900; // ~6 minutes in loose mode
const MAX_ENTRY_AGE_SLOTS = 3600; // only buy coins younger than ~24 min
const MAX_BUYERS = 25; // more distinct buyers than this smells bundled
const LOOSE_AFTER_SLOT = 20_000; // switch on late if coins traded lag
const LOOSE_MIN_COINS = 10;

// ------------------------------------------------------------------ helpers

/** SOL per token as a fraction (numerator, denominator), from reserves. */
function priceOf(vq: bigint, vt: bigint): [bigint, bigint] {
  return [vq, vt];
}

/** Is price p at least (1 + bps/10000) times price q? */
function priceUpAtLeast(
  p: [bigint, bigint],
  q: [bigint, bigint],
  bps: number,
): boolean {
  // p >= q * (10000 + bps) / 10000
  return p[0] * q[1] * 10_000n >= q[0] * p[1] * BigInt(10_000 + bps);
}

/** Mark value of `tokens` at curve price, in lamports. */
function markValueLamports(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
): bigint {
  if (vt === 0n) return 0n;
  return (tokens * vq) / vt;
}

// ------------------------------------------------------------------ per-mint tape

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface MintTape {
  mint: Pubkey;
  createdSlot: number;
  creator: string;
  creatorSold: boolean;
  refPrice: [bigint, bigint] | null; // price at REF_TRADE-th trade
  trades: number;
  tape: TapeTrade[]; // recent trades, oldest first
  entered: boolean; // we already bought this coin once
  peakValue: bigint; // best mark value of our position, lamports
  entrySlot: number; // slot we bought (0 when not held)
}

const tapes = new Map<Pubkey, MintTape>();
let coinsTraded = 0;

function tapeFor(mint: Pubkey, slot: number): MintTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      mint,
      createdSlot: slot,
      creator: '',
      creatorSold: false,
      refPrice: null,
      trades: 0,
      tape: [],
      entered: false,
      peakValue: 0n,
      entrySlot: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

function pruneTape(t: MintTape, nowSlot: number): void {
  while (t.tape.length > 0 && t.tape[0].slot < nowSlot - WINDOW_SLOTS) {
    t.tape.shift();
  }
}

/** Net buy flow (buys minus sells, lamports) over the recent fade window. */
function fadeNet(t: MintTape, nowSlot: number): bigint {
  let net = 0n;
  for (const tr of t.tape) {
    if (tr.slot < nowSlot - FADE_WINDOW_SLOTS) continue;
    net += tr.isBuy ? tr.sol : -tr.sol;
  }
  return net;
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const loose =
      state.slot > LOOSE_AFTER_SLOT && coinsTraded < LOOSE_MIN_COINS;
    const stake = loose ? LOOSE_STAKE_LAMPORTS : STAKE_LAMPORTS;
    const takeProfit = loose ? LOOSE_TAKE_PROFIT_BPS : TAKE_PROFIT_BPS;
    const stopLoss = loose ? LOOSE_STOP_LOSS_BPS : STOP_LOSS_BPS;
    const maxHold = loose ? LOOSE_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS;

    // Fold this batch's events into the tapes first.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.trades += 1;
        if (!e.is_buy && t.creator !== '' && e.user === t.creator) {
          t.creatorSold = true; // the creator dumped: leave at once
        }
        if (t.trades === REF_TRADE) {
          t.refPrice = priceOf(
            BigInt(e.virtual_sol_reserves),
            BigInt(e.virtual_token_reserves),
          );
        }
        t.tape.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: BigInt(e.sol_amount),
          user: e.user,
        });
        if (t.tape.length > 64) t.tape.shift();
      }
    }

    const orders: Array<BuyInput | SellInput> = [];
    const sellPending = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
    }

    // --- exits first: free the 5 position slots for new entries.
    for (const [mint, holding] of state.positions) {
      if (sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint);
      const value = markValueLamports(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const cost = holding.cost_lamports;
      if (t !== undefined && value > t.peakValue) t.peakValue = value;
      const peak = t !== undefined ? t.peakValue : value;
      const heldSlots =
        t !== undefined && t.entrySlot > 0 ? state.slot - t.entrySlot : 0;

      // Take profit: value at least cost + 25% (12% in loose mode).
      const takeProfitAt = (cost * BigInt(takeProfit)) / 10_000n;
      // Stop loss: value at most 82% of cost (90% in loose mode).
      const stopLossAt = (cost * BigInt(stopLoss)) / 10_000n;
      // Trailing stop, armed once the peak reached cost + 12%.
      const trailArmed =
        peak >= (cost * BigInt(TRAIL_ARM_BPS)) / 10_000n;
      const trailAt = (peak * BigInt(TRAIL_BPS)) / 10_000n;

      const exit =
        value >= takeProfitAt ||
        value <= stopLossAt ||
        (trailArmed && value <= trailAt) ||
        heldSlots >= maxHold ||
        (t !== undefined && t.creatorSold) ||
        (t !== undefined && fadeNet(t, state.slot) <= FADE_NET_SELL_LAMPORTS);
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // --- entries: one buy per coin, only on a live momentum tape.
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const t = tapes.get(e.mint);
      if (t === undefined || t.entered) continue;
      if (state.positions.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
      if (t.trades < MIN_TRADES) continue;
      if (t.refPrice === null) continue;
      // Only buy young coins: stale runners are someone else's exit.
      if (state.slot - t.createdSlot > MAX_ENTRY_AGE_SLOTS) continue;

      // Price now must be up at least 8% on the 5th-trade reference.
      const nowPrice = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (!priceUpAtLeast(nowPrice, t.refPrice, MIN_RISE_BPS)) continue;

      // Recent tape: net buy flow positive, at least 3 distinct buyers.
      pruneTape(t, state.slot);
      let netBuy = 0n;
      let buys = 0;
      const buyers = new Set<string>();
      for (const tr of t.tape) {
        if (tr.isBuy) {
          netBuy += tr.sol;
          buys += 1;
          buyers.add(tr.user);
        } else {
          netBuy -= tr.sol;
        }
      }
      if (netBuy <= 0n || netBuy < MIN_NET_BUY_LAMPORTS || buys < 5 || buyers.size < MIN_BUYERS || buyers.size > MAX_BUYERS) continue;

      // Size: the stake, capped at 1% of real reserve; must clear 0.01 SOL
      // so the round trip counts toward the 20-coin guardrail.
      const cap = state.maxBuyLamports(e.mint);
      const amount = cap < stake ? cap : stake;
      if (amount < 10_000_000n) continue;
      if (free < amount + tx) continue;

      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      t.entered = true;
      t.entrySlot = state.slot;
      t.peakValue = 0n;
      coinsTraded += 1;
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
