'use strict';

const path = require('node:path');

// Central configuration. Everything has a keyless default: the app must run
// with zero environment variables set. Strategy parameters are all
// env-configurable so a demo can run a faster / more sensitive book without
// touching code (see README).

// CoinGecko key tiers. A key is useless without knowing which API host and
// header it belongs to:
//   demo (Demo / free keys)  -> public host, `x-cg-demo-api-key` header
//   pro  (Analyst / paid)    -> pro host,    `x-cg-pro-api-key` header
// With no key at all the app stays keyless on the public host.
const coingeckoApiKey = process.env.COINGECKO_API_KEY || '';
const coingeckoTier = process.env.COINGECKO_API_TIER === 'pro' ? 'pro' : 'demo';
const coingeckoPro = Boolean(coingeckoApiKey) && coingeckoTier === 'pro';

const num = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

const priceRefreshMs = num(process.env.PRICE_REFRESH_MS, 120_000);

module.exports = {
  port: Number(process.env.PORT || 8791),

  // Local data directory (mint cache, premium snapshots, paper book).
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  snapshotsPath: process.env.SNAPSHOTS_PATH || null,
  paperPath: process.env.PAPER_PATH || null,

  coingeckoApiKey,
  coingeckoTier,
  coingeckoBase: coingeckoPro
    ? 'https://pro-api.coingecko.com/api/v3'
    : 'https://api.coingecko.com/api/v3',
  coingeckoCategory: 'xstocks-ecosystem',

  // Committed cold-start seed (a real /api/assets payload captured from a
  // live run). Loaded as the initial market state so a fresh deploy never
  // renders an empty table; replaced by live data on the first fetch.
  seedPath: path.join(__dirname, '..', 'seed', 'seed.json'),

  // Solana JSON-RPC endpoint (keyless public cluster by default).
  solanaRpcUrl: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',

  // Universe: top 30 xStocks by market cap with a computable USD premium.
  trackCount: 30,
  detailCount: 30,

  // Refresh cadence (ms). One batched CoinGecko call per cycle.
  priceRefreshMs,
  solanaRefreshMs: num(process.env.SOLANA_REFRESH_MS, 600_000),

  // Premium snapshots are recorded every cycle by default. SNAPSHOT_EVERY_MS
  // overrides the sampling interval (e.g. 30000 for a local demo run that
  // samples every 30 s). Snapshots older than 7 days are pruned.
  snapshotEveryMs: num(process.env.SNAPSHOT_EVERY_MS, priceRefreshMs),
  snapshotKeepMs: 7 * 24 * 3600_000,
  snapshotKeepMax: 20_000,

  // ------------------------------------------------------------------
  // Paper-trading strategy (all values are PAPER / simulated).
  // ------------------------------------------------------------------
  startingCash: num(process.env.STARTING_CASH, 100_000),
  notionalPerLeg: num(process.env.NOTIONAL_PER_LEG, 10_000),
  entryPct: num(process.env.ENTRY_PCT, 1.5), // |premium| >= this opens
  exitPct: num(process.env.EXIT_PCT, 0.3), //   |premium| <= this closes (capture)
  stopPct: num(process.env.STOP_PCT, 4.0), //   |premium| >= this stop-out closes
  maxPositions: Math.floor(num(process.env.MAX_POSITIONS, 5)),
  maxAgeMs: num(process.env.MAX_AGE_HOURS, 24) * 3600_000, // timeout close

  // Underlying-ticker overrides, keyed by CoinGecko coin id.
  // Default derivation: symbol.toUpperCase() minus the trailing "X"
  // (TSLAX -> TSLA, NVDAX -> NVDA, SPYX -> SPY, QQQX -> QQQ, GLDX -> GLD).
  // `null` means "no public underlying exists — never fabricate one".
  tickerOverrides: {
    // SpaceX and Anthropic are private companies. Yahoo happens to have
    // unrelated listings under SPCX/ANT, so deriving a ticker would produce
    // a plausible-looking but fake premium. Explicitly none.
    'spacex-xstocks': null,
    'anthropic-xstock': null,
    // SK Hynix trades in Seoul in KRW — no USD premium is computed.
    'sk-hynix-xstock': '000660.KS',
    // Berkshire's class-B ticker is BRK.B in the symbol, but Yahoo's chart
    // API only serves it as BRK-B (BRK.B 404s).
    'berkshire-hathaway-xstock': 'BRK-B',
  },
};
