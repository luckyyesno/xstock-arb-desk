# xStock Arb Desk

**A paper-trading terminal for the xStock premium.** Tokenized US stocks
(xStocks, on Solana) trade on-chain 24/7; their underlying stocks trade on
Wall Street hours. The gap between the two prices — the premium — stretches
and snaps back. xStock Arb Desk watches that gap live across the top 30
xStocks and runs a **simulated** mean-reversion pair-trading book against it:
when the gap stretches past a threshold it opens a paper pair trade, and when
the gap closes it books the paper P&L.

> **PAPER TRADING ONLY — no real orders, no funds.**
> Every position, fill and P&L figure in this product is simulated against
> live market prices. No orders are ever placed, no wallet is connected or
> required, no funds move, and nothing is signed. It is a strategy terminal
> and research tool, not a trading service. Nothing here is financial advice.

## Strategy

```
UNIVERSE   Top 30 xStocks by market cap with a computable USD premium
           (CoinGecko category "xstocks-ecosystem"). Private-company
           xStocks (SpaceX, Anthropic — no underlying exists) and the KRW
           underlying (SK Hynix) are excluded: no premium can be computed
           for them, and a fabricated one would be a fake number.

SIGNAL     premium = token price (CoinGecko) / underlying price (Yahoo) − 1

ENTRY      |premium| ≥ 1.5%  →  open a paper pair position
             premium > 0 (token rich):  SHORT token / LONG stock
             premium < 0 (token cheap): LONG token / SHORT stock
           Entry band is [ENTRY, STOP): a gap already beyond the stop is a
           blow-out, not a mean-reversion entry.

SIZE       $10,000 notional per leg on a $100,000 paper book
LIMITS     Max 5 concurrent positions · max 1 open position per asset

EXIT       |premium| ≤ 0.3%  →  close, reason "capture" (gap closed)
           |premium| ≥ 4.0%  →  close, reason "stop" (gap blew out)
           age ≥ 24h         →  close, reason "timeout"

MARKING    Every refresh cycle (120 s) positions are marked to market from
           live prices of both legs; pair P&L is computed from entry vs
           current prices. The book (cash, positions, closed trades, equity
           history) persists to data/paper.json and reloads on boot.
```

All thresholds and sizes are env-configurable (see the table below) — the
defaults above are the shipped strategy.

The terminal shows: book equity / cash / open P&L header, a signals table
for all 30 assets (token px, stock px, premium, distance-to-entry, state
badge **WATCHING / SIGNAL / IN POSITION**, Solana mint + on-chain supply),
open positions with both legs and unrealised P&L, an equity curve (inline
SVG from the server's equity history), a closed-trade log with exit reasons,
and a **Gap extremes** panel — the largest |premium| observed per asset in
this server's own recorded snapshots (snapshots are recorded every cycle and
kept for 7 days; real observed data only, nothing reconstructed).

## Install & run

Requires **Node.js 22+**. There are **no dependencies** — the server uses
only Node's built-in modules.

```bash
git clone <this repo>
cd xstock-arb-desk
node server.js          # or: npm start
```

Then open <http://localhost:8791>.

