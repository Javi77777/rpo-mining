// RPO Game Bank — Cloudflare Worker + KV.
// Server-side bank for the REPO City game (game.html in the rpo-mining repo).
//
// WHY: the game is a static site; its save lives in the browser
// (localStorage key rpo_city_v1). Anyone can edit localStorage to 999M RPO
// and — if withdrawals ever trusted it — drain the earn pool. This Worker
// is the source of truth for balance, REP, assets, daily caps and
// cooldowns. The browser's localStorage becomes a DISPLAY CACHE only:
// every RPO move is validated and applied here, the Worker computes the
// amount itself from its own state, and withdrawals pay ONLY the server
// balance (min 1,000 RPO, max 50,000 RPO net) — and even then only create a
// PAYOUT RECORD plus a Worker-signed vault claim. The vault contract pays
// on-chain automatically (no team review); the Worker holds NO payout
// private key, only a SIGNING key (RPO_PAYOUT_SIGNER_KEY) that authorizes
// payouts. A human funds payouts only when the vault is not configured
// (see /admin/payouts).
//
// AUTH: a player connects a wallet and personal_signs a challenge; the
// Worker recovers the signer with ethers and issues a 7-day session
// token. Gameplay events are authorized by that session token (the
// Worker still re-validates every amount server-side, so a stolen token
// can only PLAY the game as that wallet, never withdraw). Withdrawals
// need a FRESH per-action personal_sign over the withdrawal request.
//
// IDEMPOTENCY: every event carries a client-generated eventId. The
// Worker stores evt:<wallet>:<eventId> and rejects replays.
//
// MONEY: all balances are integers in milli-RPO (1 RPO = 1000) to avoid
// float drift. Formulas that mirror the client (pending earnings,
// animal produce) compute in RPO float exactly like game.html, then
// floor, then convert — so server and client agree to the RPO.
//
// GAME DAY: Asia/Jakarta (WIB) — caps and missions reset at midnight
// WIB, matching the player base and the site's other daily schedules.
//
// BANK DEPOSIT (re-activated by user order 1 Des, rate raised to 0.67%/day):
// the in-game bank pays simple interest 0.67%/day, min deposit 5,000 RPO,
// max total 100,000 RPO/player, unlock any time paying (principal+interest)
// x 95%. The local (offline) game's 0.5%/day interest was removed the same day.
//
// SCOPE (phase 1): game.html only. Earn on index.html (check-in / quiz /
// quests) + mining rig rewards are wired via Jalur B events (see JALUR_B.md):
// earnCheckin / earnQuiz / earnQuest / startFreeRig / collectMining, plus the
// /api/rent/submit route (paid rigs) and /api/admin/activate-rig (holder rigs).
//
// DURABLE OBJECT (user 1 Des — the full race fix, audit #1):
// State stays in KV, but every wallet mutation runs under a per-wallet
// lock held by the WalletLock Durable Object (one instance per wallet).
// The lock serializes ALL read-modify-write cycles for that wallet, so
// two parallel withdrawals can no longer read the same stale balance.
// Without the lock the KV race is still there (see test-do race test).
// The lock auto-releases after 30s via alarm (crashed holder) and an
// acquire waits at most 10s in the queue. If the DO binding is missing
// the Worker REFUSES to mutate (503) — it never silently falls back to
// the racy KV path.
//
// KV keys:
//   acct:<wallet>            full server account state (one JSON doc)
//   session:<token>          {wallet, createdAt} — TTL 7 days
//   auth:used:<sha256>       spent challenge signature — TTL 10 min
//   evt:<wallet>:<eventId>   processed event — TTL 7 days (replay guard)
//   payout:<id>              {id, wallet, amount, status, createdAt, eventId}
//   wdEvt:<wallet>:<eventId> payout id — permanent WD replay guard (evt: keys expire after 7 days)
//   stock                    team stock {land, animals, seeds} — global, shared by all wallets
//   payouts:index            [payout ids, newest first]
import { ethers } from 'ethers';

const DAY = 86400000, HOUR = 3600000, MIN = 60000;
const M = (rpo) => Math.round(rpo * 1000);          // RPO float -> milli-RPO int
const R = (milli) => milli / 1000;                   // milli-RPO int -> RPO float
const MIN_WITHDRAW_RPO = 1000;
const MAX_WITHDRAW_NET_RPO = 50000; // M1 (audit 2 Des): net WD may not exceed the vault's per-payout cap — a bigger net would sign fine but the vault always reverts, stranding the player's funds. Max gross ≈ 51,546 RPO.
const WD_FEE_PCT = 0.03; // 3% WD fee, borne by the player (user 2 Des) — keeps RPO circulating to the house
const MIN_WITHDRAW_REP = 150; // anti-Sybil (user 4 Des 15:15 WIB): WD needs min 150 REP and consumes 150 REP — REP is non-transferable and earned per wallet. Free REP/day (user 4 Des 18:15 WIB, Merlin's call): 1 from game (fishing only) + 6 from Free Miner sessions (2 x 3 REP/12h) = 7/day, so a free player reaches 150 REP in ~22 days; web tasks pay RPO only, 0 REP.

/* ---------- static economy (mirrors game.html — FINAL, user 1 Des) ---------- */
const LAND = {
  kecil:  { level: 1,  price: 20250,    yield: 135 },
  sedang: { level: 5,  price: 101250,   yield: 720 },
  besar:  { level: 10, price: 405000,   yield: 3042 },
  prime:  { level: 15, price: 2025000,  yield: 16740 },
  distrik:{ level: 20, price: 10125000, yield: 92070 },
};
// Land -70% (user 1 Des 23:01 WIB): price AND yield both x0.3, so the daily
// rate and break-even days are unchanged (Small 150d, Medium 141d, Large
// 133d, Prime 121d, District 110d). Only the entry ticket got cheaper.
// House (user 1 Des: 'house is just buy land and build') — one build, no
// levels, no upgrades. Flat +10 RPO/day + 1 REP/day on top of the land yield
// (retuned user 4 Des ~15:33 WIB: payback >= 60 days, REP from capital 200/mo).
// House-REP cap: at most +10 REP/day/wallet from houses, however many you own
// (paid-REP regulation, user 4 Des 07:23 WIB). Shared by collect and sellPlot.
const HOUSE_REP_CAP_PER_DAY = 10;
const HOUSE = {
  buildCost: 1500, mats: { wood: 10, stone: 5, brick: 2, cement: 1 },
  baseYield: 10, baseRep: 1,
};
const MATS = {
  wood: 50, stone: 100, brick: 150, cement: 200, glass: 250, steel: 300,
  sand: 30, paint: 80, pipe: 180, iron: 350, copper: 400, marble: 500,
  fertilizer: 200, water: 100,
};
// Crop sell prices = cost (seed + 300 fert/water) x 1.05 — 5% profit margin
// per 7-day cycle (retuned user 4 Des ~15:33 WIB, was 7%: sell = cost x 1.07).
const CROPS = {
  corn:       { seed: 50,   sell: 367.5, hours: 168 },
  carrot:     { seed: 100,  sell: 420,   hours: 168 },
  tomato:     { seed: 150,  sell: 472.5, hours: 168 },
  strawberry: { seed: 400,  sell: 735,   hours: 168 },
  pumpkin:    { seed: 1000, sell: 1365,  hours: 168 },
};
const ANIMALS = {
  chicken: { price: 225,   perDay: 2.5, feed: 0.25 },
  goat:    { price: 2250,  perDay: 27,  feed: 2.7 },
  sheep:   { price: 2070,  perDay: 23,  feed: 2.3 },
  cow:     { price: 22500, perDay: 290, feed: 29 },
};
// Mining tools (user 2 Des): mining mirrors livestock EXACTLY — the tool is
// the animal, maintenance is the feed, ore is the produce. Same prices,
// same yields, same 100-day net payback, same care rules (dull = sick).
// No death (user 2 Des 13:10): a dull tool never breaks, it just stops
// mining until repaired. No free anything: plot bought, tool bought,
// digging only on your own plot. The public Quarry gacha dig is deleted.
const TOOLS = {
  wood:    { price: 225,   perDay: 2.5, feed: 0.25 },
  stone:   { price: 2070,  perDay: 23,  feed: 2.3 },
  iron:    { price: 2250,  perDay: 27,  feed: 2.7 },
  diamond: { price: 22500, perDay: 290, feed: 29 },
};
const FARM_BUILD = {
  cottage: { mats: { wood: 10 } },
  barn:    { mats: { wood: 5, stone: 2 } },
  bed:     { mats: { wood: 5 } },
};
// ---- Bank deposit (user 1 Des 23:01 WIB — RE-ACTIVATED, replaces the
// deleted bank; rate raised to 0.67%/day user 1 Des 23:15, same as Small
// land). Simple interest 0.67%/day on the deposited principal,
// min deposit 5,000 RPO, unlock (withdraw) ANYTIME. Withdrawal pays
// (principal + interest) x 95% — the 5% cut is the same as the land /
// animal / crop sell-back, so the Bank behaves "like buying land".
// Safety: interest is computed SERVER-side from depositedAt (the client
// never sends an amount), simple interest only (no compounding), the whole
// flow runs under the wallet DO lock + eventId idempotency (no replay /
// double-claim), and the 5% withdrawal cut means deposits held < ~7.5 days
// are NET PROFITABLE for the house (0.67% x 7.5d = 5% interest vs 5% cut).
// Long holds cost the house at most 0.67%/day — the same as Small land yield
// (0.67-0.91%/day) — and the amount is bounded by the player's balance.
// A deposit is ONE slot per player; a top-up first rolls the accrued
// interest into the principal, then adds the new amount and resets the clock.
const BANK_DAILY_RATE = 0.0067; // 0.67%/day — same as Small land (135/20,250), user 1 Des 23:15
const BANK_MIN_DEPOSIT = 5000;
const BANK_MAX_DEPOSIT = 100000; // max total per player (user 1 Des 23:41) — caps house interest at 670 RPO/day/player
const BANK_WITHDRAW_CUT = 0.05; // 5%
// ---- REP convert (user 5 Des 03:38 WIB): 1 REP = 5 RPO. The rate lives
// SERVER-side (this constant) and is exposed to the client via snapshot
// (repConvertRate) — the client never hardcodes it. Changeable by editing
// this one number; the client reads the new rate on the next sync.
const REP_TO_RPO = 5;
const MIN_REP_CONVERT = 1; // minimum convert, in REP
function bankInterest(depositedMilli, depositedAt, now) {
  if (!depositedMilli || !depositedAt) return 0;
  const days = Math.max(0, (now - depositedAt) / DAY);
  return Math.floor(depositedMilli * BANK_DAILY_RATE * days);
}

// ---- Team stock (user 1 Des 23:01 WIB). The house sells from a FINITE
// stock: land 100 units per tier; animals 1,039 heads split INVERSE to
// price (cheaper = more units); seeds 10,000 split INVERSE to seed price.
// (Cow 8 -> 47, user 4 Des 05:23 WIB; total 1,000 -> 1,039.)
// Buy takes from stock, sell-back returns to stock (closed loop).
// Stored in KV key 'stock' (global, shared by all wallets). Cross-wallet
// oversell used to be possible (two wallets buying the last unit at the
// same instant — the DO lock is per-wallet); fixed 4 Des (audit L3) by
// serializing stock load -> mutate -> save through one global
// 'rpo-team-stock' Durable Object lock (see withStockLock).
const STOCK_INIT = {
  land: { kecil: 100, sedang: 100, besar: 100, prime: 100, distrik: 100 },
  animals: { chicken: 821, goat: 82, sheep: 89, cow: 47 },
  seeds: { corn: 4979, carrot: 2490, tomato: 1660, strawberry: 622, pumpkin: 249 },
};
function freshStock() { return JSON.parse(JSON.stringify(STOCK_INIT)); }
async function loadStock(kv) {
  let s = await kv.get('stock', 'json').catch(() => null);
  if (!s || !s.land || !s.animals || !s.seeds) { s = freshStock(); await kv.put('stock', JSON.stringify(s)); }
  return s;
}
async function saveStock(kv, stock) { await kv.put('stock', JSON.stringify(stock)); }
const FARM_BEDS_PER_PLOT = 5;
const FARM_PLOT_PRICE = 1000, FARM_PLOT_SELLBACK = 950; // sell-back 95% (user 1 Des 23:01)
// NFT (x/rponft, L1 Cosmos) — prices mirror the game exactly (3% fee is
// INCLUDED in the price on-chain, user 2 Des). The game calls metal plots
// 'mine' but the chain class is 'plot-metal', so plot variants map the same
// way land tiers map from the game's Indonesian names to the chain's English ones.
const NFT_PLOT_VARIANT_MAP = { crop: 'crop', livestock: 'livestock', mine: 'metal' };
const NFT_LAND_TIER_MAP = { kecil: 'small', sedang: 'medium', besar: 'large', prime: 'prime', distrik: 'district' };
const NFT_CLASS = (kind, variant) => kind === 'plot' ? 'plot-' + NFT_PLOT_VARIANT_MAP[variant] : 'land-' + NFT_LAND_TIER_MAP[variant];
const NFT_PRICE = (kind, variant) => kind === 'plot' ? FARM_PLOT_PRICE : (LAND[variant] ? LAND[variant].price : 0);
// A player's L1 (Keplr) address — bech32 rpo1..., 39-45 chars, lowercase.
const NFT_L1_RE = /^rpo1[0-9a-z]{38,44}$/;
// ---- NFT auto-mint (user 4 Des): an NFT is PROOF of ownership, never a
// product for sale. Buying a plot/land (Game Bank RPO) automatically queues
// its NFT mint — the player never pays for the NFT separately and never
// clicks a mint button. The operator mints via MsgRetroactiveMintBatch to
// the player's L1 (Keplr) address; the Worker never signs an L1 tx.
// Dedup: acct.nftMintCounts (classId -> total requests queued, never
// shrinks; seeded from nftMintRequests for old saves) is compared against
// how many of that class the player owns, so a plot/land gets exactly one
// NFT even if a buy and a retroactive auto-mint both run.
function ownedNftCount(acct, kind, variant) {
  if (kind === 'plot') {
    if (variant === 'crop') return cropPlots(acct);
    if (variant === 'livestock') return livestockPlots(acct);
    if (variant === 'mine') return minePlots(acct);
    return 0;
  }
  return (acct.land || []).filter((x) => x.tier === variant).length;
}
function seedNftMintCounts(acct) {
  if (!acct.nftMintCounts) {
    acct.nftMintCounts = {};
    for (const r of (acct.nftMintRequests || [])) {
      if (r && r.classId) acct.nftMintCounts[r.classId] = (acct.nftMintCounts[r.classId] || 0) + 1;
    }
  }
  return acct.nftMintCounts;
}
function queueNftMintAuto(acct, kind, variant, l1Address, source, now) {
  const okKind = kind === 'plot' ? !!NFT_PLOT_VARIANT_MAP[variant] : kind === 'land' ? !!NFT_LAND_TIER_MAP[variant] : false;
  if (!okKind) return null;
  const classId = NFT_CLASS(kind, variant);
  const counts = seedNftMintCounts(acct);
  if ((counts[classId] || 0) >= ownedNftCount(acct, kind, variant)) return null; // already queued — one NFT per plot/land
  const l1 = String(l1Address || '').trim().toLowerCase();
  const okAddr = NFT_L1_RE.test(l1);
  if (!acct.nftMintRequests) acct.nftMintRequests = [];
  const id = 'nft' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const req = { id, wallet: acct.wallet, kind, variant, classId, l1Address: okAddr ? l1 : null, price: 0, auto: true, source: source || 'purchase', ref: 'gamebank-' + id, status: okAddr ? 'queued' : 'awaiting-address', createdAt: now };
  acct.nftMintRequests.push(req);
  if (acct.nftMintRequests.length > 10) acct.nftMintRequests = acct.nftMintRequests.slice(-10);
  counts[classId] = (counts[classId] || 0) + 1;
  return req;
}
const LIVESTOCK_VALUE_CAP_PER_PLOT = 33000, CROP_VALUE_CAP_PER_PLOT = 33000, TOOL_VALUE_CAP_PER_PLOT = 33000;
const ANIMAL_TREAT = 50, ANIMAL_SICK_AFTER = 10 * DAY;
const ANIMAL_FEED_SICK_AFTER = 7 * DAY;
// Tools mirror the animal timers exactly (user 2 Des) — dull = sick.
// Durations FINAL (user 2 Des 13:10): minimum 7 days everywhere, and NO
// DEATH — an animal, tool or pet can get sick/dull but never dies or breaks.
// Sick = stops producing until treated (50 RPO); the count, born dates and
// pending are never deleted. Death annoyed players and cost them their whole
// investment (e.g. a 22,500 RPO cow) — sick + recovery instead.
const TOOL_TREAT = 50, TOOL_SICK_AFTER = 10 * DAY;
const TOOL_FEED_SICK_AFTER = 7 * DAY;
// Pets (user 4 Des 02:47 + 03:35): dogs + cats are FREE to adopt, NEVER get
// sick, and Pet Care is purely optional — skip a day and you just miss the
// +2 RPO/day reward. No treatment, no penalty.
const PETS = { cat: 0, dog: 0 };
const TREAT_FEED_GRACE = 1 * HOUR, CROP_WITHER_AFTER = 7 * DAY;
const ROBOT_RENT = 300, ROBOT_DAYS = 10;
// Point 8 (user 1 Des): ONE worker per player, FREE to hire (the 300 RPO
// hire cost is gone), full skills — the one worker does every task.
// Worker (user 1 Des, simple concept): ONE free worker per player, no hunger,
// no sickness, no hospital, no restaurant. They tend the whole farm.
// WORKER_PAY = 0 (user 3 Des 20:43 REMOVED the +3 RPO/day worker pay —
// Jack works for free now; collectWorkerPay fails closed with "no pay").
const WORKER_PAY = 0;
const FISH_PASS = { price: 2, casts: 1, odds: [{ w: '500g', p: 0.70, rpo: 1 }, { w: '1kg', p: 0.20, rpo: 2 }, { w: '3kg', p: 0.10, rpo: 3 }] };
// Fishing EV (user 5 Des): 1×0.70 + 2×0.20 + 3×0.10 = 1.4 RPO/cast,
// BELOW the 2 RPO pass price — the house wins ~0.6 RPO per paid cast.
// 5kg/7kg REMOVED (user 5 Des: only 500g/1kg/3kg exist now). Only 1 paid
// cast/day is allowed, so the most a player can lose from fishing is ~0.6 RPO/day.
// Quarry gacha dig deleted 2 Des (user) — mining now lives on Mining Plots
// with bought pickaxes. MINE_PAY is gone; ACT_CD has no mining entry, so an
// old client calling activity mining fails closed with 'Unknown activity.'
// Meals (user 4 Des 03:27–03:32): eating = FED DURATION, not a hunger bar.
// Meal (5 RPO) = fed 3 days, Feast (10 RPO) = fed 7 days. Buying while fed
// EXTENDS the fed time (stockpilers buy 5 Meals = 15 days, 3 Feasts = 21 days).
// When the fed time runs out: hunger 0, health drains to 0 over 24h, then sick.
// Sick = Hospital heal (100 RPO) is the only cure. Eating while sick does NOT
// cure — it only extends the fed time (so the player is fed again once healed).
const MEALS = { meal: { price: 5, fedMs: 3 * DAY, name: 'Meal' }, feast: { price: 10, fedMs: 7 * DAY, name: 'Feast' } };
// Fed-time cap (audit 4 Des): fedUntil never extends more than 90 days out,
// so stockpiling meals cannot bank months of fed time in one go.
const FED_CAP_MS = 90 * DAY;
const FRIENDS = ['fr1', 'fr2', 'fr3'];
const GUILDS = ['g1', 'g2', 'g3'];
const ACT_CD = { fishing: 1 * MIN, petcare: 2 * MIN };

// ---- Jalur B (user 2 Des — LOCKED): mining rig rewards + web earn land in the
// Game Bank, so they are withdrawable via the existing WD flow. See JALUR_B.md.
// Mining claim = SERVER-SIDE ACCRUAL from Worker-tracked rentals (not an L1 read:
// the Worker cannot reach the local L1 node, and the product's rent is USDT on
// BSC, not urpo on L1 — the L1 module stays the on-chain rate authority + pool).
// Rates mirror Gov #1 (live on L1, 2 Des): RPO/day per tier.
const RIG_RATES = { free: 35.7, h1: 41.7, junior: 64.3, mini: 75.7, lite: 232.9, pro: 378.6, max: 478.6 }; // RPO/day — Free 35.7/day = 357/10 days (user 4 Des: mining-only WD in 28 days); H1 41.7/day = 417/10 days (24 days); Junior 64.3/day = 643/10 days, Mini 75.7/day = 757/10 days, Lite 232.9/day = 2329/10 days, Pro 378.6/day = 3786/10 days, Max 478.6/day = 4786/10 days — profit targets per 10 days (user 5 Des): Junior $0.20, Mini $0.25, Lite $0.85, Pro $1.40, Max $1.85; yield = (rent + profit) / $0.0007. H5 DELETED (user 4 Des)
const RIG_REP = { free: 0, h1: 1, junior: 10, mini: 20, lite: 35, pro: 50, max: 65 }; // REP per 10-day rental — Pro RESTORED to 50 (user 5 Des: 30 was wrong; Lite 35 / Max 65 confirmed). Pro 50 = 5/day; still below the 150-REP WD gate (one rental = 1/3 of a WD, renters must grind the rest daily). Max was CUT 4 Des from 170 (3+ WDs from one rental, undermined the old 50-REP gate). NOTE: `free` stays 0 here — the Free Miner pays REP per 12h session via FREE_SESSION_REP below, not per 10-day rental.
const FREE_SESSION_REP = 3; // REP per completed 12h Free Miner session (user 4 Des 18:13 WIB) — 2 sessions/day = 6 REP/day, 150 REP in 25 days = WD-ready. Paid once per session in accrueRig (see repPaidUntil guard).
const RIG_CONTRACT_MS = 10 * DAY;
const FREE_SESSION_MS = 12 * HOUR;
// Paid rent in USDT (BSC). Exact amount only — a wrong amount is rejected.
const RIG_RENT_USDT = { junior: 0.25, mini: 0.28, lite: 0.78, pro: 1.25, max: 1.50 }; // Mini $0.28 (user 4 Des FINAL — was $0.42); Pro $1.25 (restored to original, user 5 Des — the 4 Des FINAL cut it to $0.33 by mistake)
const RENT_RECEIVER_TESTNET = '0x46D874325F2009F4C10199f466e257324b6a2a09'; // testnet deployer
// Mainnet rent receiver (user 5 Des 03:47 WIB): a DEDICATED team wallet,
// SEPARATE from the creator wallet — rig rent (USDT) and direct-pay revenue
// go here, never to the creator. Key: ~/workspace/wallets/rpo-rent-receiver.json
// (mode 600, never printed). The referral USDT commission is paid FROM this
// wallet (see refcomm records, /api/admin/ref-commissions).
const RENT_RECEIVER_MAINNET = '0x7F959AC647F6A2f7581232e9629c910Ac3B64b14';
// Default receiver by chain: mainnet (56) -> the dedicated rent receiver,
// testnet (97) -> the testnet deployer. Env RPO_RENT_RECEIVER /
// RPO_PAY_RECEIVER still overrides (operator-controlled).
function defaultReceiver(chainId) { return chainId === 56 ? RENT_RECEIVER_MAINNET : RENT_RECEIVER_TESTNET; }
const RENT_TRANSFER_SIG = 'Transfer(address,address,uint256)';
// Earn (web): check-in +1/day (streak day 7 -> +2), quiz max 5/day, quests X 3/day + Telegram 2/day (user 4 Des).
const EARN_QUESTS = ['x', 'telegram']; // X quest = team template, 1/day (FINAL 3 Des); Telegram share stays
const EARN_QUEST_RPO = { x: 1, telegram: 1 }; // RPO per quest/day (user 4 Des: 1 each, total web tasks 4 RPO/day); REP 1/day PER QUEST (user 4 Des: X 1 + Telegram 1 = 2/day)
// Quiz bank — mirrors index.html QUIZ_BANK exactly (same order, same answers).
// The Worker grades server-side; the client only submits (question, choice).
const QUIZ_BANK = [
  { q: 'What is RPO?', opts: ['The token your rigs mine', 'A stablecoin', 'A wallet app', 'A blockchain'], a: 0 },
  { q: 'How long does a rig rental last?', opts: ['7 days', '15 days', '10 days', '1 day'], a: 2 },
  { q: 'Which rig costs $0?', opts: ['Junior', 'Mini', 'Free Miner', 'Max'], a: 2 },
  { q: 'How much is the Junior rig for 10 days?', opts: ['$0.25', '$1', '$3', '$5'], a: 0 },
  { q: 'How do you get the H1 rig for free?', opts: ['Hold the Junior minimum amounts of any holder token in one wallet', 'Invite 10 friends', 'Check in 10 days in a row', 'Buy the Max rig'], a: 0 },
  { q: 'What is the total supply of RPO?', opts: ['100,000,000', '500,000,000', '1,000,000,000', '77,777,777'], a: 2 },
  { q: 'What share of RPO goes to mining?', opts: ['10%', '30%', '50%', '70%'], a: 3 },
  { q: 'What do you pay rent with?', opts: ['BNB', 'USDC', 'USDT on BNB Chain', 'RPO'], a: 2 },
  { q: 'How much commission does a referrer earn?', opts: ['5%', '10%', '15%', '20%'], a: 1 },
  { q: 'How often do you tap the Free Miner?', opts: ['Once an hour', 'Once every 12 hours', 'Once a day', 'Once a week'], a: 1 },
];

