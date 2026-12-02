// process-nft-queue.mjs — operator script for the NFT mint queue (Item 3).
// Reads queued requestNftMint requests from the Game Bank Worker (admin key),
// mints them on L1 testnet via MsgRetroactiveMintBatch from bob (the chain's
// retro_minter), then marks each done via the Worker admin endpoint.
// The batch is built as raw tx JSON (there is no retroactive-mint-batch CLI);
// signing + broadcast go through rpo-chaind (bob's key, test keyring).
// Usage: node process-nft-queue.mjs [--dry-run] [--limit N]
//   --dry-run: list the queued requests without minting.
//   --limit N: mint at most N requests this run (batch cap is 100/tx).
// Needs: the L1 node running locally (http://localhost:26657) + bob's key.
import { execSync } from 'child_process';
import fs from 'fs';

const CH = '/home/hatch/rpo-chain/bin/rpo-chaind';
const WORKER = 'https://rpo-game-bank.aura-spirits-game.workers.dev';
const BOB = 'rpo17n03ec0lw0pn03ducsd2a5uvpgsvt2hlts3vjd';
const SECRET_FILE = '/home/hatch/workspace/rpo-mining/worker/.worker-secret';
const MAX_BATCH = 100;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const limitIdx = args.indexOf('--limit');
const limit = limitIdx >= 0 ? Math.max(1, parseInt(args[limitIdx + 1], 10) || MAX_BATCH) : MAX_BATCH;

function sh(cmd, opts = {}) {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}
function shJson(cmd) {
  return JSON.parse(sh(cmd));
}

const secret = fs.readFileSync(SECRET_FILE, 'utf8').trim();
const queue = await (await fetch(WORKER + '/api/admin/nft-queue', { headers: { 'x-admin-key': secret } })).json();
if (!queue.ok) { console.error('admin queue failed:', JSON.stringify(queue)); process.exit(1); }
const queued = (queue.items || []).filter((x) => x.status === 'queued');
console.log(`queued requests: ${queued.length} (total in queue: ${queue.items.length})`);
if (queued.length === 0) { console.log('nothing to do.'); process.exit(0); }
for (const q of queued.slice(0, limit)) {
  console.log(` - ${q.id}: ${q.classId} -> ${q.l1Address} (${q.price} RPO, ref ${q.ref})`);
}
if (dryRun) { console.log('dry run — nothing minted.'); process.exit(0); }

const batch = queued.slice(0, limit);
const mints = batch.map((q) => ({ recipient: q.l1Address, class_id: q.classId, ref: q.ref }));
const tx = {
  body: {
    messages: [{ '@type': '/rpochain.rponft.v1.MsgRetroactiveMintBatch', authority: BOB, mints }],
    memo: '',
    timeout_height: '0',
    extension_options: [],
    non_critical_extension_options: [],
  },
  auth_info: {
    signer_infos: [],
    fee: { amount: [{ denom: 'urpo', amount: '2000' }], gas_limit: String(200000 + mints.length * 40000), payer: '', granter: '' },
    tip: null,
  },
  signatures: [],
};
fs.writeFileSync('/tmp/nft-queue-unsigned.json', JSON.stringify(tx, null, 2));
sh(`${CH} tx sign /tmp/nft-queue-unsigned.json --from bob --chain-id rpo-testnet-1 --keyring-backend test --node tcp://localhost:26657 --output-document /tmp/nft-queue-signed.json`);
const out = sh(`${CH} tx broadcast /tmp/nft-queue-signed.json --node tcp://localhost:26657 --output json`);
// Broadcast output format varies (json default, but text on some paths) —
// try JSON first, fall back to the text "txhash: ..." line.
let txHash = null;
try { const j = JSON.parse(out); txHash = j.txhash || j.txHash || null; } catch { /* not json */ }
if (!txHash) txHash = (out.match(/txhash:?\s*"?([0-9a-fA-F]{64})"?/) || [])[1] || null;
if (!txHash) { console.error('broadcast failed (no tx hash in output):', out.slice(0, 300)); process.exit(1); }
console.log('broadcast tx:', txHash);
// Wait for inclusion (up to ~60s). If the tx query stays blind, the
// per-token TokensByOwner check below is the fallback proof (the token is
// the truth, not the tx query).
let code = null;
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  try {
    const q = shJson(`${CH} q tx ${txHash} --node tcp://localhost:26657 --output json`);
    if (q.code !== undefined) { code = Number(q.code); break; }
  } catch { /* not included yet */ }
}
console.log('tx query code:', code);
if (code !== 0) console.log('tx query inconclusive — verifying via TokensByOwner instead.');
// Confirm each mint on-chain (TokensByOwner, match by ref). Only a
// confirmed tokenId marks the request done (audit 22:22, finding 1) — an
// unverified mint is marked FAILED in the queue instead, so the paid
// request is never lost and the operator can re-mint or refund it.
let done = 0, failed = 0;
for (const q of batch) {
  let tokenId = null;
  try {
    const owned = shJson(`${CH} q rponft tokens-by-owner ${q.l1Address} --node tcp://localhost:26657 --output json`);
    const tok = (owned.tokens || []).find((t) => t.ref === q.ref);
    if (tok) tokenId = tok.class_id + '-' + tok.token_id;
  } catch (e) { console.error('  verify failed for', q.id, e.message.slice(0, 120)); }
  if (!tokenId) {
    // Verification failed (the tx may have failed, or the query missed it) —
    // do NOT mark done. Record the failure so the operator can retry.
    const res = await (await fetch(WORKER + '/api/admin/nft-queue/fail', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': secret },
      body: JSON.stringify({ id: q.id, reason: `token not confirmed in TokensByOwner after tx ${txHash}` }),
    })).json();
    failed++;
    console.error(`  ✗ ${q.id}: token not confirmed on-chain — marked failed in queue (admin reply: ${JSON.stringify(res).slice(0, 120)})`);
    continue;
  }
  const res = await (await fetch(WORKER + '/api/admin/nft-queue/done', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': secret },
    body: JSON.stringify({ id: q.id, tokenId, txHash }),
  })).json();
  if (res.ok) { done++; console.log(`  ✓ ${q.id}: ${tokenId} minted (tx ${txHash.slice(0, 12)}…)`); }
  else { failed++; console.error(`  ✗ ${q.id}: ${tokenId} confirmed on-chain but /done rejected — admin reply: ${JSON.stringify(res).slice(0, 120)}`); }
}
console.log(`RESULT: ${done} minted + marked done, ${failed} need attention, out of ${batch.length} queued.`);
process.exit(failed ? 1 : 0);
