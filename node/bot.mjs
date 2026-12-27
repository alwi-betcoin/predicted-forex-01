// Nusantara Carry FX — conservative live forex bot for predicted-forex-week-01.
//
// One tick per run (the scheduler calls it every two hours). Each tick:
//   1. reads the paper account and open positions from predicted.gg,
//   2. scores five Kraken forex pairs with an hourly EMA(8/32) trend plus
//      24-hour momentum, scaled by recent hourly volatility,
//   3. moves each position at most one tranche toward a small target weight,
//      tagging every order mf1.<commit8>.<n> for repo-to-tape attribution.
//
// Risk shape, tuned for MPPM(gamma=10) rather than raw return:
//   - gross exposure capped at 50% of equity, 12% in any single pair,
//     18% across the two USD-base pairs combined (they move together);
//   - a -0.35% day stops trading for the rest of that New York day and
//     flattens; a +0.60% day halves every target to lock the gain in;
//   - a position 0.9% under water against its average cost is closed and
//     that pair is benched for twelve hours;
//   - flat over the New Year weekend and flat before the final cut, so no
//     gap or deadline mark can hurt an open position;
//   - no orders inside the daily 16:55-17:15 New York rollover pause.
//
// Paper trading only. The API key arrives by environment and is never
// written to disk here; state (order counter, day anchor, benches) lives in
// a JSON file outside the repository.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API_BASE = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const DEADLINE_MS = Date.parse("2027-01-04T22:00:00Z");
const WEEKEND_FLAT_FROM = Date.parse("2026-12-31T20:30:00Z");
const WEEKEND_REOPEN = Date.parse("2027-01-03T22:20:00Z");
const FINAL_FLAT_FROM = Date.parse("2027-01-04T21:15:00Z");

const PAIRS = [
  { symbol: "EUR-USD.KRAKEN", kraken: "EURUSD", usdBase: false },
  { symbol: "GBP-USD.KRAKEN", kraken: "GBPUSD", usdBase: false },
  { symbol: "AUD-USD.KRAKEN", kraken: "AUDUSD", usdBase: false },
  { symbol: "USD-CAD.KRAKEN", kraken: "USDCAD", usdBase: true },
  { symbol: "USD-CHF.KRAKEN", kraken: "USDCHF", usdBase: true },
];

const GROSS_CAP = 0.5;
const PAIR_CAP = 0.12;
const USD_BASE_CAP = 0.18;
const TRANCHE_CAP = 0.045; // largest single-tick move, as an equity share
const MIN_TRADE_USD = 700;
const DAY_STOP = -0.0035;
const DAY_LOCK = 0.006;
const POSITION_STOP = 0.009;
const BENCH_MS = 12 * 60 * 60 * 1000;

function need(name) {
  const value = (process.env[name] || "").trim();
  if (!value) throw new Error(`environment variable ${name} is required`);
  return value;
}

async function callApi(key, path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hourlyCloses(krakenPair) {
  const url = `https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${krakenPair}&interval=60`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`Kraken OHLC HTTP ${response.status} for ${krakenPair}`);
  const doc = await response.json();
  if (Array.isArray(doc.error) && doc.error.length > 0) throw new Error(`Kraken: ${doc.error.join(", ")}`);
  const series = Object.values(doc.result || {}).find((value) => Array.isArray(value));
  if (!series || series.length < 60) throw new Error(`not enough hourly bars for ${krakenPair}`);
  return series.map((bar) => Number(bar[4])).filter((close) => close > 0);
}

function ema(values, span) {
  const alpha = 2 / (span + 1);
  let current = values[0];
  for (let i = 1; i < values.length; i += 1) current = alpha * values[i] + (1 - alpha) * current;
  return current;
}

function stdev(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

// Trend score in [-1, 1]: EMA separation and one-day momentum, each divided
// by hourly volatility so a quiet pair and a jumpy pair are judged alike.
function trendScore(closes) {
  const last = closes[closes.length - 1];
  const fast = ema(closes.slice(-120), 8);
  const slow = ema(closes.slice(-120), 32);
  const dayAgo = closes[closes.length - 25];
  const hourlyReturns = [];
  for (let i = closes.length - 48; i < closes.length; i += 1) {
    hourlyReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const vol = Math.max(stdev(hourlyReturns), 0.0002);
  const separation = (fast - slow) / last / vol;
  const momentum = Math.log(last / dayAgo) / (vol * Math.sqrt(24));
  const blended = 0.65 * separation + 0.35 * momentum;
  return { score: Math.tanh(blended), last, vol };
}

function newYorkParts(now) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  const pick = (type) => parts.find((part) => part.type === type).value;
  return {
    dayKey: `${pick("year")}-${pick("month")}-${pick("day")}`,
    minutes: Number(pick("hour")) % 24 * 60 + Number(pick("minute")),
  };
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { counter: Math.floor(Date.now() / 1000), dayKey: "", dayStartEquity: 0, pausedDay: "", benchUntil: {} };
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function placeOrder(key, state, commit8, order) {
  state.counter += 1;
  const clientOrderId = `mf1.${commit8}.${state.counter}`;
  const accepted = await callApi(key, "/v1/orders", {
    method: "POST",
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: "fx", type: "market", time_in_force: "gtc", ...order }),
  });
  const placed = accepted.order || {};
  console.log(
    `${clientOrderId} ${order.side} ${order.symbol} ` +
    `${order.notional ? `$${order.notional}` : `qty ${order.qty}`} ` +
    `status=${placed.status || "?"} filled=${placed.filled_qty ?? "?"}`,
  );
  return placed;
}

