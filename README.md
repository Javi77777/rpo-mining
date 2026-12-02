# RPO Mining

Rent a mining rig for 15 days, your rig mines the RPO token for you — 24/7, no hardware on your side.

## What it is

A new mining project (not a copy of NEB — NEB is mine-with-your-own-CPU; RPO Mining is a rig shop: you rent a rig for 15 days, the farm runs it for you).

- **Rigs (rent per 15 days):** RPO Free ($0, 20 MH/s, 5 RPO/day, 12-hour sessions — tap Start once every 12 hours, one per user) → RPO Junior ($0.5, 100 MH/s, 15 RPO/day — holders only, or FREE for holders of the Junior minimum amounts) → RPO Mini ($5, 1400 MH/s, 175 RPO/day — or FREE for holders of 10x the Junior amounts in one wallet) → RPO Lite ($9, 3600 MH/s, 350 RPO/day) → RPO Pro ($15, 7200 MH/s, 750 RPO/day) → RPO Max ($18, 10000 MH/s, 1000 RPO/day). Gaps: Free→Junior 3x, Junior→Mini ~11.7x, Mini→Lite 2x, Lite→Pro ~2.1x, Pro→Max ~1.3x — holding $10 in one wallet (175/day) always beats splitting into 10 wallets (10×15=150/day). Base ratio 0.25 RPO per MH/s/day (Mini and up); Free and Junior are boosted above it. Each rental lasts 15 days, then the rig stops mining until renewed.
- **Holder minimums (fixed token amounts, set 29 Nov 2026 from live prices — the site only reads balances, dumps/pumps change nothing):** Junior (~$1): 0.25 UNI, 10 ARB, 15 OP, 300,000 SHIB, 4,500,000,000 BabyDoge, 1.5 M, 300,000 PEPE, 500,000 BONK, 250 PENGU, 5 JUP, 400 PUMP, 4,000 SAMO. Free Junior: these amounts. Free Mini: 10x these amounts. Hold any ONE of the 12 tokens (EVM + Solana), NOT RPO holders — RPO has no price yet, at the start people only know mining.
- **Token:** RPO — total supply 1,000,000,000, locked in the mining contract — only paid out as mining rewards, team cannot move it), no presale, no vesting. Trade soon.
- **Payment:** USDT on BNB Chain (BEP-20) only. RPO payment (10% off) once RPO lists.
- **Referral:** 10% commission (USDT) on your referral's first rental only (first 25 referrals; 1% after that); plus 5% of the RPO they mine with the Free rig (first 25; 1% after that), for as long as they mine — H1/H5 rigs don't count. Referees get 5% off their first rental. Demo tracking is localStorage-only until the backend is connected.
- **Earn (free, wallet required):** daily check-in (1 RPO/day, 2 RPO on every 7th day of a streak), daily quiz (5 questions from a bank of 10, 1 RPO per correct answer, up to 5 RPO/day, once per day), and one-time quests (1 RPO each: like & quote-retweet @BNBCHAIN, @binance, and @arbitrum on X, then submit your @X name + quote link). Rewards come from the mining allocation, together with rig mining. Demo tracking is localStorage-only until the backend is connected.
- **Wallet:** connect with MetaMask/Rabby (window.ethereum, no libraries) to use Earn features; BNB Chain (56) is requested after connect. No Twitter connect anywhere — quests are self-reported via the form.
- **Site:** static single page (`index.html`) — shop, live simulated dashboard, tokenomics, FAQ

## Status: DEMO

Rentals and earnings on the site are **simulated**. No real payment is taken and no real crypto is mined until real payments and mining contracts are connected. Rigs are stored in the browser (localStorage) with a 15-day expiry each; the Free Miner runs in 12-hour sessions started by tapping Start.

## Run it locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Or deploy the folder to any static host (GitHub Pages, Cloudflare Pages, Vercel).
