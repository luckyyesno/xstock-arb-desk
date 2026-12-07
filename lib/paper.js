'use strict';

const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

// ---------------------------------------------------------------------------
// Paper book. ALL of this is simulated: no orders are placed, no wallet is
// involved, no funds move. The book is a ledger of hypothetical pair trades
// against live prices, persisted to data/paper.json and reloaded on boot.
//
// Accounting model: each position is a dollar-neutral pair — $NOTIONAL of
// exposure on each leg (long one side, short the other). Notional is
// exposure, not a cash outlay, so opening a position does not debit cash;
// realised P&L is credited/debited to cash when the position closes.
// Equity = cash + sum of unrealised P&L of open positions.
// ---------------------------------------------------------------------------

const PAPER_FILE = config.paperPath || path.join(config.dataDir, 'paper.json');

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch (err) {
    console.error(`[paper] could not persist ${file}: ${err.message}`);
  }
}

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

const book = loadJson(PAPER_FILE, null) || {
  startedAt: new Date().toISOString(),
  cash: config.startingCash,
  positions: [], // open positions (see openPosition)
  trades: [], //    closed trades, newest last
  equityHistory: [], // [{ ts, equity, cash, openPnl }]
};
if (typeof book.cash !== 'number') book.cash = config.startingCash;
if (!Array.isArray(book.positions)) book.positions = [];
if (!Array.isArray(book.trades)) book.trades = [];
if (!Array.isArray(book.equityHistory)) book.equityHistory = [];

function persist() {
  saveJson(PAPER_FILE, book);
}

// Signed quantities: tokenQty > 0 means LONG the token, < 0 SHORT.
// stockQty is always the mirror image in sign.
function positionPnl(pos, tokenPrice, stockPrice) {
  if (tokenPrice == null || stockPrice == null) return null;
  const tokenLeg = pos.tokenQty * (tokenPrice - pos.entryTokenPrice);
  const stockLeg = pos.stockQty * (stockPrice - pos.entryStockPrice);
  return tokenLeg + stockLeg;
}

function openPosition(asset, premiumPct, nowIso) {
  // premium > 0: token is rich vs the stock -> SHORT token / LONG stock.
  // premium < 0: token is cheap -> LONG token / SHORT stock.
  const rich = premiumPct > 0;
  const tokenQty = (config.notionalPerLeg / asset.tokenPrice) * (rich ? -1 : 1);
  const stockQty = (config.notionalPerLeg / asset.stockPrice) * (rich ? 1 : -1);
  const pos = {
    id: nextId('pos'),
    coinId: asset.id,
    symbol: asset.symbol,
    name: asset.name,
    underlyingTicker: asset.ticker,
    side: rich ? 'SHORT token / LONG stock' : 'LONG token / SHORT stock',
    openedAt: nowIso,
    entryPremiumPct: premiumPct,
    entryTokenPrice: asset.tokenPrice,
    entryStockPrice: asset.stockPrice,
    tokenQty,
    stockQty,
    notionalPerLeg: config.notionalPerLeg,
    // live marks, refreshed every cycle
    currentPremiumPct: premiumPct,
    currentTokenPrice: asset.tokenPrice,
    currentStockPrice: asset.stockPrice,
    unrealizedPnl: 0,
  };
  book.positions.push(pos);
  console.log(
    `[paper] OPEN ${pos.symbol} ${pos.side} @ premium ${premiumPct.toFixed(2)}% ` +
      `(token $${asset.tokenPrice}, stock $${asset.stockPrice}, notional $${config.notionalPerLeg}/leg)`,
  );
  return pos;
}

function closePosition(pos, asset, reason, nowIso) {
  const pnl = positionPnl(pos, asset.tokenPrice, asset.stockPrice);
  const trade = {
    id: nextId('trd'),
    positionId: pos.id,
    coinId: pos.coinId,
    symbol: pos.symbol,
    name: pos.name,
    underlyingTicker: pos.underlyingTicker,
    side: pos.side,
    openedAt: pos.openedAt,
    closedAt: nowIso,
    entryPremiumPct: pos.entryPremiumPct,
    exitPremiumPct: asset.premiumPct,
    entryTokenPrice: pos.entryTokenPrice,
    entryStockPrice: pos.entryStockPrice,
    exitTokenPrice: asset.tokenPrice,
    exitStockPrice: asset.stockPrice,
    notionalPerLeg: pos.notionalPerLeg,
    pnl,
    reason, // 'capture' | 'stop' | 'timeout'
  };
  book.cash += pnl || 0;
  book.trades.push(trade);
  book.positions = book.positions.filter((p) => p.id !== pos.id);
  console.log(
    `[paper] CLOSE ${pos.symbol} reason=${reason} entry ${pos.entryPremiumPct.toFixed(2)}% -> ` +
      `exit ${asset.premiumPct == null ? 'n/a' : asset.premiumPct.toFixed(2) + '%'} P&L ${pnl == null ? 'n/a' : '$' + pnl.toFixed(2)}`,
  );
  return trade;
}

