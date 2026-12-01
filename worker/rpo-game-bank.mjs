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
// KV keys:
//   acct:<wallet>            full server account state (one JSON doc)
//   session:<token>          {wallet, createdAt} — TTL 7 days
//   auth:used:<sha256>       spent challenge signature — TTL 10 min
//   evt:<wallet>:<eventId>   processed event — TTL 7 days (replay guard)
//   payout:<id>              {id, wallet, amount, status, createdAt}
//   payouts:index            [payout ids, newest first]
import { ethers } from 'ethers';

const DAY = 86400000, HOUR = 3600000, MIN = 60000;
const M = (rpo) => Math.round(rpo * 1000);          // RPO float -> milli-RPO int
const R = (milli) => milli / 1000;                   // milli-RPO int -> RPO float
const MIN_WITHDRAW_RPO = 1000;
const MIGRATE_MAX_BALANCE_RPO = 1000000;             // migration trims above this (recorded)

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
const TRADE_WAIT = 4 * HOUR, TRADE_COST = 100, TRADE_PAY = 120, TRADE_MAX_DAY = 2;
const DELIVERY_WAIT = 30 * MIN, DELIVERY_PAY = 20, DELIVERY_MAX_DAY = 10;
const CRAFT_TIERS = [
  { amount: 100, days: 3 }, { amount: 500, days: 3 }, { amount: 1000, days: 4 },
  { amount: 5000, days: 5 }, { amount: 25000, days: 7 },
];
const PETS = { cat: 200, dog: 300 };
const COURSES = { agri: 500, biz: 800, build: 1200 };
const MEALS = { meal: 25, feast: 60 };
const DEMO_LISTINGS = {
  dl1: { tier: 'kecil',  price: 60750 },
  dl2: { tier: 'sedang', price: 270000 },
  dl3: { tier: 'besar',  price: 1215000 },
};
const FRIENDS = ['fr1', 'fr2', 'fr3'];
const GUILDS = ['g1', 'g2', 'g3'];
const ACT_CD = { farming: 2 * MIN, cooking: 2 * MIN, fishing: 1 * MIN, mining: 5 * MIN, petcare: 2 * MIN };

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
  Object.keys(ANIMALS).forEach((k) => { animals[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0 }; });
  return { owned: false, plots: 0, robots: [], crops: [], animals, workers: [], workerLast: Date.now(), built: { cottage: false, barn: false, beds: [] } };
}
function freshAccount(wallet) {
  const today = gameDate();
  return {
    wallet, createdAt: Date.now(), migrated: null,
    balance: 0, rep: 0, happiness: 50, bankDeposited: 0,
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
    if (!f.animals[k]) f.animals[k] = { count: 0, born: [], lastCollect: 0, sick: false, sickSince: 0, lastFed: 0, treatedAt: 0 };
    if (!Array.isArray(f.animals[k].born)) f.animals[k].born = Array(f.animals[k].count || 0).fill(f.animals[k].lastCollect || Date.now());
  });
  const bedCap = (f.plots || 0) * FARM_BEDS_PER_PLOT;
  if (!Array.isArray(f.built.beds) || f.built.beds.length !== bedCap) {
    const old = Array.isArray(f.built.beds) ? f.built.beds : [];
    f.built.beds = Array.from({ length: bedCap }, (_, i) => !!old[i]);
  }
  if (!f.workerLast) f.workerLast = Date.now();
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
  if (acct.skills.includes('biz') || acct.skills.includes('build')) m *= 1.05;
  return m;
}
function plotRate(p) {
  if (p.building === 'house') {
    const L = p.houseLevel || 1;
    return HOUSE.baseYield + (L - 1) * HOUSE.yieldPerLevel;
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
function animalPending(acct, k, refTime) {
  const a = ANIMALS[k];
  const st = acct.farm.animals[k];
  if (!st || !st.count) return 0;
  if (!Array.isArray(st.born)) st.born = Array(st.count).fill(st.lastCollect || refTime);
  let totalDays = 0;
  for (const b of st.born) {
    const start = Math.max(b, st.lastCollect || b);
    const d = Math.min(ANIMAL_SICK_AFTER / DAY, (refTime - start) / DAY);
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
  const days = Math.min(7, (now - acct.farm.workerLast) / DAY);
  if (days <= 0) return 0;
  return Math.floor(workingWorkers(acct).length * WORKER_PAY * days);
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
    for (const k of types) acct.farm.animals[k].lastFed = now;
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
      st.count = 0; st.sick = false; st.sickSince = 0; st.lastCollect = 0; st.born = []; st.lastFed = 0; st.treatedAt = 0;
      continue;
    }
    if (st.sick) {
      if (now - (st.sickSince || now) >= ANIMAL_DIE_AFTER) {
        st.count = 0; st.sick = false; st.sickSince = 0; st.lastCollect = 0; st.born = []; st.lastFed = 0; st.treatedAt = 0;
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
    need(levelFromREP(acct.rep) >= L.level, '🔒 Needs Level ' + L.level + '. You are Level ' + levelFromREP(acct.rep) + '.');
    pay(acct, M(L.price), 'Land costs ' + fmtRpo(M(L.price)) + ' RPO.');
    acct.land.push({ id: 'land-' + uid(), tier: p.tier, building: 'shop', houseLevel: 0, lastCollect: now });
    return { message: '🌱 Bought land + shop package for ' + fmtRpo(M(L.price)) + ' RPO! It earns ' + L.yield + ' RPO/day.' };
  },
  buildHouse(acct, p, now) {
    const pl = acct.land.find((x) => x.id === p.plotId);
    need(pl, 'Plot not found.');
    need(!pl.building, 'This plot already has a building.');
    const miss = {};
    for (const k in HOUSE.mats) { const n = HOUSE.mats[k] - (acct.inventory[k] || 0); if (n > 0) miss[k] = n; }
    const missCost = matsValue(miss);
    if (Object.keys(miss).length) {
      pay(acct, M(missCost), 'Missing materials cost ' + fmtRpo(M(missCost)) + ' RPO.');
      for (const k in miss) acct.inventory[k] = (acct.inventory[k] || 0) + miss[k];
    }
    useMats(acct, HOUSE.mats);
    pl.building = 'house'; pl.houseLevel = 1; pl.lastCollect = now;
    return { message: '🏠 House built! Lv 1 earns ' + HOUSE.baseYield + ' RPO/day + ' + HOUSE.baseRep + ' REP/day.' };
  },
  upgradeHouse(acct, p, now) {
    const pl = acct.land.find((x) => x.id === p.plotId);
    need(pl && pl.building === 'house', 'No house on this plot.');
    const next = (pl.houseLevel || 1) + 1;
    need(next <= HOUSE.maxLevel, 'House is already max level.');
    const cost = HOUSE.upgradeCost[next];
    pay(acct, M(cost), 'Upgrade costs ' + fmtRpo(M(cost)) + ' RPO.');
    pl.houseLevel = next; pl.lastCollect = now;
    const hy = HOUSE.baseYield + (next - 1) * HOUSE.yieldPerLevel, hr = HOUSE.baseRep + (next - 1) * HOUSE.repPerLevel;
    return { message: '🏠 House upgraded to Lv ' + next + '! Now earns ' + hy + ' RPO/day + ' + hr + ' REP/day.' };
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
    const cost = cropCost(p.crop) * qty;
    need((acct.inventory.fertilizer || 0) >= qty, '🌱 Buy Fertilizer in the Market first (200 RPO). Every plant needs 1 fertilizer.');
    need((acct.inventory.water || 0) >= qty, '💧 Buy Water in the Market first (100 RPO). Every plant needs 1 water.');
    need(growingCropValue(acct) + cost <= cropCap(acct), '🌱 Crop capacity full (' + fmtRpo(M(cropCap(acct))) + ' RPO). Harvest something first or buy another farm plot.');
    pay(acct, M(cost), 'Not enough RPO. ' + qty + '× costs ' + fmtRpo(M(cost)) + ' RPO.');
    acct.inventory.fertilizer -= qty; acct.inventory.water -= qty;
    acct.farm.crops.push({ crop: p.crop, qty, plantedAt: now, readyAt: now + c.hours * HOUR, bed, withered: false });
    return { message: '🌱 Planted ' + qty + '× ' + p.crop + ' in Bed ' + (bed + 1) + ' (cost ' + fmtRpo(M(cost)) + ' RPO)! Ready in 7 days.' };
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
    return { message: '🍽️ Fed ' + st.count + ' animal(s) — ' + fmtRpo(cost) + ' RPO.' };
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
    pay(acct, M(MEALS.meal), 'A meal costs 25 RPO.');
    let w = acct.farm.workers[0];
    for (const x of acct.farm.workers) if (x.hunger < w.hunger) w = x;
    w.hunger = Math.min(100, w.hunger + 40); w.hungerAt = now;
    if (w.hunger > 0) w.sick = false;
    return { message: '🍲 Fed ' + w.name + ' (+40 hunger). Hunger now ' + Math.round(w.hunger) + '/100.' };
  },
  feedFeast(acct, p, now) {
    need(acct.farm.workers.length > 0, 'No workers to feed.');
    pay(acct, M(MEALS.feast), 'A feast costs 60 RPO.');
    for (const w of acct.farm.workers) { w.hunger = Math.min(100, w.hunger + 100); w.hungerAt = now; if (w.hunger > 0) w.sick = false; }
    return { message: '🍱 Feast! All workers fed (+100 hunger each).' };
  },
  healWorker(acct, p, now) {
    const w = acct.farm.workers.find((x) => x.id === p.id);
    need(w && w.sick, 'No sick worker with that id.');
    pay(acct, M(WORKER_HEAL), 'Need ' + WORKER_HEAL + ' RPO to heal.');
    w.sick = false; w.hunger = 50; w.hungerAt = now;
    return { message: '🏥 ' + w.name + ' is healed and back to work!' };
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
    if (k === 'farming') {
      need((acct.day.farming || 0) < 10, '🌾 Daily farming limit reached (10 clicks). Come back tomorrow!');
      pay(acct, M(10), 'Not enough RPO.');
      let rpo = 25;
      if (acct.skills.includes('agri')) rpo = Math.round(rpo * 1.1);
      acct.balance += M(rpo);
      acct.rep += 2;
      acct.act[k] = now;
      acct.day.farming = (acct.day.farming || 0) + 1;
      return { message: '🌾 Farming done! +' + fmtRpo(M(rpo)) + ' RPO, +2 REP (cost 10 RPO).' };
    }
    if (k === 'cooking') {
      need((acct.day.cooking || 0) < 12, '🍳 Daily cooking limit reached (12 clicks). Come back tomorrow!');
      const slot = Math.floor(gameHour(now) / 2);
      const used = acct.day.cookingSlots || [];
      need(!used.includes(slot), '🍳 Already cooked in this 2-hour window. Next window opens at ' + String(((slot + 1) * 2) % 24).padStart(2, '0') + ':00.');
      pay(acct, M(15), 'Not enough RPO.');
      acct.balance += M(35);
      acct.rep += 2;
      acct.act[k] = now;
      acct.day.cooking = (acct.day.cooking || 0) + 1;
      (acct.day.cookingSlots = acct.day.cookingSlots || []).push(slot);
      return { message: '🍳 Cooking done! +35 RPO, +2 REP (cost 15 RPO).' };
    }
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
  tradeStart(acct, p, now) {
    need(!acct.tradeOrder, '🤝 A trade is already in transit. Collect it when it arrives.');
    need((acct.day.trading || 0) < TRADE_MAX_DAY, '🤝 Max ' + TRADE_MAX_DAY + ' trades a day. Come back tomorrow!');
    pay(acct, M(TRADE_COST), 'Not enough RPO. A trade costs ' + TRADE_COST + ' RPO.');
    acct.tradeOrder = { amount: TRADE_COST, payout: TRADE_PAY, readyAt: now + TRADE_WAIT };
    acct.day.trading = (acct.day.trading || 0) + 1;
    return { message: '🤝 Bought goods from the Market for ' + TRADE_COST + ' RPO. Shipment arrives in 4 hours — sell back for ' + TRADE_PAY + ' RPO.' };
  },
  tradeCollect(acct, p, now) {
    const o = acct.tradeOrder;
    need(o, 'No trade in transit.');
    need(now >= o.readyAt, '🤝 Shipment still in transit.');
    acct.balance += M(o.payout);
    acct.rep += 2;
    acct.tradeOrder = null;
    return { message: '🤝 Shipment sold! +' + fmtRpo(M(o.payout)) + ' RPO, +2 REP.' };
  },
  deliveryStart(acct, p, now) {
    need(!acct.deliveryJob, '🚚 You are already on a delivery. Finish it first.');
    need((acct.day.delivery || 0) < DELIVERY_MAX_DAY, '🚚 Max ' + DELIVERY_MAX_DAY + ' deliveries a day. Come back tomorrow!');
    acct.deliveryJob = { readyAt: now + DELIVERY_WAIT };
    acct.day.delivery = (acct.day.delivery || 0) + 1;
    return { message: '🚚 Delivery started — back in 30 minutes for ' + DELIVERY_PAY + ' RPO.' };
  },
  deliveryCollect(acct, p, now) {
    const o = acct.deliveryJob;
    need(o, 'No delivery in progress.');
    need(now >= o.readyAt, '🚚 Still delivering.');
    acct.balance += M(DELIVERY_PAY);
    acct.rep += 2;
    acct.deliveryJob = null;
    return { message: '🚚 Delivery done! +' + DELIVERY_PAY + ' RPO, +2 REP.' };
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
  buyCourse(acct, p, now) {
    const price = COURSES[p.k];
    need(price !== undefined, 'Unknown course.');
    need(!acct.skills.includes(p.k), 'Course already completed.');
    pay(acct, M(price), 'Not enough RPO.');
    acct.skills.push(p.k);
    acct.rep += 10;
    return { message: '🎓 Course completed! +10 REP. Bonus active forever.' };
  },
  buyFood(acct, p, now) {
    const price = MEALS[p.kind];
    need(price !== undefined, 'Unknown meal.');
    pay(acct, M(price), 'Not enough RPO.');
    if (p.kind === 'meal') acct.meals++;
    else acct.feasts++;
    return { message: '🍽️ Bought a meal for ' + price + ' RPO.' };
  },
  eatMeal(acct, p, now) {
    if (p.kind === 'meal') {
      need(acct.meals > 0, 'No meals in inventory.');
      acct.meals--;
    } else {
      need(p.kind === 'feast' && acct.feasts > 0, 'No feasts in inventory.');
      acct.feasts--;
      acct.happiness = Math.min(100, acct.happiness + 5);
    }
    return { message: '😋 You ate. Hunger restored.' };
  },
  heal(acct, p, now) {
    pay(acct, M(100), 'Need 100 RPO to heal.');
    return { message: '🏥 Healed! Health back to 100.' };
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

/* ---------- migration: adopt a local save ONCE, with caps, fully recorded ---------- */
// The one trust boundary of this design: a local save cannot be verified,
// so migration is a single, explicit, server-recorded act. It is capped
// (balance trimmed at 1,000,000 RPO) and rejected outright when any
// structural cap (livestock/crop capacity, plots, workers, pets,
// warehouse) is violated. After mainnet the user can disable this.
function adoptMigration(acct, save, now) {
  need(!acct.migrated, 'This account already migrated a local save once.');
  need(acct.balance === 0 && acct.land.length === 0 && farmPlots(acct) === 0, 'Migration is only for a fresh bank account.');
  const s = save || {};
  const clampTs = (t) => (typeof t === 'number' && t > 0 ? Math.min(t, now + HOUR) : 0);
  // balance: trim above the cap, record the trim
  let bal = Math.max(0, Math.floor(Number(s.rpo) || 0));
  let trimmed = 0;
  if (bal > MIGRATE_MAX_BALANCE_RPO) { trimmed = bal - MIGRATE_MAX_BALANCE_RPO; bal = MIGRATE_MAX_BALANCE_RPO; }
  let bank = Math.max(0, Math.floor(Number(s.bankDeposited) || Number((s.bank || {}).deposited) || 0));
  if (bank > MIGRATE_MAX_BALANCE_RPO) { trimmed += bank - MIGRATE_MAX_BALANCE_RPO; bank = MIGRATE_MAX_BALANCE_RPO; }
  // land
  const land = Array.isArray(s.land) ? s.land : [];
  need(land.length <= 50, 'Migration rejected: too many land plots in the local save.');
  const landAdopted = land.filter((pl) => pl && LAND[pl.tier]).map((pl) => ({
    id: 'land-' + uid(), tier: pl.tier,
    building: pl.building === 'house' ? 'house' : 'shop',
    houseLevel: pl.building === 'house' ? Math.min(5, Math.max(1, Number(pl.houseLevel) || 1)) : 0,
    lastCollect: clampTs(pl.lastCollect) || now,
  }));
  // farm
  const f = s.farm || {};
  const plots = Math.max(0, Math.min(20, Math.floor(Number(f.plots) || (f.owned ? 1 : 0))));
  const animals = {};
  Object.keys(ANIMALS).forEach((k) => {
    const st = (f.animals || {})[k] || {};
    const count = Math.max(0, Math.floor(Number(st.count) || 0));
    animals[k] = {
      count, born: Array(count).fill(clampTs(st.lastCollect) || now),
      lastCollect: clampTs(st.lastCollect), sick: !!st.sick,
      sickSince: clampTs(st.sickSince), lastFed: clampTs(st.lastFed) || now, treatedAt: clampTs(st.treatedAt),
    };
  });
  const lv = Object.keys(ANIMALS).reduce((sum, k) => sum + animals[k].count * ANIMALS[k].price, 0);
  need(lv <= plots * LIVESTOCK_VALUE_CAP_PER_PLOT, 'Migration rejected: livestock value exceeds the capacity of the migrated plots.');
  const crops = Array.isArray(f.crops) ? f.crops.filter((g) => g && CROPS[g.crop]) : [];
  need(crops.length <= plots * FARM_BEDS_PER_PLOT, 'Migration rejected: too many growing crops for the migrated plots.');
  const cv = crops.reduce((sum, g) => sum + (Math.max(1, Math.floor(Number(g.qty) || 1))) * cropCost(g.crop), 0);
  need(cv <= plots * CROP_VALUE_CAP_PER_PLOT, 'Migration rejected: growing-crop value exceeds the capacity of the migrated plots.');
  const workers = Array.isArray(f.workers) ? f.workers.slice(0, WORKER_MAX) : [];
  const robots = Array.isArray(f.robots) ? f.robots.filter((r) => r && Number.isInteger(r.plot) && r.plot < plots).slice(0, plots) : [];
  const built = f.built || {};
  const beds = Array.isArray(built.beds) ? built.beds.slice(0, plots * FARM_BEDS_PER_PLOT).map((x) => !!x) : [];
  while (beds.length < plots * FARM_BEDS_PER_PLOT) beds.push(false);
  // inventory: total items <= 200
  const inv = {};
  let invTotal = 0;
  for (const k of Object.keys(MATS)) {
    const n = Math.max(0, Math.floor(Number((s.inventory || {})[k]) || 0));
    if (n > 0) { inv[k] = n; invTotal += n; }
  }
  need(invTotal <= 200, 'Migration rejected: warehouse holds more than 200 items in the local save.');
  const pets = Array.isArray(s.pets) ? s.pets.filter((x) => PETS[x] !== undefined).slice(0, 1) : [];
  const skills = Array.isArray(s.skills) ? s.skills.filter((x) => COURSES[x] !== undefined) : [];
  acct.balance = M(bal);
  acct.bankDeposited = M(bank);
  acct.rep = Math.max(0, Math.floor(Number(s.rep) || 0));
  acct.happiness = Math.max(0, Math.min(100, Number(s.happiness) || 50));
  acct.land = landAdopted;
  acct.inventory = inv;
  acct.meals = Math.max(0, Math.floor(Number(s.meals) || 0));
  acct.feasts = Math.max(0, Math.floor(Number(s.feasts) || 0));
  acct.pets = pets;
  acct.skills = skills;
  acct.guild = typeof s.guild === 'string' ? s.guild : null;
  acct.guildRepClaimed = !!s.guildRepClaimed;
  acct.farm = {
    owned: plots > 0, plots, robots,
    crops: crops.map((g) => ({ crop: g.crop, qty: Math.max(1, Math.floor(Number(g.qty) || 1)), plantedAt: clampTs(g.plantedAt) || now, readyAt: clampTs(g.readyAt) || (now + CROPS[g.crop].hours * HOUR), bed: Math.max(0, Math.floor(Number(g.bed) || 0)), withered: !!g.withered })),
    animals, workers: workers.map((w) => ({ id: String(w.id || 'w-' + uid()), name: String(w.name || 'Worker'), hunger: Math.max(0, Math.min(100, Number(w.hunger) || 100)), sick: !!w.sick, hungerAt: clampTs(w.hungerAt) || now, hiredAt: clampTs(w.hiredAt) || now })),
    workerLast: clampTs(f.workerLast) || now,
    built: { cottage: !!built.cottage, barn: !!built.barn, beds },
  };
  acct.demoBought = Array.isArray(s.demoBought) ? s.demoBought.filter((x) => DEMO_LISTINGS[x]) : [];
  acct.migrated = { at: now, balanceRpo: bal, trimmedRpo: trimmed, note: trimmed > 0 ? 'Local balance trimmed by ' + fmtRpo(M(trimmed)) + ' RPO (cap ' + fmtRpo(M(MIGRATE_MAX_BALANCE_RPO)) + ' RPO).' : 'Full local save adopted within caps.' };
  return acct.migrated;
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
      const acct = await loadAccount(kv, wallet);
      tickState(acct, Date.now());
      await saveAccount(kv, acct);
      const payouts = await payoutsFor(kv, wallet);
      return json({ ...snapshot(acct), payouts });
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
      const items = rows.map((r) => `<tr><td><code>${esc(r.id)}</code></td><td><code>${esc(r.wallet)}</code></td><td>${esc(r.amount)} RPO</td><td>${esc(r.status)}</td><td>${r.createdAt ? new Date(r.createdAt).toISOString() : ''}</td><td>${r.txHash ? `<code>${esc(r.txHash)}</code>` : ''}</td><td>${r.status === 'queued' ? `<button data-id="${esc(r.id)}" data-d="paid">Mark paid</button> <button data-id="${esc(r.id)}" data-d="cancelled">Cancel + refund</button>` : ''}</td></tr>`).join('');
      const queued = rows.filter((r) => r.status === 'queued').reduce((s, r) => s + (r.amount || 0), 0);
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>RPO Game Bank — payouts</title><style>body{font-family:system-ui,sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 10px;font-size:14px}button{cursor:pointer}</style></head><body><h1>RPO Game Bank — payout queue</h1><p>Queued total: <b>${queued.toLocaleString('en-US')} RPO</b> (${rows.filter((r) => r.status === 'queued').length} payouts). These are RECORDS only — no on-chain payment happens automatically. Pay from the team wallet, then mark paid with the tx hash. Cancelling refunds the RPO to the player's server balance.</p><table><tr><th>ID</th><th>Wallet</th><th>Amount</th><th>Status</th><th>Created</th><th>Tx hash</th><th>Review</th></tr>${items || '<tr><td colspan="7">No payouts yet.</td></tr>'}</table><script>const key=new URLSearchParams(location.search).get('key');document.querySelectorAll('button[data-id]').forEach(b=>b.addEventListener('click',async()=>{const tx=b.dataset.d==='paid'?prompt('Tx hash of the manual payout (optional):',''):null;const r=await fetch('/api/admin/payout',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({payoutId:b.dataset.id,decision:b.dataset.d,txHash:tx,key})});const j=await r.json();if(!r.ok){alert('Error: '+(j.error||r.status));return;}location.reload();}));</script></body></html>`;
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
    }

    // ---- one-time local-save migration (explicit, capped, recorded) ----
    if (path === '/api/migrate' && method === 'POST') {
      const wallet = await getSessionWallet(kv, body.session);
      if (!wallet) return json({ error: 'invalid session — connect your wallet again' }, 401);
      const acct = await loadAccount(kv, wallet);
      tickState(acct, Date.now());
      try {
        const rec = adoptMigration(acct, body.save || {}, Date.now());
        await saveAccount(kv, acct);
        return json({ ok: true, message: 'Local save moved to the Game Bank once. ' + (rec.note || ''), state: snapshot(acct) });
      } catch (e) {
        return json({ error: e.message || 'migration rejected' }, 400);
      }
    }

    // ---- withdrawal: fresh per-action signature, min 1,000 RPO, payout RECORD only ----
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
      const evtKey = 'evt:' + w + ':' + eventId;
      if (await kv.get(evtKey)) return json({ error: 'withdrawal already processed (replay rejected)' }, 409);
      await kv.put(evtKey, '1', { expirationTtl: 604800 });
      const acct = await loadAccount(kv, w);
      tickState(acct, Date.now());
      if (acct.balance < M(amt)) {
        await kv.delete(evtKey);
        return json({ error: 'Not enough RPO in the Game Bank. Balance: ' + fmtRpo(acct.balance) + ' RPO.' }, 400);
      }
      acct.balance -= M(amt);
      const id = uid();
      const payout = { id, wallet: w, amount: amt, status: 'queued', createdAt: Date.now(), txHash: null };
      await kv.put('payout:' + id, JSON.stringify(payout));
      const idx = (await kv.get('payouts:index', 'json').catch(() => null)) || [];
      idx.unshift(id);
      await kv.put('payouts:index', JSON.stringify(idx.slice(0, 500)));
      await saveAccount(kv, acct);
      return json({ ok: true, payout, balance: R(acct.balance), state: snapshot(acct), message: 'Withdrawal queued: ' + fmtRpo(M(amt)) + ' RPO. Payout ID ' + id + ' — the team funds payouts manually; check status on the Bank card.' });
    }

    // ---- admin: mark a payout paid / cancelled (cancel refunds) ----
    if (path === '/api/admin/payout' && method === 'POST') {
      if (!isAdmin(request, env, body)) return json({ error: 'unauthorized' }, 401);
      const { payoutId, decision, txHash } = body;
      if (!payoutId || !['paid', 'cancelled'].includes(decision)) return json({ error: 'bad request' }, 400);
      const p = await kv.get('payout:' + payoutId, 'json').catch(() => null);
      if (!p) return json({ error: 'payout not found' }, 404);
      if (p.status !== 'queued') return json({ error: 'payout already ' + p.status }, 409);
      p.status = decision;
      if (decision === 'paid' && txHash) p.txHash = String(txHash).slice(0, 100);
      if (decision === 'cancelled') {
        const acct = await loadAccount(kv, p.wallet);
        acct.balance += M(p.amount);
        await saveAccount(kv, acct);
      }
      await kv.put('payout:' + payoutId, JSON.stringify(p));
      return json({ ok: true, payout: p });
    }

    return json({ error: 'not found' }, 404);
  },
};
