# RPO Mining

Rent a mining rig for 7 days, your rig mines the RPO token for you — 24/7, no hardware on your side.

## What it is

A new mining project (not a copy of NEB — NEB is mine-with-your-own-CPU; RPO Mining is a rig shop: you rent a rig for 7 days, the farm runs it for you).

- **Rigs (rent per 7 days):** RPO Mini ($1, 50 MH/s, 12 RPO/day), RPO Lite ($7, 200 MH/s, 48 RPO/day), RPO Pro ($25, 750 MH/s, 180 RPO/day), RPO Max ($70, 2,500 MH/s, 600 RPO/day), RPO Ultra ($180, 7,500 MH/s, 1,800 RPO/day) — each rental lasts 7 days, then the rig stops mining until renewed. Plus a **Free Miner** ($0, 10 MH/s, ~2.4 RPO/day, no expiry, one per user).
- **Token:** RPO — total supply 1,000,000,000, mined emission, no presale
- **Site:** static single page (`index.html`) — shop, live simulated dashboard, tokenomics, FAQ

## Status: DEMO

Rentals and earnings on the site are **simulated**. No real payment is taken and no real crypto is mined until real payments and mining contracts are connected. Rigs are stored in the browser (localStorage) with a 7-day expiry each; the Free Miner has no expiry.

## Run it locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Or deploy the folder to any static host (GitHub Pages, Cloudflare Pages, Vercel).