// One strategy evaluation over the current cycle's priced assets.
// assets: [{ id, symbol, name, ticker, tokenPrice, stockPrice, premiumPct }]
// Order matters: exits are checked before entries so a freed slot (and a
// freed asset) can be reused in the same cycle.
function evaluate(assets, now = new Date()) {
  const nowIso = now.toISOString();
  const byId = new Map(assets.map((a) => [a.id, a]));
  const events = [];

  // --- Mark to market + exits -------------------------------------------
  for (const pos of [...book.positions]) {
    const a = byId.get(pos.coinId);
    if (!a || a.premiumPct == null) continue; // no live price: hold, never guess
    pos.currentPremiumPct = a.premiumPct;
    pos.currentTokenPrice = a.tokenPrice;
    pos.currentStockPrice = a.stockPrice;
    pos.unrealizedPnl = positionPnl(pos, a.tokenPrice, a.stockPrice);

    const abs = Math.abs(a.premiumPct);
    const ageMs = now.getTime() - Date.parse(pos.openedAt);
    let reason = null;
    if (abs <= config.exitPct) reason = 'capture';
    else if (abs >= config.stopPct) reason = 'stop';
    else if (ageMs >= config.maxAgeMs) reason = 'timeout';
    if (reason) events.push({ type: 'close', trade: closePosition(pos, a, reason, nowIso) });
  }

  // --- Entries ------------------------------------------------------------
  // Strongest signal first, so limited slots go to the widest gaps.
  const openIds = new Set(book.positions.map((p) => p.coinId));
  // Entry band is [ENTRY_PCT, STOP_PCT): a gap already at or beyond the stop
  // is a blow-out, not a mean-reversion entry — opening there would be
  // stop-closed on the very next cycle, churning the book.
  const candidates = assets
    .filter(
      (a) =>
        a.premiumPct != null &&
        Math.abs(a.premiumPct) >= config.entryPct &&
        Math.abs(a.premiumPct) < config.stopPct &&
        !openIds.has(a.id),
    )
    .sort((x, y) => Math.abs(y.premiumPct) - Math.abs(x.premiumPct));
  for (const a of candidates) {
    if (book.positions.length >= config.maxPositions) break;
    events.push({ type: 'open', position: openPosition(a, a.premiumPct, nowIso) });
  }

  // --- Equity history -----------------------------------------------------
  const openPnl = book.positions.reduce((s, p) => s + (p.unrealizedPnl || 0), 0);
  const equity = book.cash + openPnl;
  const last = book.equityHistory[book.equityHistory.length - 1];
  if (!last || last.ts !== nowIso) {
    book.equityHistory.push({ ts: nowIso, equity, cash: book.cash, openPnl });
    // Keep ~30 days of per-cycle points at most.
    if (book.equityHistory.length > 30_000) {
      book.equityHistory = book.equityHistory.slice(-30_000);
    }
  }

  persist();
  return events;
}

function stats() {
  const closed = book.trades;
  const realized = closed.reduce((s, t) => s + (t.pnl || 0), 0);
  const wins = closed.filter((t) => (t.pnl || 0) > 0);
  const losses = closed.filter((t) => (t.pnl || 0) <= 0);
  const byReason = {};
  for (const t of closed) byReason[t.reason] = (byReason[t.reason] || 0) + 1;
  return {
    trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closed.length ? (wins.length / closed.length) * 100 : null,
    realizedPnl: realized,
    byReason,
  };
}

function snapshot() {
  const openPnl = book.positions.reduce((s, p) => s + (p.unrealizedPnl || 0), 0);
  return {
    paper: true,
    startedAt: book.startedAt,
    startingCash: config.startingCash,
    cash: book.cash,
    openPnl,
    equity: book.cash + openPnl,
    strategy: {
      entryPct: config.entryPct,
      exitPct: config.exitPct,
      stopPct: config.stopPct,
      notionalPerLeg: config.notionalPerLeg,
      maxPositions: config.maxPositions,
      maxAgeHours: config.maxAgeMs / 3600_000,
    },
    positions: book.positions,
    trades: [...book.trades].reverse(), // newest first for the log
    equityHistory: book.equityHistory,
    stats: stats(),
  };
}

module.exports = { evaluate, snapshot, positionPnl, PAPER_FILE };
