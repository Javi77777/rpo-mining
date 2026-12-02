# Jalur B — Mining + Earn → Game Bank

**Status:** implemented (Worker + site wiring + tests), deployed to the live Worker
2 Des ~17:45 WIB, commit `2447b5d`; live E2E in progress (see §7).
**Decision (user 2 Des 07:55, LOCKED):** mining rig rewards AND web earn land in the
server Game Bank, so they become withdrawable via the existing WD flow
(min 1,000 RPO, max net 50,000, fee 3%, payout vault). Wiring before mainnet.
**Scope:** testnet only. No mainnet deploy, no real funds.

## 1. Why server-side accrual (not an L1 read)

Three options were considered for how rig rewards get from the L1 `x/mining`
module into the Game Bank:

| Option | Verdict | Reason |
|---|---|---|
| **A. Worker reads L1 on-chain** (query rentals / pending rewards via ABCI) | ❌ Impossible today | The L1 testnet node is local (`localhost:26657`). The Worker runs on Cloudflare and cannot reach it. Blocked until a public L1 node exists (Altare — user decision: Altare first, 2 Des). |
| **B. Deposit-style L1 claim** (player claims on L1 via Keplr → bridges to BSC → deposits via `/api/deposit/submit`) | ❌ Fragile | Same L1-read blocker for verification, plus 3 user steps (claim → bridge → deposit). The L1 bridge side is unfilled and the relayer is manual. |
| **C. Server-side accrual from Worker-tracked rentals** | ✅ Implemented | Works with existing infra. The product's rent is paid in **USDT on BSC** — the Worker verifies that receipt via public BSC RPC (same pattern as `/api/deposit/submit`, already E2E-tested). Free/holder rigs are activated by server events. Accrual = server timestamps × Gov #1 rates. |

**Consequences of C (stated honestly):**
- The L1 `x/mining` module stays the **on-chain rate authority** (Gov #1 params are
  mirrored in the Worker constants) and the **pool holder**. Site users never claim
  on L1 — the site does not expose `MsgClaimRewards`.
- **Residual double-claim risk:** a sophisticated user could claim on L1 directly
  (CLI) AND collect via the Worker. The site path is the only supported path; the
  L1 claim is CLI-only and out of scope for the site.
- **Mainnet hardening (user decision, follow-up):** once the Altare public node is
  live, the Worker should cross-check L1 rentals/claims before crediting (or a
  relayer on the team VM mirrors L1 `claim_rewards` events into the Worker and the
  Worker refuses to credit what L1 already paid). Until then, the team reconciles
  manually: Worker-credited mining + game earnings ≤ vault funding ≤ L1 pool.
- Note the L1 `RentRig` charges rent in **urpo**, while the product charges rent in
  **USDT on BSC** — the L1 rent path does not match the product, which is another
  reason the Worker is the rental authority for the site path.

## 2. Mining — Worker model

Rates mirror Gov #1 (live on L1, 2 Des): Free 6.7, H1 11.7, H5 60, Junior 50,
Mini 88.6, Lite 168.6, Pro 278.6, Max 342.9 RPO/day. Contract 10 days (864,000s).

Account state (`acct.rigs`, new in `freshAccount`):
```js
rigs: {
  [tier]: { start, end, lastClaim, isFree, totalClaimedMilli }
}
```
- **Free rig** (`startFreeRig` event): 12-hour sessions, tap once per 12h (same as
  the site FAQ). A session is `start=now, until=now+12h`; accrual only counts time
  inside the session (`to = min(now, end, until)`). Requires no active session.
- **Paid rigs** (`POST /api/rent/submit`, new route — mirrors `/api/deposit/submit`):
  signed message + txHash. The Worker verifies via BSC RPC that the tx is a
  successful USDT transfer of the **exact** rent amount (Junior $0.25, Mini $0.42,
  Lite $0.78, Pro $1.25, Max $1.50) from the player to the rent receiver.
  Replay key `rent:<txHash>` — one tx rents exactly once. One active rental per
  tier per wallet (mirrors L1 `ErrRentalExists`).
  Testnet receiver: the testnet deployer `0x46D874325F2009F4C10199f466e257324b6a2a09`
  (constant `RENT_RECEIVER_TESTNET`); mainnet MUST set env `RPO_RENT_RECEIVER`
  (team wallet or rent contract — user decision). Testnet USDT = MockUSDT
  `0x8088317786CE77DAa5AfCA8a4B0fB42c1Fec8283` (same as the deposit flow).
- **Holder rigs H1/H5** (`POST /api/admin/activate-rig`, admin key): called by the
  live holder oracle after it verifies the holder on-chain and calls
  `ActivateFreeRig` on L1. Body `{wallet, tier, startAt?}`. `startAt` (unix ms) is
  an admin-only test hook for backdating a rental in E2E tests.
