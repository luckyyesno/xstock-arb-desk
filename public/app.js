'use strict';

// Terminal logic: polls /api/assets + /api/book and renders the signals
// table, the paper book (positions + equity curve), the closed-trade log
// and the gap-extremes panel. All figures are PAPER / simulated.

const fmtUsd = (n, digits = 2) =>
  n == null
    ? '—'
    : (n < 0 ? '-$' : '$') +
      Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const fmtSignedUsd = (n) =>
  n == null ? '—' : (n > 0 ? '+' : '') + fmtUsd(n);
const fmtBig = (n) =>
  n == null ? 'n/a' : n.toLocaleString('en-US', { maximumFractionDigits: 0 });
const fmtPct = (n, signed = true) =>
  n == null ? '—' : (signed && n > 0 ? '+' : '') + n.toFixed(2) + '%';
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB') : '—');
const fmtDateTime = (iso) =>
  iso ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let assetsPayload = null;
let bookPayload = null;

function equitySvg(history) {
  if (!history || history.length < 2) {
    return '<div class="eq-empty">Equity history is still collecting — one point is recorded per refresh cycle. Check back shortly.</div>';
  }
  const w = 1200, h = 170, pad = 8;
  const values = history.map((p) => p.equity);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max - min < 1) { max += 0.5; min -= 0.5; }
  const padY = (max - min) * 0.12;
  min -= padY; max += padY;
  const x = (i) => pad + (i / (history.length - 1)) * (w - 2 * pad);
  const y = (v) => h - pad - ((v - min) / (max - min)) * (h - 2 * pad);
  const pts = history.map((p, i) => `${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join(' ');
  const startY = y(history[0].equity).toFixed(1);
  const area = `${pad},${h - pad} ${pts} ${(w - pad).toFixed(1)},${h - pad}`;
  return `
    <svg class="eq-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img"
         aria-label="Paper book equity curve">
      <polygon points="${area}" class="eq-area"/>
      <line x1="${pad}" y1="${startY}" x2="${w - pad}" y2="${startY}" class="eq-base"/>
      <polyline points="${pts}" class="eq-line"/>
    </svg>`;
}

function renderHeader() {
  const a = assetsPayload, b = bookPayload;
  if (!a || !b) return;
  const pill = document.getElementById('market-pill');
  pill.textContent = a.market.open
    ? `● US market OPEN (${a.market.nyTime})`
    : `● US market CLOSED (${a.market.nyTime})`;
  pill.className = 'pill ' + (a.market.open ? 'open' : 'closed');
  document.getElementById('closed-banner').classList.toggle('hidden', a.market.open);

  const pnlClass = (n) => (n == null ? '' : n > 0 ? 'pos' : n < 0 ? 'neg' : '');
  const set = (id, v, cls) => {
    const el = document.getElementById(id);
    el.textContent = v;
    el.className = 'stat-value ' + (cls || '');
  };
  set('st-equity', fmtUsd(b.equity));
  set('st-cash', fmtUsd(b.cash));
  set('st-openpnl', fmtSignedUsd(b.openPnl), pnlClass(b.openPnl));
  set('st-realised', fmtSignedUsd(b.stats.realizedPnl), pnlClass(b.stats.realizedPnl));
  set('st-open', `${b.positions.length} / ${b.strategy.maxPositions}`);
  set('st-trades', `${b.stats.trades} · ${b.stats.winRatePct == null ? '—' : b.stats.winRatePct.toFixed(0) + '%'}`);

  const src = (label, h) =>
    `<span class="health ${h.stale ? 'stale' : 'ok'}">${label}: ${h.stale ? 'stale' : 'live'} · ${fmtTime(h.lastOk)}</span>`;
  document.getElementById('updated').textContent =
    `Prices as of ${fmtTime(a.pricesAsOf)} · refreshed ${fmtTime(a.generatedAt)}`;
  document.getElementById('source-health').innerHTML =
    src('CoinGecko', a.sources.coingecko) + src('Yahoo', a.sources.yahoo) + src('Solana RPC', a.sources.solana);
  const s = b.strategy;
  document.getElementById('strategy-line').textContent =
    `Strategy: entry |premium| ≥ ${s.entryPct}% · exit ≤ ${s.exitPct}% · stop ≥ ${s.stopPct}% · ` +
    `${fmtUsd(s.notionalPerLeg, 0)}/leg · max ${s.maxPositions} · timeout ${s.maxAgeHours}h — all PAPER`;
}

function renderSignals() {
  const a = assetsPayload;
  if (!a) return;
  const rows = [...a.assets].sort((x, y) => {
    const vx = x.premiumPct == null ? -1 : Math.abs(x.premiumPct);
    const vy = y.premiumPct == null ? -1 : Math.abs(y.premiumPct);
    return vy - vx;
  });
  const html = rows.map((asset) => {
    const premClass = asset.premiumPct == null ? '' : asset.premiumPct >= 0 ? 'pos' : 'neg';
    const dist = asset.distanceToEntryPct;
    const badge =
      asset.state === 'IN POSITION'
        ? '<span class="state-badge inpos">IN POSITION</span>'
        : asset.state === 'SIGNAL'
          ? '<span class="state-badge signal">SIGNAL</span>'
          : '<span class="state-badge">WATCHING</span>';
    const mint = asset.solana
      ? `<a href="https://solscan.io/token/${esc(asset.solana.mint)}" target="_blank" rel="noopener"><code class="mint">${esc(asset.solana.mint.slice(0, 8))}…${esc(asset.solana.mint.slice(-6))}</code></a>`
      : '<span class="dim">n/a</span>';
    return `
      <tr>
        <td><span class="sym">${esc(asset.symbol)}</span> <span class="asset-name">${esc(asset.name)}</span>
            <span class="dim">${asset.underlyingTicker ? '· ' + esc(asset.underlyingTicker) : ''}</span></td>
        <td class="num">${fmtUsd(asset.tokenPrice)}</td>
        <td class="num">${asset.underlying ? fmtUsd(asset.underlying.price) : '<span class="dim">n/a</span>'}</td>
        <td class="num premium ${premClass}">${fmtPct(asset.premiumPct)}</td>
        <td class="num ${dist != null && dist <= 0 ? 'pos' : ''}">${dist == null ? '—' : dist.toFixed(2) + ' pp'}</td>
        <td>${badge}</td>
        <td>${mint}</td>
        <td class="num">${asset.solana ? fmtBig(asset.solana.supply) : '<span class="dim">n/a</span>'}</td>
      </tr>`;
  });
  document.getElementById('asset-rows').innerHTML = html.join('');
}

function renderBook() {
  const b = bookPayload;
  if (!b) return;
  const posHtml = b.positions.length
    ? b.positions.map((p) => {
        const cls = p.unrealizedPnl == null ? '' : p.unrealizedPnl >= 0 ? 'pos' : 'neg';
        return `
        <tr>
          <td><span class="sym">${esc(p.symbol)}</span> <span class="dim">${esc(p.underlyingTicker || '')}</span></td>
          <td>${esc(p.side)}</td>
          <td class="num">${fmtPct(p.entryPremiumPct)}</td>
          <td class="num">${fmtPct(p.currentPremiumPct)}</td>
          <td class="num">${fmtUsd(p.entryTokenPrice)} / ${fmtUsd(p.entryStockPrice)}</td>
          <td class="num">${fmtUsd(p.currentTokenPrice)} / ${fmtUsd(p.currentStockPrice)}</td>
          <td>${fmtDateTime(p.openedAt)}</td>
          <td class="num ${cls}"><strong>${fmtSignedUsd(p.unrealizedPnl)}</strong></td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="8" class="empty">No open paper positions — the desk is watching for |premium| ≥ entry threshold.</td></tr>';
  document.getElementById('position-rows').innerHTML = posHtml;

  document.getElementById('equity-chart').innerHTML = equitySvg(b.equityHistory);
  if (b.equityHistory && b.equityHistory.length >= 2) {
    const vals = b.equityHistory.map((p) => p.equity);
    document.getElementById('eq-min').textContent = 'low ' + fmtUsd(Math.min(...vals));
    document.getElementById('eq-max').textContent = 'high ' + fmtUsd(Math.max(...vals));
    document.getElementById('eq-note').textContent =
      `${b.equityHistory.length} points · dashed = starting equity of first point`;
  } else {
    document.getElementById('eq-min').textContent = '';
    document.getElementById('eq-max').textContent = '';
    document.getElementById('eq-note').textContent = '';
  }

  const tradeHtml = b.trades.length
    ? b.trades.slice(0, 20).map((t) => {
        const cls = t.pnl == null ? '' : t.pnl >= 0 ? 'pos' : 'neg';
        const reasonLabel = { capture: 'CAPTURE', stop: 'STOP-OUT', timeout: 'TIMEOUT' }[t.reason] || t.reason;
        return `
        <tr>
          <td><span class="sym">${esc(t.symbol)}</span><br><span class="dim">${fmtDateTime(t.closedAt)}</span></td>
          <td class="num">${fmtPct(t.entryPremiumPct)} → ${fmtPct(t.exitPremiumPct)}</td>
          <td><span class="reason ${esc(t.reason)}">${esc(reasonLabel)}</span></td>
          <td class="num ${cls}"><strong>${fmtSignedUsd(t.pnl)}</strong></td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="4" class="empty">No closed paper trades yet.</td></tr>';
  document.getElementById('trade-rows').innerHTML = tradeHtml;

  const exHtml = b.gapExtremes.length
    ? b.gapExtremes.slice(0, 12).map((g) => `
        <tr>
          <td><span class="sym">${esc(g.symbol)}</span> <span class="dim">${esc(g.name)}</span></td>
          <td class="num premium ${g.premiumPct >= 0 ? 'pos' : 'neg'}">${fmtPct(g.premiumPct)}</td>
          <td>${fmtDateTime(g.observedAt)}</td>
        </tr>`).join('')
    : '<tr><td colspan="3" class="empty">No snapshots recorded yet.</td></tr>';
  document.getElementById('extreme-rows').innerHTML = exHtml;
  document.getElementById('extremes-note').textContent =
    `From this server's own recorded premium snapshots only (${b.snapshotCount} snapshots, ` +
    `sampled every ${Math.round(b.snapshotEveryMs / 1000)}s, kept 7 days) — real observed data, nothing reconstructed.`;
}

function render() {
  renderHeader();
  renderSignals();
  renderBook();
}

async function poll() {
  try {
    const [a, b] = await Promise.all([
      fetch('/api/assets').then((r) => r.json()),
      fetch('/api/book').then((r) => r.json()),
    ]);
    assetsPayload = a;
    bookPayload = b;
    render();
  } catch (err) {
    document.getElementById('updated').textContent = 'Server unreachable — retrying…';
  }
}

poll();
setInterval(poll, 30_000);
