'use strict';

const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const coingecko = require('./coingecko');
const yahoo = require('./yahoo');
const solana = require('./solana');
const paper = require('./paper');
const { sleep } = require('./http');

const DATA_DIR = config.dataDir;
const MINTS_FILE = path.join(DATA_DIR, 'mints.json');
const SNAPSHOTS_FILE = config.snapshotsPath || path.join(DATA_DIR, 'snapshots.json');

// ---------------------------------------------------------------------------
// Persistent caches (mint addresses and premium snapshots survive restarts,
// so a restart never hammers the rate-limited upstreams).
// ---------------------------------------------------------------------------

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, value) {
  // Persistence is a cache, never a hard dependency: if the host's
  // filesystem is read-only, keep serving from memory and say so once.
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch (err) {
    console.error(`[state] could not persist ${file}: ${err.message}`);
  }
}

const state = {
  markets: [], // latest CoinGecko markets rows (whole universe)
  marketsAt: null,
  mints: loadJson(MINTS_FILE, {}), // coinId -> solana mint | null
  underlyings: new Map(), // ticker -> last good Yahoo quote
  underlyingErrors: new Map(), // ticker -> last error message
  solana: new Map(), // mint -> { supply, rawAmount, supplyAt }
  snapshots: loadJson(SNAPSHOTS_FILE, []), // [{ ts, p: { coinId: premiumPct } }]
  lastSnapshotAt: 0,
  sources: {
    coingecko: { lastOk: null, lastError: null },
    yahoo: { lastOk: null, lastError: null },
    solana: { lastOk: null, lastError: null },
  },
  // Has this process ever fetched the source live? Seed data (below) fills
  // the state at boot, but until a source's first live success in THIS
  // process its data is reported as stale, however fresh the seed looks.
  live: { coingecko: false, yahoo: false, solana: false },
};

function markOk(source) {
  state.sources[source].lastOk = new Date().toISOString();
  state.sources[source].lastError = null;
  state.live[source] = true;
}
function markErr(source, err) {
  state.sources[source].lastError = String(err && err.message ? err.message : err);
}

// ---------------------------------------------------------------------------
// Cold-start seed. A fresh deploy has no caches and its first live fetch may
// be throttled (datacenter IPs get HTTP 429 from CoinGecko's public API), so
// the repo ships a committed snapshot of a real /api/assets payload. It is
// loaded as the initial state WITH its original timestamps: the terminal
// renders real numbers immediately, honestly badged stale, until the first
// successful live fetch replaces them. The paper book is NOT seeded — it
// starts from data/paper.json, or a clean $100,000 book if none exists.
// ---------------------------------------------------------------------------

function loadSeed() {
  const seed = loadJson(config.seedPath, null);
  if (!seed || !Array.isArray(seed.assets) || seed.assets.length === 0) return;

  state.markets = seed.assets.map((a) => ({
    id: a.id,
    symbol: a.symbol,
    name: a.name,
    image: a.image,
    tokenPrice: a.tokenPrice,
    change24hPct: a.change24hPct,
    volume24h: a.volume24h,
    marketCap: a.marketCap,
  }));
  state.marketsAt = seed.pricesAsOf || null;

  for (const source of ['coingecko', 'yahoo', 'solana']) {
    const s = seed.sources && seed.sources[source];
    if (s) {
      state.sources[source].lastOk = s.lastOk || null;
      state.sources[source].lastError = s.lastError || null;
    }
  }

  for (const a of seed.assets) {
    if (a.underlying && a.underlying.ticker) {
      state.underlyings.set(a.underlying.ticker, {
        ticker: a.underlying.ticker,
        price: a.underlying.price,
        currency: a.underlying.currency,
        exchange: null,
        asOf: a.underlying.asOf,
      });
    }
    if (a.solana && a.solana.mint) {
      if (!(a.id in state.mints)) state.mints[a.id] = a.solana.mint;
      if (!state.solana.has(a.solana.mint)) {
        state.solana.set(a.solana.mint, {
          supply: a.solana.supply ?? undefined,
          supplyAt: a.solana.supplyAt || undefined,
        });
      }
    }
  }

  console.log(
    `[seed] loaded ${seed.assets.length} assets as of ${seed.pricesAsOf} ` +
      'as the initial state (shown as stale until the first live fetch lands)',
  );
}

loadSeed();

// ---------------------------------------------------------------------------
// US market hours: regular session 09:30–16:00 America/New_York, Mon–Fri.
// (Exchange holidays are not modelled; the label says "regular hours".)
// ---------------------------------------------------------------------------

function marketStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  const weekday = get('weekday');
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  const open = isWeekday && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
  return { open, nyTime: `${weekday} ${get('hour')}:${get('minute')} ET` };
}

// ---------------------------------------------------------------------------
// Universe: top 30 xStocks by market cap THAT HAVE a computable USD
// premium. Private-company xStocks (SpaceX / Anthropic — no underlying) and
// the KRW underlying (SK Hynix) can never produce a premium, so they are
// excluded from the tradable universe rather than shown as dead rows.
// ---------------------------------------------------------------------------

