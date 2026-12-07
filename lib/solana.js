'use strict';

const config = require('./config');

// Solana mainnet JSON-RPC (keyless public endpoint). For each xStock mint we
// read getTokenSupply — how many tokens exist on Solana — as liquidity
// context for the desk. This is best-effort: failures are surfaced as
// "unavailable" (n/a in the UI), never replaced with invented numbers.
// No wallet is involved and nothing is ever signed or sent.

let rpcId = 0;

async function rpcCall(method, params) {
  let res;
  try {
    res = await fetch(config.solanaRpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
  } catch (err) {
    console.log(
      `[upstream] solana POST ${config.solanaRpcUrl} ${method} -> ${err.message}`,
    );
    throw err;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) {
    const msg = data && data.error ? data.error.message : `HTTP ${res.status}`;
    const err = new Error(`Solana RPC ${method}: ${msg}`);
    err.status =
      res.status === 429 || (data && data.error && data.error.code === 429) ? 429 : 502;
    console.log(
      `[upstream] solana POST ${config.solanaRpcUrl} ${method} -> ${msg} (HTTP ${res.status})`,
    );
    throw err;
  }
  return data.result && data.result.value;
}

async function fetchTokenSupply(mint) {
  const v = await rpcCall('getTokenSupply', [mint]);
  if (!v || v.uiAmount == null) throw new Error('Solana: no supply value');
  return { supply: v.uiAmount, rawAmount: v.amount, decimals: v.decimals };
}

module.exports = { fetchTokenSupply };