// CORS (point 12 fix, user 1 Des): only the RPO site and this Worker's own
// origin may call the API from a browser. '*' let ANY website call it.
const ALLOWED_ORIGINS = new Set([
  'https://javi77777.github.io',
  'https://repomining.pages.dev',
  'https://rpo-game-bank.aura-spirits-game.workers.dev',
]);
function allowedOrigin(request) {
  const o = request && request.headers ? request.headers.get('origin') : null;
  return o && ALLOWED_ORIGINS.has(o) ? o : null;
}
function corsHeaders(request) {
  const o = allowedOrigin(request);
  return o ? { 'access-control-allow-origin': o, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-admin-key, x-session' } : {};
}
function json(data, status = 200, req = null) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...corsHeaders(req) } });
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function fmtRpo(milli) {
  const r = milli / 1000;
  return Number.isInteger(r) ? Math.floor(r).toLocaleString('en-US') : (Math.round(r * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
}
async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function verifySig(message, signature, expected) {
  try {
    const recovered = ethers.verifyMessage(message, signature);
    return recovered.toLowerCase() === expected.toLowerCase();
  } catch { return false; }
}
// ---- Payout vault (auto-WD, user 2 Des): the Worker SIGNS payout authorizations;
// the vault contract verifies the signature + hard caps and pays. The Worker never
// holds funds and never submits transactions — the player submits the signed claim
// and pays gas. If the vault is not configured (no signer/vault env), /api/withdraw
// falls back to the manual queued payout (team pays). The signer key is a Worker
// secret (RPO_PAYOUT_SIGNER_KEY), never in code — rotate via vault setSigner().
function vaultConfig(env) {
  const vault = (env.RPO_VAULT_ADDRESS || '').trim();
  const chainId = Number(env.RPO_VAULT_CHAIN_ID || 97);
  const key = (env.RPO_PAYOUT_SIGNER_KEY || '').trim();
  if (!vault || !/^0x[0-9a-fA-F]{40}$/.test(vault) || !key) return null;
  return { vault, chainId };
}
async function signVaultClaim(env, wallet, netRpo, payoutId) {
  const cfg = vaultConfig(env);
  if (!cfg) return null;
  const signer = new ethers.Wallet(env.RPO_PAYOUT_SIGNER_KEY.trim());
  const amountWei = BigInt(netRpo) * 10n ** 18n; // RPO has 18 decimals
  const payoutIdHash = ethers.keccak256(ethers.toUtf8Bytes(payoutId));
  const messageHash = ethers.solidityPackedKeccak256(
    ['address', 'uint256', 'bytes32', 'uint256', 'address'],
    [wallet, amountWei, payoutIdHash, cfg.chainId, cfg.vault]
  );
  const signature = await signer.signMessage(ethers.getBytes(messageHash));
  return { vault: cfg.vault, chainId: cfg.chainId, wallet, amountWei: amountWei.toString(), payoutIdHash, signature };
}
// ---- DEPOSIT CLOSED (user 4 Des 06:44 WIB): the external deposit flow
// (BNB / USDT / RPO -> deposit contract -> Game Bank credit) is GONE,
// replaced by DIRECT PAYMENT at purchase (/api/pay/info + /api/pay/submit
// below). /api/deposit/info + /api/deposit/submit now answer 410 Gone.
// The RPO / MockUSDT token addresses stay: they are the tokens the rent
// (/api/rent/submit) and direct-pay flows verify on BSC, not deposits.
const DEPOSIT_RPO_TESTNET = '0xE66D29989591966C7e28d0C442B8d701Ead580f7';
const DEPOSIT_USDT_TESTNET = '0x8088317786CE77DAa5AfCA8a4B0fB42c1Fec8283'; // MockUSDT on testnet
// ---- Direct payment (user 4 Des 06:44): pay RPO on BSC straight at the
// point of purchase (plot / land) — no deposit step. The player sends the
// EXACT RPO price to the pay receiver; the Worker verifies the ERC20
// Transfer on-chain and grants the item. One tx pays for exactly one
// purchase (KV key pay:<txHash>). Prices are the canonical RPO prices
// (FARM_PLOT_PRICE + LAND) — this exposes them, it does not change them.
const PAY_PRICES = {
  'plot-crop': 1000, 'plot-livestock': 1000, 'plot-mine': 1000,
  'land-kecil': 20250, 'land-sedang': 101250, 'land-besar': 405000,
  'land-prime': 2025000, 'land-distrik': 10125000,
};
function payConfig(env) {
  const chainId = Number(env.RPO_VAULT_CHAIN_ID || 97);
  const receiver = (env.RPO_PAY_RECEIVER || defaultReceiver(chainId)).trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(receiver)) return null;
  const rpo = (env.RPO_DEPOSIT_RPO || DEPOSIT_RPO_TESTNET).trim();
  return { receiver, rpo, chainId };
}
function payBscProvider(env) {
  const cfg = payConfig(env);
  if (!cfg) return null;
  const rpc = (env.RPO_BSC_RPC_URL || 'https://bsc-testnet-dataseed.bnbchain.org').trim();
  return { provider: new ethers.JsonRpcProvider(rpc, cfg.chainId), ...cfg };
}
async function verifyPayReceipt(env, wallet, txHash, kind) {
  // Prove the tx is a successful RPO transfer of the EXACT price for this
  // purchase kind, from the player to the pay receiver. Same pattern as
  // verifyRentReceipt. Returns true only on an exact match.
  const bp = payBscProvider(env);
  if (!bp) return false;
  const priceRpo = PAY_PRICES[kind];
  if (priceRpo === undefined) return false;
  // Exact price in wei (18 decimals): 1,000 RPO -> 1000 * 10^18.
  const wantWei = BigInt(priceRpo) * 10n ** 18n;
  let receipt;
  try { receipt = await bp.provider.getTransactionReceipt(txHash); } catch { return false; }
  if (!receipt || receipt.status !== 1) return false;
  if ((receipt.to || '').toLowerCase() !== bp.rpo.toLowerCase()) return false;
  const sig = ethers.id(RENT_TRANSFER_SIG);
  const wantFrom = ethers.zeroPadValue(wallet.toLowerCase(), 32).toLowerCase();
  const wantTo = ethers.zeroPadValue(bp.receiver.toLowerCase(), 32).toLowerCase();
  return (receipt.logs || []).some((log) =>
    (log.address || '').toLowerCase() === bp.rpo.toLowerCase() &&
    (log.topics || [])[0] === sig &&
    (log.topics[1] || '').toLowerCase() === wantFrom &&
    (log.topics[2] || '').toLowerCase() === wantTo &&
    BigInt(log.data || '0x0') === wantWei
  );
}
// ---- On-chain vault verification (M2 + M3, audit 2 Des) ----
// The Worker verifies vault payouts against BSC itself instead of trusting a
// player-supplied txHash or an admin's say-so. Fail-closed: if the RPC cannot
// be reached or the receipt does not prove the payout, the action is refused
// (the player/admin can retry when the RPC is back). RPC URL via env
// RPO_BSC_RPC_URL; default is the BSC testnet dataseed (vault is on testnet
// chain 97 until the mainnet vault is deployed).
function bscProvider(env) {
  const cfg = vaultConfig(env);
  if (!cfg) return null;
  const rpc = (env.RPO_BSC_RPC_URL || 'https://bsc-testnet-dataseed.bnbchain.org').trim();
  return { provider: new ethers.JsonRpcProvider(rpc, cfg.chainId), vault: cfg.vault, chainId: cfg.chainId };
}
function payoutIdHashOf(payoutId) {
  return ethers.keccak256(ethers.toUtf8Bytes(payoutId));
}
async function verifyVaultReceipt(env, payoutId, wallet, txHash) {
  // M2: prove the tx actually paid this payout on-chain — receipt success,
  // sent to the vault, and carrying a Payout event for this wallet+payoutId.
  const bp = bscProvider(env);
  if (!bp) return false;
  let receipt;
  try {
    receipt = await bp.provider.getTransactionReceipt(txHash);
  } catch { return false; }
  if (!receipt || receipt.status !== 1) return false;
  if ((receipt.to || '').toLowerCase() !== bp.vault.toLowerCase()) return false;
  const sig = ethers.id('Payout(address,uint256,bytes32)');
  const wantWallet = ethers.zeroPadValue(wallet.toLowerCase(), 32).toLowerCase();
  const wantId = payoutIdHashOf(payoutId).toLowerCase();
  return (receipt.logs || []).some((log) =>
    (log.address || '').toLowerCase() === bp.vault.toLowerCase() &&
    (log.topics || [])[0] === sig &&
    (log.topics[1] || '').toLowerCase() === wantWallet &&
    (log.topics[2] || '').toLowerCase() === wantId
  );
}
async function vaultPayoutUsed(env, payoutId) {
  // M3: has this payout already been paid on-chain? (usedPayout mapping)
  const bp = bscProvider(env);
  if (!bp) return false; // no vault configured — manual mode, nothing on-chain to check
  try {
    const vault = new ethers.Contract(bp.vault, ['function usedPayout(bytes32) view returns (bool)'], bp.provider);
    return await vault.usedPayout(payoutIdHashOf(payoutId));
  } catch { return null; } // RPC unreachable — caller must refuse (fail-closed)
}
// Game day in Asia/Jakarta (WIB) — caps/missions reset at midnight WIB.
function gameDate(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}
function gameHour(ts = Date.now()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false }).format(new Date(ts)));
}

/* ---------- account state ---------- */
function freshDay(date) {
  return { date, fishing: 0, mining: 0, farming: 0, cooking: 0, cookingSlots: [], petcare: 0, fishPasses: 0, trading: 0, delivery: 0, fishCasts: 0,
    // Harvest REP today (paid-REP regulation, user 4 Des 07:23 WIB): at most
    // +2 REP/day from harvesting (retuned user 4 Des ~15:33 WIB, was 5/day),
    // whale with hundreds of beds mints unlimited REP and walks through the
    // 50-REP WD gate. Old accounts without the field read as 0.
    harvestRep: 0,
    // Login streak claim (manual, user 2 Des): false until claimed once that day.
    streakClaimed: false,
    // Jalur B (earn, web): reset daily at WIB midnight with the rest of the day.
    // quizPaid tracks the RPO already paid for the quiz today (cap 3/day,
    // enforced across calls — audit 4 Des leak fix).
    earnCheckin: false, quizAnswered: [], quizCorrect: 0, quizPaid: 0, quests: {} };
}
function freshFarm() {
  const animals = {};
  Object.keys(ANIMALS).forEach((k) => { animals[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0, fedLog: [] }; });
  const tools = {};
  Object.keys(TOOLS).forEach((k) => { tools[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0, fedLog: [] }; });
  return { owned: false, cropPlots: 0, livestockPlots: 0, minePlots: 0, robots: [], crops: [], animals, tools, workers: [], workerLast: Date.now(), built: { cottage: false, barn: false, beds: [] } };
}
function freshAccount(wallet) {
  const today = gameDate();
  return {
    wallet, createdAt: Date.now(), migrated: null, rev: 0,
    balance: 0, rep: 0, happiness: 50, lastWithdrawAt: 0,
    hunger: 500, health: 100, sick: false, hungrySince: 0, sickSince: 0, lastSeen: Date.now(), fedKind: 'meal',
    // Fed clock (user 4 Des): fedUntil = the moment the fed time runs out.
    // New players start fed for 3 days (one free Meal's worth of grace — the
    // same ~3 days the old hunger bar gave before sickness could start).
    fedUntil: Date.now() + 3 * DAY,
    land: [], inventory: {}, meals: 0, feasts: 0, pets: [], skills: [],
    // L7 fix (audit 4 Des): house REP already paid out via sellPlot for the
    // current accrual window — collect/sellPlot share the 10/day cap, so this
    // counter is reset only when collect runs or when no land is left (a
    // daily-resetting counter would leak across midnight: sell 10 REP today,
    // collect the full 70 tomorrow = 80 for one 7-day window).
    houseRepSold: 0,
    // NFT auto-mint dedup (user 4 Des): classId -> total NFT mint requests
    // queued for this wallet. Never shrinks; seeded from nftMintRequests
    // for old saves (see seedNftMintCounts). One NFT per plot/land owned.
    nftMintCounts: {},
    petLastCare: 0, petSick: false, petSickSince: 0, // pets NEVER get sick (user 4 Des) — fields kept for old saves/snapshot only
    guild: null, guildRepClaimed: false, visited: {}, parkAt: 0,
    day: freshDay(today),
    missions: { date: today, collect: false, buyMat: false, claimed: {} },
    act: {}, tradeOrder: null, deliveryJob: null,
    farm: freshFarm(), streak: 0, lastLogin: null,
    bank: { deposited: 0, depositedAt: 0 }, // Bank deposit (user 1 Des 23:01) — milli-RPO + server timestamp; 0 = no active deposit
    // Jalur B (mining + earn, user 2 Des): rig rentals + referral link + earn streak.
    // rigs: { [tier]: { start, end, lastClaim, until?, isFree, totalClaimedMilli } }
    rigs: {}, referredBy: null, referredByCode: null, earnStreak: 0, earnLastCheckin: null,
    refCredited: [], // referral queue keys already credited (idempotency, audit 4 Des)
  };
}
// Defensive shape repair for adopted/migrated states (mirrors ensureFarm()).
function ensureFarmShape(acct) {
  if (!acct.farm) acct.farm = freshFarm();
  const f = acct.farm;
  if (!Array.isArray(f.crops)) f.crops = [];
  if (!Array.isArray(f.robots)) f.robots = [];
  if (!Array.isArray(f.workers)) f.workers = [];
  // Free worker (user 1 Des): every player gets one just by playing — no
  // hire, no food, no sickness. Old saves: clear the dead hunger/sick fields.
  for (const w of f.workers) { w.sick = false; w.hunger = 1000; }
  if (!f.workers.length) f.workers.push({ id: 'w-' + uid(), name: 'Jack', hunger: 1000, sick: false, hungerAt: Date.now(), hiredAt: Date.now() });
  if (!f.built) f.built = { cottage: false, barn: false, beds: [] };
  if (!f.animals) f.animals = {};
  Object.keys(ANIMALS).forEach((k) => {
    if (!f.animals[k]) f.animals[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0, fedLog: [] };
    if (!Array.isArray(f.animals[k].fedLog)) f.animals[k].fedLog = f.animals[k].lastFed ? [f.animals[k].lastFed] : [];
    if (!Array.isArray(f.animals[k].born)) f.animals[k].born = Array(f.animals[k].count || 0).fill(f.animals[k].lastCollect || Date.now());
  });
  // Tools (user 2 Des): mining is NEW — no migration gives a free mining
  // plot or tool. Old accounts start with minePlots 0 and empty tool sheds.
  if (f.minePlots === undefined) f.minePlots = 0;
  if (!f.tools) f.tools = {};
  Object.keys(TOOLS).forEach((k) => {
    if (!f.tools[k]) f.tools[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0, fedLog: [] };
    if (!Array.isArray(f.tools[k].fedLog)) f.tools[k].fedLog = f.tools[k].lastFed ? [f.tools[k].lastFed] : [];
    if (!Array.isArray(f.tools[k].born)) f.tools[k].born = Array(f.tools[k].count || 0).fill(f.tools[k].lastCollect || Date.now());
  });
  // migration (user 2 Des) — MUST run before the beds resize below, or an
  // old account's built beds get wiped (bedCap reads cropPlots = 0 first).
  // Old accounts stored one shared `plots` count (each old plot gave both
  // beds + livestock capacity) — one old plot = 1 crop + 1 livestock plot.
  // Owned-only accounts (no count) get 1 + 1 as well.
  if (f.plots) { f.cropPlots = f.plots; f.livestockPlots = f.plots; delete f.plots; }
  if (!f.cropPlots && !f.livestockPlots && f.owned) { f.cropPlots = 1; f.livestockPlots = 1; }
  const bedCap = (f.cropPlots || 0) * FARM_BEDS_PER_PLOT;
  if (!Array.isArray(f.built.beds) || f.built.beds.length !== bedCap) {
    const old = Array.isArray(f.built.beds) ? f.built.beds : [];
    f.built.beds = Array.from({ length: bedCap }, (_, i) => !!old[i]);
  }
  if (!f.workerLast) f.workerLast = Date.now();
  // hiredAt (1 Des): old workers were paid up to the last collect, so backfill to workerLast.
  for (const w of f.workers) if (!w.hiredAt) w.hiredAt = f.workerLast;
  f.owned = ((f.cropPlots || 0) + (f.livestockPlots || 0) + (f.minePlots || 0)) > 0;
}
function cropPlots(acct) { return acct.farm.cropPlots || 0; }
function livestockPlots(acct) { return acct.farm.livestockPlots || 0; }
function minePlots(acct) { return acct.farm.minePlots || 0; }
function farmPlots(acct) { return cropPlots(acct) + livestockPlots(acct) + minePlots(acct); } // total plots (all three kinds)
function livestockCap(acct) { return livestockPlots(acct) * LIVESTOCK_VALUE_CAP_PER_PLOT; }
function mineCap(acct) { return minePlots(acct) * TOOL_VALUE_CAP_PER_PLOT; }
function cropCap(acct) { return cropPlots(acct) * CROP_VALUE_CAP_PER_PLOT; }
function livestockValue(acct) {
  return Object.keys(ANIMALS).reduce((s, k) => s + ((acct.farm.animals[k] || {}).count || 0) * ANIMALS[k].price, 0);
}
function cropCost(k) { return CROPS[k].seed + 300; }
function growingCropValue(acct) {
  return (acct.farm.crops || []).reduce((s, g) => s + (g.qty || 1) * cropCost(g.crop), 0);
}
function yieldMult(acct) {
  // Point 1 deleted by user order 1 Des: happiness (+10%) and guild (+5%)
  // yield boosts are gone — every yield is paid at its designed rate.
  return 1;
}
function plotRate(p) {
  // House fix (user 1 Des): a house is built ON the plot next to the shop,
  // so its yield ADDS to the land yield instead of replacing it. Before,
  // building a house on a 450/day plot dropped its income to 20/day — the
  // house was a trap, which is why it was effectively dead (only reachable
  // on empty old-save plots). Now: kecil shop 450 + Lv1 house 20 = 470/day.
  if (p.building === 'house') {
    return LAND[p.tier].yield + HOUSE.baseYield;
  }
  return LAND[p.tier].yield;
}
function plotRepRate(p) {
  if (p.building === 'house') {
    return HOUSE.baseRep;
  }
  return 0;
}
// Pending land earnings — same float math as game.html pendingEarnings(), floored once.
function pendingEarnings(acct, now) {
  const m = yieldMult(acct);
  let rpo = 0, rep = 0, maxDays = 0;
  for (const p of acct.land) {
    const days = Math.min(7, (now - (p.lastCollect || now)) / DAY);
    if (days <= 0) continue;
    if (days > maxDays) maxDays = days;
    rpo += plotRate(p) * days * m;
    rep += plotRepRate(p) * days;
  }
  // House-REP cap (paid-REP regulation, user 4 Des 07:23 WIB): at most +10 REP/day
  // per wallet from houses, however many houses you own — otherwise a whale
  // with 100 houses mints 100 REP/day and walks through the 150-REP WD gate.
  // The RPO yield of houses is untouched — only the REP is capped.
  rep = Math.min(rep, Math.floor(HOUSE_REP_CAP_PER_DAY * maxDays));
  return { rpo: Math.floor(rpo), rep: Math.floor(rep), maxDays };
}
// Pending produce for one animal type — same math as game.html animalPending().
// Fed days in [start, refTime]: each feeding covers the next 24h. The fed
// windows are merged (feeding twice in a day does not double-count), then
// overlapped with the window. Unfed time produces nothing.
function fedDays(st, start, refTime) {
  const log = (Array.isArray(st.fedLog) ? st.fedLog : []).slice().sort((a, b) => a - b);
  let total = 0, curS = -1, curE = -1;
  const flush = () => { if (curE > curS) total += (curE - curS) / DAY; curS = -1; curE = -1; };
  for (const f of log) {
    const ws = Math.max(f, start), we = Math.min(f + DAY, refTime);
    if (we <= ws) continue;
    if (curS < 0) { curS = ws; curE = we; }
    else if (ws <= curE) { if (we > curE) curE = we; }
    else { flush(); curS = ws; curE = we; }
  }
  flush();
  return total;
}
function animalPending(acct, k, refTime) {
  const a = ANIMALS[k];
  const st = acct.farm.animals[k];
  if (!st || !st.count) return 0;
  if (!Array.isArray(st.born)) st.born = Array(st.count).fill(st.lastCollect || refTime);
  let totalDays = 0;
  for (const b of st.born) {
    const start = Math.max(b, st.lastCollect || b);
    const d = Math.min(ANIMAL_SICK_AFTER / DAY, fedDays(st, start, refTime));
    if (d > 0) totalDays += d;
  }
  return Math.floor(a.perDay * totalDays);
}
function feedEach(k) { return ANIMALS[k].feed; }
// Sell-back is 95% everywhere now (user 1 Des 23:01 — was 90%). The 5% cut
// is the house's fee; it also makes the Bank safe (see BANK below).
function sellbackPrice(k, sick) { return ANIMALS[k].price * 0.95 - (sick ? ANIMAL_TREAT : 0); }
// ---- mining tools: mirror the animal helpers exactly ----
function mineValue(acct) {
  return Object.keys(TOOLS).reduce((s, k) => s + ((acct.farm.tools[k] || {}).count || 0) * TOOLS[k].price, 0);
}
function toolPending(acct, k, refTime) {
  const t = TOOLS[k];
  const st = acct.farm.tools[k];
  if (!st || !st.count) return 0;
  if (!Array.isArray(st.born)) st.born = Array(st.count).fill(st.lastCollect || refTime);
  let totalDays = 0;
  for (const b of st.born) {
    const start = Math.max(b, st.lastCollect || b);
    const d = Math.min(TOOL_SICK_AFTER / DAY, fedDays(st, start, refTime));
    if (d > 0) totalDays += d;
  }
  return Math.floor(t.perDay * totalDays);
}
function maintainEach(k) { return TOOLS[k].feed; }
function toolSellbackPrice(k, dull) { return TOOLS[k].price * 0.95 - (dull ? TOOL_TREAT : 0); }
function cropSellback(k) { return Math.round(cropCost(k) * 0.95 * 100) / 100; }
function matsValue(mats) { let v = 0; for (const k in mats) v += mats[k] * (MATS[k] || 0); return v; }
function hasMats(acct, mats) { for (const k in mats) if ((acct.inventory[k] || 0) < mats[k]) return false; return true; }
function useMats(acct, mats) { for (const k in mats) acct.inventory[k] = (acct.inventory[k] || 0) - mats[k]; }
function activeRobots(acct, now) { return (acct.farm.robots || []).filter((r) => r.until > now); }
function robotOnPlot(acct, p, now, kind) { return activeRobots(acct, now).find((r) => r.plot === p && (r.kind || 'crop') === (kind || 'crop')) || null; }
function workingWorkers(acct) { return acct.farm.workers.filter((w) => !w.sick); }
function pendingWorkerRPO(acct, now) {
  // Pay accrues per worker from their own hire date — a worker hired today is
  // NOT paid for days before they were hired (that was the back-pay leak).
  let total = 0;
  for (const w of workingWorkers(acct)) {
    const days = Math.min(7, (now - Math.max(w.hiredAt || acct.farm.workerLast, acct.farm.workerLast)) / DAY);
    if (days > 0) total += WORKER_PAY * days;
  }
  return Math.floor(total);
}
function need(cond, msg) { if (!cond) throw new Error(msg); }
// Sick penalty (user 4 Des, Merlin's call — the middle of the 3 options:
// block-all / halve-yields / block-WD). A sick player (health 0) still plays,
// but ALL activity yields are HALVED. Applies to fishing, pet care, animal /
// tool produce and crop harvest (manual + Jack's auto-collect). NOT to mining
// contracts, web earn (check-in / quiz / quest), missions, worker pay, bank
// interest or sellbacks (capital returns, not yields).
function sickYield(acct, milli) { return acct.sick ? Math.floor(milli / 2) : milli; }
function sickNote(acct) { return acct.sick ? ' (🤒 sick — yields halved, heal at the Hospital)' : ''; }
function pay(acct, milli, what) {
  need(Number.isInteger(milli) && milli >= 0, 'bad amount');
  need(acct.balance >= milli, 'Not enough RPO. ' + (what || '') + ' Need ' + fmtRpo(milli) + ' RPO.');
  acct.balance -= milli;
}
function levelFromREP(rep) { return Math.min(20, Math.floor(rep / 50) + 1); }

