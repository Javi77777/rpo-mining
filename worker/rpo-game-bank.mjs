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
// balance (min 1,000 RPO) — and even then only create a PAYOUT RECORD.
// There is NO automatic on-chain payment and NO payout private key
// anywhere in this Worker. A human funds payouts (see /admin/payouts).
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
// BANK INTEREST: NOT implemented here. The in-game bank's 0.5%/day
// interest is still an open user decision (1 Des); the server moves
// deposits/withdrawals with no interest until the user decides.
//
// SCOPE (phase 1): game.html only. Earn on index.html (check-in / quiz /
// quests) is NOT wired yet — but the event table is generic (type +
// per-type validation), so Earn events can be added later as new types.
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
//   payouts:index            [payout ids, newest first]
import { ethers } from 'ethers';

const DAY = 86400000, HOUR = 3600000, MIN = 60000;
const M = (rpo) => Math.round(rpo * 1000);          // RPO float -> milli-RPO int
const R = (milli) => milli / 1000;                   // milli-RPO int -> RPO float
const MIN_WITHDRAW_RPO = 1000;

/* ---------- static economy (mirrors game.html — FINAL, user 1 Des) ---------- */
const LAND = {
  kecil:  { level: 1,  price: 67500,    yield: 450 },
  sedang: { level: 5,  price: 337500,   yield: 2400 },
  besar:  { level: 10, price: 1350000,  yield: 10140 },
  prime:  { level: 15, price: 6750000,  yield: 55800 },
  distrik:{ level: 20, price: 33750000, yield: 306900 },
};
const HOUSE = {
  buildCost: 1500, mats: { wood: 10, stone: 5, brick: 2, cement: 1 },
  baseYield: 20, baseRep: 2, yieldPerLevel: 15, repPerLevel: 1, maxLevel: 5,
  upgradeCost: { 2: 1000, 3: 2500, 4: 5000, 5: 10000 },
};
const MATS = {
  wood: 50, stone: 100, brick: 150, cement: 200, glass: 250, steel: 300,
  sand: 30, paint: 80, pipe: 180, iron: 350, copper: 400, marble: 500,
  fertilizer: 200, water: 100,
};
const CROPS = {
  corn:       { seed: 50,   sell: 374.5, hours: 168 },
  carrot:     { seed: 100,  sell: 428,   hours: 168 },
  tomato:     { seed: 150,  sell: 481.5, hours: 168 },
  strawberry: { seed: 400,  sell: 749,   hours: 168 },
  pumpkin:    { seed: 1000, sell: 1391,  hours: 168 },
};
const ANIMALS = {
  chicken: { price: 225,   perDay: 2.5, feed: 0.25 },
  goat:    { price: 2250,  perDay: 25,  feed: 2.5 },
  sheep:   { price: 2070,  perDay: 23,  feed: 2.3 },
  cow:     { price: 22500, perDay: 250, feed: 25 },
};
const FARM_BUILD = {
  cottage: { mats: { wood: 10 } },
  barn:    { mats: { wood: 5, stone: 2 } },
  bed:     { mats: { wood: 5 } },
};
const FARM_PLOT_PRICE = 1000, FARM_PLOT_SELLBACK = 900;
const FARM_BEDS_PER_PLOT = 5;
const LIVESTOCK_VALUE_CAP_PER_PLOT = 33000, CROP_VALUE_CAP_PER_PLOT = 33000;
const ANIMAL_TREAT = 50, ANIMAL_SICK_AFTER = 7 * DAY, ANIMAL_DIE_AFTER = 7 * DAY;
const ANIMAL_FEED_SICK_AFTER = 3 * DAY, ANIMAL_FEED_DIE_AFTER = 7 * DAY;
const TREAT_FEED_GRACE = 1 * HOUR, CROP_WITHER_AFTER = 24 * HOUR;
const ROBOT_RENT = 300, ROBOT_DAYS = 10;
const WORKER_HIRE = 300, WORKER_MAX = 5, WORKER_PAY = 10, WORKER_HEAL = 100;
const FISH_PASS = { price: 15, casts: 3, odds: [{ w: '500g', p: 0.50, rpo: 2 }, { w: '1kg', p: 0.40, rpo: 5 }, { w: '3kg', p: 0.07, rpo: 15 }, { w: '7kg', p: 0.03, rpo: 25 }] };
const MINE_PAY = 10;
const CRAFT_TIERS = [
  { amount: 100, days: 3 }, { amount: 500, days: 3 }, { amount: 1000, days: 4 },
  { amount: 5000, days: 5 }, { amount: 25000, days: 7 },
];
const PETS = { cat: 200, dog: 300 };
const MEALS = { meal: { price: 25, hunger: 40, name: 'Meal' }, feast: { price: 60, hunger: 100, happy: 5, name: 'Feast' } };
const DEMO_LISTINGS = {
  dl1: { tier: 'kecil',  price: 60750 },
  dl2: { tier: 'sedang', price: 270000 },
  dl3: { tier: 'besar',  price: 1215000 },
};
const FRIENDS = ['fr1', 'fr2', 'fr3'];
const GUILDS = ['g1', 'g2', 'g3'];
const ACT_CD = { fishing: 1 * MIN, mining: 5 * MIN, petcare: 2 * MIN };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-admin-key' } });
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
// Game day in Asia/Jakarta (WIB) — caps/missions reset at midnight WIB.
function gameDate(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}
function gameHour(ts = Date.now()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false }).format(new Date(ts)));
}