function computePremium(coin) {
  const ticker = yahoo.deriveTicker(coin);
  if (!ticker) return { premiumPct: null, underlying: null, note: 'private' };
  const quote = state.underlyings.get(ticker);
  if (!quote) {
    return {
      premiumPct: null,
      underlying: null,
      note: state.underlyingErrors.has(ticker) ? 'error' : 'loading',
      ticker,
    };
  }
  if (quote.currency !== 'USD') {
    return { premiumPct: null, underlying: quote, note: 'non-usd', ticker };
  }
  const premiumPct = (coin.tokenPrice / quote.price - 1) * 100;
  return { premiumPct, underlying: quote, note: null, ticker };
}

function trackedAssets() {
  const out = [];
  for (const coin of state.markets) {
    if (out.length >= config.trackCount) break;
    const ticker = yahoo.deriveTicker(coin);
    if (!ticker) continue; // private company — no underlying exists
    if (ticker.endsWith('.KS')) continue; // KRW underlying — no USD premium
    out.push(coin);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Refresh cycles
// ---------------------------------------------------------------------------

let priceRefreshRunning = false;
async function refreshPrices() {
  // A throttled cycle now retries in-cycle for ~2 minutes, which can outlast
  // the 120 s cadence — never let two price refreshes run at once.
  if (priceRefreshRunning) return;
  priceRefreshRunning = true;
  try {
    await refreshCycle();
  } finally {
    priceRefreshRunning = false;
  }
}

async function refreshCycle() {
  let marketsOk = false;
  try {
    const markets = await coingecko.fetchMarkets();
    state.markets = markets;
    state.marketsAt = new Date().toISOString();
    markOk('coingecko');
    marketsOk = true;
  } catch (err) {
    markErr('coingecko', err);
    console.log(
      `[refresh] coingecko markets failed (${err.message}); ` +
        'keeping last good data and retrying on the next cycle',
    );
  }

  // Yahoo quotes for every tracked asset that has an underlying ticker.
  const tickers = new Map();
  for (const coin of trackedAssets()) {
    const t = yahoo.deriveTicker(coin);
    if (t) tickers.set(t, true);
  }
  const list = [...tickers.keys()];
  let anyOk = false;
  for (let i = 0; i < list.length; i += 4) {
    await Promise.all(
      list.slice(i, i + 4).map(async (ticker) => {
        try {
          const quote = await yahoo.fetchUnderlying(ticker);
          state.underlyings.set(ticker, quote);
          state.underlyingErrors.delete(ticker);
          anyOk = true;
        } catch (err) {
          state.underlyingErrors.set(ticker, String(err.message || err));
        }
      }),
    );
  }
  if (anyOk) markOk('yahoo');
  else if (list.length) markErr('yahoo', new Error(state.underlyingErrors.values().next().value));

  // Only trade on a cycle where CoinGecko actually delivered: seed or
  // last-good prices must never open paper positions.
  if (marketsOk && state.live.coingecko) {
    runTradingCycle();
  }
}

function pricedAssets() {
  return trackedAssets()
    .map((coin) => {
      const { premiumPct, underlying, ticker } = computePremium(coin);
      if (premiumPct == null || !underlying) return null;
      return {
        id: coin.id,
        symbol: coin.symbol,
        name: coin.name,
        ticker,
        tokenPrice: coin.tokenPrice,
        stockPrice: underlying.price,
        premiumPct,
      };
    })
    .filter(Boolean);
}

function runTradingCycle() {
  const assets = pricedAssets();
  if (!assets.length) return;
  paper.evaluate(assets, new Date());
  maybeSnapshot();
}

function maybeSnapshot() {
  const now = Date.now();
  if (now - state.lastSnapshotAt < config.snapshotEveryMs) return;
  state.lastSnapshotAt = now;
  const p = {};
  for (const a of pricedAssets()) p[a.id] = a.premiumPct;
  if (!Object.keys(p).length) return;
  state.snapshots.push({ ts: new Date(now).toISOString(), p });
  const cutoff = now - config.snapshotKeepMs;
  state.snapshots = state.snapshots
    .filter((s) => Date.parse(s.ts) >= cutoff)
    .slice(-config.snapshotKeepMax);
  saveJson(SNAPSHOTS_FILE, state.snapshots);
}

// Largest |premium| observation per asset, from THIS server's own recorded
// snapshots only — real observed data, never reconstructed.
function gapExtremes() {
  const best = new Map(); // coinId -> { premiumPct, ts }
  for (const s of state.snapshots) {
    for (const [id, v] of Object.entries(s.p)) {
      const cur = best.get(id);
      if (!cur || Math.abs(v) > Math.abs(cur.premiumPct)) {
        best.set(id, { premiumPct: v, ts: s.ts });
      }
    }
  }
  const meta = new Map(state.markets.map((c) => [c.id, c]));
  return [...best.entries()]
    .map(([id, v]) => ({
      id,
      symbol: meta.has(id) ? meta.get(id).symbol : id,
      name: meta.has(id) ? meta.get(id).name : id,
      premiumPct: v.premiumPct,
      observedAt: v.ts,
    }))
    .sort((a, b) => Math.abs(b.premiumPct) - Math.abs(a.premiumPct));
}

// Resolve Solana mint addresses for the tracked coins, one CoinGecko detail
// call at a time with wide spacing (public rate limits), persisted to disk.
let mintLoopRunning = false;
async function resolveMints() {
  if (mintLoopRunning) return;
  mintLoopRunning = true;
  try {
    const targets = trackedAssets().filter((c) => !(c.id in state.mints));
    for (const coin of targets) {
      try {
        state.mints[coin.id] = await coingecko.fetchSolanaMint(coin.id);
      } catch (err) {
        // Leave unresolved and retry on a later pass; do not cache failures.
        console.error(`[mints] ${coin.id}: ${err.message}`);
        await sleep(10_000);
        continue;
      }
      saveJson(MINTS_FILE, state.mints);
      await sleep(6_500);
    }
  } finally {
    mintLoopRunning = false;
  }
}

async function refreshSolana() {
  const targets = trackedAssets()
    .map((c) => ({ coin: c, mint: state.mints[c.id] }))
    .filter((x) => x.mint);
  let anyOk = false;
  for (const { mint } of targets) {
    const prev = state.solana.get(mint) || {};
    try {
      const s = await solana.fetchTokenSupply(mint);
      prev.supply = s.supply;
      prev.rawAmount = s.rawAmount;
      prev.supplyAt = new Date().toISOString();
      anyOk = true;
    } catch (err) {
      markErr('solana', err);
    }
    state.solana.set(mint, prev);
    await sleep(800);
  }
  if (anyOk) markOk('solana');
}

// ---------------------------------------------------------------------------
// API payloads
// ---------------------------------------------------------------------------

const NOTES = {
  private: 'Private company — no public underlying exists, so no premium is shown.',
  'non-usd': 'Underlying trades in a non-USD currency; premium against the USD token price is not computed.',
  error: 'Underlying quote unavailable right now (Yahoo Finance error).',
  loading: 'Underlying quote is still loading.',
};

function sourceHealth(source, staleAfterMs) {
  const s = state.sources[source];
  // Stale when the timestamp is old — and also whenever this process has
  // not yet fetched the source live (i.e. what is on screen is seed data).
  const stale =
    !state.live[source] ||
    !s.lastOk ||
    Date.now() - Date.parse(s.lastOk) > staleAfterMs;
  return { lastOk: s.lastOk, lastError: s.lastError, stale };
}

function buildAssetsPayload() {
  const bookSnap = paper.snapshot();
  const openByAsset = new Map(bookSnap.positions.map((p) => [p.coinId, p]));
  const assets = trackedAssets().map((coin) => {
    const { premiumPct, underlying, note, ticker } = computePremium(coin);
    const mint = state.mints[coin.id] || null;
    const sol = mint ? state.solana.get(mint) : null;
    const open = openByAsset.get(coin.id) || null;
    let signalState = 'WATCHING';
    if (open) signalState = 'IN POSITION';
    else if (premiumPct != null && Math.abs(premiumPct) >= config.entryPct) signalState = 'SIGNAL';
    return {
      id: coin.id,
      name: coin.name,
      symbol: coin.symbol,
      image: coin.image,
      tokenPrice: coin.tokenPrice,
      change24hPct: coin.change24hPct,
      volume24h: coin.volume24h,
      marketCap: coin.marketCap,
      underlyingTicker: ticker || null,
      underlying: underlying
        ? {
            ticker: underlying.ticker,
            price: underlying.price,
            currency: underlying.currency,
            asOf: underlying.asOf,
          }
        : null,
      underlyingNote: note ? NOTES[note] : null,
      premiumPct,
      distanceToEntryPct:
        premiumPct == null ? null : config.entryPct - Math.abs(premiumPct),
      state: signalState,
      openPositionId: open ? open.id : null,
      solana: mint
        ? {
            mint,
            supply: sol ? sol.supply ?? null : null,
            supplyAt: sol ? sol.supplyAt ?? null : null,
          }
        : null,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    paper: true,
    market: marketStatus(),
    pricesAsOf: state.marketsAt,
    strategy: bookSnap.strategy,
    sources: {
      coingecko: sourceHealth('coingecko', 5 * 60_000),
      yahoo: sourceHealth('yahoo', 10 * 60_000),
      solana: sourceHealth('solana', 30 * 60_000),
    },
    assets,
  };
}

function buildBookPayload() {
  return {
    generatedAt: new Date().toISOString(),
    market: marketStatus(),
    ...paper.snapshot(),
    gapExtremes: gapExtremes(),
    snapshotCount: state.snapshots.length,
    snapshotEveryMs: config.snapshotEveryMs,
  };
}

// ---------------------------------------------------------------------------
// Boot + timers
// ---------------------------------------------------------------------------

let started = false;
async function start() {
  if (started) return;
  started = true;
  await refreshPrices();
  resolveMints().then(() => refreshSolana());
  setInterval(async () => {
    await refreshPrices();
    resolveMints();
  }, config.priceRefreshMs);
  setInterval(refreshSolana, config.solanaRefreshMs);
}

module.exports = { start, buildAssetsPayload, buildBookPayload, marketStatus };