- **`collectMining` event:** accrues every rig (`rate × elapsed`, capped at contract
  end / session end, floored to milli-RPO), credits `acct.balance`, advances each
  rig's `lastClaim` to the accrual endpoint, and records `totalClaimedMilli`.
  Calling twice in a row accrues ~0 the second time (same clock, no double-pay).
  REP is awarded once at activation (Free 0, H1 3, H5 7, Junior 25, Mini 50,
  Lite 90, Pro 135, Max 170), not on collect.
- **Snapshot:** `/api/state` now also returns `rigs` and `miningPendingRpo`
  (read-only preview, same math, no state change) so the dashboard can render
  server rig status and a Collect button.

## 3. Web earn — Worker model

All three live in `acct.day` (auto-resets at WIB midnight via `tickState`) plus a
persistent streak field. Server-side caps are the security property: no matter what
the client claims, the faucet is bounded per day.

| Event | Reward | Server cap |
|---|---|---|
| `earnCheckin` | +1 RPO +1 REP (streak day 7 → +2/+2) | once/day; streak in `acct.earnStreak`, reset if yesterday missed |
| `earnQuiz` | +1 RPO +1 REP per correct answer | max 5 questions/day; the Worker grades against its own copy of `QUIZ_BANK` (mirrors index.html); each question once/day |
| `earnQuest` | +5 RPO +1 REP per quest | one per quest id per day (4 quests: bnbchain, binance, arbitrum, telegram); link validated with the same regexes as the client; one post cannot be reused across quests in a day (`statusKey` uniqueness) |

Auth: same session as the game (`/api/event`, `eventId` idempotency, DO lock).
Unauthenticated credit is rejected (401). The quiz answers are in the page JS, so
a player can look them up — accepted by design (same trust model as quests); the
cap is what bounds the faucet.

## 4. Referral RPO bonus

Policy (user 2 Des): 5% of a referral's **Free-rig** mining (first 25 referrals),
1% after, paid on top (referee not reduced). H1/H5 do not count.
- `POST /api/referral/register` (session): `{code, referredBy}`. KV registry:
  `ref:<code>` → wallet (first come, first served), `reflink:<player>` →
  `{referrer, pct}`, `refcount:<referrer>` → number of registered referees.
  `pct` is fixed at registration (5 if the referrer has < 25 referees, else 1).
  Self-referral is rejected; first referrer wins.
- On `collectMining`, the Free-rig accrual is reported in `extra.freeAccrualMilli`.
  The route then writes one KV key per credit: `refq:<referrer>:<eventId>` =
  `{from, milli}`. One key per event = no read-modify-write race, no nested DO
  locks. The referrer's balance is credited when they next call `/api/event`,
  `/api/state`, or `/api/withdraw` (drain under their own lock, via
  `drainRefQueue`). The site calls `/api/state` every 60s while open, so the
  delay is ~1 minute for an online referrer.
- The USDT commission (10% of first rental, first 25 / 1% after) is NOT part of
  this wiring — it is paid in USDT, off-Game-Bank (separate follow-up).

## 5. Site wiring (index.html)

- New `bankEvent(type, params)` helper (POST `/api/event`, session + `eventId`).
- Earn buttons now call the Worker (`earnCheckin` / `earnQuiz` / `earnQuest`) and
  refresh via `syncGameBalance()`; they no longer call local `creditRPO`/`addRep`.
  Without a Game Bank session they prompt `connectGameBank()` first.
- Free Miner button calls `startFreeRig`; a **Collect Mining** button in the
  dashboard calls `collectMining` and shows the pending amount from the snapshot.
  Rig status (active rigs, pending) renders from `snapshot.rigs` /
  `miningPendingRpo`; the local demo rig timers remain as display-only.
- Paid Rent button calls `rentRig(tier)` (pay exact USDT on BSC testnet via
  `window.ethereum`, then `POST /api/rent/submit`), gated by `RENT_LIVE = false`
  until mainnet launch (user decision — paid rentals open at mainnet).
- The demo mining balance (`rpo_balance` localStorage) stays display-only and
  stays labeled "simulated" wherever it appears; the Game Bank balance is the
  only withdrawable one (already labeled in the dashboard).
- Connect button state (user 2 Des): `renderBankBtn()` shows "✓ Game Bank
  Connected" + disabled while a session is stored (set at load and after a
  successful connect), and back to "Connect Game Bank" + enabled when the
  session is gone (wallet disconnect, or a 401 from `/api/state` — the expired
  session is cleared from localStorage). The connect flow itself is unchanged
  (personal_sign + `/api/auth` + `syncGameBalance`). The connect toast is
  shortened to "Game Bank connected" (the 7-day note is gone from the text;
  the session is still 7 days server-side).
- Inline bank forms (user 2 Des): the dashboard Withdraw/Deposit flows use
  inline forms instead of native `prompt()`/`confirm()` dialogs — amount
  input + live preview (amount, 3% fee, net) + Confirm for withdraw; token
  picker (RPO/USDT/BNB) + amount + tx-hash field for deposit. Same
  validation (WD min 1,000, max net 50,000, fee 3%; deposit min credit 100
  RPO) and the same Worker calls (`/api/withdraw`, `/api/deposit/submit`)
  and vault claim flow. No `prompt()`/`confirm()`/`alert()` remains in
  index.html.