// Close (or trim) a position by quantity; opening and adding use notional.
async function moveToward(key, state, commit8, pair, currentUsd, targetUsd, equity) {
  const gap = targetUsd - currentUsd;
  const tranche = Math.max(-TRANCHE_CAP * equity, Math.min(TRANCHE_CAP * equity, gap / 2));
  if (Math.abs(gap) < MIN_TRADE_USD || Math.abs(tranche) < MIN_TRADE_USD) return false;
  const reducing = currentUsd !== 0 && Math.sign(tranche) !== Math.sign(currentUsd);
  const crossing = reducing && Math.abs(tranche) > Math.abs(currentUsd);
  if (reducing && !crossing) {
    const share = Math.abs(tranche) / Math.abs(currentUsd);
    const qty = Math.abs(state.positions[pair.symbol].qty) * Math.min(share, 1);
    await placeOrder(key, state, commit8, {
      symbol: pair.symbol,
      side: currentUsd > 0 ? "sell" : "buy",
      qty: qty.toFixed(2),
    });
  } else {
    await placeOrder(key, state, commit8, {
      symbol: pair.symbol,
      side: tranche > 0 ? "buy" : "sell",
      notional: Math.abs(tranche).toFixed(2),
    });
  }
  return true;
}

async function flattenAll(key, state, commit8, positions, why) {
  let closed = 0;
  for (const pair of PAIRS) {
    const position = positions.get(pair.symbol);
    if (!position || position.qty === 0) continue;
    try {
      await placeOrder(key, state, commit8, {
        symbol: pair.symbol,
        side: position.qty > 0 ? "sell" : "buy",
        qty: Math.abs(position.qty).toFixed(2),
      });
      closed += 1;
    } catch (error) {
      console.error(`flatten ${pair.symbol} refused: ${error.message}`);
    }
  }
  console.log(`flatten (${why}): ${closed} closing order(s) sent`);
  return closed;
}