/* ---------- account state ---------- */
function freshDay(date) {
  return { date, fishing: 0, mining: 0, farming: 0, cooking: 0, cookingSlots: [], petcare: 0, fishPasses: 0, trading: 0, delivery: 0, fishCasts: 0 };
}
function freshFarm() {
  const animals = {};
  Object.keys(ANIMALS).forEach((k) => { animals[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0, fedLog: [] }; });
  return { owned: false, plots: 0, robots: [], crops: [], animals, workers: [], workerLast: Date.now(), built: { cottage: false, barn: false, beds: [] } };
}
function freshAccount(wallet) {
  const today = gameDate();
  return {
    wallet, createdAt: Date.now(), migrated: null,
    balance: 0, rep: 0, happiness: 50, bankDeposited: 0, lastWithdrawAt: 0,
    hunger: 100, health: 100, sick: false, lastSeen: Date.now(),
    land: [], inventory: {}, meals: 0, feasts: 0, pets: [], skills: [],
    guild: null, guildRepClaimed: false, visited: {}, parkAt: 0,
    day: freshDay(today),
    missions: { date: today, collect: false, buyMat: false, claimed: {} },
    act: {}, tradeOrder: null, deliveryJob: null, craftOrder: null,
    farm: freshFarm(), streak: 0, lastLogin: null, demoBought: [],
  };
}
// Defensive shape repair for adopted/migrated states (mirrors ensureFarm()).
function ensureFarmShape(acct) {
  if (!acct.farm) acct.farm = freshFarm();
  const f = acct.farm;
  if (!Array.isArray(f.crops)) f.crops = [];
  if (!Array.isArray(f.robots)) f.robots = [];
  if (!Array.isArray(f.workers)) f.workers = [];
  if (!f.built) f.built = { cottage: false, barn: false, beds: [] };
  if (!f.animals) f.animals = {};
  Object.keys(ANIMALS).forEach((k) => {
    if (!f.animals[k]) f.animals[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0, fedLog: [] };
    if (!Array.isArray(f.animals[k].fedLog)) f.animals[k].fedLog = f.animals[k].lastFed ? [f.animals[k].lastFed] : [];
    if (!Array.isArray(f.animals[k].born)) f.animals[k].born = Array(f.animals[k].count || 0).fill(f.animals[k].lastCollect || Date.now());
  });
  const bedCap = (f.plots || 0) * FARM_BEDS_PER_PLOT;
  if (!Array.isArray(f.built.beds) || f.built.beds.length !== bedCap) {
    const old = Array.isArray(f.built.beds) ? f.built.beds : [];
    f.built.beds = Array.from({ length: bedCap }, (_, i) => !!old[i]);
  }
  if (!f.workerLast) f.workerLast = Date.now();
  // hiredAt (1 Des): old workers were paid up to the last collect, so backfill to workerLast.
  for (const w of f.workers) if (!w.hiredAt) w.hiredAt = f.workerLast;
  f.owned = (f.plots || 0) > 0;
}
function farmPlots(acct) { return acct.farm.plots || 0; }
function livestockCap(acct) { return farmPlots(acct) * LIVESTOCK_VALUE_CAP_PER_PLOT; }
function cropCap(acct) { return farmPlots(acct) * CROP_VALUE_CAP_PER_PLOT; }
function livestockValue(acct) {
  return Object.keys(ANIMALS).reduce((s, k) => s + ((acct.farm.animals[k] || {}).count || 0) * ANIMALS[k].price, 0);
}
function cropCost(k) { return CROPS[k].seed + 300; }
function growingCropValue(acct) {
  return (acct.farm.crops || []).reduce((s, g) => s + (g.qty || 1) * cropCost(g.crop), 0);
}
function yieldMult(acct) {
  let m = 1 + (acct.happiness / 1000);
  if (acct.guild) m *= 1.05;
  return m;
}
function plotRate(p) {
  // House fix (user 1 Des): a house is built ON the plot next to the shop,
  // so its yield ADDS to the land yield instead of replacing it. Before,
  // building a house on a 450/day plot dropped its income to 20/day — the
  // house was a trap, which is why it was effectively dead (only reachable
  // on empty old-save plots). Now: kecil shop 450 + Lv1 house 20 = 470/day.
  if (p.building === 'house') {
    const L = p.houseLevel || 1;
    return LAND[p.tier].yield + HOUSE.baseYield + (L - 1) * HOUSE.yieldPerLevel;
  }
  return LAND[p.tier].yield;
}
function plotRepRate(p) {
  if (p.building === 'house') {
    const L = p.houseLevel || 1;
    return HOUSE.baseRep + (L - 1) * HOUSE.repPerLevel;
  }
  return 0;
}
// Pending land earnings — same float math as game.html pendingEarnings(), floored once.
function pendingEarnings(acct, now) {
  const m = yieldMult(acct);
  let rpo = 0, rep = 0;
  for (const p of acct.land) {
    const days = Math.min(7, (now - (p.lastCollect || now)) / DAY);
    if (days <= 0) continue;
    rpo += plotRate(p) * days * m;
    rep += plotRepRate(p) * days;
  }
  return { rpo: Math.floor(rpo), rep: Math.floor(rep) };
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
function sellbackPrice(k, sick) { return ANIMALS[k].price * 0.9 - (sick ? ANIMAL_TREAT : 0); }
function cropSellback(k) { return Math.round(cropCost(k) * 0.9 * 100) / 100; }
function matsValue(mats) { let v = 0; for (const k in mats) v += mats[k] * (MATS[k] || 0); return v; }
function hasMats(acct, mats) { for (const k in mats) if ((acct.inventory[k] || 0) < mats[k]) return false; return true; }
function useMats(acct, mats) { for (const k in mats) acct.inventory[k] = (acct.inventory[k] || 0) - mats[k]; }
function activeRobots(acct, now) { return (acct.farm.robots || []).filter((r) => r.until > now); }
function robotOnPlot(acct, p, now) { return activeRobots(acct, now).find((r) => r.plot === p) || null; }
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
function pay(acct, milli, what) {
  need(Number.isInteger(milli) && milli >= 0, 'bad amount');
  need(acct.balance >= milli, 'Not enough RPO. ' + (what || '') + ' Need ' + fmtRpo(milli) + ' RPO.');
  acct.balance -= milli;
}
function levelFromREP(rep) { return Math.min(20, Math.floor(rep / 50) + 1); }

/* ---------- server tick: day rollover + farm neglect (mirrors game.html tick/farmTick) ---------- */
function robotTick(acct, now) {
  const bots = activeRobots(acct, now);
  if (!bots.length) return;
  // 1) feed livestock (shared barn — any active robot tends it)
  let cost = 0; const types = [];
  for (const k of Object.keys(ANIMALS)) {
    const st = acct.farm.animals[k];
    if (!st || !st.count) continue;
    if (now - (st.lastFed || st.lastCollect || now) >= DAY) { cost += M(feedEach(k)) * st.count; types.push(k); }
  }
  if (types.length && acct.balance >= cost) {
    acct.balance -= cost;
    for (const k of types) {
      const st = acct.farm.animals[k];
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
    if (!robotOnPlot(acct, Math.floor(g.bed / FARM_BEDS_PER_PLOT), now)) continue;
    const c = CROPS[g.crop], qty = g.qty || 1;
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    acct.balance += M(c.sell * qty);
    acct.rep += 1;
  }
}
function farmTick(acct, now) {
  robotTick(acct, now);
  // worker hunger: -40/day; at 0 the worker gets sick
  for (const w of acct.farm.workers) {
    const days = (now - (w.hungerAt || now)) / DAY;
    if (days > 0) {
      w.hunger = Math.max(0, w.hunger - 40 * days);
      w.hungerAt = now;
      if (w.hunger <= 0 && !w.sick) w.sick = true;
    }
  }
  if (workingWorkers(acct).length === 0) acct.farm.workerLast = now;
  // crops wither 24h after they are ready
  for (const g of acct.farm.crops) {
    if (!g.withered && CROPS[g.crop]) {
      if (!g.readyAt) g.readyAt = g.plantedAt + CROPS[g.crop].hours * HOUR;
      if (now >= g.readyAt + CROP_WITHER_AFTER) g.withered = true;
    }
  }
  // animals: sick if produce uncollected >7d OR unfed 3d; die if sick 7d OR unfed 7d
  for (const k of Object.keys(ANIMALS)) {
    const st = acct.farm.animals[k];
    if (!st || !st.count) continue;
    const lastFed = st.lastFed || st.lastCollect || now;
    if (now - lastFed >= ANIMAL_FEED_DIE_AFTER) {
      st.count = 0; st.sick = false; st.sickSince = 0; st.lastCollect = 0; st.born = []; st.lastFed = 0; st.treatedAt = 0; st.fedLog = [];
      continue;
    }
    if (st.sick) {
      if (now - (st.sickSince || now) >= ANIMAL_DIE_AFTER) {
        st.count = 0; st.sick = false; st.sickSince = 0; st.lastCollect = 0; st.born = []; st.lastFed = 0; st.treatedAt = 0; st.fedLog = [];
      }
    } else if (now - lastFed >= ANIMAL_FEED_SICK_AFTER && now - (st.treatedAt || 0) >= TREAT_FEED_GRACE) {
      st.sick = true;
      st.sickSince = lastFed + ANIMAL_FEED_SICK_AFTER;
    } else if (now - (st.lastCollect || now) > ANIMAL_SICK_AFTER) {
      st.sick = true;
      st.sickSince = (st.lastCollect || now) + ANIMAL_SICK_AFTER;
    }
  }
}
function tickState(acct, now) {
  ensureFarmShape(acct);
  // Player vitals (audit #5 fix, user 1 Des): old accounts have no vitals —
  // backfill full health and start the clock now (no instant sickness).
  if (acct.hunger === undefined) { acct.hunger = 100; acct.health = 100; acct.sick = false; acct.lastSeen = now; }
  // Hunger/health decay over real time — exact mirror of game.html tick():
  // hunger -1 per 10 min; health -5/hour while starving; sick at health <= 50.
  const mins = (now - (acct.lastSeen || now)) / MIN;
  if (mins > 0) {
    acct.hunger = Math.max(0, acct.hunger - mins / 10);
    if (acct.hunger <= 0) acct.health = Math.max(0, acct.health - (mins / 60) * 5);
    if (acct.health <= 50 && acct.health > 0) acct.sick = true;
    if (acct.health <= 0) acct.health = 0;
  }
  acct.lastSeen = now;
  // day rollover (WIB): new day -> streak + login REP, fresh counters + missions
  const today = gameDate(now);
  if (acct.day.date !== today) {
    const yday = gameDate(now - DAY);
    acct.streak = (acct.lastLogin === yday) ? acct.streak + 1 : 1;
    acct.rep += 2;
    acct.lastLogin = today;
    acct.day = freshDay(today);
    acct.missions = { date: today, collect: false, buyMat: false, claimed: {} };
  }
  farmTick(acct, now);
}

/* ---------- public snapshot (what the client renders from) ---------- */
function snapshot(acct) {
  return {
    wallet: acct.wallet,
    balance: R(acct.balance), rep: acct.rep, happiness: acct.happiness,
    hunger: Math.round(acct.hunger ?? 100), health: Math.round(acct.health ?? 100), sick: !!acct.sick,
    bankDeposited: R(acct.bankDeposited),
    land: acct.land, inventory: acct.inventory, meals: acct.meals, feasts: acct.feasts,
    pets: acct.pets, skills: acct.skills, guild: acct.guild, guildRepClaimed: acct.guildRepClaimed,
    visited: acct.visited || {}, parkAt: acct.parkAt || 0,
    day: acct.day, missions: acct.missions, act: acct.act,
    tradeOrder: acct.tradeOrder, deliveryJob: acct.deliveryJob, craftOrder: acct.craftOrder,
    farm: acct.farm, streak: acct.streak, lastLogin: acct.lastLogin,
    demoBought: acct.demoBought || [], migrated: acct.migrated || null,
  };
}

/* ---------- event handlers: each validates against SERVER state and computes the amount itself ---------- */
// Every handler receives (acct, params, now) and returns {message, extra?}.
// It throws Error('...') on any rule violation — nothing is applied then.
const EVENTS = {
  // ---- land / city ----
  collect(acct, p, now) {
    const pend = pendingEarnings(acct, now);
    need(pend.rpo > 0 || pend.rep > 0, 'Nothing to collect yet. Earnings accrue in real time.');
    for (const pl of acct.land) pl.lastCollect = now;
    acct.balance += M(pend.rpo);
    acct.rep += pend.rep;
    acct.missions.collect = true;
    return { message: '💰 Collected ' + fmtRpo(M(pend.rpo)) + ' RPO' + (pend.rep ? ' + ' + pend.rep + ' REP' : '') + '!' };
  },
  buyLand(acct, p, now) {
    const L = LAND[p.tier];
    need(L, 'Unknown land tier.');
    // Level does NOT gate land (user 1 Des) — the only requirement is enough RPO.
    pay(acct, M(L.price), 'Land costs ' + fmtRpo(M(L.price)) + ' RPO.');
    acct.land.push({ id: 'land-' + uid(), tier: p.tier, building: 'shop', houseLevel: 0, lastCollect: now });
    return { message: '🌱 Bought land + shop package for ' + fmtRpo(M(L.price)) + ' RPO! It earns ' + L.yield + ' RPO/day.' };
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
    const days = Math.min(7, (now - (pl.lastCollect || now)) / DAY);
    const pendRpo = days > 0 ? Math.floor(plotRate(pl) * days * yieldMult(acct)) : 0;
    const pendRep = days > 0 ? Math.floor(plotRepRate(pl) * days) : 0;
    if (pendRpo) acct.balance += M(pendRpo);
    if (pendRep) acct.rep += pendRep;
    pl.building = 'house'; pl.houseLevel = 1; pl.lastCollect = now;
    return { message: '🏠 House built! Lv 1 adds +' + HOUSE.baseYield + ' RPO/day + ' + HOUSE.baseRep + ' REP/day on top of the shop (' + fmtRpo(M(LAND[pl.tier].yield + HOUSE.baseYield)) + ' RPO/day total).' + (pendRpo ? ' Collected ' + fmtRpo(M(pendRpo)) + ' RPO pending first.' : '') };
  },
  upgradeHouse(acct, p, now) {
    const pl = acct.land.find((x) => x.id === p.plotId);
    need(pl && pl.building === 'house', 'No house on this plot.');
    const next = (pl.houseLevel || 1) + 1;
    need(next <= HOUSE.maxLevel, 'House is already max level.');
    const cost = HOUSE.upgradeCost[next];
    pay(acct, M(cost), 'Upgrade costs ' + fmtRpo(M(cost)) + ' RPO.');
    // Same pending credit as buildHouse (re-audit MEDIUM) — at the CURRENT
    // level's rate, before the level bump + lastCollect reset.
    const udays = Math.min(7, (now - (pl.lastCollect || now)) / DAY);
    const upendRpo = udays > 0 ? Math.floor(plotRate(pl) * udays * yieldMult(acct)) : 0;
    const upendRep = udays > 0 ? Math.floor(plotRepRate(pl) * udays) : 0;
    if (upendRpo) acct.balance += M(upendRpo);
    if (upendRep) acct.rep += upendRep;
    pl.houseLevel = next; pl.lastCollect = now;
    const hy = HOUSE.baseYield + (next - 1) * HOUSE.yieldPerLevel, hr = HOUSE.baseRep + (next - 1) * HOUSE.repPerLevel;
    return { message: '🏠 House upgraded to Lv ' + next + '! House now adds +' + hy + ' RPO/day + ' + hr + ' REP/day (' + fmtRpo(M(LAND[pl.tier].yield + hy)) + ' RPO/day total).' };
  },
  sellPlot(acct, p, now) {
    const pl = acct.land.find((x) => x.id === p.plotId);
    need(pl, 'Plot not found.');
    const base = LAND[pl.tier].price + (pl.building === 'house' ? HOUSE.buildCost : 0);
    const price = Math.round(base * 0.9 * 100) / 100;
    const days = Math.min(7, (now - (pl.lastCollect || now)) / DAY);
    const pendRpo = days > 0 ? Math.floor(plotRate(pl) * days * yieldMult(acct)) : 0;
    const pendRep = days > 0 ? Math.floor(plotRepRate(pl) * days) : 0;
    acct.land = acct.land.filter((x) => x.id !== p.plotId);
    acct.balance += M(price + pendRpo);
    acct.rep += pendRep;
    return { message: '🏙️ Sold plot back to us for +' + fmtRpo(M(price)) + ' RPO (90%)' + (pendRpo ? ' + ' + fmtRpo(M(pendRpo)) + ' RPO pending earnings' : '') + '.' };
  },
  buyDemoListing(acct, p, now) {
    const d = DEMO_LISTINGS[p.id];
    need(d, 'Listing not found.');
    need(!(acct.demoBought || []).includes(p.id), 'You already bought this listing.');
    pay(acct, M(d.price), 'This listing costs ' + fmtRpo(M(d.price)) + ' RPO.');
    acct.land.push({ id: 'land-' + uid(), tier: d.tier, building: 'shop', houseLevel: 0, lastCollect: now });
    acct.demoBought.push(p.id);
    return { message: '✅ Bought the listing for ' + fmtRpo(M(d.price)) + ' RPO!' };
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
    pay(acct, M(FARM_PLOT_PRICE), 'A farm plot costs ' + fmtRpo(M(FARM_PLOT_PRICE)) + ' RPO.');
    acct.farm.plots = farmPlots(acct) + 1;
    acct.farm.owned = true;
    ensureFarmShape(acct);
    return { message: '🌾 Farm plot #' + acct.farm.plots + ' bought! Livestock capacity is now ' + fmtRpo(M(livestockCap(acct))) + ' RPO.' };
  },
  sellFarmPlot(acct, p, now) {
    const n = farmPlots(acct);
    need(n > 0, 'You own no farm plot to sell.');
    const idx = n - 1;
    need(!robotOnPlot(acct, idx, now), 'Plot ' + (idx + 1) + ' has an active robot. Wait for the rental to end first.');
    for (let b = idx * FARM_BEDS_PER_PLOT; b < (idx + 1) * FARM_BEDS_PER_PLOT; b++) {
      need(!acct.farm.built.beds[b], 'Plot ' + (idx + 1) + ' still has built beds. Sell the beds first.');
      need(!acct.farm.crops.some((g) => g.bed === b), 'Plot ' + (idx + 1) + ' still has growing crops.');
    }
    const newCap = (n - 1) * LIVESTOCK_VALUE_CAP_PER_PLOT;
    need(livestockValue(acct) <= newCap, 'Your livestock is worth more than the capacity you would have left. Sell some animals first.');
    need(growingCropValue(acct) <= newCap, 'Your growing crops are worth more than the capacity you would have left.');
    acct.farm.plots = n - 1;
    acct.farm.owned = acct.farm.plots > 0;
    acct.farm.robots = (acct.farm.robots || []).filter((r) => r.plot !== idx);
    acct.balance += M(FARM_PLOT_SELLBACK);
    ensureFarmShape(acct);
    return { message: '🌾 Plot sold back to the house for ' + fmtRpo(M(FARM_PLOT_SELLBACK)) + ' RPO (90%).' };
  },
  buildFarm(acct, p, now) {
    const b = FARM_BUILD[p.kind];
    need(b, 'Unknown building.');
    if (p.kind === 'bed') {
      const idx = Number(p.idx);
      need(Number.isInteger(idx) && idx >= 0 && idx < farmPlots(acct) * FARM_BEDS_PER_PLOT, 'That bed does not exist yet — buy another farm plot first.');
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
    if (p.kind === 'barn') {
      need(acct.farm.built.barn, 'No barn built.');
      const n = Object.keys(ANIMALS).reduce((s, k) => s + ((acct.farm.animals[k] || {}).count || 0), 0);
      need(n === 0, 'Your barn still has animals — sell them back first.');
      const price = Math.round(matsValue(FARM_BUILD.barn.mats) * 0.9 * 100) / 100;
      acct.farm.built.barn = false;
      acct.balance += M(price);
      return { message: '🏚️ Sold the barn back for +' + fmtRpo(M(price)) + ' RPO (90%).' };
    }
    need(p.kind === 'bed', 'Unknown building.');
    const idx = Number(p.idx);
    need(acct.farm.built.beds[idx], 'Bed not built.');
    need(!acct.farm.crops.find((x) => x.bed === idx), 'This bed still has a growing crop.');
    const price = Math.round(matsValue(FARM_BUILD.bed.mats) * 0.9 * 100) / 100;
    acct.farm.built.beds[idx] = false;
    acct.balance += M(price);
    return { message: '🛏️ Sold garden bed ' + (idx + 1) + ' back for +' + fmtRpo(M(price)) + ' RPO (90%).' };
  },
  rentRobot(acct, p, now) {
    const plot = Number(p.plot);
    need(Number.isInteger(plot) && plot >= 0 && plot < farmPlots(acct), 'That plot does not exist yet.');
    pay(acct, M(ROBOT_RENT), 'Renting a robot costs ' + fmtRpo(M(ROBOT_RENT)) + ' RPO for 10 days.');
    const ex = (acct.farm.robots || []).find((r) => r.plot === plot);
    if (ex) {
      ex.until = Math.max(ex.until, now) + ROBOT_DAYS * DAY;
      const left = Math.max(0, Math.ceil((ex.until - now) / DAY));
      return { message: '🔄 Robot on Plot ' + (plot + 1) + ' renewed for 10 more days (' + left + ' days left in total).' };
    }
    acct.farm.robots.push({ plot, until: now + ROBOT_DAYS * DAY });
    return { message: '🤖 Robot rented for Plot ' + (plot + 1) + '! It works for 10 days: feeds your animals, harvests crops on time.' };
  },

  // ---- crops ----
  plantCrop(acct, p, now) {
    const bed = Number(p.bed), qty = Math.max(1, Math.floor(Number(p.qty) || 1));
    const c = CROPS[p.crop];
    need(c, 'Unknown crop.');
    need(acct.farm.built.beds[bed], 'Build this garden bed first (5 wood).');
    need(!acct.farm.crops.find((x) => x.bed === bed), 'That bed is already growing.');
    const cost = cropCost(p.crop) * qty; // capacity value: seed + fertilizer 200 + water 100 (imputed)
    const cash = c.seed * qty; // cash charged: seed only — fertilizer + water come from inventory (fix 1 Des: was double-charged)
    need((acct.inventory.fertilizer || 0) >= qty, '🌱 Buy Fertilizer in the Market first (200 RPO). Every plant needs 1 fertilizer.');
    need((acct.inventory.water || 0) >= qty, '💧 Buy Water in the Market first (100 RPO). Every plant needs 1 water.');
    need(growingCropValue(acct) + cost <= cropCap(acct), '🌱 Crop capacity full (' + fmtRpo(M(cropCap(acct))) + ' RPO). Harvest something first or buy another farm plot.');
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
    acct.balance += M(c.sell * qty);
    acct.rep += 1;
    return { message: '🌾 Harvested ' + qty + '× ' + g.crop + ' and sold it for +' + fmtRpo(M(c.sell * qty)) + ' RPO +1 REP.' };
  },
  sellCrop(acct, p, now) {
    const bed = Number(p.bed);
    const g = acct.farm.crops.find((x) => x.bed === bed);
    need(g && !g.withered, 'No sellable crop in this bed.');
    const qty = g.qty || 1;
    const price = Math.round(cropSellback(g.crop) * qty * 100) / 100;
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    acct.balance += M(price);
    return { message: '🌱 Sold ' + qty + '× ' + g.crop + ' back for +' + fmtRpo(M(price)) + ' RPO (90% of cost).' };
  },
  clearBed(acct, p, now) {
    const bed = Number(p.bed);
    const g = acct.farm.crops.find((x) => x.bed === bed);
    need(g && g.withered, 'No withered crop in this bed.');
    acct.farm.crops.splice(acct.farm.crops.indexOf(g), 1);
    return { message: '🧹 Cleared the withered crop — ready to plant again.' };
  },

  // ---- livestock ----
  buyAnimal(acct, p, now) {
    const a = ANIMALS[p.k];
    need(a, 'Unknown animal.');
    need(acct.farm.built.barn, 'Build the barn first (5 wood + 2 stone).');
    const st = acct.farm.animals[p.k];
    need(!st.sick, 'Your animals are sick — treat them first (50 RPO).');
    need(livestockValue(acct) + a.price <= livestockCap(acct), '🐄 Barn full! Livestock is capped at ' + fmtRpo(M(livestockCap(acct))) + ' RPO total value.');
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
    acct.balance += M(amt);
    return { message: 'Sold produce for +' + fmtRpo(M(amt)) + ' RPO.' + (st.sick ? ' Your animals are still sick — treat them for 50 RPO to make them produce again.' : '') };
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
  sellAnimal(acct, p, now) {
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
    return { message: 'Sold an animal back to us for +' + fmtRpo(M(price)) + ' RPO (90%' + (wasSick ? ' — 50 RPO treatment cost deducted' : '') + ').' };
  },

  // ---- workers ----
  hireWorker(acct, p, now) {
    need(acct.farm.built.cottage, 'Build the cottage first (10 wood).');
    need(acct.farm.workers.length < WORKER_MAX, 'You already have the maximum of ' + WORKER_MAX + ' workers.');
    pay(acct, M(WORKER_HIRE), 'Hiring costs ' + fmtRpo(M(WORKER_HIRE)) + ' RPO.');
    const names = ['Budi', 'Sari', 'Agus', 'Dewi', 'Joko', 'Rina', 'Eko', 'Maya'];
    const name = names[acct.farm.workers.length % names.length];
    acct.farm.workers.push({ id: 'w-' + uid(), name, hunger: 100, sick: false, hungerAt: now, hiredAt: now });
    return { message: '👷 Hired ' + name + '! They earn +' + WORKER_PAY + ' RPO/day while healthy.' };
  },
  collectWorkerPay(acct, p, now) {
    const amt = pendingWorkerRPO(acct, now);
    need(amt > 0, 'No worker pay pending yet.');
    acct.farm.workerLast = now;
    acct.balance += M(amt);
    return { message: '💰 Collected ' + fmtRpo(M(amt)) + ' RPO of worker pay!' };
  },
  feedMeal(acct, p, now) {
    need(acct.farm.workers.length > 0, 'No workers to feed.');
    pay(acct, M(MEALS.meal.price), 'A meal costs 25 RPO.');
    let w = acct.farm.workers[0];
    for (const x of acct.farm.workers) if (x.hunger < w.hunger) w = x;
    w.hunger = Math.min(100, w.hunger + 40); w.hungerAt = now;
    // Feeding restores hunger but NEVER cures sickness (audit #6 fix, user
    // 1 Des): a sick worker stays sick until healed at the Hospital
    // (healWorker, 100 RPO) — otherwise healWorker was pointless.
    return { message: '🍲 Fed ' + w.name + ' (+40 hunger). Hunger now ' + Math.round(w.hunger) + '/100.' + (w.sick ? ' Still sick — heal at the Hospital (100 RPO).' : '') };
  },
  feedFeast(acct, p, now) {
    need(acct.farm.workers.length > 0, 'No workers to feed.');
    pay(acct, M(MEALS.feast.price), 'A feast costs 60 RPO.');
    for (const w of acct.farm.workers) { w.hunger = Math.min(100, w.hunger + 100); w.hungerAt = now; }
    const sickN = acct.farm.workers.filter((w) => w.sick).length;
    return { message: '🍱 Feast! All workers fed (+100 hunger each).' + (sickN ? ' ' + sickN + ' still sick — heal at the Hospital (100 RPO each).' : '') };
  },
  healWorker(acct, p, now) {
    const w = acct.farm.workers.find((x) => x.id === p.id);
    need(w && w.sick, 'No sick worker with that id.');
    pay(acct, M(WORKER_HEAL), 'Need ' + WORKER_HEAL + ' RPO to heal.');
    w.sick = false; w.hunger = 50; w.hungerAt = now;
    return { message: '🏥 ' + w.name + ' is healed and back to work!' };
  },
  fireWorker(acct, p, now) {
    const w = acct.farm.workers.find((x) => x.id === p.id);
    need(w, 'No worker with that id.');
    // A working worker is paid their accrued share up to today; a sick worker
    // earned nothing while sick. Either way they stop costing pay and food.
    let share = 0;
    if (!w.sick) {
      const days = Math.min(7, (now - Math.max(w.hiredAt || acct.farm.workerLast, acct.farm.workerLast)) / DAY);
      if (days > 0) share = Math.floor(WORKER_PAY * days);
    }
    if (share > 0) acct.balance += M(share);
    acct.farm.workers = acct.farm.workers.filter((x) => x.id !== p.id);
    return { message: '🏠 ' + w.name + ' was sent home (dirumahkan).' + (share > 0 ? ' Final pay ' + fmtRpo(M(share)) + ' RPO settled.' : ' No pay was owed.') + ' No more wages or meals.' };
  },

  // ---- in-game bank (deposit / withdraw between balance and deposit — NO interest, pending user decision) ----
  bankDeposit(acct, p, now) {
    const amt = Math.floor(Number(p.amount) || 0);
    need(Number.isInteger(amt) && amt > 0, 'Deposit amount must be a positive whole number of RPO.');
    pay(acct, M(amt), 'Not enough RPO.');
    acct.bankDeposited += M(amt);
    return { message: '🏦 Deposited ' + fmtRpo(M(amt)) + ' RPO.' };
  },
  bankWithdraw(acct, p, now) {
    const amt = Math.floor(Number(p.amount) || 0);
    need(Number.isInteger(amt) && amt > 0, 'Withdraw amount must be a positive whole number of RPO.');
    need(acct.bankDeposited >= M(amt), 'Not enough deposited.');
    acct.bankDeposited -= M(amt);
    acct.balance += M(amt);
    return { message: '🏦 Withdrew ' + fmtRpo(M(amt)) + ' RPO.' };
  },
};

/* ---------- event handlers part 2: activities, missions, social, food ---------- */
Object.assign(EVENTS, {
  // ---- fishing: server rolls the weight gacha itself; the client never sends a result ----
  buyFishPass(acct, p, now) {
    need((acct.day.fishPasses || 0) < 3, '🎣 Max 3 fishing passes a day. Come back tomorrow!');
    pay(acct, M(FISH_PASS.price), 'Not enough RPO. A fishing pass costs 15 RPO.');
    acct.day.fishCasts = (acct.day.fishCasts || 0) + FISH_PASS.casts;
    acct.day.fishPasses = (acct.day.fishPasses || 0) + 1;
    return { message: '🎣 Rented bait + rod (15 RPO) — +3 fishing casts! (' + acct.day.fishPasses + '/3 passes today)' };
  },
  activity(acct, p, now) {
    const k = p.k;
    const last = acct.act[k] || 0;
    const cd = ACT_CD[k];
    need(cd !== undefined, 'Unknown activity.');
    need(now - last >= cd, '⏳ Wait a little before doing this again.');
    if (k === 'fishing') return activityFishing(acct, now);
    if (k === 'mining') return activityMining(acct, now);
    if (k === 'petcare') {
      need((acct.day.petcare || 0) < 1, '🐾 Pet already cared for today. Come back tomorrow!');
      need(acct.pets.length > 0, '🐾 Buy a pet at the Pet Shop first.');
      pay(acct, M(5), 'Not enough RPO.');
      acct.balance += M(10);
      acct.rep += 1;
      acct.act[k] = now;
      acct.day.petcare = (acct.day.petcare || 0) + 1;
      return { message: '🐾 Pet Care done! +10 RPO, +1 REP (cost 5 RPO).' };
    }
    throw new Error('Unknown activity.');
  },
  craftStart(acct, p, now) {
    need(!acct.craftOrder, '🔨 A craft is already in progress. Collect it when it is done.');
    const tier = CRAFT_TIERS.find((x) => x.amount === Number(p.amount));
    need(tier, '🔨 Pick a craft size first.');
    pay(acct, M(tier.amount), 'Not enough RPO. This craft needs ' + fmtRpo(M(tier.amount)) + ' RPO of materials.');
    acct.craftOrder = { amount: tier.amount, payout: Math.round(tier.amount * 1.1), readyAt: now + tier.days * DAY };
    return { message: '🔨 Crafting started — ' + fmtRpo(M(tier.amount)) + ' RPO of materials, done in ' + tier.days + ' days, sells back for ' + fmtRpo(M(Math.round(tier.amount * 1.1))) + ' RPO (+10%).' };
  },
  craftCollect(acct, p, now) {
    const o = acct.craftOrder;
    need(o, 'No craft in progress.');
    need(now >= o.readyAt, '🔨 Still crafting.');
    acct.balance += M(o.payout);
    acct.rep += 3;
    acct.craftOrder = null;
    return { message: '🔨 Craft sold! +' + fmtRpo(M(o.payout)) + ' RPO, +3 REP.' };
  },

  // ---- daily missions (2 only, FINAL user 1 Des): collect 3+1, buyMat 2+1 flat ----
  claimMission(acct, p, now) {
    const m = acct.missions;
    const done = p.id === 'collect' ? m.collect : p.id === 'buyMat' ? m.buyMat : null;
    need(done !== null, 'Unknown mission.');
    need(done, 'Mission not done yet.');
    need(!m.claimed[p.id], 'Mission already claimed today.');
    const rw = { collect: [3, 1], buyMat: [2, 1] }[p.id];
    acct.balance += M(rw[0]);
    acct.rep += rw[1];
    m.claimed[p.id] = true;
    return { message: '🎯 Mission complete! +' + rw[0] + ' RPO, +' + rw[1] + ' REP.' };
  },

  // ---- pets / school / food / heal / park / social ----
  buyPet(acct, p, now) {
    const price = PETS[p.k];
    need(price !== undefined, 'Unknown pet.');
    need(!acct.pets.includes(p.k), 'You already own this pet.');
    need(acct.pets.length < 1, '🐾 You already have a pet! Max 1 pet per player.');
    pay(acct, M(price), 'Not enough RPO.');
    acct.pets.push(p.k);
    acct.happiness = Math.min(100, acct.happiness + 5);
    return { message: 'You adopted a pet! +5 happiness. Pet Care pays 10 RPO a day (food costs 5 RPO).' };
  },
  buyFood(acct, p, now) {
    const m0 = MEALS[p.kind];
    need(m0 !== undefined, 'Unknown meal.');
    const price = m0.price;
    pay(acct, M(price), 'Not enough RPO.');
    if (p.kind === 'meal') acct.meals++;
    else acct.feasts++;
    return { message: '🍽️ Bought a meal for ' + price + ' RPO.' };
  },
  eatMeal(acct, p, now) {
    const m = MEALS[p.kind];
    need(m, 'Unknown meal.');
    if (p.kind === 'meal') {
      need(acct.meals > 0, 'No meals in inventory.');
      acct.meals--;
    } else {
      need(acct.feasts > 0, 'No feasts in inventory.');
      acct.feasts--;
      acct.happiness = Math.min(100, acct.happiness + 5);
    }
    // Mirror game.html eatMeal: hunger +40 (meal) / +100 (feast), eating while
    // hurt restores +5 health, and health above 50 clears sickness.
    acct.hunger = Math.min(100, (acct.hunger ?? 100) + m.hunger);
    if (acct.hunger > 0 && (acct.health ?? 100) < 100) acct.health = Math.min(100, (acct.health ?? 100) + 5);
    if ((acct.health ?? 100) > 50) acct.sick = false;
    return { message: '😋 You ate a ' + m.name + '. Hunger: ' + Math.round(acct.hunger) + '/100' + (acct.sick ? ' (still sick — heal at the Hospital)' : '') + '.' };
  },
  heal(acct, p, now) {
    pay(acct, M(100), 'Need 100 RPO to heal.');
    // Mirror game.html heal: full health, sickness cleared, hunger at least 20.
    acct.health = 100; acct.sick = false; acct.hunger = Math.max(acct.hunger ?? 100, 20);
    return { message: '🏥 Healed! Health back to 100. Remember to eat regularly.' };
  },
  visitPark(acct, p, now) {
    need(now - (acct.parkAt || 0) >= HOUR, '⏳ The park needs a rest. Come back in an hour.');
    acct.parkAt = now;
    acct.happiness = Math.min(100, acct.happiness + 10);
    acct.rep += 1;
    return { message: '🌳 Lovely walk in the park! +10 happiness, +1 REP.' };
  },
  visitFriend(acct, p, now) {
    need(FRIENDS.includes(p.id), 'Unknown friend.');
    const t = gameDate(now);
    acct.visited[t] = acct.visited[t] || [];
    need(!acct.visited[t].includes(p.id), 'Already visited today.');
    acct.visited[t].push(p.id);
    acct.rep += 1;
    return { message: '🏘️ Visited a friend’s city! +1 REP.' };
  },
  joinGuild(acct, p, now) {
    need(GUILDS.includes(p.id), 'Unknown guild.');
    const first = !acct.guildRepClaimed;
    acct.guild = p.id;
    if (first) { acct.rep += 10; acct.guildRepClaimed = true; }
    return { message: '🛡️ Joined the guild!' + (first ? ' +10 REP.' : '') + ' Members get +5% yield.' };
  },
  createGuild(acct, p, now) {
    const name = String(p.name || '').trim();
    need(name.length > 0 && name.length <= 20, 'Enter a guild name (max 20 characters).');
    const first = !acct.guildRepClaimed;
    acct.guild = 'custom:' + name;
    if (first) { acct.rep += 10; acct.guildRepClaimed = true; }
    return { message: '🛡️ Guild "' + name + '" created!' + (first ? ' +10 REP.' : '') };
  },
  leaveGuild(acct, p, now) {
    acct.guild = null;
    return { message: 'Left the guild.' };
  },
});
function activityFishing(acct, now) {
  need((acct.day.fishing || 0) < 10, '🎣 Daily fishing limit reached (10 casts). Come back tomorrow!');
  if ((acct.day.fishing || 0) < 1) {
    // first cast of the day is free
  } else if ((acct.day.fishCasts || 0) > 0) {
    acct.day.fishCasts--;
  } else {
    throw new Error('🎣 No fishing casts left. Rent bait + rod: 15 RPO = 3 casts.');
  }
  // server rolls the weight gacha — the client never sends a result
  const roll = Math.random();
  let w, rpo, acc = 0;
  for (const o of FISH_PASS.odds) { acc += o.p; if (roll < acc) { w = o.w; rpo = o.rpo; break; } }
  acct.balance += M(rpo);
  acct.rep += 1;
  acct.act.fishing = now;
  acct.day.fishing = (acct.day.fishing || 0) + 1;
  return { message: '🎣 Caught a fish (' + w + ')! +' + fmtRpo(M(rpo)) + ' RPO, +1 REP.', extra: { weight: w, rpo } };
}
function activityMining(acct, now) {
  need((acct.day.mining || 0) < 3, '⛏️ Daily mining limit reached (3 digs). Come back tomorrow!');
  pay(acct, M(MINE_PAY), 'Mining needs a rented pickaxe: 10 RPO per dig.');
  // server rolls the ore gacha — EV 9 RPO per dig
  const roll = Math.random();
  let rpo;
  if (roll < 0.5) rpo = 5;
  else if (roll < 0.8) rpo = 10;
  else if (roll < 0.95) rpo = 15;
  else rpo = 25;
  acct.balance += M(rpo);
  acct.rep += 1;
  acct.act.mining = now;
  acct.day.mining = (acct.day.mining || 0) + 1;
  return { message: '⛏️ Mined ore worth ' + fmtRpo(M(rpo)) + ' RPO! +1 REP.', extra: { rpo } };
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
  async fetch(request) {
    let body = {};
    try { body = await request.json(); } catch { /* ignore */ }
    if (body.action === 'acquire') {
      if (!this.locked) {
        this.locked = true;
        this.token = uid();
        await this.state.storage.put('lock', { locked: true, token: this.token, at: Date.now() });
        await this.state.storage.setAlarm(Date.now() + 30000);
        return json({ ok: true, token: this.token });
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
      if (!body.token || body.token !== this.token) return json({ ok: false, error: 'bad token' }, 409);
      await this.state.storage.delete('lock');
      try { await this.state.storage.deleteAlarm(); } catch { /* no alarm set */ }
      const next = this.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        this.locked = true;
        this.token = uid();
        await this.state.storage.put('lock', { locked: true, token: this.token, at: Date.now() });
        await this.state.storage.setAlarm(Date.now() + 30000);
        next.resolve(json({ ok: true, token: this.token }));
      } else {
        this.locked = false;
        this.token = null;
      }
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
    const next = this.waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      this.locked = true;
      this.token = uid();
      await this.state.storage.put('lock', { locked: true, token: this.token, at: Date.now() });
      await this.state.storage.setAlarm(Date.now() + 30000);
      next.resolve(json({ ok: true, token: this.token }));
    } else {
      this.locked = false;
      this.token = null;
    }
  }
}
// Run fn() while holding this wallet's DO lock. Throws if the lock cannot
// be acquired — callers convert that to a 503 (safe: nothing was mutated).
async function withWalletLock(env, wallet, fn) {
  const ns = env.GAME_BANK_DO;
  if (!ns) throw new Error('Durable Object binding missing — refusing to mutate without the wallet lock');
  const stub = ns.get(ns.idFromName(wallet));
  const call = (action, token) => stub.fetch(new Request('https://do/lock', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, token }),
  }));
  const acq = await call('acquire');
  const acqJ = await acq.json().catch(() => ({}));
  if (!acq.ok || !acqJ.ok) throw new Error('wallet lock unavailable');
  try {
    return await fn();
  } finally {
    try { await call('release', acqJ.token); } catch { /* stale lock releases via alarm */ }
  }
}

/* ---------- HTTP router ---------- */
function isAdmin(request, env, body) {
  const key = request.headers.get('x-admin-key') || new URL(request.url).searchParams.get('key') || (body && body.key);
  return !!env.RPO_GAME_BANK_SECRET && key === env.RPO_GAME_BANK_SECRET;
}
async function loadAccount(kv, wallet) {
  const w = String(wallet || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(w)) return null;
  let acct = await kv.get('acct:' + w, 'json').catch(() => null);
  if (!acct) { acct = freshAccount(w); }
  return acct;
}
async function saveAccount(kv, acct) {
  await kv.put('acct:' + acct.wallet, JSON.stringify(acct));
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
    const kv = env.RPO_GAME_BANK_KV;
    const path = url.pathname;
    const method = request.method;

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, x-admin-key',
        'access-control-max-age': '86400',
      } });
    }

    // ---- public info ----
    if (path === '/api/info' && method === 'GET') {
      return json({
        game: 'REPO City — Game Bank',
        minWithdrawRpo: MIN_WITHDRAW_RPO,
        note: 'Withdrawals only create a payout record. No automatic on-chain payment. Payouts are funded manually by the team.',
        dayTimezone: 'Asia/Jakarta',
      });
    }
    if (path === '/api/state' && method === 'GET') {
      const wallet = (url.searchParams.get('wallet') || '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(wallet)) return json({ error: 'bad wallet' }, 400);
      try {
        return await withWalletLock(env, wallet, async () => {
          const acct = await loadAccount(kv, wallet);
          tickState(acct, Date.now());
          await saveAccount(kv, acct);
          const payouts = await payoutsFor(kv, wallet);
          return json({ ...snapshot(acct), payouts });
        });
      } catch { return json({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }
    if (path === '/api/me' && method === 'GET') {
      const wallet = await getSessionWallet(kv, url.searchParams.get('session') || '');
      if (!wallet) return json({ error: 'invalid session' }, 401);
      return json({ ok: true, wallet });
    }
    if (path === '/api/payouts' && method === 'GET') {
      const wallet = (url.searchParams.get('wallet') || '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(wallet)) return json({ error: 'bad wallet' }, 400);
      return json({ payouts: await payoutsFor(kv, wallet) });
    }

    // ---- admin: payout review queue ----
    if (path === '/admin/payouts' && method === 'GET') {
      if (!isAdmin(request, env, null)) return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      const rows = await allPayouts(kv);
      rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const isBurst = (r) => r.status === 'queued' && rows.some((o) => o.id !== r.id && o.status === 'queued' && o.wallet === r.wallet && o.amount === r.amount && Math.abs((o.createdAt || 0) - (r.createdAt || 0)) <= 60000);
      const items = rows.map((r) => `<tr><td><code>${esc(r.id)}</code></td><td><code>${esc(r.wallet)}</code></td><td>${esc(r.amount)} RPO</td><td>${esc(r.status)}</td><td>${r.createdAt ? new Date(r.createdAt).toISOString() : ''}</td><td><code>${esc(r.eventId || '')}</code></td><td>${isBurst(r) ? '<b>⚠️ BURST — review duplicates first</b>' : ''}</td><td>${r.txHash ? `<code>${esc(r.txHash)}</code>` : ''}</td><td>${r.status === 'queued' ? `<button data-id="${esc(r.id)}" data-d="paid">Mark paid</button> <button data-id="${esc(r.id)}" data-d="cancelled">Cancel + refund</button>` : ''}</td></tr>`).join('');
      const queued = rows.filter((r) => r.status === 'queued').reduce((s, r) => s + (r.amount || 0), 0);
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RPO Game Bank — payouts</title><style>body{font-family:system-ui,sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 10px;font-size:14px}button{cursor:pointer}</style></head><body><h1>RPO Game Bank — payout queue</h1><p>Queued total: <b>${queued.toLocaleString('en-US')} RPO</b> (${rows.filter((r) => r.status === 'queued').length} payouts). These are RECORDS only — no on-chain payment happens automatically. Pay from the team wallet, then mark paid with the tx hash. Cancelling refunds the RPO to the player's server balance. ⚠️ BURST rows share wallet+amount within 60s — do not pay the cluster until duplicates are cancelled.</p><table><tr><th>ID</th><th>Wallet</th><th>Amount</th><th>Status</th><th>Created</th><th>Event ID</th><th>Flag</th><th>Tx hash</th><th>Review</th></tr>${items || '<tr><td colspan="9">No payouts yet.</td></tr>'}</table><script>const key=new URLSearchParams(location.search).get('key');document.querySelectorAll('button[data-id]').forEach(b=>b.addEventListener('click',async()=>{const tx=b.dataset.d==='paid'?prompt('Tx hash of the manual payout (optional):',''):null;const r=await fetch('/api/admin/payout',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({payoutId:b.dataset.id,decision:b.dataset.d,txHash:tx,key})});const j=await r.json();if(!r.ok){alert('Error: '+(j.error||r.status));return;}location.reload();}));</script></body></html>`;
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    let body = {};
    if (method === 'POST') {
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    }

    // ---- connect: personal_sign challenge -> 7-day session ----
    if (path === '/api/auth' && method === 'POST') {
      const { wallet, message, signature } = body;
      if (!wallet || !message || !signature) return json({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return json({ error: 'bad wallet' }, 400);
      const m = /^RPO Game Bank connect: (0x[0-9a-fA-F]{40}) · (\d{13})$/.exec(message);
      if (!m || m[1].toLowerCase() !== wallet.toLowerCase()) return json({ error: 'bad message' }, 400);
      const ts = Number(m[2]);
      if (Math.abs(Date.now() - ts) > 600000) return json({ error: 'message expired' }, 401);
      if (!verifySig(message, signature, wallet)) return json({ error: 'bad signature' }, 401);
      const fp = await sha256hex(message + '|' + signature);
      if (await kv.get('auth:used:' + fp)) return json({ error: 'signature already used' }, 401);
      await kv.put('auth:used:' + fp, '1', { expirationTtl: 600 });
      const token = uid() + uid();
      await kv.put('session:' + token, JSON.stringify({ wallet: wallet.toLowerCase(), createdAt: Date.now() }), { expirationTtl: 604800 });
      return json({ ok: true, wallet: wallet.toLowerCase(), session: token, expiresIn: 604800 });
    }

    // ---- gameplay event (session + idempotency key, server-validated) ----
    if (path === '/api/event' && method === 'POST') {
      const { session, eventId, type, params } = body;
      const wallet = await getSessionWallet(kv, session);
      if (!wallet) return json({ error: 'invalid session — connect your wallet again' }, 401);
      if (!eventId || typeof eventId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) return json({ error: 'bad eventId' }, 400);
      const fn = EVENTS[type];
      if (!fn) return json({ error: 'unknown event type' }, 400);
      try {
        return await withWalletLock(env, wallet, async () => {
          const evtKey = 'evt:' + wallet + ':' + eventId;
          if (await kv.get(evtKey)) return json({ error: 'event already processed (replay rejected)' }, 409);
          await kv.put(evtKey, '1', { expirationTtl: 604800 });
          const acct = await loadAccount(kv, wallet);
          tickState(acct, Date.now());
          let out;
          try {
            out = fn(acct, params || {}, Date.now());
          } catch (e) {
            await kv.delete(evtKey); // failed validation burns nothing — the client may retry with a fresh eventId
            return json({ error: e.message || 'event rejected' }, 400);
          }
          await saveAccount(kv, acct);
          return json({ ok: true, message: out.message, extra: out.extra || null, state: snapshot(acct) });
        });
      } catch { return json({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }

    // /api/migrate REMOVED 2026-12-01 (user decision): local saves are client-forgable, migration trusted them.
    // ---- withdrawal: fresh per-action signature, min 1,000 RPO, payout RECORD only ----
    // Race protection: the whole handler runs under the wallet's Durable
    // Object lock (see withWalletLock) + 1 WD per 10 min + permanent
    // wdEvt replay guard. Parallel WDs for one wallet are serialized,
    // so a burst can no longer drain the balance more than once.
    if (path === '/api/withdraw' && method === 'POST') {
      const { wallet, amount, message, signature, eventId } = body;
      if (!wallet || !amount || !message || !signature || !eventId) return json({ error: 'missing fields' }, 400);
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return json({ error: 'bad wallet' }, 400);
      const amt = Math.floor(Number(amount));
      if (!Number.isInteger(amt) || amt < MIN_WITHDRAW_RPO) return json({ error: 'Minimum withdrawal is ' + MIN_WITHDRAW_RPO + ' RPO.' }, 400);
      const m = /^RPO Game Bank withdraw: (\d+) RPO to (0x[0-9a-fA-F]{40}), ([A-Za-z0-9_-]{8,64})$/.exec(message);
      if (!m || Number(m[1]) !== amt || m[2].toLowerCase() !== wallet.toLowerCase() || m[3] !== eventId) return json({ error: 'bad message' }, 400);
      if (!verifySig(message, signature, wallet)) return json({ error: 'bad signature' }, 401);
      const w = wallet.toLowerCase();
      try {
        return await withWalletLock(env, w, async () => {
          const acct = await loadAccount(kv, w);
          tickState(acct, Date.now());
          if (acct.balance < M(amt)) return json({ error: 'Not enough RPO in the Game Bank. Balance: ' + fmtRpo(acct.balance) + ' RPO.' }, 400);
          const evtKey = 'evt:' + w + ':' + eventId;
          if (await kv.get(evtKey)) return json({ error: 'withdrawal already processed (replay rejected)' }, 409);
          const wdEvtKey = 'wdEvt:' + w + ':' + eventId;
          if (await kv.get(wdEvtKey)) return json({ error: 'withdrawal already processed (replay rejected)' }, 409);
          if (acct.lastWithdrawAt && Date.now() - acct.lastWithdrawAt < 600000) return json({ error: 'Withdrawals are limited to 1 per 10 minutes. Try again in ' + Math.ceil((600000 - (Date.now() - acct.lastWithdrawAt)) / 60000) + ' minute(s).' }, 400);
          await kv.put(evtKey, '1', { expirationTtl: 604800 });
          acct.balance -= M(amt);
          acct.lastWithdrawAt = Date.now();
          const id = uid();
          const payout = { id, wallet: w, amount: amt, status: 'queued', createdAt: Date.now(), txHash: null, eventId };
          await kv.put('payout:' + id, JSON.stringify(payout));
          await kv.put(wdEvtKey, id);
          const idx = (await kv.get('payouts:index', 'json').catch(() => null)) || [];
          idx.unshift(id);
          await kv.put('payouts:index', JSON.stringify(idx.slice(0, 500)));
          await saveAccount(kv, acct);
          return json({ ok: true, payout, balance: R(acct.balance), state: snapshot(acct), message: 'Withdrawal queued: ' + fmtRpo(M(amt)) + ' RPO. Payout ID ' + id + ' — the team funds payouts manually; check status on the Bank card.' });
        });
      } catch { return json({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }

    // ---- admin: mark a payout paid / cancelled (cancel refunds) ----
    if (path === '/api/admin/payout' && method === 'POST') {
      if (!isAdmin(request, env, body)) return json({ error: 'unauthorized' }, 401);
      const { payoutId, decision, txHash } = body;
      if (!payoutId || !['paid', 'cancelled'].includes(decision)) return json({ error: 'bad request' }, 400);
      const p = await kv.get('payout:' + payoutId, 'json').catch(() => null);
      if (!p) return json({ error: 'payout not found' }, 404);
      if (p.status !== 'queued') return json({ error: 'payout already ' + p.status }, 409);
      try {
        return await withWalletLock(env, p.wallet, async () => {
          const fresh = await kv.get('payout:' + payoutId, 'json').catch(() => null);
          if (!fresh || fresh.status !== 'queued') return json({ error: 'payout already ' + (fresh ? fresh.status : 'gone') }, 409);
          if (decision === 'paid') {
            const rows = await allPayouts(kv);
            const burst = rows.some((r) => r.id !== fresh.id && r.status === 'queued' && r.wallet === fresh.wallet && r.amount === fresh.amount && Math.abs((r.createdAt || 0) - (fresh.createdAt || 0)) <= 60000);
            if (burst) return json({ error: 'Burst detected: another queued payout for this wallet+amount was created within 60s — review duplicates first (cancel the extras, do not pay the cluster).' }, 409);
          }
          fresh.status = decision;
          if (decision === 'paid' && txHash) fresh.txHash = String(txHash).slice(0, 100);
          if (decision === 'cancelled') {
            const acct = await loadAccount(kv, fresh.wallet);
            acct.balance += M(fresh.amount);
            await saveAccount(kv, acct);
          }
          await kv.put('payout:' + payoutId, JSON.stringify(fresh));
          return json({ ok: true, payout: fresh });
        });
      } catch { return json({ error: 'Wallet is busy — try again in a few seconds.' }, 503); }
    }

    return json({ error: 'not found' }, 404);
  },
};