/* ---------- server tick: day rollover + farm neglect (mirrors game.html tick/farmTick) ---------- */
// Harvest REP, capped (paid-REP regulation, user 4 Des 07:23 WIB): each harvested
// crop would otherwise pay +1 REP with NO daily cap, and crop plots are
// uncapped (buy as many as you can afford) — a whale with 100 beds mints
// ~100 REP per 7-day cycle from Jack's auto-harvest alone. Cap: +2 REP/day
// from harvesting (retuned user 4 Des ~15:33 WIB, was 5/day; manual + robot
// + Jack auto-harvest share one counter).
// The RPO profit of harvesting is untouched — only the REP is capped.
const HARVEST_REP_PER_DAY = 2;
function grantHarvestRep(acct) {
  const used = acct.day.harvestRep || 0;
  if (used >= HARVEST_REP_PER_DAY) return false;
  acct.day.harvestRep = used + 1;
  acct.rep += 1;
  return true;
}
function robotTick(acct, now) {
  const bots = activeRobots(acct, now);
  if (!bots.length) return;
  // 1) feed livestock + maintain tools (shared barn / tool shed — any active robot tends them)
  let cost = 0; const types = []; const toolTypes = [];
  for (const k of Object.keys(ANIMALS)) {
    const st = acct.farm.animals[k];
    if (!st || !st.count) continue;
    if (now - (st.lastFed || st.lastCollect || now) >= DAY) { cost += M(feedEach(k)) * st.count; types.push(k); }
  }
  for (const k of Object.keys(TOOLS)) {
    const st = acct.farm.tools[k];
    if (!st || !st.count) continue;
    if (now - (st.lastFed || st.lastCollect || now) >= DAY) { cost += M(maintainEach(k)) * st.count; toolTypes.push(k); }
  }
  if ((types.length || toolTypes.length) && acct.balance >= cost) {
    acct.balance -= cost;
    for (const k of types) {
      const st = acct.farm.animals[k];
      st.lastFed = now;
      if (!Array.isArray(st.fedLog)) st.fedLog = [];
      st.fedLog = st.fedLog.filter((f) => now - f < 10 * DAY);
      st.fedLog.push(now);
    }
    for (const k of toolTypes) {
      const st = acct.farm.tools[k];
      st.lastFed = now;
      if (!Array.isArray(st.fedLog)) st.fedLog = [];
      st.fedLog = st.fedLog.filter((f) => now - f < 10 * DAY);
      st.fedLog.push(now);
    }
  }
  // 2) harvest ready crops on time (only beds on plots WITH an active robot)
  for (const g of [...(acct.farm.crops || [])]) {
    if (g.withered || !CROPS[g.crop]) continue;
    if (now < g.readyAt) continue;
    if (!robotOnPlot(acct, Math.floor(g.bed / FARM_BEDS_PER_PLOT), now, 'crop')) continue;
    const c = CROPS[g.crop], qty = g.qty || 1;
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    acct.balance += sickYield(acct, M(c.sell * qty));
    grantHarvestRep(acct);
  }
}
// Point 8 (user 1 Des): a healthy worker tends the WHOLE farm — full skills.
// They feed the livestock, harvest ready crops, and collect animal produce on
// time, so animals don't get sick (hunger / uncollected produce) and crops
// don't wither. The player still pays the feed (deducted from balance, same
// as the robot) and the worker's own food. A sick or missing worker tends
// nothing — the farm is on its own until the worker is healed / hired.
function workerTick(acct, now) {
  if (!workingWorkers(acct).length) return;
  // 1) feed livestock + maintain tools (same as the robot: 1 day's feed / maintenance per type)
  let cost = 0; const types = []; const toolTypes = [];
  for (const k of Object.keys(ANIMALS)) {
    const st = acct.farm.animals[k];
    if (!st || !st.count) continue;
    if (now - (st.lastFed || st.lastCollect || now) >= DAY) { cost += M(feedEach(k)) * st.count; types.push(k); }
  }
  for (const k of Object.keys(TOOLS)) {
    const st = acct.farm.tools[k];
    if (!st || !st.count) continue;
    if (now - (st.lastFed || st.lastCollect || now) >= DAY) { cost += M(maintainEach(k)) * st.count; toolTypes.push(k); }
  }
  if ((types.length || toolTypes.length) && acct.balance >= cost) {
    acct.balance -= cost;
    for (const k of types) {
      const st = acct.farm.animals[k];
      st.lastFed = now;
      if (!Array.isArray(st.fedLog)) st.fedLog = [];
      st.fedLog = st.fedLog.filter((f) => now - f < 10 * DAY);
      st.fedLog.push(now);
    }
    for (const k of toolTypes) {
      const st = acct.farm.tools[k];
      st.lastFed = now;
      if (!Array.isArray(st.fedLog)) st.fedLog = [];
      st.fedLog = st.fedLog.filter((f) => now - f < 10 * DAY);
      st.fedLog.push(now);
    }
  }
  // 2) harvest ready crops on time (ALL beds — the worker tends the whole farm)
  for (const g of [...(acct.farm.crops || [])]) {
    if (g.withered || !CROPS[g.crop]) continue;
    if (now < g.readyAt) continue;
    const c = CROPS[g.crop], qty = g.qty || 1;
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    acct.balance += sickYield(acct, M(c.sell * qty));
    grantHarvestRep(acct);
  }
  // 3) collect animal produce when ready (every 7 days — same rule as the
  // manual collect, so produce never sits long enough to make them sick)
  for (const k of Object.keys(ANIMALS)) {
    const st = acct.farm.animals[k];
    if (!st || !st.count) continue;
    if (!st.lastCollect || now - st.lastCollect >= 7 * DAY) {
      const refTime = st.sick ? (st.sickSince || now) : now;
      const amt = animalPending(acct, k, refTime);
      if (amt > 0) {
        st.lastCollect = now;
        acct.balance += sickYield(acct, M(amt));
      }
    }
  }
  // 4) collect tool ore when ready (every 7 days — mirrors animal produce)
  for (const k of Object.keys(TOOLS)) {
    const st = acct.farm.tools[k];
    if (!st || !st.count) continue;
    if (!st.lastCollect || now - st.lastCollect >= 7 * DAY) {
      const refTime = st.sick ? (st.sickSince || now) : now;
      const amt = toolPending(acct, k, refTime);
      if (amt > 0) {
        st.lastCollect = now;
        acct.balance += sickYield(acct, M(amt));
      }
    }
  }
}
function farmTick(acct, now) {
  robotTick(acct, now);
  workerTick(acct, now);
  if (workingWorkers(acct).length === 0) acct.farm.workerLast = now;
  // crops wither 24h after they are ready
  for (const g of acct.farm.crops) {
    if (!g.withered && CROPS[g.crop]) {
      if (!g.readyAt) g.readyAt = g.plantedAt + CROPS[g.crop].hours * HOUR;
      if (now >= g.readyAt + CROP_WITHER_AFTER) g.withered = true;
    }
  }
  // animals: sick if produce uncollected >10d OR unfed 7d; NEVER die
  // (user 2 Des 13:10) — a sick animal just stops producing until treated.
  for (const k of Object.keys(ANIMALS)) {
    const st = acct.farm.animals[k];
    if (!st || !st.count) continue;
    const lastFed = st.lastFed || st.lastCollect || now;
    if (st.sick) {
      // stays sick — treatAnimal() is the only cure
    } else if (now - lastFed >= ANIMAL_FEED_SICK_AFTER && now - (st.treatedAt || 0) >= TREAT_FEED_GRACE) {
      st.sick = true;
      st.sickSince = lastFed + ANIMAL_FEED_SICK_AFTER;
    } else if (now - (st.lastCollect || now) > ANIMAL_SICK_AFTER) {
      st.sick = true;
      st.sickSince = (st.lastCollect || now) + ANIMAL_SICK_AFTER;
    }
  }
  // tools: dull if ore uncollected >10d OR unmaintained 7d; NEVER break
  // (user 2 Des 13:10) — a dull tool just stops mining until repaired.
  for (const k of Object.keys(TOOLS)) {
    const st = acct.farm.tools[k];
    if (!st || !st.count) continue;
    const lastFed = st.lastFed || st.lastCollect || now;
    if (st.sick) {
      // stays dull — repairTool() is the only cure
    } else if (now - lastFed >= TOOL_FEED_SICK_AFTER && now - (st.treatedAt || 0) >= TREAT_FEED_GRACE) {
      st.sick = true;
      st.sickSince = lastFed + TOOL_FEED_SICK_AFTER;
    } else if (now - (st.lastCollect || now) > TOOL_SICK_AFTER) {
      st.sick = true;
      st.sickSince = (st.lastCollect || now) + TOOL_SICK_AFTER;
    }
  }
  // Pets NEVER get sick (user 4 Des 03:35): no Pet Care timer, no treatment.
  // Skipping Pet Care only means missing the +2 RPO/day reward.
}
function tickState(acct, now) {
  ensureFarmShape(acct);
  // ---- Player vitals: FED DURATION model (user 4 Des 03:27–03:32) ----
  // Meal = fed 3 days, Feast = fed 7 days (fedUntil). While fed: hunger is
  // 500 after a Meal, 1000 after a Feast (user 4 Des: only a Feast fills it);
  // health 100. When fedUntil passes: hunger 0, health drains linearly to 0
  // over 24h, then the player is sick until Hospital heal (100 RPO).
  // One-time migration: old Meal/Feast inventory converts to fed time
  // (1 Meal = 3 days, 1 Feast = 7 days); accounts with no fed clock yet get
  // 3 days fed (no instant sickness from the migration). Pets are never sick
  // (user 4 Des) — any old petSick flag is cleared here.
  if (acct.petSick) { acct.petSick = false; acct.petSickSince = 0; }
  if ((acct.meals || 0) > 0 || (acct.feasts || 0) > 0) {
    const add = (acct.meals || 0) * MEALS.meal.fedMs + (acct.feasts || 0) * MEALS.feast.fedMs;
    acct.fedUntil = Math.min(Math.max(now, acct.fedUntil || 0) + add, now + FED_CAP_MS);
    acct.meals = 0; acct.feasts = 0;
  }
  if (!acct.fedUntil) acct.fedUntil = now + 3 * DAY;
  if (acct.sick) {
    acct.hunger = 0; acct.health = 0; // stays sick until heal
  } else if (now < acct.fedUntil) {
    if (!acct.fedKind) acct.fedKind = 'meal'; // old accounts: free fed = Meal
    acct.hunger = acct.fedKind === 'feast' ? 1000 : 500; acct.health = 100; acct.hungrySince = 0;
  } else {
    acct.hunger = 0;
    if (!acct.hungrySince) acct.hungrySince = acct.fedUntil;
    const elapsed = now - acct.hungrySince;
    acct.health = Math.max(0, Math.round(100 - (100 * elapsed) / (24 * HOUR)));
    if (acct.health <= 0) { acct.sick = true; acct.health = 0; acct.sickSince = acct.hungrySince + 24 * HOUR; }
  }
  acct.lastSeen = now;
  // day rollover (WIB): new day -> streak count, fresh counters + missions.
  // Streak claims pay 0 REP (user 4 Des 18:15 WIB) — the streak is
  // display-only; free game REP comes from fishing only.
  const today = gameDate(now);
  if (acct.day.date !== today) {
    const yday = gameDate(now - DAY);
    acct.streak = (acct.lastLogin === yday) ? acct.streak + 1 : 1;
    acct.lastLogin = today;
    acct.day = freshDay(today);
    acct.missions = { date: today, collect: false, buyMat: false, claimed: {} };
  }
  farmTick(acct, now);
}

/* ---------- Jalur B helpers: mining accrual + referral queue + rent verification ---------- */
// Pure accrual math for one rig: how much (milli-RPO) is pending between
// lastClaim and now, capped at the contract end (and at the 12h session end
// for the free rig). Returns { milli, to } where `to` is the accrual endpoint
// the caller stores as the new lastClaim.
function rigPendingMilli(rig, tier, now) {
  if (!rig || RIG_RATES[tier] === undefined) return { milli: 0, to: now };
  const from = Math.max(rig.lastClaim || rig.start || now, rig.start || now);
  let to = Math.min(now, rig.end || now);
  if (tier === 'free') to = Math.min(to, rig.until || 0);
  if (to <= from) return { milli: 0, to: from };
  const milli = Math.floor(RIG_RATES[tier] * 1000 * (to - from) / DAY);
  return { milli, to };
}
// Credit one rig's pending accrual and advance its clock. Returns milli credited.
function accrueRig(acct, tier, now) {
  const rig = (acct.rigs || {})[tier];
  if (!rig) return 0;
  const { milli, to } = rigPendingMilli(rig, tier, now);
  if (milli > 0) {
    acct.balance += milli;
    rig.totalClaimedMilli = (rig.totalClaimedMilli || 0) + milli;
  }
  rig.lastClaim = to;
  // Free Miner: +FREE_SESSION_REP once per completed 12h session (user 4 Des
  // 18:13 WIB). A session is complete once accrual reached its `until`;
  // repPaidUntil records the session already paid, so a later collect or a
  // new-session start cannot double-pay the same session.
  if (tier === 'free' && rig.until && rig.lastClaim >= rig.until && rig.repPaidUntil !== rig.until) {
    rig.repPaidUntil = rig.until;
    acct.rep += FREE_SESSION_REP;
  }
  return milli;
}
// Referral queue (Jalur B): the referrer's bonus is written as one KV key per
// collect event (refq:<referrer>:<eventId>) — no read-modify-write race, no
// nested DO locks. The referrer's balance is credited when they next call
// /api/event, /api/state or /api/withdraw (under their own lock).
async function readRefQueue(kv, wallet) {
  const prefix = 'refq:' + String(wallet).toLowerCase() + ':';
  let list = null;
  try { list = await kv.list({ prefix }); } catch { return { total: 0, keys: [], entries: [] }; }
  const keys = ((list && list.keys) || []).map((k) => k.name).filter((n) => n.startsWith(prefix));
  let total = 0;
  const entries = [];
  for (const k of keys) {
    const e = await kv.get(k, 'json').catch(() => null);
    if (e && Number.isFinite(e.milli) && e.milli > 0) { const m = Math.floor(e.milli); total += m; entries.push({ key: k, milli: m }); }
  }
  return { total, keys, entries };
}
// Idempotent referral credit (audit 4 Des): refq keys are deleted AFTER a
// successful save, so a failed/lagging delete would credit the same bonus
// twice on the next call. The account records every key it already credited
// (refCredited) and skips those — the record is saved together with the
// balance, so the skip survives a crash. Keys KV no longer lists are pruned
// from the record, so it stays bounded. Callers still clearRefKeys after
// their save (best-effort cleanup); a failed clear is now harmless.
async function creditRefQueue(kv, acct) {
  const refQ = await readRefQueue(kv, acct.wallet);
  if (!Array.isArray(acct.refCredited)) acct.refCredited = [];
  const already = new Set(acct.refCredited);
  let added = 0;
  for (const en of refQ.entries) {
    if (already.has(en.key)) continue;
    added += en.milli;
    acct.refCredited.push(en.key);
  }
  acct.refCredited = acct.refCredited.filter((id) => refQ.keys.includes(id));
  if (added > 0) acct.balance += added;
  return refQ;
}
async function clearRefKeys(kv, keys) {
  for (const k of keys) { try { await kv.delete(k); } catch { /* retry next call */ } }
}
// Rent verification (Jalur B): same pattern as verifyPayReceipt — prove the
// tx is a successful USDT transfer of the EXACT rent amount to the receiver.
function rentConfig(env) {
  const chainId = Number(env.RPO_VAULT_CHAIN_ID || 97);
  const receiver = (env.RPO_RENT_RECEIVER || defaultReceiver(chainId)).trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(receiver)) return null;
  const usdt = (env.RPO_DEPOSIT_USDT || DEPOSIT_USDT_TESTNET).trim();
  return { receiver, usdt, chainId };
}
function rentBscProvider(env) {
  const cfg = rentConfig(env);
  if (!cfg) return null;
  const rpc = (env.RPO_BSC_RPC_URL || 'https://bsc-testnet-dataseed.bnbchain.org').trim();
  return { provider: new ethers.JsonRpcProvider(rpc, cfg.chainId), ...cfg };
}
async function verifyRentReceipt(env, wallet, txHash, tier) {
  const bp = rentBscProvider(env);
  if (!bp) return false;
  const rentUsd = RIG_RENT_USDT[tier];
  if (rentUsd === undefined) return false;
  // Exact rent in wei (18 decimals): $0.25 -> 25 * 10^16. Cents math avoids float drift.
  const wantWei = BigInt(Math.round(rentUsd * 100)) * 10n ** 16n;
  let receipt;
  try { receipt = await bp.provider.getTransactionReceipt(txHash); } catch { return false; }
  if (!receipt || receipt.status !== 1) return false;
  if ((receipt.to || '').toLowerCase() !== bp.usdt.toLowerCase()) return false;
  const sig = ethers.id(RENT_TRANSFER_SIG);
  const wantFrom = ethers.zeroPadValue(wallet.toLowerCase(), 32).toLowerCase();
  const wantTo = ethers.zeroPadValue(bp.receiver.toLowerCase(), 32).toLowerCase();
  return (receipt.logs || []).some((log) =>
    (log.address || '').toLowerCase() === bp.usdt.toLowerCase() &&
    (log.topics || [])[0] === sig &&
    (log.topics[1] || '').toLowerCase() === wantFrom &&
    (log.topics[2] || '').toLowerCase() === wantTo &&
    BigInt(log.data || '0x0') === wantWei
  );
}

/* ---------- holder oracle (user 5 Des 03:49 WIB): server-side H1 gate ---------- */
// The free H1 rig is for holders of ANY ONE of these 9 EVM tokens at the
// Junior minimum (~$1). Token addresses + minimums mirror the client oracle
// in index.html (HOLDER_ORACLE) — the SAME source of truth, verified on-chain:
// 6 fixed-amount tokens 30 Nov 2026; WCT / SFP / ARKM 4 Dec 2026 (USD value
// via CoinGecko, because their fixed amounts were never set). The client
// oracle is only a UX hint — the SERVER re-verifies here and never trusts a
// client-reported holding. Fail-closed: a token whose RPC or price feed fails
// simply cannot qualify; activation needs at least one qualifying token.
const HOLDER_TOKENS = [
  { sym: 'UNI', rpc: 'https://ethereum.publicnode.com', token: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', dec: 18, min: 0.25 },
  { sym: 'ARB', rpc: 'https://arb1.arbitrum.io/rpc', token: '0x912ce59144191c1204e64559fe8253a0e49e6548', dec: 18, min: 10 },
  { sym: 'OP', rpc: 'https://mainnet.optimism.io', token: '0x4200000000000000000000000000000000000042', dec: 18, min: 15 },
  { sym: 'SHIB', rpc: 'https://ethereum.publicnode.com', token: '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE', dec: 18, min: 300000 },
  { sym: 'BabyDoge', rpc: 'https://bsc-dataseed1.bnbchain.org', token: '0xc748673057861a797275cd8a068abb95a902e8de', dec: 9, min: 4500000000 },
  { sym: 'PEPE', rpc: 'https://ethereum.publicnode.com', token: '0x6982508145454ce325ddbe47a25d4ec3d2311933', dec: 18, min: 300000 },
  { sym: 'WCT', rpc: 'https://mainnet.optimism.io', token: '0xeF4461891DfB3AC8572cCf7C794664A8DD927945', dec: 18, usdMin: 1 },
  { sym: 'SFP', rpc: 'https://bsc-dataseed1.bnbchain.org', token: '0xd41fdb03ba84762dd66a0af1a6c8540ff1ba5dfb', dec: 18, usdMin: 1 },
  { sym: 'ARKM', rpc: 'https://ethereum.publicnode.com', token: '0x6E2a43be0B1d33b726f0CA3b8de60b3482b8b050', dec: 18, usdMin: 1 },
];
const HOLDER_PRICE_IDS = { WCT: 'connect-token-wct', SFP: 'safepal', ARKM: 'arkham' };
const HOLDER_RECHECK_MS = 5 * 60 * 1000; // re-check every 5 minutes (oracle design, live 30 Nov)
let holderPricesCache = { at: 0, url: '', prices: {} }; // CoinGecko prices, cached 5 min per URL
function holderRpcUrls(env) {
  // Per-token RPC URLs. Defaults are the public RPCs in HOLDER_TOKENS.
  // Env RPO_HOLDER_RPC_URLS (JSON { sym: url }) overrides them — used by
  // tests to point every token at a mock RPC; production leaves it unset.
  const out = {};
  for (const t of HOLDER_TOKENS) out[t.sym] = t.rpc;
  try {
    const ov = env && env.RPO_HOLDER_RPC_URLS ? JSON.parse(env.RPO_HOLDER_RPC_URLS) : null;
    if (ov && typeof ov === 'object') for (const k of Object.keys(ov)) if (typeof ov[k] === 'string' && ov[k]) out[k] = ov[k];
  } catch { /* bad override JSON: keep defaults */ }
  return out;
}
async function fetchHolderPrices(env) {
  // Env RPO_HOLDER_PRICE_URL overrides the CoinGecko URL (tests point it at
  // a mock server; production leaves it unset).
  const url = (env && env.RPO_HOLDER_PRICE_URL ? String(env.RPO_HOLDER_PRICE_URL) : 'https://api.coingecko.com/api/v3/simple/price?ids=' + Object.keys(HOLDER_PRICE_IDS).map((s) => HOLDER_PRICE_IDS[s]).join(',') + '&vs_currencies=usd');
  if (url === holderPricesCache.url && Date.now() - holderPricesCache.at < HOLDER_RECHECK_MS && Object.keys(holderPricesCache.prices).length) return holderPricesCache.prices;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const j = await res.json();
    const out = {};
    for (const sym of Object.keys(HOLDER_PRICE_IDS)) {
      const p = j && j[HOLDER_PRICE_IDS[sym]] && j[HOLDER_PRICE_IDS[sym]].usd;
      if (typeof p === 'number' && p > 0) out[sym] = p;
    }
    if (!Object.keys(out).length) throw new Error('no prices');
    holderPricesCache = { at: Date.now(), url, prices: out };
    return out;
  } catch { return {}; } // price feed down: USD tokens are skipped, never qualified
}
async function holderEvmBalanceOf(rpc, token, wallet) {
  const data = '0x70a08231' + '000000000000000000000000' + wallet.slice(2).toLowerCase();
  const res = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: token, data }, 'latest'] }),
    signal: AbortSignal.timeout(8000),
  });
  const j = await res.json();
  if (j.error || !j.result || j.result === '0x') throw new Error('rpc');
  return BigInt(j.result);
}
async function checkHolder(wallet, env) {
  // Returns { holder, qualifying: [sym], errors: [sym], allFailed, checkedAt }.
  // holder = true when ANY ONE token meets its H1 minimum. A token whose
  // RPC/price fails is recorded in errors and cannot qualify (fail-closed
  // per token). allFailed = every check failed — the caller treats that as
  // "oracle unreachable", not as "not a holder".
  const w = wallet.toLowerCase();
  const rpcs = holderRpcUrls(env);
  let prices = {};
  try { prices = await fetchHolderPrices(env); } catch { prices = {}; }
  const results = await Promise.all(HOLDER_TOKENS.map(async (t) => {
    try {
      const raw = await holderEvmBalanceOf(rpcs[t.sym] || t.rpc, t.token, w);
      const bal = Number(raw) / 10 ** t.dec;
      if (t.usdMin !== undefined) {
        const p = prices[t.sym];
        if (typeof p !== 'number') return { sym: t.sym, ok: false, error: true }; // price feed down: skip, never qualify
        return { sym: t.sym, ok: bal * p >= t.usdMin, bal, usd: bal * p };
      }
      return { sym: t.sym, ok: bal >= t.min, bal };
    } catch { return { sym: t.sym, ok: false, error: true }; }
  }));
  const qualifying = results.filter((r) => r.ok).map((r) => r.sym);
  const errors = results.filter((r) => r.error).map((r) => r.sym);
  return { holder: qualifying.length > 0, qualifying, errors, allFailed: errors.length === HOLDER_TOKENS.length, checkedAt: Date.now() };
}
async function maybeRecheckHolder(acct, now, env) {
  // Re-check a live free H1 rig every 5 minutes (throttled by
  // acct.holder.checkedAt). If the player sold below the minimum, the rig is
  // turned OFF (rig.end = now, so collectMining accrues nothing more).
  // Returns true when the rig was deactivated. On a TOTAL oracle outage
  // (allFailed) the rig stays — a transient outage must not kill legit rigs;
  // the check retries 5 minutes later (checkedAt is still updated so the
  // retry is throttled, not retried on every call). A re-check failure never
  // breaks the caller's flow (it just returns false).
  try {
    const rig = (acct.rigs || {}).h1;
    if (!rig || rig.end <= now || rig.source !== 'oracle') return false;
    const last = (acct.holder && acct.holder.checkedAt) || 0;
    if (now - last < HOLDER_RECHECK_MS) return false;
    const st = await checkHolder(acct.wallet, env);
    acct.holder = { tier: st.holder ? 'h1' : 'none', checkedAt: st.checkedAt, qualifying: st.qualifying, errors: st.errors };
    if (st.holder || st.allFailed) return false;
    rig.end = now; // sold below the minimum (confirmed: at least one check worked) — rig stops
    if (rig.lastClaim > now) rig.lastClaim = now;
    return true;
  } catch { return false; }
}

