# RPO Mining

Rent a mining rig for 15 days, your rig mines the RPO token for you — 24/7, no hardware on your side.

## What it is

A new mining project (not a copy of NEB — NEB is mine-with-your-own-CPU; RPO Mining is a rig shop: you rent a rig for 15 days, the farm runs it for you).

- **Rigs (rent per 15 days):** RPO Holder ($1.8, 36 MH/s, 8.64 RPO/day — for holders of the airdrop tokens UNI, ARB, OP, SHIB, BabyDoge, M, PEPE, BONK, PENGU, JUP, PUMP, SAMO on EVM + Solana; connect a wallet to rent. NOT RPO holders — RPO has no price yet, at the start people only know mining), RPO Mini ($5, 100 MH/s, 24 RPO/day), RPO Lite ($9, 150 MH/s, 36 RPO/day), RPO Pro ($15, 300 MH/s, 72 RPO/day), RPO Max ($18, 400 MH/s, 96 RPO/day) — each rental lasts 15 days, then the rig stops mining until renewed. Plus a **Free Miner** ($0, 20 MH/s, ~4.8 RPO/day, 12-hour sessions — tap Start once every 12 hours, one per user).
- **Token:** RPO — total supply 500,000,000: mining 10,000,000 (2%), reserve 340,000,000 (68%, top-up later), ecosystem 100,000,000 (20%), team 50,000,000 (10%, locked), no presale
- **Payment:** USDT on BNB Chain (BEP-20) only. RPO payment (10% off) once RPO lists.
- **Referral:** 10% commission (USDT) on every rental your referrals pay; referees get 5% off their first rental. Demo tracking is localStorage-only until the backend is connected.
- **Earn (free, wallet required):** daily check-in (1 RPO/day, 2 RPO on every 7th day of a streak), and one-time quests (1 RPO each: like & quote-retweet @BNBCHAIN, @binance, and @arbitrum on X, then submit your @X name + quote link). Rewards come from the ecosystem allocation (100,000,000 RPO, 20% of supply), not from mining emission. Demo tracking is localStorage-only until the backend is connected.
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