async function tick() {
  const key = need("CT_API_KEY");
  const commit8 = need("RACE_COMMIT8").toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("RACE_COMMIT8 must be 8 hex characters");
  const statePath = process.env.STATE_PATH || resolve(process.cwd(), "..", "private", "state.json");
  const state = loadState(statePath);
  const now = new Date();
  const nowMs = now.getTime();
  const ny = newYorkParts(now);

  const [account, positionList] = await Promise.all([
    callApi(key, "/v1/account"),
    callApi(key, "/v1/positions"),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error("account equity missing");
  const positions = new Map();
  for (const item of positionList.items || []) {
    positions.set(String(item.symbol), {
      qty: Number(item.qty || 0),
      avgCost: Number(item.avg_cost || 0),
      mark: Number(item.mark_price || 0),
      marketValue: Number(item.market_value || 0),
    });
  }
  state.positions = Object.fromEntries(positions);
  console.log(`tick ${now.toISOString()} equity=$${equity.toFixed(2)} open=${[...positions.values()].filter((p) => p.qty !== 0).length}`);

  if (state.dayKey !== ny.dayKey) {
    state.dayKey = ny.dayKey;
    state.dayStartEquity = equity;
  }
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;

  const inPause = ny.minutes >= 16 * 60 + 50 && ny.minutes <= 17 * 60 + 20;
  const weekendClosed = nowMs >= Date.parse("2026-12-31T22:00:00Z") && nowMs < WEEKEND_REOPEN;
  const mustFlatten =
    nowMs >= FINAL_FLAT_FROM && nowMs < DEADLINE_MS
      ? "final cut approaching"
      : nowMs >= WEEKEND_FLAT_FROM && nowMs < Date.parse("2026-12-31T22:00:00Z")
        ? "New Year weekend ahead"
        : null;

  try {
    if (nowMs >= DEADLINE_MS) {
      console.log("race over; no orders");
      return;
    }
    if (weekendClosed) {
      console.log("forex market closed for New Year weekend; holding flat, no orders");
      return;
    }
    if (inPause && !mustFlatten) {
      console.log("daily rollover pause in New York; no orders this tick");
      return;
    }
    if (mustFlatten) {
      await flattenAll(key, state, commit8, positions, mustFlatten);
      return;
    }
    if (state.pausedDay === ny.dayKey) {
      console.log(`day-stop already hit on ${ny.dayKey}; staying flat`);
      return;
    }
    if (dayReturn <= DAY_STOP) {
      state.pausedDay = ny.dayKey;
      console.log(`day-stop: ${(dayReturn * 100).toFixed(3)}% today; flattening and pausing`);
      await flattenAll(key, state, commit8, positions, "day-stop");
      return;
    }

    // Position stops first: a pair deep under water leaves and sits out.
    for (const pair of PAIRS) {
      const position = positions.get(pair.symbol);
      if (!position || position.qty === 0 || !position.avgCost || !position.mark) continue;
      const adverse = position.qty > 0
        ? (position.avgCost - position.mark) / position.avgCost
        : (position.mark - position.avgCost) / position.avgCost;
      if (adverse >= POSITION_STOP) {
        console.log(`position stop ${pair.symbol}: ${(adverse * 100).toFixed(3)}% adverse; closing, bench 12h`);
        await placeOrder(key, state, commit8, {
          symbol: pair.symbol,
          side: position.qty > 0 ? "sell" : "buy",
          qty: Math.abs(position.qty).toFixed(2),
        });
        state.benchUntil[pair.symbol] = nowMs + BENCH_MS;
        positions.set(pair.symbol, { ...position, qty: 0, marketValue: 0 });
      }
    }

    const targets = new Map();
    for (const pair of PAIRS) {
      if ((state.benchUntil[pair.symbol] || 0) > nowMs) {
        targets.set(pair.symbol, 0);
        console.log(`${pair.symbol} benched until ${new Date(state.benchUntil[pair.symbol]).toISOString()}`);
        continue;
      }
      try {
        const { score, last, vol } = trendScore(await hourlyCloses(pair.kraken));
        const strength = Math.abs(score);
        const weight = strength < 0.18 ? 0 : Math.sign(score) * Math.min(PAIR_CAP, 0.035 + 0.085 * strength);
        targets.set(pair.symbol, weight);
        console.log(`${pair.symbol} price=${last} vol=${(vol * 100).toFixed(3)}%/h score=${score.toFixed(3)} target=${(weight * 100).toFixed(2)}%`);
      } catch (error) {
        console.error(`${pair.symbol} signal failed (${error.message}); holding current position`);
        const held = positions.get(pair.symbol);
        targets.set(pair.symbol, held ? held.marketValue / equity : 0);
      }
    }

    // Correlated USD-base pairs share one cap; then the whole book is
    // scaled into the gross cap, and a strong day halves every target.
    const usdBaseGross = PAIRS.filter((pair) => pair.usdBase)
      .reduce((sum, pair) => sum + Math.abs(targets.get(pair.symbol)), 0);
    if (usdBaseGross > USD_BASE_CAP) {
      for (const pair of PAIRS.filter((candidate) => candidate.usdBase)) {
        targets.set(pair.symbol, targets.get(pair.symbol) * (USD_BASE_CAP / usdBaseGross));
      }
    }
    const gross = [...targets.values()].reduce((sum, weight) => sum + Math.abs(weight), 0);
    const dayScale = dayReturn >= DAY_LOCK ? 0.5 : 1;
    const scale = (gross > GROSS_CAP ? GROSS_CAP / gross : 1) * dayScale;
    if (dayScale < 1) console.log(`day-lock: +${(dayReturn * 100).toFixed(3)}% today; targets halved`);

    let orders = 0;
    for (const pair of PAIRS) {
      const held = positions.get(pair.symbol);
      const currentUsd = held ? held.marketValue : 0;
      const targetUsd = targets.get(pair.symbol) * scale * equity;
      try {
        if (await moveToward(key, state, commit8, pair, currentUsd, targetUsd, equity)) orders += 1;
      } catch (error) {
        console.error(`${pair.symbol} order refused: ${error.message}`);
      }
    }
    console.log(`tick done: ${orders} order(s), gross target ${(Math.min(gross, GROSS_CAP) * scale * 100).toFixed(1)}% of equity`);
  } finally {
    delete state.positions;
    saveState(statePath, state);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  tick().catch((error) => {
    console.error(`tick failed: ${error.message}`);
    process.exit(1);
  });
}