/* ---------- public snapshot (what the client renders from) ---------- */
function snapshot(acct) {
  return {
    wallet: acct.wallet,
    balance: R(acct.balance), rep: acct.rep, happiness: acct.happiness,
    repConvertRate: REP_TO_RPO, // 1 REP = 5 RPO (user 5 Des) — server-side rate; the client reads it from here, never hardcodes it
    hunger: Math.round(acct.hunger ?? 500), health: Math.round(acct.health ?? 100), sick: !!acct.sick, fedKind: acct.fedKind || 'meal',
    hungrySince: acct.hungrySince || 0, sickSince: acct.sickSince || 0,
    fedUntil: acct.fedUntil || 0, // fed clock (user 4 Des): fed while now < fedUntil

    land: acct.land, inventory: acct.inventory, meals: acct.meals, feasts: acct.feasts,
    pets: acct.pets, skills: acct.skills, guild: acct.guild, guildRepClaimed: acct.guildRepClaimed,
    petLastCare: acct.petLastCare || 0, petSick: !!acct.petSick, petSickSince: acct.petSickSince || 0,
    visited: acct.visited || {}, parkAt: acct.parkAt || 0,
    day: acct.day, missions: acct.missions, act: acct.act,
    tradeOrder: acct.tradeOrder, deliveryJob: acct.deliveryJob,
    farm: acct.farm, streak: acct.streak, lastLogin: acct.lastLogin,
    migrated: acct.migrated || null,
    bank: acct.bank || { deposited: 0, depositedAt: 0 },
    // Jalur B: server rigs + pending mining (read-only here — the state
    // handler already auto-accrued it into the balance above, so this is
    // ~0 right after a read; it only grows between reads).
    rigs: acct.rigs || {},
    holder: acct.holder || null, // server-verified holder status (user 5 Des): { tier, checkedAt, qualifying, errors } — the client shows this, it never decides it
    nftMintRequests: acct.nftMintRequests || [],
    miningPendingRpo: (() => {
      let total = 0;
      for (const tier in (acct.rigs || {})) total += rigPendingMilli(acct.rigs[tier], tier, Date.now()).milli;
      return R(total);
    })(),
    earnStreak: acct.earnStreak || 0,
    earnLastCheckin: acct.earnLastCheckin || null,
  };
}