## 6. Tests

`~/workspace/rpo-mining-tests/test-jalurb.mjs` (mock KV + mock DO + mock BSC RPC
for the rent receipt, same patterns as `test-bank.mjs` / `test-deposit.mjs`):
- earn caps enforced (check-in 1/day, quiz max 5/day, quest 1/quest/day)
- double-claim rejected (same eventId → 409; second check-in/quiz/quest → 400)
- unauthenticated credit rejected (401, no session)
- mining accrual math (Free 12h session, paid rig 10-day cap, expired rig = 0)
- rent receipt verification (exact amount + receiver + replay)
- referral bonus (5% first 25, 1% after, Free-only, queue drain)
- full path: earn + mining → balance → `/api/withdraw` 1,000 RPO → payout record
Full suite green after this change: **347 PASS, 0 FAIL** (test-jalurb.mjs 37,
test-index.mjs 33).

### 6a. Account revision — anti-lost-update (2 Des, after the h5 loss)

E2E runs 2 and 3 both lost the h5 rig: after `admin/activate-rig` h5 (ok)
then h1 (ok) ~1.2s apart, the account held h1 but not h5 — its 540 RPO never
accrued. Root cause: Cloudflare KV is eventually consistent. The DO lock
serializes mutations but cannot make KV reads fresh, so the h1 activation's
`loadAccount` read the pre-h5 account and its `saveAccount` silently dropped
h5. No code path deletes a rig; it was a lost update from a stale KV read.

Fix (Worker only, no site change): the account carries a revision counter
(`acct.rev`, starts 0) tracked by the per-wallet Durable Object (strongly
consistent). `acquire` returns the DO's current rev; `loadAccount` retries
the KV read (150ms, up to 20 tries ≈ 3s) until the copy's rev matches, then
fails closed with 503 ("Wallet is busy — try again") instead of overwriting
a stale copy; `saveAccount` stamps rev+1 and the release stores it in the
DO. Two safety valves: if the DO returns no rev (old deployment, or a test
mock that grants without tracking), rev tracking is off for that mutation
— it behaves exactly as before; if the KV copy is NEWER than the DO's rev
(DO record reset), the mutation adopts the KV revision instead of failing.
Tests (test-jalurb.mjs, 4 new): rapid h5+h1 keeps both rigs; a lagging KV
(300ms propagation) loses nothing — proven sensitive (fails with the retry
disabled); a permanently stale read fails closed (503, account unchanged);
a DO behind the account adopts the account rev. Live verification
(`/tmp/e2e-h5fix.mjs`, no on-chain tx): auth → admin h5+h1 (backdated 9d)
→ rigs [h5, h1] → collect h5 540.001 + h1 105.3 RPO, second collect ~0 —
**9/9 passed**. Deployed live 2 Des ~18:00 WIB.

## 7. E2E verification (testnet, test wallet — not the user's wallet)

Script `~/workspace/rpo-mining-tests/e2e-jalurb.mjs` (run manually, needs tBNB +
MockUSDT + RPO on BSC testnet for the test wallet — all testnet, no real funds):
auth → referral register (referrer + referee) → startFreeRig → earn
(check-in + quiz 5/5 + 4 quests = 26 RPO in Game Bank) → rent Junior (pay
$0.25 MockUSDT, submit txHash) → admin-activate h5 + h1 (backdated 9 days) →
deposit 1,100 RPO on-chain → wait ~6 min (free-rig accrual for the referral
bonus) → collectMining (~645.3 RPO h5+h1 + free/junior) → second collect ~0 →
referrer `/api/state` shows the 5% Free bonus → withdraw 1,000 RPO (net 970) →
vault claim submitted on-chain → 970 RPO arrives in the test wallet →
claim-confirm → payout paid. Replay/cap checks included (double check-in,
6th quiz, duplicate quest, rent replay → rejected).

## 8. Open decisions (user)

1. **Mainnet rent receiver** — team wallet or a rent contract on BSC mainnet
   (env `RPO_RENT_RECEIVER`). Testnet uses the deployer.
2. **L1 double-claim hardening** — once Altare public node is live: Worker
   cross-checks L1 rentals/claims before crediting, or a relayer mirrors L1
   `claim_rewards` events into the Worker. Until then: manual reconciliation
   (Worker-credited mining + game earnings ≤ vault funding ≤ L1 pool).
3. **Holder oracle → `/api/admin/activate-rig`** — the oracle script must call the
   new admin endpoint after `ActivateFreeRig` on L1 (one curl; the endpoint is
   ready). Until wired, H1/H5 accrual needs the admin call.
4. **Referral USDT commission** — 10%/1% of first rental in USDT: manual or a
   payout flow (separate follow-up, not Game Bank).
