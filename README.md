# RPO Mining

Buy a mining rig, your rig mines the RPO token for you — 24/7, no hardware on your side.

## What it is

A new mining project (not a copy of NEB — NEB is mine-with-your-own-CPU; RPO Mining is a rig shop: you buy a rig, the farm runs it for you).

- **Rigs:** RPO Mini ($19), RPO Lite ($49), RPO Pro ($149), RPO Max ($499), RPO Ultra ($999)
- **Token:** RPO — total supply 1,000,000,000, mined emission, no presale
- **Site:** static single page (`index.html`) — shop, live simulated dashboard, tokenomics, FAQ

## Status: DEMO

Purchases and earnings on the site are **simulated**. No real payment is taken and no real crypto is mined until real payments and mining contracts are connected. Rigs are stored in the browser (localStorage).

## Run it locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Or deploy the folder to any static host (GitHub Pages, Cloudflare Pages, Vercel).