/* ---------- event handlers: each validates against SERVER state and computes the amount itself ---------- */
// Every handler receives (acct, params, now) and returns {message, extra?}.
// It throws Error('...') on any rule violation — nothing is applied then.
// Quest link validation (Jalur B) — mirrors the client regexes in index.html.
// Returns the statusKey (one post cannot be reused across quests in a day).
function questStatusKey(questId, xName, link) {
  const name = String(xName || '').trim();
  const url = String(link || '').trim();
  if (questId === 'telegram') {
    need(/^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name), 'Enter a valid Telegram username, e.g. @yourname (5–32 letters, numbers or _).');
    const tm = url.match(/^https?:\/\/t\.me\/([A-Za-z0-9_][A-Za-z0-9_\-\/]*)$/i);
    need(tm, 'Enter the link of your Telegram share (t.me/...).');
    return 'tg:' + tm[1].toLowerCase().replace(/\/+$/, '');
  }
  need(/^@[A-Za-z0-9_]{1,15}$/.test(name), 'Enter a valid X handle, e.g. @yourname (1–15 letters, numbers or _).');
  const qm = url.match(/^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})\/status\/(\d{6,})(?:[/?#].*)?$/i);
  need(qm, 'Enter the link of your own quote post (x.com/yourname/status/...).');
  need(('@' + qm[1]).toLowerCase() === name.toLowerCase(), 'The post link must be from the same X handle you entered (' + name + ').');
  return qm[1].toLowerCase() + '/' + qm[2];
}
const EVENTS = {
  // ---- land / city ----
  collect(acct, p, now) {
    const pend = pendingEarnings(acct, now);
    need(pend.rpo > 0 || pend.rep > 0, 'Nothing to collect yet. Earnings accrue in real time.');
    for (const pl of acct.land) pl.lastCollect = now;
    // Sick (health 0): land yields are HALVED too (audit 4 Des leak fix —
    // fishing / pet care / animals / tools / harvest already halved; land was
    // the only one missed). Floored to whole RPO so the payout is exact.
    // REP is NEVER halved anywhere (decision: REP is the community-airdrop
    // score, not an activity yield).
    const rpo = acct.sick ? Math.floor(pend.rpo / 2) : pend.rpo;
    acct.balance += M(rpo);
    // L7 fix (audit 4 Des): house REP already paid via sellPlot for this
    // window counts against the same 10/day cap — otherwise sell-then-collect
    // mints REP beyond the cap. Window resets here (all lastCollect = now).
    const sold = acct.houseRepSold || 0;
    const headroom = Math.max(0, Math.floor(HOUSE_REP_CAP_PER_DAY * pend.maxDays) - sold);
    const grantRep = Math.min(pend.rep, headroom);
    acct.rep += grantRep;
    acct.houseRepSold = 0;
    acct.missions.collect = true;
    return { message: '💰 Collected ' + fmtRpo(M(rpo)) + ' RPO' + (grantRep ? ' + ' + grantRep + ' REP' : '') + '!' + (acct.sick ? ' (🤒 sick — yields halved)' : '') };
  },
  buyLand(acct, p, now, ctx) {
    const L = LAND[p.tier];
    need(L, 'Unknown land tier.');
    // Team stock: land is finite (100/tier). Sell-back returns it to stock.
    if (ctx && ctx.stock) {
      need((ctx.stock.land[p.tier] || 0) > 0, '🏝️ ' + L.name + ' is sold out — the team stock (100) is empty. Sell some land back and it returns to stock.');
      ctx.stock.land[p.tier]--;
    }
    // Level does NOT gate land (user 1 Des) — the only requirement is enough RPO.
    pay(acct, M(L.price), 'Land costs ' + fmtRpo(M(L.price)) + ' RPO.');
    acct.land.push({ id: 'land-' + uid(), tier: p.tier, building: 'shop', lastCollect: now });
    // NFT auto-mint (user 4 Des): the NFT is proof of ownership, included
    // with the land at no extra cost — never sold separately.
    const mint = queueNftMintAuto(acct, 'land', p.tier, p.l1Address, 'purchase', now);
    const mintNote = mint
      ? (mint.status === 'queued' ? ' Its NFT is minted automatically as proof of ownership.' : ' Connect Keplr so its NFT can be minted automatically as proof of ownership.')
      : '';
    return { message: '🌱 Bought land + shop package for ' + fmtRpo(M(L.price)) + ' RPO! It earns ' + L.yield + ' RPO/day.' + mintNote, ...(mint ? { extra: { nftMintRequest: mint } } : {}) };
  },
  buildHouse(acct, p, now) {
    const pl = acct.land.find((x) => x.id === p.plotId);
    need(pl, 'Plot not found.');
    need(pl.building !== 'house', 'This plot already has a house.');
    // A house is built next to the shop (or on an empty old-save plot) and
    // its yield adds to the land yield — see plotRate().
    const miss = {};
    for (const k in HOUSE.mats) { const n = HOUSE.mats[k] - (acct.inventory[k] || 0); if (n > 0) miss[k] = n; }
    const missCost = matsValue(miss);
    if (Object.keys(miss).length) {
      pay(acct, M(missCost), 'Missing materials cost ' + fmtRpo(M(missCost)) + ' RPO.');
      for (const k in miss) acct.inventory[k] = (acct.inventory[k] || 0) + miss[k];
    }
    useMats(acct, HOUSE.mats);
    // Re-audit 1 Des (MEDIUM): building reset lastCollect without crediting
    // the pending earnings — up to 7 days wiped (kecil ~3.300, distrik
    // ~2,2jt). Credit at the OLD rate first (same pattern as sellPlot).
    // B1 fix (audit 4 Des): pending land yield is an activity yield — halve
    // it while sick, same as collect. REP is never halved anywhere.
    const days = Math.min(7, (now - (pl.lastCollect || now)) / DAY);
    const pendRpo = days > 0 ? sickYield(acct, Math.floor(plotRate(pl) * days * yieldMult(acct))) : 0;
    const pendRep = days > 0 ? Math.floor(plotRepRate(pl) * days) : 0;
    if (pendRpo) acct.balance += M(pendRpo);
    if (pendRep) acct.rep += pendRep;
    pl.building = 'house'; pl.lastCollect = now;
    return { message: '🏠 House built! Adds +' + HOUSE.baseYield + ' RPO/day + ' + HOUSE.baseRep + ' REP/day on top of the shop (' + fmtRpo(M(LAND[pl.tier].yield + HOUSE.baseYield)) + ' RPO/day total).' + (pendRpo ? ' Collected ' + fmtRpo(M(pendRpo)) + ' RPO pending first.' : '') + sickNote(acct) };
  },
  sellPlot(acct, p, now, ctx) {
    const pl = acct.land.find((x) => x.id === p.plotId);
    need(pl, 'Plot not found.');
    const base = LAND[pl.tier].price + (pl.building === 'house' ? HOUSE.buildCost : 0);
    const price = Math.round(base * 0.95 * 100) / 100;
    // H1 fix (audit 4 Des): pending land yield is an activity yield — halve
    // it while sick, same as collect. The 95% sell-back price is a capital
    // return, NOT a yield, so it is never halved. REP is never halved.
    const days = Math.min(7, (now - (pl.lastCollect || now)) / DAY);
    const pendRpo = days > 0 ? sickYield(acct, Math.floor(plotRate(pl) * days * yieldMult(acct))) : 0;
    const pendRep = days > 0 ? Math.floor(plotRepRate(pl) * days) : 0;
    // L7 fix (audit 4 Des): house REP from selling shares the same 10/day cap
    // as collect — before this, selling plots one by one credited pendRep per
    // plot with no cap (20 houses x 7 days = +140 REP vs +70 via collect).
    // Headroom = cap for this accrual window minus REP already paid via
    // sellPlot in this window (acct.houseRepSold, reset by collect / when no
    // land is left).
    let maxDays = 0;
    for (const q of acct.land) {
      const d = Math.min(7, (now - (q.lastCollect || now)) / DAY);
      if (d > maxDays) maxDays = d;
    }
    const sold = acct.houseRepSold || 0;
    const headroom = Math.max(0, Math.floor(HOUSE_REP_CAP_PER_DAY * maxDays) - sold);
    const grantRep = Math.min(pendRep, headroom);
    acct.land = acct.land.filter((x) => x.id !== p.plotId);
    acct.balance += M(price + pendRpo);
    acct.rep += grantRep;
    acct.houseRepSold = sold + grantRep;
    if (acct.land.length === 0) acct.houseRepSold = 0; // no plots left, fresh start
    // Sold land returns to the team stock so it can be bought again.
    if (ctx && ctx.stock) ctx.stock.land[pl.tier] = (ctx.stock.land[pl.tier] || 0) + 1;
    return { message: '🏙️ Sold plot back to us for +' + fmtRpo(M(price)) + ' RPO (95%)' + (pendRpo ? ' + ' + fmtRpo(M(pendRpo)) + ' RPO pending earnings' : '') + '.' + sickNote(acct) };
  },
  // ---- market materials ----
  buyMat(acct, p, now) {
    need(MATS[p.k] !== undefined, 'Unknown material.');
    const qty = Math.max(1, Math.floor(Number(p.qty) || 1));
    need(qty <= 200, 'Max 200 items per purchase.');
    const cost = MATS[p.k] * qty;
    const stored = Object.values(acct.inventory).reduce((a, b) => a + b, 0);
    need(stored + qty <= 200, 'Warehouse is full (200 items).');
    pay(acct, M(cost), 'Not enough RPO.');
    acct.inventory[p.k] = (acct.inventory[p.k] || 0) + qty;
    acct.missions.buyMat = true;
    return { message: '🛒 Bought ' + qty + '× material for ' + fmtRpo(M(cost)) + ' RPO.' };
  },

  // ---- farm plots / buildings ----
  buyFarmPlot(acct, p, now) {
    const kind = p.kind === 'livestock' ? 'livestock' : p.kind === 'mine' ? 'mine' : 'crop';
    pay(acct, M(FARM_PLOT_PRICE), 'A ' + kind + ' plot costs ' + fmtRpo(M(FARM_PLOT_PRICE)) + ' RPO.');
    if (kind === 'livestock') acct.farm.livestockPlots = livestockPlots(acct) + 1;
    else if (kind === 'mine') acct.farm.minePlots = minePlots(acct) + 1;
    else acct.farm.cropPlots = cropPlots(acct) + 1;
    acct.farm.owned = true;
    ensureFarmShape(acct);
    // NFT auto-mint (user 4 Des): the NFT is proof of ownership, included
    // with the plot at no extra cost — never sold separately.
    const mint = queueNftMintAuto(acct, 'plot', kind, p.l1Address, 'purchase', now);
    const mintNote = mint
      ? (mint.status === 'queued' ? ' Its NFT is minted automatically as proof of ownership.' : ' Connect Keplr so its NFT can be minted automatically as proof of ownership.')
      : '';
    const base = kind === 'livestock'
      ? '🐄 Livestock plot #' + acct.farm.livestockPlots + ' bought! Livestock capacity is now ' + fmtRpo(M(livestockCap(acct))) + ' RPO.'
      : kind === 'mine'
        ? '🔩 Metal plot #' + acct.farm.minePlots + ' bought! Tool capacity is now ' + fmtRpo(M(mineCap(acct))) + ' RPO.'
        : '🌱 Crop plot #' + acct.farm.cropPlots + ' bought! You can build up to ' + (cropPlots(acct) * FARM_BEDS_PER_PLOT) + ' garden beds.';
    return { message: base + mintNote, ...(mint ? { extra: { nftMintRequest: mint } } : {}) };
  },
  sellFarmPlot(acct, p, now) {
    const kind = p.kind === 'livestock' ? 'livestock' : p.kind === 'mine' ? 'mine' : 'crop';
    const n = kind === 'livestock' ? livestockPlots(acct) : kind === 'mine' ? minePlots(acct) : cropPlots(acct);
    need(n > 0, 'You own no ' + kind + ' plot to sell.');
    const idx = n - 1;
    need(!robotOnPlot(acct, idx, now, kind), (kind === 'livestock' ? 'Livestock' : kind === 'mine' ? 'Metal' : 'Crop') + ' Plot ' + (idx + 1) + ' has an active robot. Wait for the rental to end first.');
    if (kind === 'crop') {
      for (let b = idx * FARM_BEDS_PER_PLOT; b < (idx + 1) * FARM_BEDS_PER_PLOT; b++) {
        need(!acct.farm.built.beds[b], 'Crop Plot ' + (idx + 1) + ' still has built beds. Sell the beds first.');
        need(!acct.farm.crops.some((g) => g.bed === b), 'Crop Plot ' + (idx + 1) + ' still has growing crops.');
      }
      const newCap = (n - 1) * CROP_VALUE_CAP_PER_PLOT;
      need(growingCropValue(acct) <= newCap, 'Your growing crops are worth more than the capacity you would have left.');
      acct.farm.cropPlots = n - 1;
    } else if (kind === 'mine') {
      const newCap = (n - 1) * TOOL_VALUE_CAP_PER_PLOT;
      need(mineValue(acct) <= newCap, 'Your tools are worth more than the capacity you would have left. Sell some tools back first.');
      acct.farm.minePlots = n - 1;
    } else {
      const newCap = (n - 1) * LIVESTOCK_VALUE_CAP_PER_PLOT;
      need(livestockValue(acct) <= newCap, 'Your livestock is worth more than the capacity you would have left. Sell some animals first.');
      acct.farm.livestockPlots = n - 1;
    }
    acct.farm.owned = farmPlots(acct) > 0;
    acct.farm.robots = (acct.farm.robots || []).filter((r) => !(r.plot === idx && (r.kind || 'crop') === kind));
    acct.balance += M(FARM_PLOT_SELLBACK);
    ensureFarmShape(acct);
    return { message: '🌾 ' + (kind === 'livestock' ? 'Livestock' : kind === 'mine' ? 'Metal' : 'Crop') + ' Plot sold back to the house for ' + fmtRpo(M(FARM_PLOT_SELLBACK)) + ' RPO (95%).' };
  },
  buildFarm(acct, p, now) {
    const b = FARM_BUILD[p.kind];
    need(b, 'Unknown building.');
    if (p.kind === 'bed') {
      const idx = Number(p.idx);
      need(Number.isInteger(idx) && idx >= 0 && idx < cropPlots(acct) * FARM_BEDS_PER_PLOT, 'That bed does not exist yet — buy another crop plot first.');
      need(!acct.farm.built.beds[idx], 'Bed already built.');
    } else {
      need(!acct.farm.built[p.kind], 'Already built.');
    }
    need(hasMats(acct, b.mats), 'Missing materials. Buy them in the Market first.');
    useMats(acct, b.mats);
    if (p.kind === 'cottage') acct.farm.built.cottage = true;
    else if (p.kind === 'barn') acct.farm.built.barn = true;
    else acct.farm.built.beds[Number(p.idx)] = true;
    return { message: '🔨 Built!' };
  },
  sellFarmBuild(acct, p, now) {
    if (p.kind === 'cottage') {
      // L2 (audit, 4 Des): the cottage is sellable like the barn/bed —
      // 95% of its material value (10 wood x 50 = 500 RPO -> 475 RPO).
      // No precondition: Jack is free and permanent and his work
      // (workerTick) never checks for a cottage, so selling it does not
      // stop him — he just has no farmhouse. The game.html migration that
      // used to re-grant a cottage whenever Jack exists was removed the
      // same day, or a sold cottage would resurrect on the next load and
      // the 475 RPO could be farmed forever.
      need(acct.farm.built.cottage, 'No cottage built.');
      const price = Math.round(matsValue(FARM_BUILD.cottage.mats) * 0.95 * 100) / 100;
      acct.farm.built.cottage = false;
      acct.balance += M(price);
      return { message: '🏠 Sold the cottage back for +' + fmtRpo(M(price)) + ' RPO (95%). Jack keeps working — he tends the farm whether or not the cottage stands.' };
    }
    if (p.kind === 'barn') {
      need(acct.farm.built.barn, 'No barn built.');
      const n = Object.keys(ANIMALS).reduce((s, k) => s + ((acct.farm.animals[k] || {}).count || 0), 0);
      need(n === 0, 'Your barn still has animals — sell them back first.');
      const price = Math.round(matsValue(FARM_BUILD.barn.mats) * 0.95 * 100) / 100;
      acct.farm.built.barn = false;
      acct.balance += M(price);
      return { message: '🏚️ Sold the barn back for +' + fmtRpo(M(price)) + ' RPO (95%).' };
    }
    need(p.kind === 'bed', 'Unknown building.');
    const idx = Number(p.idx);
    need(acct.farm.built.beds[idx], 'Bed not built.');
    need(!acct.farm.crops.find((x) => x.bed === idx), 'This bed still has a growing crop.');
    const price = Math.round(matsValue(FARM_BUILD.bed.mats) * 0.95 * 100) / 100;
    acct.farm.built.beds[idx] = false;
    acct.balance += M(price);
    return { message: '🛏️ Sold garden bed ' + (idx + 1) + ' back for +' + fmtRpo(M(price)) + ' RPO (95%).' };
  },
  rentRobot(acct, p, now) {
    const plot = Number(p.plot);
    const kind = p.kind === 'livestock' ? 'livestock' : p.kind === 'mine' ? 'mine' : 'crop';
    const n = kind === 'livestock' ? livestockPlots(acct) : kind === 'mine' ? minePlots(acct) : cropPlots(acct);
    need(Number.isInteger(plot) && plot >= 0 && plot < n, 'That plot does not exist yet.');
    pay(acct, M(ROBOT_RENT), 'Renting a robot costs ' + fmtRpo(M(ROBOT_RENT)) + ' RPO for 10 days.');
    const ex = (acct.farm.robots || []).find((r) => r.plot === plot && (r.kind || 'crop') === kind);
    const label = kind === 'livestock' ? 'Livestock' : kind === 'mine' ? 'Metal' : 'Crop';
    if (ex) {
      ex.until = Math.max(ex.until, now) + ROBOT_DAYS * DAY;
      const left = Math.max(0, Math.ceil((ex.until - now) / DAY));
      return { message: '🔄 Robot on ' + label + ' Plot ' + (plot + 1) + ' renewed for 10 more days (' + left + ' days left in total).' };
    }
    acct.farm.robots.push({ plot, kind, until: now + ROBOT_DAYS * DAY });
    return { message: '🤖 Robot rented for ' + label + ' Plot ' + (plot + 1) + '! It works for 10 days: feeds your animals, maintains your tools, harvests crops on time.' };
  },

  // ---- crops ----
  plantCrop(acct, p, now, ctx) {
    const bed = Number(p.bed), qty = Math.max(1, Math.floor(Number(p.qty) || 1));
    const c = CROPS[p.crop];
    need(c, 'Unknown crop.');
    need(acct.farm.built.beds[bed], 'Build this garden bed first (5 wood).');
    need(!acct.farm.crops.find((x) => x.bed === bed), 'That bed is already growing.');
    // Team seed stock: seeds are finite (10,000 split by price). Planting
    // takes seeds from stock — a sold-out seed cannot be planted.
    if (ctx && ctx.stock) {
      need((ctx.stock.seeds[p.crop] || 0) >= qty, '🌱 ' + p.crop + ' seeds are sold out — the team stock is empty.');
      ctx.stock.seeds[p.crop] -= qty;
    }
    const cost = cropCost(p.crop) * qty; // capacity value: seed + fertilizer 200 + water 100 (imputed)
    const cash = c.seed * qty; // cash charged: seed only — fertilizer + water come from inventory (fix 1 Des: was double-charged)
    // Robot unique ability (user 5 Des 03:44 WIB): a plot with an active
    // robot waters + fertilizes its crops AUTOMATICALLY at planting — the
    // player still pays the materials (200 fertilizer + 100 water per
    // plant, from the Game Bank balance) but needs NO Fertilizer/Water in
    // inventory. Jack does NOT do this: on a plot without a robot the
    // inventory rule stands. Total cost is identical either way (seed +
    // 300/plant), so the economy does not change — only the source of the
    // materials does. 1 robot per plot, enforced by rentRobot.
    const robot = robotOnPlot(acct, Math.floor(bed / FARM_BEDS_PER_PLOT), now, 'crop');
    const matCost = 300 * qty; // fertilizer 200 + water 100 per plant
    need(growingCropValue(acct) + cost <= cropCap(acct), '🌱 Crop capacity full (' + fmtRpo(M(cropCap(acct))) + ' RPO). Harvest something first or buy another farm plot.');
    if (robot) {
      pay(acct, M(cash + matCost), 'Not enough RPO. ' + qty + '× seeds cost ' + fmtRpo(M(cash)) + ' RPO + ' + fmtRpo(M(matCost)) + ' RPO fertilizer + water (the robot applies them).');
      acct.farm.crops.push({ crop: p.crop, qty, plantedAt: now, readyAt: now + c.hours * HOUR, bed, withered: false, robotWatered: true });
      return { message: '🌱 Planted ' + qty + '× ' + p.crop + ' in Bed ' + (bed + 1) + ' (seed ' + fmtRpo(M(cash)) + ' RPO + 🤖 robot watered + fertilized, ' + fmtRpo(M(matCost)) + ' RPO from balance — no inventory needed)! Ready in 7 days.' };
    }
    need((acct.inventory.fertilizer || 0) >= qty, '🌱 Buy Fertilizer in the Market first (200 RPO). Every plant needs 1 fertilizer.');
    need((acct.inventory.water || 0) >= qty, '💧 Buy Water in the Market first (100 RPO). Every plant needs 1 water.');
    pay(acct, M(cash), 'Not enough RPO. ' + qty + '× seeds cost ' + fmtRpo(M(cash)) + ' RPO (+ 1 fertilizer + 1 water each from inventory).');
    acct.inventory.fertilizer -= qty; acct.inventory.water -= qty;
    acct.farm.crops.push({ crop: p.crop, qty, plantedAt: now, readyAt: now + c.hours * HOUR, bed, withered: false });
    return { message: '🌱 Planted ' + qty + '× ' + p.crop + ' in Bed ' + (bed + 1) + ' (seed ' + fmtRpo(M(cash)) + ' RPO + 1 fertilizer + 1 water each)! Ready in 7 days.' };
  },
  harvestCrop(acct, p, now) {
    const bed = Number(p.bed);
    const g = acct.farm.crops.find((x) => x.bed === bed);
    need(g, 'Nothing growing in this bed.');
    need(!g.withered, 'That crop withered. Clear the bed to replant.');
    const c = CROPS[g.crop];
    need(now - g.plantedAt >= c.hours * HOUR, 'Not ready yet.');
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    const qty = g.qty || 1;
    const credit = sickYield(acct, M(c.sell * qty));
    acct.balance += credit;
    const gotRep = grantHarvestRep(acct);
    return { message: '🌾 Harvested ' + qty + '× ' + g.crop + ' and sold it for +' + fmtRpo(credit) + ' RPO' + (gotRep ? ' +1 REP.' : ' (harvest cap +2 REP/day reached).') + sickNote(acct) };
  },
  sellCrop(acct, p, now) {
    const bed = Number(p.bed);
    const g = acct.farm.crops.find((x) => x.bed === bed);
    need(g && !g.withered, 'No sellable crop in this bed.');
    const qty = g.qty || 1;
    const price = Math.round(cropSellback(g.crop) * qty * 100) / 100;
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    acct.balance += M(price);
    return { message: '🌱 Sold ' + qty + '× ' + g.crop + ' back for +' + fmtRpo(M(price)) + ' RPO (95% of cost).' };
  },
  clearBed(acct, p, now) {
    const bed = Number(p.bed);
    const g = acct.farm.crops.find((x) => x.bed === bed);
    need(g && g.withered, 'No withered crop in this bed.');
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    return { message: '🧹 Cleared the withered crop — ready to plant again.' };
  },

  // ---- livestock ----
  buyAnimal(acct, p, now, ctx) {
    const a = ANIMALS[p.k];
    need(a, 'Unknown animal.');
    need(acct.farm.built.barn, 'Build the barn first (5 wood + 2 stone).');
    const st = acct.farm.animals[p.k];
    need(!st.sick, 'Your animals are sick — treat them first (50 RPO).');
    need(livestockValue(acct) + a.price <= livestockCap(acct), '🐄 Barn full! Livestock is capped at ' + fmtRpo(M(livestockCap(acct))) + ' RPO total value.');
    // Team animal stock: 1,039 heads split by price. Sold-out animals cannot be bought.
    if (ctx && ctx.stock) {
      need((ctx.stock.animals[p.k] || 0) > 0, '🐄 ' + p.k + ' is sold out — the team stock is empty. Sell one back and it returns to stock.');
      ctx.stock.animals[p.k]--;
    }
    pay(acct, M(a.price), 'Not enough RPO.');
    if (!Array.isArray(st.born)) st.born = Array(st.count || 0).fill(st.lastCollect || now);
    if (st.count === 0) { st.lastCollect = now; st.lastFed = now; }
    st.born.push(now);
    st.count++;
    return { message: 'Bought an animal! It produces every day — we buy it for ' + a.perDay + ' RPO/day.' };
  },
  collectAnimal(acct, p, now) {
    const a = ANIMALS[p.k];
    need(a, 'Unknown animal.');
    const st = acct.farm.animals[p.k];
    need(st && st.count > 0, 'You own no such animal.');
    const since = now - (st.lastCollect || now);
    if (st.lastCollect && since < 7 * DAY) {
      const left = Math.ceil((7 * DAY - since) / DAY);
      throw new Error('Produce is only ready to sell every 7 days — come back in ' + left + ' day' + (left > 1 ? 's' : '') + '.');
    }
    const refTime = st.sick ? (st.sickSince || now) : now;
    const amt = animalPending(acct, p.k, refTime);
    need(amt > 0, 'Nothing to collect yet — produce accrues daily.');
    st.lastCollect = now;
    const credit = sickYield(acct, M(amt));
    acct.balance += credit;
    return { message: 'Sold produce for +' + fmtRpo(credit) + ' RPO.' + (st.sick ? ' Your animals are still sick — treat them for 50 RPO to make them produce again.' : '') + sickNote(acct) };
  },
  feedAnimal(acct, p, now) {
    const a = ANIMALS[p.k];
    need(a, 'Unknown animal.');
    const st = acct.farm.animals[p.k];
    need(st && st.count > 0, 'You own no such animal.');
    const cost = M(feedEach(p.k)) * st.count;
    pay(acct, cost, 'Feeding ' + st.count + ' animal(s) costs ' + fmtRpo(cost) + ' RPO.');
    st.lastFed = now;
    if (!Array.isArray(st.fedLog)) st.fedLog = [];
    st.fedLog = st.fedLog.filter((f) => now - f < 10 * DAY);
    st.fedLog.push(now);
    return { message: '🍽️ Fed ' + st.count + ' animal(s) — ' + fmtRpo(cost) + ' RPO. They produce for the next 24h.' };
  },
  treatAnimal(acct, p, now) {
    const st = acct.farm.animals[p.k];
    need(st && st.sick && st.count > 0, 'No sick animal to treat.');
    pay(acct, M(ANIMAL_TREAT), 'Need ' + ANIMAL_TREAT + ' RPO to treat.');
    const pend = animalPending(acct, p.k, st.sickSince || now);
    if (pend > 0) acct.balance += M(pend);
    st.sick = false; st.sickSince = 0; st.lastCollect = now; st.treatedAt = now;
    return { message: '💊 Treated your animals — healthy and producing again!' + (pend > 0 ? ' Also sold the produce from before they got sick: +' + fmtRpo(M(pend)) + ' RPO.' : '') + ' ⚠️ They are still hungry — feed them now or they will fall sick again within an hour.' };
  },
  sellAnimal(acct, p, now, ctx) {
    const a = ANIMALS[p.k];
    need(a, 'Unknown animal.');
    const st = acct.farm.animals[p.k];
    need(st && st.count > 0, 'You own no such animal.');
    const wasSick = !!st.sick;
    if (!Array.isArray(st.born)) st.born = Array(st.count).fill(st.lastCollect || now);
    st.born.pop();
    st.count--;
    if (st.count === 0) { st.lastCollect = 0; st.lastFed = 0; st.treatedAt = 0; st.born = []; st.sick = false; st.sickSince = 0; }
    const price = sellbackPrice(p.k, wasSick);
    acct.balance += M(price);
    // Sold animals return to the team stock so they can be bought again.
    if (ctx && ctx.stock) ctx.stock.animals[p.k] = (ctx.stock.animals[p.k] || 0) + 1;
    return { message: 'Sold an animal back to us for +' + fmtRpo(M(price)) + ' RPO (95%' + (wasSick ? ' — 50 RPO treatment cost deducted' : '') + ').' };
  },

  // ---- mining tools (user 2 Des): mirror livestock exactly. No team stock
  // for tools (house always has tools); no barn needed — plot + tool is enough.
  buyTool(acct, p, now) {
    const t = TOOLS[p.k];
    need(t, 'Unknown tool.');
    need(minePlots(acct) > 0, 'Buy a metal plot first (1,000 RPO) — tools need a plot to work on.');
    const st = acct.farm.tools[p.k];
    need(!st.sick, 'Your tools are dull — repair them first (50 RPO).');
    need(mineValue(acct) + t.price <= mineCap(acct), '⛏️ Tool shed full! Tools are capped at ' + fmtRpo(M(mineCap(acct))) + ' RPO total value.');
    pay(acct, M(t.price), 'Not enough RPO.');
    if (!Array.isArray(st.born)) st.born = Array(st.count || 0).fill(st.lastCollect || now);
    if (st.count === 0) { st.lastCollect = now; st.lastFed = now; }
    st.born.push(now);
    st.count++;
    return { message: 'Bought a tool! It mines ore every day — we buy it for ' + t.perDay + ' RPO/day.' };
  },
  collectTool(acct, p, now) {
    const t = TOOLS[p.k];
    need(t, 'Unknown tool.');
    const st = acct.farm.tools[p.k];
    need(st && st.count > 0, 'You own no such tool.');
    const since = now - (st.lastCollect || now);
    if (st.lastCollect && since < 7 * DAY) {
      const left = Math.ceil((7 * DAY - since) / DAY);
      throw new Error('Ore is only ready to sell every 7 days — come back in ' + left + ' day' + (left > 1 ? 's' : '') + '.');
    }
    const refTime = st.sick ? (st.sickSince || now) : now;
    const amt = toolPending(acct, p.k, refTime);
    need(amt > 0, 'Nothing to collect yet — ore accrues daily.');
    st.lastCollect = now;
    const credit = sickYield(acct, M(amt));
    acct.balance += credit;
    return { message: 'Sold ore for +' + fmtRpo(credit) + ' RPO.' + (st.sick ? ' Your tools are still dull — repair them for 50 RPO to make them produce again.' : '') + sickNote(acct) };
  },
  maintainTool(acct, p, now) {
    const t = TOOLS[p.k];
    need(t, 'Unknown tool.');
    const st = acct.farm.tools[p.k];
    need(st && st.count > 0, 'You own no such tool.');
    const cost = M(maintainEach(p.k)) * st.count;
    pay(acct, cost, 'Maintaining ' + st.count + ' tool(s) costs ' + fmtRpo(cost) + ' RPO.');
    st.lastFed = now;
    if (!Array.isArray(st.fedLog)) st.fedLog = [];
    st.fedLog = st.fedLog.filter((f) => now - f < 10 * DAY);
    st.fedLog.push(now);
    return { message: '🔧 Maintained ' + st.count + ' tool(s) — ' + fmtRpo(cost) + ' RPO. They produce for the next 24h.' };
  },
  repairTool(acct, p, now) {
    const st = acct.farm.tools[p.k];
    need(st && st.sick && st.count > 0, 'No dull tool to repair.');
    pay(acct, M(TOOL_TREAT), 'Need ' + TOOL_TREAT + ' RPO to repair.');
    const pend = toolPending(acct, p.k, st.sickSince || now);
    if (pend > 0) acct.balance += M(pend);
    st.sick = false; st.sickSince = 0; st.lastCollect = now; st.treatedAt = now;
    return { message: '🔧 Repaired your tools — sharp and producing again!' + (pend > 0 ? ' Also sold the ore from before they went dull: +' + fmtRpo(M(pend)) + ' RPO.' : '') + ' ⚠️ They still need maintenance — maintain them now or they will go dull again within an hour.' };
  },
  sellTool(acct, p, now) {
    const t = TOOLS[p.k];
    need(t, 'Unknown tool.');
    const st = acct.farm.tools[p.k];
    need(st && st.count > 0, 'You own no such tool.');
    const wasDull = !!st.sick;
    if (!Array.isArray(st.born)) st.born = Array(st.count).fill(st.lastCollect || now);
    st.born.pop();
    st.count--;
    if (st.count === 0) { st.lastCollect = 0; st.lastFed = 0; st.treatedAt = 0; st.born = []; st.sick = false; st.sickSince = 0; }
    const price = toolSellbackPrice(p.k, wasDull);
    acct.balance += M(price);
    return { message: 'Sold a tool back to us for +' + fmtRpo(M(price)) + ' RPO (95%' + (wasDull ? ' — 50 RPO repair cost deducted' : '') + ').' };
  },

  // ---- workers ----
  collectWorkerPay(acct, p, now) {
    const amt = pendingWorkerRPO(acct, now);
    need(amt > 0, 'No worker pay pending yet.');
    acct.farm.workerLast = now;
    acct.balance += M(amt);
    return { message: '💰 Collected ' + fmtRpo(M(amt)) + ' RPO of worker pay!' };
  },

  // ---- Bank deposit (user 1 Des 23:01 WIB). One deposit slot per player.
  // Deposit moves RPO from balance into bank.deposited (server timestamp).
  // A top-up first rolls the accrued interest into the principal, then adds
  // the new amount and resets the clock — so interest is never lost and
  // never double-counted. Withdraw (unlock) pays (principal + interest)
  // x 95% back to balance and clears the slot. The client never sends an
  // interest amount — it is always computed here from depositedAt.
  bankDeposit(acct, p, now) {
    if (!acct.bank) acct.bank = { deposited: 0, depositedAt: 0 };
    const amt = Math.floor(Number(p.amount));
    need(Number.isInteger(amt) && amt >= BANK_MIN_DEPOSIT, 'Minimum deposit is ' + BANK_MIN_DEPOSIT.toLocaleString('en-US') + ' RPO.');
    need(acct.balance >= M(amt), 'Not enough RPO in the Game Bank. Balance: ' + fmtRpo(acct.balance) + ' RPO.');
    // Roll accrued interest into the principal before topping up.
    // bankInterest() already returns MILLI-RPO (it takes depositedMilli) —
    // do NOT wrap it in M() again (that would pay 1,000x interest).
    const accrued = bankInterest(acct.bank.deposited, acct.bank.depositedAt, now);
    // Max total per player (user 1 Des 23:41): deposited + accrued interest +
    // this top-up may not exceed 100,000 RPO — caps house interest at 670/day/player.
    need((acct.bank.deposited || 0) + accrued + M(amt) <= M(BANK_MAX_DEPOSIT), 'Maximum bank deposit is ' + BANK_MAX_DEPOSIT.toLocaleString('en-US') + ' RPO per player (current total: ' + fmtRpo((acct.bank.deposited || 0) + accrued) + ' RPO).');
    acct.balance -= M(amt);
    acct.bank.deposited = (acct.bank.deposited || 0) + accrued + M(amt);
    acct.bank.depositedAt = now;
    return { message: '🏦 Deposited ' + fmtRpo(M(amt)) + ' RPO. It earns 0.67%/day (' + fmtRpo(M(Math.floor(R(acct.bank.deposited) * BANK_DAILY_RATE))) + ' RPO/day at the current balance). Unlock anytime — withdrawal pays 95% of principal + interest.' };
  },
  bankWithdraw(acct, p, now) {
    if (!acct.bank) acct.bank = { deposited: 0, depositedAt: 0 };
    need(acct.bank.deposited > 0, 'No active bank deposit to unlock.');
    const principal = acct.bank.deposited;
    // bankInterest() already returns MILLI-RPO — do NOT wrap in M().
    const interest = bankInterest(principal, acct.bank.depositedAt, now);
    const total = principal + interest;
    const paid = Math.floor(total * (1 - BANK_WITHDRAW_CUT));
    acct.bank.deposited = 0; acct.bank.depositedAt = 0;
    acct.balance += paid;
    return { message: '🏦 Unlocked! Principal ' + fmtRpo(principal) + ' + interest ' + fmtRpo(interest) + ' = ' + fmtRpo(total) + ' RPO, minus 5% cut → +' + fmtRpo(paid) + ' RPO back to your balance.' };
  },
  // ---- REP convert (user 5 Des 03:38 WIB): 1 REP = 5 RPO. Atomic — REP
  // is deducted and RPO credited in the same mutation, under the wallet DO
  // lock + eventId idempotency (a retried eventId cannot double-convert).
  // The rate is REP_TO_RPO (server-side); the client reads it from the
  // snapshot (repConvertRate) and never hardcodes it. REP is the community
  // score, so conversion is never halved by sickness.
  repConvert(acct, p, now) {
    const rep = Math.floor(Number(p.rep));
    need(Number.isInteger(rep) && rep >= MIN_REP_CONVERT, 'Convert at least ' + MIN_REP_CONVERT + ' REP.');
    need(rep <= acct.rep, 'Not enough REP. You have ' + acct.rep + ' REP.');
    const rpo = rep * REP_TO_RPO;
    acct.rep -= rep;
    acct.balance += M(rpo);
    return { message: '🔄 Converted ' + rep + ' REP → +' + fmtRpo(M(rpo)) + ' RPO (1 REP = ' + REP_TO_RPO + ' RPO).' };
  },

};

/* ---------- event handlers part 2: activities, missions, social, food ---------- */
Object.assign(EVENTS, {
  // ---- fishing: server rolls the weight gacha itself; the client never sends a result ----
  buyFishPass(acct, p, now) {
    need((acct.day.fishPasses || 0) < 1, '🎣 Max 1 fishing pass a day. Come back tomorrow!');
    pay(acct, M(FISH_PASS.price), 'Not enough RPO. A fishing pass costs 2 RPO.');
    acct.day.fishCasts = (acct.day.fishCasts || 0) + FISH_PASS.casts;
    acct.day.fishPasses = (acct.day.fishPasses || 0) + 1;
    return { message: '🎣 Rented bait + rod (2 RPO) — +1 fishing cast!' };
  },
  activity(acct, p, now) {
    const k = p.k;
    const last = acct.act[k] || 0;
    const cd = ACT_CD[k];
    need(cd !== undefined, 'Unknown activity.');
    need(now - last >= cd, '⏳ Wait a little before doing this again.');
    if (k === 'fishing') return activityFishing(acct, now);
    if (k === 'petcare') {
      need((acct.day.petcare || 0) < 1, '🐾 Pets already cared for today. Come back tomorrow!');
      need(acct.pets.length > 0, '🐾 Buy a pet at the Pet Shop first.');
      // Pets NEVER get sick (user 4 Des): care is purely optional. One click
      // feeds BOTH pets at once: 1 RPO food, +3 RPO (net +2/day). Skip a day
      // and you just miss the reward — no penalty, no treatment. No REP.
      pay(acct, M(1), 'Not enough RPO.');
      const credit = sickYield(acct, M(3));
      acct.balance += credit;
      acct.act[k] = now;
      acct.day.petcare = (acct.day.petcare || 0) + 1;
      acct.petLastCare = now;
      return { message: '🐾 Pet Care done! +' + fmtRpo(credit) + ' RPO (cost 1 RPO).' + sickNote(acct) };
    }
    throw new Error('Unknown activity.');
  },

  // ---- login streak: claimed manually once a day (user 4 Des 18:15 WIB) ----
  // The streak is display-only now — it pays 0 REP. Free game REP comes
  // from fishing only (+1 REP first cast/day); REP also comes from Free
  // Miner sessions (+3 REP per finished 12h session) and game capital.
  claimStreak(acct, p, now) {
    need(!acct.day.streakClaimed, '🔥 Streak already claimed today. Come back tomorrow!');
    acct.day.streakClaimed = true;
    return { message: '🔥 Login streak claimed!' };
  },

  // ---- NFT mint from Game Bank RPO (Item 3, user 2 Des) ----
  // The player's Game Bank holds RPO (from mining / earn / direct pay);
  // this event deducts the NFT price from the Game Bank and queues a mint
  // chain's retro_minter) mints the NFT to the player's L1 address via
  // MsgRetroactiveMintBatch with ref = the request ref — no new DEX/bridge,
  // and the Worker never signs an L1 tx. The NFT always lives on L1 Cosmos.
  // The game shows the NFT once it appears in TokensByOwner (the chain is
  // the source of truth); the queued request is visible in /api/state.
  // NFT mint (user 4 Des): the NFT is PROOF of ownership, never a product
  // for sale. This event is kept for backward compatibility (old clients)
  // — it queues the automatic mint for a plot/land the player ALREADY owns,
  // free of charge, and dedups against mints already queued. There is no
  // manual mint UI anymore: buying a plot/land queues its NFT automatically.
  requestNftMint(acct, p, now) {
    const kind = p.kind === 'land' ? 'land' : p.kind === 'plot' ? 'plot' : null;
    need(kind, 'Unknown NFT kind (plot or land).');
    const variant = String(p.variant || '').toLowerCase();
    const okVariant = kind === 'plot' ? !!NFT_PLOT_VARIANT_MAP[variant] : !!NFT_LAND_TIER_MAP[variant];
    need(okVariant, 'Unknown NFT variant.');
    const l1 = String(p.l1Address || '').trim().toLowerCase();
    need(NFT_L1_RE.test(l1), 'Give your L1 address (Keplr, rpo1…) — the NFT is minted to that address on the RPO chain.');
    need(ownedNftCount(acct, kind, variant) > 0, 'You do not own that ' + (kind === 'plot' ? 'plot' : 'land') + ' yet — buy it first; its NFT is then minted automatically as proof of ownership.');
    const req = queueNftMintAuto(acct, kind, variant, l1, 'request', now);
    if (!req) return { message: '🖼️ That NFT is already queued — it will be minted automatically as proof of ownership. Check your NFTs in the Game Bank tab.' };
    return { message: '🖼️ NFT queued automatically as proof of ownership: ' + req.classId + ' — the operator mints it to ' + l1.slice(0, 10) + '…' + l1.slice(-4) + ' (ref ' + req.ref + '). Check your NFTs in the Game Bank tab.', extra: { nftMintRequest: req } };
  },

  // Retroactive auto-mint (user 4 Des): queue NFTs for every plot/land the
  // player already owns that has none queued yet, and fill in the L1 address
  // for requests still waiting for one. Called automatically by the game
  // when the bank connects/syncs and when Keplr connects — never charged,
  // idempotent (a second call queues nothing new). Silent (empty message)
  // when there is nothing to do, so a plain sync stays quiet.
  autoMintNfts(acct, p, now) {
    const l1 = String(p.l1Address || '').trim().toLowerCase();
    need(NFT_L1_RE.test(l1), 'Connect Keplr so your NFTs can be minted automatically — the NFT is minted to your L1 (rpo1…) address as proof of ownership.');
    seedNftMintCounts(acct);
    const updated = [];
    for (const r of (acct.nftMintRequests || [])) {
      if (r && r.status === 'awaiting-address') { r.l1Address = l1; r.status = 'queued'; updated.push(r); }
    }
    const queued = [];
    const combos = [['plot', 'crop'], ['plot', 'livestock'], ['plot', 'mine'], ['land', 'kecil'], ['land', 'sedang'], ['land', 'besar'], ['land', 'prime'], ['land', 'distrik']];
    for (const [kind, variant] of combos) {
      let guard = 0;
      while (guard++ < 100) {
        const req = queueNftMintAuto(acct, kind, variant, l1, 'retroactive', now);
        if (!req) break;
        queued.push(req);
      }
    }
    const all = updated.concat(queued);
    if (!all.length) return { message: '' };
    return {
      message: '🖼️ ' + queued.length + ' NFT(s) queued automatically as proof of ownership' + (updated.length ? ' — ' + updated.length + ' now addressed to your L1 wallet' : '') + '. Check your NFTs in the Game Bank tab.',
      extra: { nftMintRequests: all },
    };
  },

  // ---- daily missions (2 only, FINAL user 1 Des): collect 3 RPO, buyMat 2 RPO; REP max 1/day TOTAL across both (user 4 Des: max 1 REP/source/day) ----
  claimMission(acct, p, now) {
    const m = acct.missions;
    const done = p.id === 'collect' ? m.collect : p.id === 'buyMat' ? m.buyMat : null;
    need(done !== null, 'Unknown mission.');
    need(done, 'Mission not done yet.');
    need(!m.claimed[p.id], 'Mission already claimed today.');
    const rw = { collect: 3, buyMat: 2 }[p.id];
    // REP: 0 from daily missions (user 4 Des 18:15 WIB, Merlin's call) —
    // free game REP comes from fishing only (+1 REP first cast/day).
    acct.balance += M(rw);
    m.claimed[p.id] = true;
    return { message: '🎯 Mission complete! +' + rw + ' RPO.' };
  },

  // ---- Jalur B: web earn (check-in / quiz / quests) — caps enforced server-side ----
  earnCheckin(acct, p, now) {
    need(!acct.day.earnCheckin, '✅ Already checked in today. Come back tomorrow!');
    // Check-in FLAT (user 4 Des): 1 RPO/day, every day — the streak no longer
    // raises the reward (was day N = N RPO, 465/month). The streak counter is
    // still tracked for display; it restarts at 1 on a missed day and resets
    // every month.
    const today = gameDate(now);
    const yday = gameDate(now - DAY);
    const sameMonth = !!(acct.earnLastCheckin && acct.earnLastCheckin.slice(0, 7) === today.slice(0, 7));
    acct.earnStreak = (sameMonth && acct.earnLastCheckin === yday) ? (acct.earnStreak || 0) + 1 : 1;
    acct.earnLastCheckin = today;
    const reward = 1; // flat 1 RPO/day
    acct.balance += M(reward);
    // REP: 0 from web check-in (user 4 Des 18:13 WIB) — web tasks pay RPO
    // only now; REP comes from mining sessions + game capital.
    acct.day.earnCheckin = true;
    return { message: '✅ Checked in! +' + reward + ' RPO. Streak: ' + acct.earnStreak + ' day' + (acct.earnStreak > 1 ? 's' : '') + '.' };
  },
  earnQuiz(acct, p, now) {
    // Client submits its answers; the Worker grades against its own QUIZ_BANK.
    // 1 question/day, max 1 RPO/day (user 4 Des — was 5 questions, max 3 RPO/day).
    const answers = p.answers;
    need(Array.isArray(answers) && answers.length === 1, 'Submit 1 answer.');
    const day = acct.day;
    if (!Array.isArray(day.quizAnswered)) day.quizAnswered = [];
    need(day.quizAnswered.length + answers.length <= 1, '📝 Quiz limit reached for today (1 question). Come back tomorrow!');
    let correct = 0;
    for (const a of answers) {
      need(Number.isInteger(a.q) && a.q >= 0 && a.q < QUIZ_BANK.length, 'Unknown question.');
      need(Number.isInteger(a.a) && a.a >= 0 && a.a < 4, 'Bad answer.');
      need(!day.quizAnswered.includes(a.q), 'Question already answered today.');
      day.quizAnswered.push(a.q);
      if (a.a === QUIZ_BANK[a.q].a) correct++;
    }
    day.quizCorrect = (day.quizCorrect || 0) + correct;
    // Daily cap 1 RPO/day ENFORCED ACROSS CALLS (audit 4 Des leak fix):
    // quizPaid tracks what today already paid, so a 2nd call only pays what
    // is left of the cap (1 - quizPaid). quizPaid resets in freshDay().
    const credit = Math.min(correct, Math.max(0, 1 - (day.quizPaid || 0)));
    day.quizPaid = (day.quizPaid || 0) + credit;
    // REP: 0 from web quiz (user 4 Des 18:13 WIB) — RPO only, max 1/day.
    if (credit > 0) acct.balance += M(credit);
    return { message: correct > 0 ? '🧠 Quiz done! ' + correct + '/' + answers.length + ' correct — +' + credit + ' RPO' + (credit < correct ? ' (max 1 RPO/day reached).' : '.') : '🧠 Quiz done! 0/' + answers.length + ' — no RPO this time. Try again tomorrow.', extra: { correct, total: answers.length } };
  },
  earnQuest(acct, p, now) {
    const questId = p.questId;
    need(EARN_QUESTS.includes(questId), 'Unknown quest.');
    const day = acct.day;
    if (!day.quests) day.quests = {};
    need(!day.quests[questId], '✅ Quest already done today. Come back tomorrow!');
    const statusKey = questStatusKey(questId, p.xName, p.link);
    // Same post cannot be reused for another quest — each quest needs its own post.
    for (const k in day.quests) {
      need(day.quests[k].statusKey !== statusKey, 'That post was already used for another quest — each quest needs its own post.');
    }
    day.quests[questId] = { xName: String(p.xName).trim(), link: String(p.link).trim(), statusKey, at: now };
    acct.balance += M(EARN_QUEST_RPO[questId]);
    // REP: 0 from web quests (user 4 Des 18:13 WIB) — RPO only now.
    return { message: '📣 Quest submitted! +' + EARN_QUEST_RPO[questId] + ' RPO.' };
  },

  // ---- Jalur B: mining rigs — server-side accrual, collectable into the Game Bank ----
  startFreeRig(acct, p, now) {
    // Free Miner: 12h sessions, tap once per 12h (site FAQ). Starting a new
    // session first banks the previous session's pending accrual (same clock).
    if (!acct.rigs) acct.rigs = {};
    const old = acct.rigs.free;
    let banked = 0;
    if (old) {
      need((old.until || 0) <= now, '⛏️ Free Miner is already running — tap again when it stops.');
      banked = accrueRig(acct, 'free', now);
    }
    acct.rigs.free = { start: now, end: now + RIG_CONTRACT_MS, until: now + FREE_SESSION_MS, lastClaim: now, isFree: true, totalClaimedMilli: (old && old.totalClaimedMilli) || 0 };
    return { message: '⛏️ Free Miner started — mining ~' + RIG_RATES.free + ' RPO/day for 12 hours + ' + FREE_SESSION_REP + ' REP when the session finishes. Tap again in 12 hours to keep it going.' + (banked > 0 ? ' Banked ' + fmtRpo(banked) + ' RPO from the last session.' : ''), extra: { freeAccrualMilli: banked } };
  },
  collectMining(acct, p, now) {
    // Accrue every rig from its own server clock. Calling twice in a row
    // accrues ~0 the second time (same clock) — no double-pay by design.
    if (!acct.rigs) acct.rigs = {};
    const breakdown = {};
    let total = 0, freeMilli = 0;
    for (const tier in acct.rigs) {
      const got = accrueRig(acct, tier, now);
      if (got > 0) {
        breakdown[tier] = R(got);
        total += got;
        if (tier === 'free') freeMilli = got;
      }
    }
    need(total > 0, '⛏️ Nothing to collect yet. Your rigs accrue in real time — check back later.');
    return { message: '⛏️ Collected ' + fmtRpo(total) + ' RPO from your rigs!', extra: { mining: breakdown, freeAccrualMilli: freeMilli } };
  },

  // ---- pets / school / food / heal / park / social ----
  buyPet(acct, p, now) {
    const price = PETS[p.k];
    need(price !== undefined, 'Unknown pet.');
    need(!acct.pets.includes(p.k), 'You already own this pet.');
    need(acct.pets.length < 2, '🐾 You already have both pets! Max 1 cat + 1 dog.');
    pay(acct, M(price), 'Not enough RPO.');
    acct.pets.push(p.k);
    return { message: 'You adopted a pet — free! Pet Care pays 3 RPO a day (food costs 1 RPO).' };
  },
  buyFood(acct, p, now) {
    const m0 = MEALS[p.kind];
    need(m0 !== undefined, 'Unknown meal.');
    const price = m0.price;
    pay(acct, M(price), 'Not enough RPO.');
    // Buying = eating right away (user 4 Des): no inventory, no separate
    // "Eat" step. Fed time stacks — buying while fed extends it. Eating
    // while sick does NOT cure — it only extends the fed time, so the
    // player is fed again once healed at the Hospital. Capped at 90 days
    // out (audit 4 Des) so meals cannot bank months of fed time.
    acct.fedUntil = Math.min(Math.max(now, acct.fedUntil || 0) + m0.fedMs, now + FED_CAP_MS);
    acct.fedKind = p.kind; if (!acct.sick && now < acct.fedUntil) { acct.hunger = p.kind === 'feast' ? 1000 : 500; acct.health = 100; acct.hungrySince = 0; }
    return { message: '🍽️ Ate a ' + m0.name + ' for ' + price + ' RPO — fed for ' + (m0.fedMs / DAY) + ' days.' + (acct.sick ? ' (Still sick — heal at the Hospital to recover.)' : '') };
  },
  heal(acct, p, now) {
    pay(acct, M(100), 'Need 100 RPO to heal.');
    // Hospital (100 RPO) is the only cure. Health back to 100; the 24h
    // hunger clock restarts now if the player is not fed.
    acct.health = 100; acct.sick = false; acct.sickSince = 0;
    if (now < (acct.fedUntil || 0)) { acct.hunger = (acct.fedKind === 'feast' ? 1000 : 500); acct.hungrySince = 0; }
    else { acct.hunger = 0; acct.hungrySince = now; }
    return { message: '🏥 Healed! Health back to 100. Remember to eat regularly.' };
  },
  visitPark(acct, p, now) {
    // Park DELETED by user order 3 Des — the visit pays NOTHING anymore
    // (was +1 RPO, 6h cooldown, max 4/day). Neutralized like visitFriend /
    // joinGuild: kept as a no-op so old clients fail soft, no RPO, no REP.
    return { message: '🌳 The park is closed.' };
  },
  visitFriend(acct, p, now) {
    // Point 1 deleted by user order 1 Des: visiting a friend no longer pays
    // REP and no longer writes the visited map (it never got cleaned).
    need(FRIENDS.includes(p.id), 'Unknown friend.');
    return { message: '🏘️ Visited a friend’s city!' };
  },
  joinGuild(acct, p, now) {
    // Point 1 deleted by user order 1 Des: joining a guild no longer pays
    // REP and gives no yield boost — the guild is social only.
    need(GUILDS.includes(p.id), 'Unknown guild.');
    acct.guild = p.id;
    return { message: '🛡️ Joined the guild!' };
  },
  createGuild(acct, p, now) {
    const name = String(p.name || '').trim();
    need(name.length > 0 && name.length <= 20, 'Enter a guild name (max 20 characters).');
    acct.guild = 'custom:' + name;
    return { message: '🛡️ Guild "' + name + '" created!' };
  },
  leaveGuild(acct, p, now) {
    acct.guild = null;
    return { message: 'Left the guild.' };
  },
});
function activityFishing(acct, now) {
  need((acct.day.fishing || 0) < 2, '🎣 Daily fishing limit reached (2 casts). Come back tomorrow!');
  let usedRented = false;
  if ((acct.day.fishing || 0) < 1) {
    // first cast of the day is free
  } else if ((acct.day.fishCasts || 0) > 0) {
    acct.day.fishCasts--;
    usedRented = true;
  } else {
    throw new Error('🎣 No fishing casts left. Rent bait + rod: 2 RPO = 1 cast.');
  }
  // server rolls the weight gacha — the client never sends a result
  const roll = Math.random();
  let w, rpo, acc = 0;
  for (const o of FISH_PASS.odds) { acc += o.p; if (roll < acc) { w = o.w; rpo = o.rpo; break; } }
  const credit = sickYield(acct, M(rpo));
  acct.balance += credit;
  // REP cap (user 4 Des): only the FIRST fishing cast/day pays +1 REP
  // (max 1 REP/day from fishing); casts 2-10 still pay RPO, 0 REP.
  const repPaid = (acct.day.fishing || 0) < 1 ? 1 : 0;
  acct.rep += repPaid;
  acct.act.fishing = now;
  acct.day.fishing = (acct.day.fishing || 0) + 1;
  // You-lose note (user 5 Des): a rented cast that pays back less than the
  // 2 RPO pass price is a net loss — say so plainly, so it doesn't look broken.
  let loseNote = '';
  if (usedRented) {
    const net = credit - M(FISH_PASS.price);
    if (net < 0) loseNote = ' You lose ' + fmtRpo(-net) + ' RPO this cast — unlucky! 😅';
    else if (net === 0) loseNote = ' Break even — the pass paid for itself.';
  }
  return { message: '🎣 Caught a fish (' + w + ')! +' + fmtRpo(credit) + ' RPO' + (repPaid ? ', +1 REP.' : '.') + loseNote + sickNote(acct), extra: { weight: w, rpo: R(credit) } };
}
/* ---------- per-wallet lock (Durable Object) ---------- */
export class WalletLock {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.locked = false;
    this.token = null;
    this.waiters = []; // [{resolve, timer}]
  }
  // Grant the lock to the next waiter (or clear it). The rev is read at
  // GRANT time — a mutation may land while a waiter queues, and the waiter
  // must see the new rev, not the one from when it first asked.
  async _grantNext() {
    const next = this.waiters.shift();
    if (!next) { this.locked = false; this.token = null; return; }
    clearTimeout(next.timer);
    this.locked = true;
    this.token = uid();
    await this.state.storage.put('lock', { locked: true, token: this.token, at: Date.now() });
    await this.state.storage.setAlarm(Date.now() + 30000);
    const rev = (await this.state.storage.get('rev').catch(() => null)) ?? 0;
    next.resolve(json({ ok: true, token: this.token, rev }));
  }
  async fetch(request) {
    let body = {};
    try { body = await request.json(); } catch { /* ignore */ }
    if (body.action === 'acquire') {
      // Point 12 fix (user 1 Des): the lock must survive a DO eviction /
      // restart. The old code only checked the in-memory flag, which resets
      // to false when the instance is recreated — a second holder could be
      // granted while the first was still mid-operation. Now the persistent
      // storage record is the source of truth: grant only if it holds no
      // live lock (and the in-memory flag agrees).
      const stored = await this.state.storage.get('lock').catch(() => null);
      const live = stored && stored.locked && (Date.now() - (stored.at || 0) < 30000);
      const rev = (await this.state.storage.get('rev').catch(() => null)) ?? 0;
      if (!this.locked && !live) {
        this.locked = true;
        this.token = uid();
        await this.state.storage.put('lock', { locked: true, token: this.token, at: Date.now() });
        await this.state.storage.setAlarm(Date.now() + 30000);
        return json({ ok: true, token: this.token, rev });
      }
      // Locked: queue until released (max 10s), then this same request gets the lock.
      return await new Promise((resolve) => {
        const entry = { resolve, timer: null };
        entry.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          resolve(json({ ok: false, error: 'lock timeout' }, 503));
        }, 10000);
        this.waiters.push(entry);
      });
    }
    if (body.action === 'release') {
      // Accept the stored token too, so a release still works after the
      // instance was evicted (in-memory token lost) — otherwise the lock
      // would sit until the 30s alarm instead of releasing promptly.
      const storedRel = await this.state.storage.get('lock').catch(() => null);
      const cur = this.token || (storedRel && storedRel.token);
      if (!body.token || body.token !== cur) return json({ ok: false, error: 'bad token' }, 409);
      // The holder reports the account revision its mutation saved (if any).
      // Stored separately from the lock record so it survives the unlock.
      if (body.rev !== null && body.rev !== undefined && Number.isFinite(Number(body.rev))) {
        await this.state.storage.put('rev', Number(body.rev));
      }
      await this.state.storage.delete('lock');
      try { await this.state.storage.deleteAlarm(); } catch { /* no alarm set */ }
      await this._grantNext();
      return json({ ok: true });
    }
    return json({ error: 'unknown action' }, 400);
  }
  async alarm() {
    // Stale lock (holder crashed mid-operation): release it and wake the next waiter.
    const stored = await this.state.storage.get('lock').catch(() => null);
    if (!stored || !stored.locked) return;
    if (Date.now() - (stored.at || 0) < 30000) { await this.state.storage.setAlarm(Date.now() + 5000); return; }
    await this.state.storage.delete('lock');
    await this._grantNext();
  }
}
// ---- Account revision (anti-lost-update, 2 Des) ----
// Cloudflare KV is eventually consistent: two mutations ~1s apart can race —
// the second one's KV load may return the pre-first-mutation account, and its
// save then silently drops the first mutation (observed live: an h1 rig
// vanished between admin activation and collect). The Durable Object lock
// serializes mutations but cannot make KV reads fresh, so the account carries
// a revision counter that the DO (strongly consistent, per-wallet) tracks:
//   - acquire returns the DO's current rev;
//   - loadAccount retries until the KV copy's rev matches (or fails closed);
//   - saveAccount stamps rev+1 and records it, so the release updates the DO.
// Existing accounts have no rev (treated as 0); the DO starts at 0.
// revCtx is per-wallet and only set while that wallet's lock is held, so
// concurrent requests for different wallets never interfere; the DO lock
// guarantees at most one mutation per wallet is active at a time.
const revCtx = new Map(); // wallet -> { expected, saved }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
// Run fn() while holding this wallet's DO lock. Throws if the lock cannot
// be acquired — callers convert that to a 503 (safe: nothing was mutated).
async function withWalletLock(env, wallet, fn) {
  const ns = env.GAME_BANK_DO;
  if (!ns) throw new Error('Durable Object binding missing — refusing to mutate without the wallet lock');
  const stub = ns.get(ns.idFromName(wallet));
  const call = (action, token, rev) => stub.fetch(new Request('https://do/lock', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, token, rev }),
  }));
  const acq = await call('acquire');
  const acqJ = await acq.json().catch(() => ({}));
  if (!acq.ok || !acqJ.ok) throw new Error('wallet lock unavailable');
  // Rev tracking is only active when the DO reports a revision. A DO that
  // doesn't return one (old deployment, or a test mock that grants without
  // tracking) can't anchor the check — enforce nothing and bump nothing, so
  // the mutation behaves exactly as it did before rev tracking existed.
  const hasRev = acqJ.rev !== null && acqJ.rev !== undefined && Number.isFinite(Number(acqJ.rev));
  const ctx = hasRev ? { expected: Number(acqJ.rev), saved: null } : null;
  if (ctx) revCtx.set(wallet, ctx);
  try {
    return await fn();
  } finally {
    if (ctx) revCtx.delete(wallet);
    try { await call('release', acqJ.token, ctx ? ctx.saved : null); } catch { /* stale lock releases via alarm */ }
  }
}

