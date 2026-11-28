# RPO Mining

Rent a mining rig for 7 days, your rig mines the RPO token for you — 24/7, no hardware on your side.

## What it is

A new mining project (not a copy of NEB — NEB is mine-with-your-own-CPU; RPO Mining is a rig shop: you rent a rig for 7 days, the farm runs it for you).

- **Rigs (rent per 7 days):** RPO Mini ($1), RPO Lite ($7), RPO Pro ($25), RPO Max ($70), RPO Ultra ($180) — each rental lasts 7 days, then the rig stops mining until renewed
- **Token:** RPO — total supply 1,000,000,000, mined emission, no presale
- **Site:** static single page (`index.html`) — shop, live simulated dashboard, tokenomics, FAQ

## Status: DEMO

Rentals and earnings on the site are **simulated**. No real payment is taken and no real crypto is mined until real payments and mining contracts are connected. Rigs are stored in the browser (localStorage) with a 7-day expiry each.

## Run it locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Or deploy the folder to any static host (GitHub Pages, Cloudflare Pages, Vercel).
