'use strict';

// xStock Arb Desk — a zero-dependency Node server.
// A PAPER-trading terminal: it watches the live premium between tokenized
// stocks (xStocks on Solana) and their underlying US equities and runs a
// simulated mean-reversion pair-trading book against it. No real orders are
// ever placed, no wallet is connected, no funds move.
// Serves the static terminal from public/ plus JSON APIs:
//   /api/book   — paper book: equity, positions, closed trades, stats
//   /api/assets — the tracked universe with live premiums and signal states
//   /healthz    — liveness probe
// All upstream data (CoinGecko, Yahoo Finance, Solana RPC) is fetched and
// cached server-side; the browser only ever talks to this server.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./lib/config');
const state = require('./lib/state');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, payload) {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/assets') return json(res, state.buildAssetsPayload());
  if (url.pathname === '/api/book') return json(res, state.buildBookPayload());

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
  });
  fs.createReadStream(file).pipe(res);
});

server.listen(config.port, () => {
  console.log(`xStock Arb Desk (PAPER) listening on http://localhost:${config.port}`);
  console.log(
    `[strategy] entry |premium| >= ${config.entryPct}% · exit <= ${config.exitPct}% · ` +
      `stop >= ${config.stopPct}% · $${config.notionalPerLeg}/leg · max ${config.maxPositions} positions · ` +
      `refresh ${config.priceRefreshMs / 1000}s · snapshot every ${config.snapshotEveryMs / 1000}s`,
  );
  state.start().catch((err) => console.error('[state] start failed:', err));
});