Configuration is entirely optional and read from the environment (copy
`.env.example` to `.env` for reference — the app reads real environment
variables, not the file):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8791` | Port to listen on |
| `COINGECKO_API_KEY` | *(unset)* | Optional CoinGecko API key. The app works fully without it; a key only raises rate limits. |
| `COINGECKO_API_TIER` | `demo` | Tier of the key above: `demo` (Demo/free keys — public host, `x-cg-demo-api-key` header) or `pro` (Analyst/paid keys — `pro-api.coingecko.com`, `x-cg-pro-api-key` header). The Analyst key issued for this hackathon is a **pro**-tier key. |
| `PRICE_REFRESH_MS` | `120000` | Refresh / strategy cycle length (one batched CoinGecko call + batched Yahoo quotes per cycle). |
| `SNAPSHOT_EVERY_MS` | *(= cycle)* | Premium snapshot sampling interval. Default records every cycle; set e.g. `30000` for a local demo run that samples every 30 s. Snapshots are kept 7 days. |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | Solana JSON-RPC endpoint |
| `DATA_DIR` | `./data` | Where the mint cache, premium snapshots and paper book are stored |
| `SNAPSHOTS_PATH` / `PAPER_PATH` | *(unset)* | Direct paths to those files; override `DATA_DIR` |
| `STARTING_CASH` | `100000` | Paper book starting cash (used when no saved book exists) |
| `NOTIONAL_PER_LEG` | `10000` | Paper notional per leg of each pair position |
| `ENTRY_PCT` | `1.5` | Entry threshold: open when \|premium\| ≥ this % |
| `EXIT_PCT` | `0.3` | Capture exit: close when \|premium\| ≤ this % |
| `STOP_PCT` | `4.0` | Stop-out: close when \|premium\| ≥ this % |
| `MAX_POSITIONS` | `5` | Max concurrent paper positions |
| `MAX_AGE_HOURS` | `24` | Timeout exit: close positions older than this |

No API keys are required and none are committed to this repository.

APIs: `GET /api/book` (equity, cash, positions, closed trades, stats, equity
history, gap extremes), `GET /api/assets` (the tracked universe with live
premiums, signal states and Solana context), `GET /healthz`.

## How CoinGecko API is used

CoinGecko is the **core data source** of this product — the xStock universe,
all token prices and the Solana mint addresses come from it:

- `GET /coins/markets?category=xstocks-ecosystem` — one batched call returns
  the whole tokenized-stock universe (~130 coins) with USD price, 24h change,
  24h volume and market cap. The desk trades the top 30 by market cap that
  have a computable USD premium. The response is cached server-side for a
  full refresh cycle (120 s default), so the public API is never polled
  per-coin or per-visitor.
- `GET /coins/{id}` — per-coin detail, fetched lazily and sparingly (tracked
  coins only, one call at a time, results cached permanently on disk) to
  obtain each xStock's contract/platform addresses — including its **Solana
  mint address**, which keys the on-chain data below.

Both calls retry inside the refresh cycle on HTTP 429/5xx (waits of 15 s,
30 s, 60 s, honouring `Retry-After`) and every upstream failure is logged
with its status and URL — public-API throttling, which hits datacenter IPs
hardest, delays data but can never stall the pipeline or blank the page.
Paper positions are only ever opened or marked on cycles where CoinGecko
actually delivered live data — seed or last-good prices never trade.

Underlying equity prices come from Yahoo Finance's public chart API
(`regularMarketPrice`: live during US hours, last close otherwise), which is
the reference leg of the premium calculation and of every pair trade.

> Data powered by CoinGecko API — <https://www.coingecko.com>

## How Solana is used

Solana is where xStocks actually live and trade around the clock. The desk
reads the chain directly (keyless public mainnet JSON-RPC, no intermediary
API) — read-only, for liquidity context next to each signal:

- Each xStock's **Solana mint address** (from CoinGecko's platform data) is
  shown in the signals table and links out to Solscan, so the token behind
  every paper trade can be inspected independently.
- `getTokenSupply` gives the mint's **on-chain circulating supply**, shown
  per asset and refreshed every 10 minutes. When the public RPC throttles or
  a mint cannot be resolved, the cell shows **n/a** rather than a guess.

No Solana wallet is used, nothing is signed, and no transaction is ever
sent — Solana is a data source for context, exactly as CoinGecko and Yahoo
are data sources for prices. All trading in this product is paper.

## Architecture

```
server.js            zero-dependency HTTP server (static UI + /api/book + /api/assets)
lib/config.js        env-driven configuration incl. all strategy parameters
lib/coingecko.js     markets list + per-coin detail (mint resolution)
lib/yahoo.js         underlying equity quotes + ticker derivation
lib/solana.js        mainnet JSON-RPC: token supply (read-only)
lib/http.js          JSON fetch with 429 backoff (15/30/60 s + Retry-After)
lib/state.js         refresh cycles, premium snapshots, gap extremes, payloads
lib/paper.js         the paper book: entries, exits, mark-to-market, persistence
public/              vanilla HTML/CSS/JS terminal (no build step, no CDN)
data/                runtime state: mints.json, snapshots.json, paper.json (git-ignored)
seed/seed.json       committed cold-start snapshot of a real /api/assets payload
```

Cold start: a fresh deploy has no caches, so the seed snapshot is loaded as
the initial market state **with its original timestamps** — the table renders
real numbers immediately, badged **stale**, until the first successful live
fetch replaces them. The paper book is *not* seeded: it starts clean at
$100,000 unless a saved `data/paper.json` exists.

Accounting model: each position is a dollar-neutral pair — $10,000 of
exposure on each leg. Notional is exposure, not a cash outlay, so opening a
position does not debit cash; realised P&L is credited/debited to cash on
close, and equity = cash + unrealised P&L of open positions.

Ticker derivation: `TSLAX → TSLA` (symbol minus the trailing X), with an
explicit override map for the exceptions — wrapped variants share their base
underlying, SK Hynix maps to `000660.KS` (KRW, excluded from the tradable
universe), and private companies (SpaceX, Anthropic) map to *no* underlying
at all: Yahoo has unrelated listings under their would-be tickers, and
trading a premium against the wrong company would be a fabricated number.

## Screenshots

Taken from a local demo run (30 s cycle, `ENTRY_PCT=0.8`) so the screens show
a live book with real positions opened from real market data; the shipped
defaults are a 120 s cycle and `ENTRY_PCT=1.5`.

| Signals | Positions & equity |
|---|---|
| ![Signals](screenshots/signals.png) | ![Positions and equity](screenshots/positions-equity.png) |

| Trade log & gap extremes |
|---|
| ![Trade log and gap extremes](screenshots/trade-log-extremes.png) |

## License

MIT — see [LICENSE](LICENSE).