// ---- Global stock lock (audit L3, 4 Des) ----
// Team stock lives in ONE global KV key ('stock') shared by all wallets.
// The per-wallet DO lock cannot serialize two DIFFERENT wallets buying the
// last unit at the same instant: both load the same stock, both pass the
// check, both decrement in memory, and the last saveStock wins — oversell
// (at most 1-2 units of a cheap item per burst, but real). KV has no
// compare-and-swap, so stock mutations serialize through ONE Durable
// Object instance (fixed id 'rpo-team-stock' in the SAME GAME_BANK_DO
// namespace — no new binding, no migration, no config change). Only the
// five stock-touching event types take it; every other event is untouched.
// Lock order is always wallet-lock (outer) -> stock-lock (inner) and no
// path ever takes a wallet lock while holding the stock lock, so the two
// locks cannot deadlock. Fail-closed: if the stock lock cannot be
// acquired the event 503s and nothing is charged (the client retries with
// a fresh eventId; the burnt eventId is harmless).
const STOCK_LOCK_ID = 'rpo-team-stock';
async function withStockLock(env, fn) {
  const ns = env.GAME_BANK_DO;
  if (!ns) throw new Error('Durable Object binding missing — refusing to mutate stock without the global lock');
  const stub = ns.get(ns.idFromName(STOCK_LOCK_ID));
  const call = (action, token) => stub.fetch(new Request('https://do/lock', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, token }),
  }));
  const acq = await call('acquire');
  const acqJ = await acq.json().catch(() => ({}));
  if (!acq.ok || !acqJ.ok) throw new Error('stock lock unavailable');
  try {
    return await fn();
  } finally {
    try { await call('release', acqJ.token); } catch { /* stale lock releases via alarm */ }
  }
}

/* ---------- HTTP router ---------- */
// Admin key (point 12 fix, user 1 Des): ONLY the x-admin-key header. The
// ?key= URL fallback leaked the secret into browser history, server logs and
// referrers; the body fallback was the same hole in another place.
function isAdmin(request, env, body) {
  const key = request.headers.get('x-admin-key');
  return !!env.RPO_GAME_BANK_SECRET && key === env.RPO_GAME_BANK_SECRET;
}
async function loadAccount(kv, wallet) {
  const w = String(wallet || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(w)) return null;
  let acct = await kv.get('acct:' + w, 'json').catch(() => null);
  if (!acct) { acct = freshAccount(w); }
  // Anti-lost-update (rev): inside a mutation, the KV copy must be at the
  // DO's revision — a stale copy means a previous mutation hasn't propagated
  // yet, and saving on top of it would drop that mutation. Retry briefly,
  // then fail closed (the caller returns 503; the player retries).
  const ctx = revCtx.get(w);
  if (ctx) {
    // If the KV copy is NEWER than the DO's revision, the DO is behind (its
    // rev record was reset, or the account predates rev tracking) — adopt the
    // KV revision instead of failing. The save below bumps it and the release
    // brings the DO up to date.
    if ((acct.rev ?? 0) > ctx.expected) ctx.expected = acct.rev ?? 0;
    let tries = 0;
    while ((acct.rev ?? 0) !== ctx.expected && tries < 20) {
      await sleep(150);
      acct = await kv.get('acct:' + w, 'json').catch(() => null) || freshAccount(w);
      tries++;
    }
    if ((acct.rev ?? 0) !== ctx.expected) throw new Error('account state not yet visible — try again in a few seconds');
  }
  // Bank facility deleted by user order 1 Des: any RPO still sitting in the
  // old deposit pocket is refunded to the balance (the WD pays from balance,
  // so a deposit left behind would be trapped). One-time, idempotent.
  if (acct.bankDeposited > 0) {
    acct.balance = (acct.balance || 0) + acct.bankDeposited;
    acct.bankDeposited = 0;
    await saveAccount(kv, acct);
  }
  return acct;
}
async function saveAccount(kv, acct) {
  const ctx = revCtx.get(acct.wallet);
  if (ctx) acct.rev = ctx.expected + 1;
  await kv.put('acct:' + acct.wallet, JSON.stringify(acct));
  // Report the revision as saved ONLY after the KV write lands. If the put
  // throws, the DO must not advance its rev past the persisted copy, or the
  // next loadAccount would fail closed on a stale revision (audit 22:22).
  if (ctx) ctx.saved = acct.rev;
}
async function getSessionWallet(kv, token) {
  if (!token || typeof token !== 'string') return null;
  const s = await kv.get('session:' + token, 'json').catch(() => null);
  return s && s.wallet ? s.wallet.toLowerCase() : null;
}
async function payoutsFor(kv, wallet) {
  const out = [];
  try {
    const idx = await kv.get('payouts:index', 'json').catch(() => null);
    if (Array.isArray(idx)) {
      for (const id of idx.slice(0, 200)) {
        const p = await kv.get('payout:' + id, 'json').catch(() => null);
        if (p && p.wallet === wallet) out.push(p);
      }
    }
  } catch { /* index missing: no payouts yet */ }
  return out;
}
async function allPayouts(kv) {
  const out = [];
  try {
    const idx = await kv.get('payouts:index', 'json').catch(() => null);
    if (Array.isArray(idx)) {
      for (const id of idx.slice(0, 500)) {
        const p = await kv.get('payout:' + id, 'json').catch(() => null);
        if (p) out.push(p);
      }
    }
  } catch { /* index missing */ }
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const J = (data, status) => json(data, status, request);
    const kv = env.RPO_GAME_BANK_KV;
    const path = url.pathname;
    const method = request.method;

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        ...corsHeaders(request),
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, x-admin-key, x-session',
        'access-control-max-age': '86400',
      } });
    }

    // ---- public info ----
    if (path === '/api/info' && method === 'GET') {
      const vc = vaultConfig(env);
      const pc = payConfig(env);
      return J({
        game: 'REPO City — Game Bank',
        minWithdrawRpo: MIN_WITHDRAW_RPO,
        minWithdrawRep: MIN_WITHDRAW_REP,
        wdFeePct: WD_FEE_PCT,
        vault: vc ? { address: vc.vault, chainId: vc.chainId } : null,
        pay: pc ? { receiver: pc.receiver, rpo: pc.rpo, chainId: pc.chainId, prices: PAY_PRICES } : null,
        note: vc ? 'Withdrawals are authorized by the Worker and paid automatically from the payout vault (no team review). The player submits the signed claim and pays gas.' : 'Withdrawals only create a payout record. No automatic on-chain payment. Payouts are funded manually by the team.',
        dayTimezone: 'Asia/Jakarta',
      });
    }

    // ---- pay endpoints live after `let body = {}` below (TDZ) ----

    // ---- withdraw: Game Bank -> payout record (+ vault claim if configured) ----
    // Session helper for the state/payout reads (point 12 fix, user 1 Des):
    // a wallet signature (via /api/auth) is required — the wallet address
    // alone is not proof of ownership.
    // L6 CLOSED (REP audit 4 Des): the session travels ONLY in the x-session
    // header. The ?session= fallback is removed — a token in the URL leaks into
    // browser history, server logs and referers, and a stolen token lets anyone
    // play (spend RPO, earn REP) as that wallet. index.html now sends the header.
    const sessionWallet = async () => {
      const s = request.headers.get('x-session') || '';
      return getSessionWallet(kv, s);
    };
    if (path === '/api/state' && method === 'GET') {
      const wallet = await sessionWallet();
      if (!wallet) return J({ error: 'unauthorized — sign in with your wallet first' }, 401);
      try {
        return await withWalletLock(env, wallet, async () => {
          const acct = await loadAccount(kv, wallet);
          const refQ = await creditRefQueue(kv, acct);
          tickState(acct, Date.now());
          // Auto-accrue mining (user 5 Des): rig earnings credit straight
          // into the balance on every state read, so the balance updates
          // by itself — no Collect Mining click needed. accrueRig is
          // idempotent (it only pays the time since lastClaim), so a
          // second read a second later adds ~0. The Free Miner +3 REP
          // per completed 12h session pays here too, once per session.
          for (const tier in (acct.rigs || {})) accrueRig(acct, tier, Date.now());
          // Holder re-check (user 5 Des): a live free H1 rig is re-verified
          // every 5 minutes; if the player sold below the minimum, the rig
          // stops here (before the snapshot is built, so the dashboard shows
          // the stopped rig immediately).
          await maybeRecheckHolder(acct, Date.now(), env);
          await saveAccount(kv, acct);
          if (refQ.keys.length) await clearRefKeys(kv, refQ.keys);
          const payouts = await payoutsFor(kv, wallet);
          const stock = await loadStock(kv);
          return J({ ...snapshot(acct), payouts, stock });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    if (path === '/api/me' && method === 'GET') {
      // L6 CLOSED (REP audit, 4 Des): the session comes from the x-session
      // header only — the ?session= query fallback was removed (it leaked
      // the token into history/logs/referers). Both game.html and the
      // dashboard index.html send the header now.
      const wallet = await sessionWallet();
      if (!wallet) return J({ error: 'invalid session' }, 401);
      return J({ ok: true, wallet });
    }
    if (path === '/api/payouts' && method === 'GET') {
      const wallet = await sessionWallet();
      if (!wallet) return J({ error: 'unauthorized — sign in with your wallet first' }, 401);
      return J({ payouts: await payoutsFor(kv, wallet) });
    }

    // ---- admin: payout review queue ----
    if (path === '/admin/payouts' && method === 'GET') {
      // No valid x-admin-key header: show a login form. The key is typed
      // once, kept in sessionStorage (cleared when the tab closes), and sent
      // in a header — never in the URL, so it cannot leak into history/logs.
      if (!isAdmin(request, env, null)) {
        const loginHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RPO Game Bank — admin</title><style>body{font-family:system-ui,sans-serif;margin:24px}input{padding:6px}button{padding:6px 12px;cursor:pointer}</style></head><body><h1>RPO Game Bank — admin</h1><form id="login"><input type="password" id="key" placeholder="Admin key" autocomplete="off"><button>Login</button></form><p>The key is sent in a header, never in the URL.</p><script>document.getElementById('login').addEventListener('submit',async(e)=>{e.preventDefault();const key=document.getElementById('key').value;const r=await fetch('/admin/payouts',{headers:{'x-admin-key':key}});if(!r.ok){alert('Wrong key');return;}sessionStorage.setItem('rpo_admin_key',key);document.open();document.write(await r.text());document.close();});</script></body></html>`;
        return new Response(loginHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      const rows = await allPayouts(kv);
      rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const isBurst = (r) => r.status === 'queued' && rows.some((o) => o.id !== r.id && o.status === 'queued' && o.wallet === r.wallet && o.amount === r.amount && Math.abs((o.createdAt || 0) - (r.createdAt || 0)) <= 60000);
      const items = rows.map((r) => `<tr><td><code>${esc(r.id)}</code></td><td><code>${esc(r.wallet)}</code></td><td><b>${esc(r.amount)} RPO</b></td><td>${esc(r.grossAmount ?? r.amount)} RPO</td><td>${esc(r.fee ?? 0)} RPO</td><td>${esc(r.status)}</td><td>${r.createdAt ? new Date(r.createdAt).toISOString() : ''}</td><td><code>${esc(r.eventId || '')}</code></td><td>${isBurst(r) ? '<b>⚠️ BURST — review duplicates first</b>' : ''}</td><td>${r.txHash ? `<code>${esc(r.txHash)}</code>` : ''}</td><td>${r.status === 'queued' ? (r.vaultClaim ? '🔒 Vault claim — auto-pays on-chain' : `<button data-id="${esc(r.id)}" data-d="paid">Mark paid</button> <button data-id="${esc(r.id)}" data-d="cancelled">Cancel + refund</button>`) : ''}</td></tr>`).join('');
      const queued = rows.filter((r) => r.status === 'queued').reduce((s, r) => s + (r.amount || 0), 0);
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RPO Game Bank — payouts</title><style>body{font-family:system-ui,sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 10px;font-size:14px}button{cursor:pointer}</style></head><body><h1>RPO Game Bank — payout queue</h1><p>Queued total (net, what you actually pay): <b>${queued.toLocaleString('en-US')} RPO</b> (${rows.filter((r) => r.status === 'queued').length} payouts). These are RECORDS only for manual rows (no vault claim) — pay the NET amount from the team wallet (3% WD fee already deducted from the player), then mark paid with the tx hash; cancelling refunds the full gross amount to the player's server balance. 🔒 Vault-claim rows pay AUTOMATICALLY from the vault on-chain when the player submits the signed claim — never pay them manually and never cancel them (the signed claim stays valid and would double-pay). ⚠️ BURST rows share wallet+amount within 60s — do not pay a manual cluster until duplicates are cancelled.</p><table><tr><th>ID</th><th>Wallet</th><th>Pay (net)</th><th>Gross</th><th>Fee 3%</th><th>Status</th><th>Created</th><th>Event ID</th><th>Flag</th><th>Tx hash</th><th>Review</th></tr>${items || '<tr><td colspan="11">No payouts yet.</td></tr>'}</table><script>const key=sessionStorage.getItem('rpo_admin_key');document.querySelectorAll('button[data-id]').forEach(b=>b.addEventListener('click',async()=>{const tx=b.dataset.d==='paid'?prompt('Tx hash of the manual payout (optional):',''):null;const r=await fetch('/api/admin/payout',{method:'POST',headers:{'content-type':'application/json','x-admin-key':key},body:JSON.stringify({payoutId:b.dataset.id,decision:b.dataset.d,txHash:tx})});const j=await r.json();if(!r.ok){alert('Error: '+(j.error||r.status));return;}const page=await fetch('/admin/payouts',{headers:{'x-admin-key':key}});document.open();document.write(await page.text());document.close();}));</script></body></html>`;
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    let body = {};
    if (method === 'POST') {
      try { body = await request.json(); } catch { return J({ error: 'bad json' }, 400); }
    }

    // ---- player confirms an on-chain vault claim (auto-WD) ----
    // After the player submits the signed claim to the vault and the tx confirms,
    // the dashboard calls this (player-signed) to mark the payout paid with the tx hash.
    if (path === '/api/payout/claim-confirm' && method === 'POST') {
      const { payoutId, txHash, message, signature } = body;
      if (!payoutId || !txHash || !message || !signature) return J({ error: 'missing fields' }, 400);
      const p = await kv.get('payout:' + payoutId, 'json').catch(() => null);
      if (!p) return J({ error: 'payout not found' }, 404);
      if (p.status !== 'queued') return J({ error: 'payout already ' + p.status }, 409);
      const expect = `RPO Game Bank payout claimed: ${payoutId}, tx ${txHash}`;
      if (message !== expect) return J({ error: 'bad message' }, 400);
      if (!verifySig(message, signature, p.wallet)) return J({ error: 'bad signature' }, 401);
      // M2 (audit 2 Des): do not trust the player's txHash — prove the vault
      // actually paid this payout on-chain before marking it paid.
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return J({ error: 'bad tx hash' }, 400);
      if (vaultConfig(env)) {
        const ok = await verifyVaultReceipt(env, payoutId, p.wallet, txHash);
        if (!ok) return J({ error: 'Receipt not verified on-chain (tx must be a successful payout to the vault for this payout). Try again in a moment, or contact the team.' }, 400);
      }
      p.status = 'paid';
      p.txHash = String(txHash).slice(0, 100);
      await kv.put('payout:' + payoutId, JSON.stringify(p));
      return J({ ok: true, payout: p });
    }

    // ---- connect: personal_sign challenge -> 7-day session ----
    if (path === '/api/auth' && method === 'POST') {
      const { wallet, message, signature } = body;
      if (!wallet || !message || !signature) return J({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return J({ error: 'bad wallet' }, 400);
      const m = /^RPO Game Bank connect: (0x[0-9a-fA-F]{40}) · (\d{13})$/.exec(message);
      if (!m || m[1].toLowerCase() !== wallet.toLowerCase()) return J({ error: 'bad message' }, 400);
      const ts = Number(m[2]);
      if (Math.abs(Date.now() - ts) > 600000) return J({ error: 'message expired' }, 401);
      if (!verifySig(message, signature, wallet)) return J({ error: 'bad signature' }, 401);
      const fp = await sha256hex(message + '|' + signature);
      if (await kv.get('auth:used:' + fp)) return J({ error: 'signature already used' }, 401);
      await kv.put('auth:used:' + fp, '1', { expirationTtl: 600 });
      const token = uid() + uid();
      await kv.put('session:' + token, JSON.stringify({ wallet: wallet.toLowerCase(), createdAt: Date.now() }), { expirationTtl: 604800 });
      return J({ ok: true, wallet: wallet.toLowerCase(), session: token, expiresIn: 604800 });
    }

    // ---- gameplay event (session + idempotency key, server-validated) ----
    if (path === '/api/event' && method === 'POST') {
      const { session, eventId, type, params } = body;
      const wallet = await getSessionWallet(kv, session);
      if (!wallet) return J({ error: 'invalid session — connect your wallet again' }, 401);
      if (!eventId || typeof eventId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) return J({ error: 'bad eventId' }, 400);
      const fn = EVENTS[type];
      if (!fn) return J({ error: 'unknown event type' }, 400);
      try {
        return await withWalletLock(env, wallet, async () => {
          const evtKey = 'evt:' + wallet + ':' + eventId;
          if (await kv.get(evtKey)) return J({ error: 'event already processed (replay rejected)' }, 409);
          await kv.put(evtKey, '1', { expirationTtl: 604800 });
          const acct = await loadAccount(kv, wallet);
          // Jalur B referral: credit any queued referrer bonus first
          // (idempotent — see creditRefQueue; a failed event still loses nothing).
          const refQ = await creditRefQueue(kv, acct);
          tickState(acct, Date.now());
          // Holder re-check (user 5 Des): a live free H1 rig is re-verified
          // every 5 minutes; if the player sold below the minimum, the rig
          // stops here (before the event handler runs, so collectMining
          // cannot accrue past the deactivation).
          await maybeRecheckHolder(acct, Date.now(), env);
          // Team stock (global KV) is passed as ctx to the handlers that
          // buy/sell land, animals and seeds. It is saved only when one of
          // those events succeeds — a failed validation changes nothing.
          // L3 (audit, 4 Des): load -> mutate -> save of the GLOBAL stock
          // must be atomic across wallets, so stock-touching events run
          // inside the global stock lock (withStockLock). Non-stock events
          // skip the lock entirely (no added latency, no new failure mode).
          const STOCK_TYPES = ['buyLand', 'sellPlot', 'buyAnimal', 'sellAnimal', 'plantCrop'];
          const runEvent = async (stock) => {
          const ctx = { stock };
          let out;
          try {
            out = fn(acct, params || {}, Date.now(), ctx);
          } catch (e) {
            await kv.delete(evtKey); // failed validation burns nothing — the client may retry with a fresh eventId
            return J({ error: e.message || 'event rejected' }, 400);
          }
          // NFT mint requests (Item 3, audit 22:22; auto-mint user 4 Des):
          // a buy or autoMintNfts returns one request
          // (extra.nftMintRequest) or several (extra.nftMintRequests).
          // Persist the account FIRST, then queue each request — a failed
          // queue write can never leave a queued-but-unrecorded request.
          // A failed write drops that request from the account (and the
          // mint count) so a retry re-queues it; mints are never charged,
          // so there is no payment to refund (the refund below stays as a
          // guard for any priced request).
          const nftReqs = [];
          if (out.extra && out.extra.nftMintRequest) nftReqs.push(out.extra.nftMintRequest);
          if (out.extra && Array.isArray(out.extra.nftMintRequests)) nftReqs.push(...out.extra.nftMintRequests);
          if (nftReqs.length) {
            try {
              await saveAccount(kv, acct);
            } catch {
              await kv.delete(evtKey);
              return J({ error: 'Wallet is busy — try again in a few seconds (nothing was charged).' }, 503);
            }
            const failedReqs = [];
            for (const r of nftReqs) {
              try { await kv.put('nftmint:' + r.id, JSON.stringify(r)); }
              catch { failedReqs.push(r); }
            }
            if (failedReqs.length) {
              for (const r of failedReqs) {
                acct.balance += M(r.price || 0);
                if (Array.isArray(acct.nftMintRequests)) acct.nftMintRequests = acct.nftMintRequests.filter((x) => x.id !== r.id);
                if (acct.nftMintCounts && r.classId) acct.nftMintCounts[r.classId] = Math.max(0, (acct.nftMintCounts[r.classId] || 0) - 1);
              }
              let refunded = false;
              try { await saveAccount(kv, acct); refunded = true; } catch { /* double KV failure — the request stays in the account (visible in /api/state) for manual recovery */ }
              // The referral credit was already persisted by the refund save;
              // clear its keys only then, or it would be credited twice.
              if (refunded && refQ.keys.length) { try { await clearRefKeys(kv, refQ.keys); } catch { /* keys retry next call */ } }
              if (failedReqs.length === nftReqs.length) {
                await kv.delete(evtKey);
                return J({ error: 'Mint queue unavailable — try again in a few seconds (nothing was charged).' }, 503);
              }
              // Partial success: the queued ones stand. Keep evtKey so a
              // retry of the same eventId is rejected as a replay; a retry
              // of autoMintNfts re-queues the rest (dedup skips the queued).
              refQ.keys.length = 0; // already cleared above when refunded
            }
          } else {
            await saveAccount(kv, acct);
          }
          if (refQ.keys.length) await clearRefKeys(kv, refQ.keys);
          // Jalur B referral: Free-rig accrual pays the referrer on top (5% first
          // 25 referees, 1% after — pct fixed at registration). One KV key per
          // credit; the referrer's balance picks it up on their next API call.
          if (out.extra && out.extra.freeAccrualMilli > 0 && acct.referredBy) {
            const link = await kv.get('reflink:' + wallet, 'json').catch(() => null);
            const pct = (link && link.pct) || 5;
            const milli = Math.floor(out.extra.freeAccrualMilli * pct / 100);
            if (milli > 0) {
              const referrer = String((link && link.referrer) || acct.referredBy).toLowerCase();
              await kv.put('refq:' + referrer + ':' + eventId, JSON.stringify({ from: wallet, milli, at: Date.now() }));
            }
          }
          if (STOCK_TYPES.includes(type)) await saveStock(kv, stock);
          return J({ ok: true, message: out.message, extra: out.extra || null, state: snapshot(acct), stock });
          };
          if (STOCK_TYPES.includes(type)) {
            return await withStockLock(env, async () => runEvent(await loadStock(kv)));
          }
          return await runEvent(await loadStock(kv));
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }

    // /api/migrate REMOVED 2026-12-01 (user decision): local saves are client-forgable, migration trusted them.
    // ---- deposit CLOSED (user 4 Des 06:44): external deposits are gone,
    // replaced by direct payment at purchase (/api/pay/info + /api/pay/submit
    // below). Both deposit endpoints answer 410 Gone (not 400) so old
    // clients stop retrying a flow that no longer exists.
    if (path === '/api/deposit/info' && method === 'GET') {
      return J({ error: 'Deposits are closed — pay directly when you buy (see /api/pay/info).' }, 410);
    }
    if (path === '/api/deposit/submit' && method === 'POST') {
      return J({ error: 'Deposits are closed — pay directly when you buy (see /api/pay/info).' }, 410);
    }
    // ---- Direct payment (user 4 Des 06:44): pay RPO on BSC straight at the
    // point of purchase (plot / land) — no deposit step. The player sends the
    // EXACT RPO price to the pay receiver; the Worker verifies the ERC20
    // Transfer on-chain and grants the item. One tx pays for exactly one
    // purchase (KV key pay:<txHash>). The credited RPO is spent by the normal
    // buy handler in the same mutation (net zero) — the item is never granted
    // without payment, and a failed purchase never consumes the tx (the
    // replay key is written only after the handler succeeds).
    if (path === '/api/pay/info' && method === 'GET') {
      const cfg = payConfig(env);
      if (!cfg) return J({ ok: false, error: 'direct pay not configured' }, 503);
      return J({
        ok: true,
        receiver: cfg.receiver,
        rpo: cfg.rpo,
        chainId: cfg.chainId,
        prices: PAY_PRICES,
        note: 'Send the EXACT RPO price to the receiver, then submit the tx hash. The Worker verifies the Transfer on-chain and grants the item. One tx pays for exactly one purchase.',
      });
    }
    if (path === '/api/pay/submit' && method === 'POST') {
      const { wallet, kind, txHash, message, signature, l1Address } = body;
      if (!wallet || !kind || !txHash || !message || !signature) return J({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return J({ error: 'bad wallet' }, 400);
      const priceRpo = PAY_PRICES[kind];
      if (priceRpo === undefined) return J({ error: 'Unknown purchase kind (plot-crop, plot-livestock, plot-mine, land-kecil, land-sedang, land-besar, land-prime, land-distrik).' }, 400);
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return J({ error: 'bad tx hash' }, 400);
      const m = /^RPO Game Bank pay: ([a-z-]+) (0x[0-9a-fA-F]{64})$/.exec(message);
      if (!m || m[1] !== kind || m[2].toLowerCase() !== txHash.toLowerCase()) return J({ error: 'bad message' }, 400);
      if (!verifySig(message, signature, wallet)) return J({ error: 'bad signature' }, 401);
      const cfg = payConfig(env);
      if (!cfg) return J({ error: 'direct pay not configured' }, 503);
      const w = wallet.toLowerCase();
      const payKey = 'pay:' + txHash.toLowerCase();
      const isLand = kind.startsWith('land-');
      const tier = isLand ? kind.slice(5) : null; // land-kecil -> kecil (LAND key)
      const plotKind = !isLand ? kind.slice(5) : null; // plot-crop -> crop
      try {
        return await withWalletLock(env, w, async () => {
          if (await kv.get(payKey)) return J({ error: 'payment already used (replay rejected)' }, 409);
          const ok = await verifyPayReceipt(env, w, txHash, kind);
          if (!ok) return J({ error: 'Payment not found on-chain (wrong tx, failed tx, wrong amount, or RPC unreachable) — check the tx hash and try again.' }, 400);
          const acct = await loadAccount(kv, w);
          tickState(acct, Date.now());
          // Credit the exact price, then run the normal buy handler — it
          // spends the same amount (net zero). The handler's own validation
          // (stock, caps, plot limits) still applies; on failure nothing is
          // saved and the tx is NOT consumed, so the player can retry it.
          acct.balance += M(priceRpo);
          const stock = await loadStock(kv);
          const run = async () => {
            let out;
            try {
              out = isLand
                ? EVENTS.buyLand(acct, { tier, l1Address: l1Address || '' }, Date.now(), { stock })
                : EVENTS.buyFarmPlot(acct, { kind: plotKind, l1Address: l1Address || '' }, Date.now(), { stock });
            } catch (e) {
              return J({ error: e.message || 'purchase rejected' }, 400);
            }
            // Replay key first (handler already succeeded in memory), then
            // persist the account. If the save fails, delete the key so the
            // tx stays reusable — a failed save must never consume a payment.
            try { await kv.put(payKey, JSON.stringify({ wallet: w, kind, at: Date.now() })); }
            catch { return J({ error: 'Wallet is busy — try again in a few seconds (nothing was charged).' }, 503); }
            try { await saveAccount(kv, acct); }
            catch { try { await kv.delete(payKey); } catch { /* key retry next call */ } return J({ error: 'Wallet is busy — try again in a few seconds (nothing was charged).' }, 503); }
            // NFT mint request (auto-mint): the request is already in the
            // account (saved above). A failed queue write keeps it there for
            // a later re-queue via autoMintNfts — the purchase itself stands
            // (the on-chain payment is already spent).
            const nftReq = out.extra && out.extra.nftMintRequest ? out.extra.nftMintRequest : null;
            if (nftReq) {
              try { await kv.put('nftmint:' + nftReq.id, JSON.stringify(nftReq)); }
              catch { /* request stays in the account for a later re-queue */ }
            }
            if (isLand) await saveStock(kv, stock);
            return J({ ok: true, kind, paidRpo: priceRpo, message: out.message, extra: out.extra || null, state: snapshot(acct), stock });
          };
          if (isLand) return await withStockLock(env, run);
          return await run();
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    // ---- Jalur B: rent a paid rig with USDT on BSC (testnet MockUSDT) ----
    // Mirrors /api/deposit/submit: the player signs the request, the Worker
    // verifies the USDT transfer on-chain, and one tx rents exactly once.
    // GET /api/rent/info — the client reads the receiver + USDT token +
    // prices from HERE (never hardcodes them): on mainnet the receiver is
    // the dedicated rent-receiver wallet (user 5 Des 03:47), on testnet the
    // deployer. The client and the Worker always agree on the receiver.
    if (path === '/api/rent/info' && method === 'GET') {
      const cfg = rentConfig(env);
      if (!cfg) return J({ ok: false, error: 'rentals not configured' }, 503);
      return J({
        ok: true,
        receiver: cfg.receiver,
        usdt: cfg.usdt,
        chainId: cfg.chainId,
        rents: RIG_RENT_USDT,
        note: 'Send the EXACT USDT rent to the receiver, then submit the tx hash. The Worker verifies the Transfer on-chain and grants the rig. One tx rents exactly once.',
      });
    }
    if (path === '/api/rent/submit' && method === 'POST') {
      const { wallet, tier, txHash, message, signature } = body;
      if (!wallet || !tier || !txHash || !message || !signature) return J({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return J({ error: 'bad wallet' }, 400);
      if (RIG_RENT_USDT[tier] === undefined) return J({ error: 'Unknown rig tier (paid rigs: junior, mini, lite, pro, max).' }, 400);
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return J({ error: 'bad tx hash' }, 400);
      const m = /^RPO Game Bank rent: (junior|mini|lite|pro|max) (0x[0-9a-fA-F]{64})$/.exec(message);
      if (!m || m[1] !== tier || m[2].toLowerCase() !== txHash.toLowerCase()) return J({ error: 'bad message' }, 400);
      if (!verifySig(message, signature, wallet)) return J({ error: 'bad signature' }, 401);
      const cfg = rentConfig(env);
      if (!cfg) return J({ error: 'rentals not configured' }, 503);
      const w = wallet.toLowerCase();
      const rentKey = 'rent:' + txHash.toLowerCase();
      try {
        return await withWalletLock(env, w, async () => {
          if (await kv.get(rentKey)) return J({ error: 'rental already credited (replay rejected)' }, 409);
          const ok = await verifyRentReceipt(env, w, txHash, tier);
          if (!ok) return J({ error: 'Rent payment not found on-chain (wrong tx, failed tx, wrong amount, or RPC unreachable) — check the tx hash and try again.' }, 400);
          const acct = await loadAccount(kv, w);
          tickState(acct, Date.now());
          const refQ = await creditRefQueue(kv, acct);
          const rig = (acct.rigs || {})[tier];
          if (rig && rig.end > Date.now()) return J({ error: 'You already have an active ' + tier + ' rental.' }, 400);
          // First paid rental? (Free/H1 rigs are isFree — they don't count.)
          // Only the FIRST paid rental of a referred player owes the referrer
          // a USDT commission (10% first 25 / 1% after, user 5 Des 03:47).
          const hadPaidRig = Object.values(acct.rigs || {}).some((r) => r && r.isFree === false);
          if (!acct.rigs) acct.rigs = {};
          const now = Date.now();
          acct.rigs[tier] = { start: now, end: now + RIG_CONTRACT_MS, lastClaim: now, isFree: false, totalClaimedMilli: 0 };
          acct.rep += RIG_REP[tier];
          await kv.put(rentKey, JSON.stringify({ wallet: w, tier, at: now }));
          await saveAccount(kv, acct);
          // Referral USDT commission (user 5 Des 03:47): record the obligation
          // (KV refcomm:<referrer>:<referee>) so it can be paid later FROM the
          // rent-receiver wallet — see GET /api/admin/ref-commissions. One
          // record per referee (first rental only). A failed write never
          // blocks the rental (the commission is reconstructible from the
          // rent tx + reflink).
          if (!hadPaidRig && acct.referredBy) {
            try {
              const referrer = String(acct.referredBy).toLowerCase();
              const commKey = 'refcomm:' + referrer + ':' + w;
              if (!(await kv.get(commKey))) {
                const link = await kv.get('reflink:' + w, 'json').catch(() => null);
                let usdtPct = link && typeof link.usdtPct === 'number' ? link.usdtPct : null;
                if (usdtPct === null) {
                  if (link && typeof link.pct === 'number') usdtPct = link.pct === 5 ? 10 : 1;
                  else {
                    const rc = (await kv.get('refcount:' + referrer, 'json').catch(() => null)) || 0;
                    usdtPct = rc <= 25 ? 10 : 1;
                  }
                }
                const rentUsd = RIG_RENT_USDT[tier];
                const commissionUsd = Math.round(rentUsd * usdtPct / 100 * 1e6) / 1e6;
                await kv.put(commKey, JSON.stringify({ referrer, referee: w, tier, rentUsd, pct: usdtPct, commissionUsd, payFrom: cfg.receiver, txHash: txHash.toLowerCase(), at: now, status: 'owed' }));
              }
            } catch { /* commission record failed — reconstructible, rental stands */ }
          }
          if (refQ.keys.length) await clearRefKeys(kv, refQ.keys);
          return J({ ok: true, tier, rentUsd: RIG_RENT_USDT[tier], dailyRpo: RIG_RATES[tier], endsAt: now + RIG_CONTRACT_MS, balance: R(acct.balance), state: snapshot(acct), message: '⛏️ ' + tier + ' rented for 10 days — mining ~' + RIG_RATES[tier] + ' RPO/day into your Game Bank. Collect anytime from the dashboard.' });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    // ---- Holder rig activation (user 5 Des 03:49 WIB): the PLAYER-facing
    // activate-rig flow. The player clicks "Free for holders" -> signs
    // 'RPO Game Bank holder activate: <wallet>' -> the WORKER calls the
    // holder oracle server-side (9 EVM tokens, H1 minimum) and activates
    // the free H1 rig immediately on a pass. Fail-closed: not a holder OR
    // oracle unreachable -> REJECTED (no rig, retry later). The admin
    // /api/admin/activate-rig stays for the operator / oracle script.
    if (path === '/api/holder/activate' && method === 'POST') {
      const { wallet, message, signature } = body;
      if (!wallet || !message || !signature) return J({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return J({ error: 'bad wallet' }, 400);
      const m = /^RPO Game Bank holder activate: (0x[0-9a-fA-F]{40})$/.exec(message);
      if (!m || m[1].toLowerCase() !== wallet.toLowerCase()) return J({ error: 'bad message' }, 400);
      if (!verifySig(message, signature, wallet)) return J({ error: 'bad signature' }, 401);
      const w = wallet.toLowerCase();
      // Server-side holder check FIRST (before the lock — no state is
      // touched until the check passes, so a rejected activation costs
      // nothing). Fail-closed: oracle unreachable -> 503, try again later.
      const st = await checkHolder(w, env);
      if (st.allFailed) return J({ error: 'Holder oracle unreachable (all chains down) — try again in a few minutes.' }, 503);
      if (!st.holder) return J({ error: 'Not a holder yet — hold the minimum of any one of UNI, ARB, OP, SHIB, BabyDoge, PEPE, WCT, SFP, ARKM in this wallet to unlock the free H1 rig.' + (st.errors.length ? ' (' + st.errors.length + ' chain(s) unreachable, retry shortly.)' : '') }, 403);
      try {
        return await withWalletLock(env, w, async () => {
          const acct = await loadAccount(kv, w);
          tickState(acct, Date.now());
          const now = Date.now();
          const rig = (acct.rigs || {}).h1;
          if (rig && rig.end > now) return J({ error: 'Active H1 rental already exists.' }, 409);
          if (rig && now <= rig.end) return J({ error: 'New activation must start after the previous H1 rental ends.' }, 400);
          if (!acct.rigs) acct.rigs = {};
          acct.rigs.h1 = { start: now, end: now + RIG_CONTRACT_MS, lastClaim: now, isFree: true, totalClaimedMilli: 0, source: 'oracle' };
          acct.rep += RIG_REP.h1;
          acct.holder = { tier: 'h1', checkedAt: st.checkedAt, qualifying: st.qualifying, errors: st.errors };
          await saveAccount(kv, acct);
          return J({ ok: true, tier: 'h1', dailyRpo: RIG_RATES.h1, endsAt: now + RIG_CONTRACT_MS, qualifying: st.qualifying, state: snapshot(acct), message: '⛏️ Free H1 activated for 10 days — mining ~' + RIG_RATES.h1 + ' RPO/day into your Game Bank. Balance is re-checked every 5 minutes — if it drops below the minimum, the rig stops.' });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    // ---- Jalur B: holder rig activation (H1 only — H5 deleted, user 4 Des) — called by the holder oracle ----
    // The oracle verifies the holder on-chain and calls ActivateFreeRig on L1,
    // then calls this endpoint so the Worker accrues the same rig into the Game
    // Bank. Admin-key only. startAt (unix ms) is a test hook to backdate a rental.
    if (path === '/api/admin/activate-rig' && method === 'POST') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const { wallet, tier, startAt } = body;
      if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) return J({ error: 'bad wallet' }, 400);
      if (tier !== 'h1') return J({ error: 'Only the H1 holder tier is activated here — paid rigs go through /api/rent/submit.' }, 400);
      const w = wallet.toLowerCase();
      const start = Number.isFinite(Number(startAt)) ? Number(startAt) : Date.now();
      if (start > Date.now() || start < Date.now() - RIG_CONTRACT_MS) return J({ error: 'bad startAt (must be within the last 10 days)' }, 400);
      try {
        return await withWalletLock(env, w, async () => {
          const acct = await loadAccount(kv, w);
          tickState(acct, Date.now());
          const rig = (acct.rigs || {})[tier];
          if (rig && rig.end > Date.now()) return J({ error: 'Active ' + tier + ' rental already exists.' }, 409);
          // REP-leak fix (audit 4 Des): a backdated startAt (up to 10 days ago) on an
          // EXPIRED rig minted +RIG_REP and ~10 days of RPO accrual per call with
          // no on-chain backing — repeatable in a tight loop. A new activation
          // must start AFTER the previous rental ends, so each activation is
          // one genuine 10-day rental.
          if (rig && start <= rig.end) return J({ error: 'New activation must start after the previous ' + tier + ' rental ends.' }, 400);
          if (!acct.rigs) acct.rigs = {};
          acct.rigs[tier] = { start, end: start + RIG_CONTRACT_MS, lastClaim: start, isFree: true, totalClaimedMilli: 0, source: 'oracle' };
          acct.rep += RIG_REP[tier];
          await saveAccount(kv, acct);
          return J({ ok: true, tier, dailyRpo: RIG_RATES[tier], endsAt: start + RIG_CONTRACT_MS, state: snapshot(acct), message: '⛏️ Free ' + tier.toUpperCase() + ' activated for 10 days — mining ~' + RIG_RATES[tier] + ' RPO/day into your Game Bank.' });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    // ---- admin: NFT mint queue (Item 3) ----
    // GET /api/admin/nft-queue — list every queued/minted/failed mint request
    // (KV prefix nftmint:). POST /api/admin/nft-queue/done — mark one
    // minted after the operator's RetroactiveMintBatch tx lands on L1 (the
    // tokenId must be confirmed via TokensByOwner — a null tokenId means the
    // mint was NOT verified, audit 22:22 finding 1). POST
    // /api/admin/nft-queue/fail — mark one failed when the on-chain mint
    // could not be verified, so the paid request is kept for re-mint/refund
    // instead of vanishing as minted. The operator script
    // (worker/process-nft-queue.mjs) drives all three.
    if (path === '/api/admin/nft-queue' && method === 'GET') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const list = await kv.list({ prefix: 'nftmint:' });
      const items = [];
      for (const k of list.keys) {
        const v = await kv.get(k.name, 'json').catch(() => null);
        if (v) items.push(v);
      }
      items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return J({ ok: true, queued: items.filter((x) => x.status === 'queued').length, failed: items.filter((x) => x.status === 'failed').length, items });
    }
    if (path === '/api/admin/nft-queue/done' && method === 'POST') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const { id, tokenId, txHash } = body;
      if (!id || typeof id !== 'string') return J({ error: 'bad id' }, 400);
      // A mint is only confirmed by a real token id from TokensByOwner —
      // a null/empty tokenId means the on-chain mint was NOT verified, so
      // the request must stay out of the minted state (audit 22:22).
      if (!tokenId || typeof tokenId !== 'string' || !tokenId.trim()) return J({ error: 'tokenId is required — the mint was not verified on-chain' }, 400);
      const key = 'nftmint:' + id;
      const req = await kv.get(key, 'json').catch(() => null);
      if (!req) return J({ error: 'request not found' }, 404);
      if (req.status === 'minted') return J({ ok: true, already: true, request: req });
      req.status = 'minted';
      req.tokenId = tokenId.trim();
      req.txHash = txHash || null;
      req.mintedAt = Date.now();
      // A request that failed verification once can still be completed
      // after the operator re-verifies it — clear the failure record.
      delete req.failedReason;
      delete req.failedAt;
      await kv.put(key, JSON.stringify(req));
      return J({ ok: true, request: req });
    }
    if (path === '/api/admin/nft-queue/fail' && method === 'POST') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const { id, reason } = body;
      if (!id || typeof id !== 'string') return J({ error: 'bad id' }, 400);
      const key = 'nftmint:' + id;
      const req = await kv.get(key, 'json').catch(() => null);
      if (!req) return J({ error: 'request not found' }, 404);
      if (req.status === 'minted') return J({ ok: true, already: true, request: req });
      req.status = 'failed';
      req.failedReason = (typeof reason === 'string' && reason.trim()) ? reason.trim().slice(0, 300) : null;
      req.failedAt = Date.now();
      await kv.put(key, JSON.stringify(req));
      return J({ ok: true, request: req });
    }
    // ---- admin: referral USDT commissions (user 5 Des 03:47) ----
    // GET /api/admin/ref-commissions — list every recorded commission
    // obligation (KV prefix refcomm:). POST /api/admin/ref-commissions/paid
    // — mark one paid after the operator sends the USDT from the
    // rent-receiver wallet (payFrom) and records the payout tx hash, so it
    // is never paid twice. The commission is 10% (referrer's first 25
    // referees) / 1% (after) of the referee's FIRST paid rental only.
    if (path === '/api/admin/ref-commissions' && method === 'GET') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const list = await kv.list({ prefix: 'refcomm:' });
      const items = [];
      for (const k of list.keys) {
        const v = await kv.get(k.name, 'json').catch(() => null);
        if (v) items.push(v);
      }
      items.sort((a, b) => (a.at || 0) - (b.at || 0));
      const owed = items.filter((x) => x.status === 'owed');
      const owedTotal = Math.round(owed.reduce((s, x) => s + (x.commissionUsd || 0), 0) * 1e6) / 1e6;
      return J({ ok: true, owed: owed.length, owedTotalUsd: owedTotal, paid: items.filter((x) => x.status === 'paid').length, items });
    }
    if (path === '/api/admin/ref-commissions/paid' && method === 'POST') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const { referrer, referee, txHash } = body;
      if (!referrer || !referee || typeof referrer !== 'string' || typeof referee !== 'string') return J({ error: 'bad referrer/referee' }, 400);
      if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) return J({ error: 'payout txHash is required (0x + 64 hex)' }, 400);
      const key = 'refcomm:' + referrer.toLowerCase() + ':' + referee.toLowerCase();
      const rec = await kv.get(key, 'json').catch(() => null);
      if (!rec) return J({ error: 'commission not found' }, 404);
      if (rec.status === 'paid') return J({ ok: true, already: true, record: rec });
      rec.status = 'paid';
      rec.paidTxHash = txHash.toLowerCase();
      rec.paidAt = Date.now();
      await kv.put(key, JSON.stringify(rec));
      return J({ ok: true, record: rec });
    }
    // ---- Jalur B: referral code registry (RPO bonus) ----
    // The site's ref codes (RPO-XXXXXX) are random, not wallet addresses, so the
    // Worker keeps the code -> wallet registry. The bonus pct is fixed at
    // registration (5% for the referrer's first 25 referees, 1% after).
    if (path === '/api/referral/register' && method === 'POST') {
      const { session, code, referredBy } = body;
      const wallet = await getSessionWallet(kv, session);
      if (!wallet) return J({ error: 'invalid session — connect your wallet again' }, 401);
      const c = String(code || '').trim();
      if (!/^[A-Za-z0-9-]{4,20}$/.test(c)) return J({ error: 'bad referral code' }, 400);
      try {
        return await withWalletLock(env, wallet, async () => {
          const existing = await kv.get('ref:' + c, 'json').catch(() => null);
          if (existing && String(existing).toLowerCase() !== wallet) return J({ error: 'Referral code already taken.' }, 409);
          await kv.put('ref:' + c, JSON.stringify(wallet));
          const acct = await loadAccount(kv, wallet);
          tickState(acct, Date.now());
          let referrer = null, pct = null;
          const rb = String(referredBy || '').trim();
          if (rb && rb !== c) {
            const refWallet = await kv.get('ref:' + rb, 'json').catch(() => null);
            if (refWallet && String(refWallet).toLowerCase() !== wallet) {
              referrer = String(refWallet).toLowerCase();
              if (!acct.referredBy) {
                // Race fix (audit 4 Des): two referees of the same referrer
                // registering at once would both read the same count and one
                // increment would be lost — increment under the REFERRER's
                // lock so the count is exact. (Nested lock is safe here: the
                // referrer lock is a leaf — nothing else is acquired while
                // holding it, so no lock-order cycle is possible.)
                const count = await withWalletLock(env, referrer, async () => {
                  const c = (await kv.get('refcount:' + referrer, 'json').catch(() => null)) || 0;
                  await kv.put('refcount:' + referrer, JSON.stringify(c + 1));
                  return c;
                });
                pct = count < 25 ? 5 : 1;
                // USDT commission pct (user 5 Des 03:47): 10% for the
                // referrer's first 25 referees, 1% after — same threshold as
                // the RPO pct, different rate. Stored now so the commission
                // on the referee's first rental is exact even if the RPO
                // pct changes later. Paid from the rent-receiver wallet.
                const usdtPct = count < 25 ? 10 : 1;
                await kv.put('reflink:' + wallet, JSON.stringify({ referrer, pct, usdtPct }));
                acct.referredBy = referrer;
              } else {
                const link = await kv.get('reflink:' + wallet, 'json').catch(() => null);
                pct = (link && link.pct) || 5;
                referrer = acct.referredBy;
              }
            }
            acct.referredByCode = rb;
          }
          await saveAccount(kv, acct);
          return J({ ok: true, code: c, referredBy: referrer, pct, message: referrer ? 'Referral linked — your referrer earns ' + pct + '% of your Free-rig mining on top.' : 'Referral code registered.' });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    // ---- withdrawal: fresh per-action signature, min 1,000 RPO + min 150 REP, payout RECORD only ----
    // Race protection: the whole handler runs under the wallet's Durable
    // Object lock (see withWalletLock) + permanent wdEvt replay guard.
    // Parallel WDs for one wallet are serialized, so a burst can no
    // longer drain the balance more than once. (User 4 Des 07:13 WIB:
    // no 7-day cooldown — REP is the only gate: each WD consumes 150 REP,
    // so the player must re-earn 150 REP before the next WD.)
    if (path === '/api/withdraw' && method === 'POST') {
      const { wallet, amount, message, signature, eventId } = body;
      if (!wallet || !amount || !message || !signature || !eventId) return J({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return J({ error: 'bad wallet' }, 400);
      const amt = Math.floor(Number(amount));
      if (!Number.isInteger(amt) || amt < MIN_WITHDRAW_RPO) return J({ error: 'Minimum withdrawal is ' + MIN_WITHDRAW_RPO + ' RPO.' }, 400);
      // M1 (audit 2 Des): cap the NET at the vault's per-payout cap. A bigger net
      // would sign fine but the vault always reverts, stranding the player's funds.
      const feeRpoEarly = Math.floor(amt * WD_FEE_PCT);
      if (amt - feeRpoEarly > MAX_WITHDRAW_NET_RPO) return J({ error: 'Maximum withdrawal is ' + MAX_WITHDRAW_NET_RPO + ' RPO net (about 51,546 RPO gross). Withdraw in smaller amounts.' }, 400);
      const m = /^RPO Game Bank withdraw: (\d+) RPO to (0x[0-9a-fA-F]{40}), ([A-Za-z0-9_-]{8,64})$/.exec(message);
      if (!m || Number(m[1]) !== amt || m[2].toLowerCase() !== wallet.toLowerCase() || m[3] !== eventId) return J({ error: 'bad message' }, 400);
      if (!verifySig(message, signature, wallet)) return J({ error: 'bad signature' }, 401);
      const w = wallet.toLowerCase();
      try {
        return await withWalletLock(env, w, async () => {
          const acct = await loadAccount(kv, w);
          const refQ = await creditRefQueue(kv, acct);
          tickState(acct, Date.now());
          // Anti-Sybil (user 4 Des 06:59 WIB): WD needs min 150 REP — REP is
          // non-transferable, earned per wallet, so every wallet must grind
          // ~10 diligent days before it can withdraw at all.
          if (acct.rep < MIN_WITHDRAW_REP) return J({ error: 'You need min 150 REP to withdraw. Your REP: ' + acct.rep + ' REP — earn it from login streak (+1/day), daily missions (+1/day), check-in (+1/day), quiz (+1/day), quest (+1/day), fishing (max 1/day), harvest (+1, max 2/day) and house (+1/day, max 10/day).' }, 400);
          if (acct.balance < M(amt)) return J({ error: 'Not enough RPO in the Game Bank. Balance: ' + fmtRpo(acct.balance) + ' RPO.' }, 400);
          const evtKey = 'evt:' + w + ':' + eventId;
          if (await kv.get(evtKey)) return J({ error: 'withdrawal already processed (replay rejected)' }, 409);
          const wdEvtKey = 'wdEvt:' + w + ':' + eventId;
          if (await kv.get(wdEvtKey)) return J({ error: 'withdrawal already processed (replay rejected)' }, 409);
          await kv.put(evtKey, '1', { expirationTtl: 604800 });
          acct.balance -= M(amt);
          // Anti-Sybil (user 4 Des 07:02 WIB): 150 REP is CONSUMED per WD —
          // the player must re-earn 150 REP before the next WD. This runs in
          // the same DO-locked section as the balance deduction and is saved
          // by the same saveAccount() call, so the RPO + REP deductions are
          // atomic: two parallel WDs can never spend the same 150 REP twice
          // (the second one hits the REP gate).
          acct.rep -= MIN_WITHDRAW_REP;
          const feeRpo = Math.floor(amt * WD_FEE_PCT); // 3% fee, whole RPO, rounded down — borne by the player
          const netRpo = amt - feeRpo;
          const id = uid();
          const payout = { id, wallet: w, amount: netRpo, grossAmount: amt, fee: feeRpo, repSpent: MIN_WITHDRAW_REP, status: 'queued', createdAt: Date.now(), txHash: null, eventId };
          // Auto-WD: sign the vault claim so the player can collect on-chain
          // with no team review. Falls back to manual (no vaultClaim) if the
          // vault is not configured yet.
          const vaultClaim = await signVaultClaim(env, w, netRpo, id);
          if (vaultClaim) payout.vaultClaim = vaultClaim;
          // Atomicity (REP audit 4 Des): the payout record, the wdEvt replay
          // guard and the account save are separate KV writes — if the save
          // below throws, the payout would be queued while the balance AND
          // the 150 REP were never deducted (a free payout). Compensate: on a
          // save failure, remove the payout + guards so nothing is payable
          // and the client can retry with the same eventId.
          try {
            await kv.put('payout:' + id, JSON.stringify(payout));
            await kv.put(wdEvtKey, id);
            const idx = (await kv.get('payouts:index', 'json').catch(() => null)) || [];
            idx.unshift(id);
            await kv.put('payouts:index', JSON.stringify(idx.slice(0, 500)));
            await saveAccount(kv, acct);
          } catch (saveErr) {
            try { await kv.delete('payout:' + id); } catch { /* best effort */ }
            try { await kv.delete(wdEvtKey); } catch { /* best effort */ }
            try { await kv.delete(evtKey); } catch { /* best effort */ }
            try {
              const idx2 = (await kv.get('payouts:index', 'json').catch(() => null)) || [];
              await kv.put('payouts:index', JSON.stringify(idx2.filter((x) => x !== id).slice(0, 500)));
            } catch { /* best effort */ }
            throw saveErr;
          }
          if (refQ.keys.length) await clearRefKeys(kv, refQ.keys);
          const msg = (vaultClaim
            ? 'Withdrawal authorized: ' + fmtRpo(M(amt)) + ' RPO (3% fee ' + fmtRpo(M(feeRpo)) + ' RPO, you receive ' + fmtRpo(M(netRpo)) + ' RPO). Submit the vault claim from the dashboard to receive it on-chain — no team review needed.'
            : 'Withdrawal queued: ' + fmtRpo(M(amt)) + ' RPO (3% fee ' + fmtRpo(M(feeRpo)) + ' RPO, you receive ' + fmtRpo(M(netRpo)) + ' RPO). Payout ID ' + id + ' — the team funds payouts manually; check status on the Bank card.')
            + ' 150 REP used (your REP now ' + acct.rep + ' REP — earn 150 REP again for your next WD).';
          return J({ ok: true, payout, balance: R(acct.balance), state: snapshot(acct), message: msg });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }

    // ---- admin: mark a payout paid / cancelled (cancel refunds) ----
    if (path === '/api/admin/payout' && method === 'POST') {
      if (!isAdmin(request, env, body)) return J({ error: 'unauthorized' }, 401);
      const { payoutId, decision, txHash } = body;
      if (!payoutId || !['paid', 'cancelled'].includes(decision)) return J({ error: 'bad request' }, 400);
      const p = await kv.get('payout:' + payoutId, 'json').catch(() => null);
      if (!p) return J({ error: 'payout not found' }, 404);
      if (p.status !== 'queued') return J({ error: 'payout already ' + p.status }, 409);
      try {
        return await withWalletLock(env, p.wallet, async () => {
          const fresh = await kv.get('payout:' + payoutId, 'json').catch(() => null);
          if (!fresh || fresh.status !== 'queued') return J({ error: 'payout already ' + (fresh ? fresh.status : 'gone') }, 409);
          // Double-pay guard (user 4 Des 07:21 WIB — audit REP 4 Des): a payout
          // with a signed vault claim can be submitted on-chain by the player
          // at ANY time (the claim has no expiry). Cancelling would refund
          // RPO+REP while the vault would still pay, and marking it paid
          // manually would pay twice. BOTH decisions are refused while the
          // claim is outstanding — the claim pays automatically via
          // /api/payout/claim-confirm. This is checked BEFORE the burst /
          // usedPayout checks, so there is no check-then-act window where a
          // claim submitted mid-cancel could still double-pay.
          // No on-chain revoke: the vault has no revoke function, and adding
          // one would need a vault redeploy + migration of the float +
          // re-signing of queued claims (signatures are bound to the vault
          // address). Refusing here closes the hole with zero contract risk.
          // The player always holds a valid claim and can collect anytime, so
          // nothing is stranded; the race/burst path is already closed by the
          // DO lock + replay guard, so genuine duplicate vault-claim payouts
          // should not occur. (The usedPayout check below stays as
          // defense-in-depth for manual-mode payouts.)
          if (fresh.vaultClaim) {
            return J({ error: 'Payout has a signed vault claim — the player can submit it on-chain at any time. ' + (decision === 'cancelled'
              ? 'Cancelling would refund RPO+REP while the vault would still pay (double-pay). Do not cancel; the claim pays automatically.'
              : 'It pays automatically from the vault on-chain. Do not pay manually; wait for the player to submit the claim.') }, 409);
          }
          if (decision === 'paid') {
            const rows = await allPayouts(kv);
            const burst = rows.some((r) => r.id !== fresh.id && r.status === 'queued' && r.wallet === fresh.wallet && r.amount === fresh.amount && Math.abs((r.createdAt || 0) - (fresh.createdAt || 0)) <= 60000);
            if (burst) return J({ error: 'Burst detected: another queued payout for this wallet+amount was created within 60s — review duplicates first (cancel the extras, do not pay the cluster).' }, 409);
          }
          fresh.status = decision;
          if (decision === 'paid' && txHash) fresh.txHash = String(txHash).slice(0, 100);
          if (decision === 'cancelled') {
            // M3 (audit 2 Des): never refund a payout that was already paid
            // on-chain — that is a double-pay. Fail-closed if the RPC is down.
            const used = await vaultPayoutUsed(env, fresh.id);
            if (used === null) return J({ error: 'Cannot verify on-chain payout status (BSC RPC unreachable) — try again in a moment, do not cancel blind.' }, 502);
            if (used) return J({ error: 'Payout already paid on-chain — cannot cancel or refund. Mark it paid instead.' }, 409);
            const acct = await loadAccount(kv, fresh.wallet);
            acct.balance += M(fresh.grossAmount || fresh.amount); // refund the full gross — the fee is only kept when actually paid
            // REP-leak fix (audit 4 Des): a cancelled WD used to keep the 150 REP
            // it consumed — the player lost REP through no fault of their own.
            // Refund exactly what this payout spent (old payouts have no
            // repSpent field, so they refund 0 — they never spent REP).
            acct.rep += (Number.isFinite(Number(fresh.repSpent)) ? Math.max(0, Math.floor(Number(fresh.repSpent))) : 0);
            await saveAccount(kv, acct);
          }
          await kv.put('payout:' + payoutId, JSON.stringify(fresh));
          return J({ ok: true, payout: fresh });
        });
      } catch { return J({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }

    return J({ error: 'not found' }, 404);
  },
};
