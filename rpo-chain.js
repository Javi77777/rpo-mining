// RPO chain config — SINGLE source of truth for the L1 Cosmos chain.
//
// TWO chains, ONE active at a time:
//   RPO_CHAIN_TESTNET — rpo-testnet-1 (Altare, public, kept as fallback).
//   RPO_CHAIN_MAINNET — rpo-mainnet-1 (Altare, LIVE since 5 Dec 2026,
//     RPC/REST public via port 26448 + nginx proxy, verified).
// RPO_CHAIN is the ACTIVE config. It is MAINNET since 5 Dec 2026
// (flipped after mainnet was verified producing blocks + reachable
// publicly). index.html and game.html load this file
// via <script src="./rpo-chain.js"> and read RPO_CHAIN / RPO_WALLETS /
// connectCosmosWallet from it — they must NOT hardcode the chain endpoints
// or the chain id anywhere else. (The only exception is the documented
// fallback in game.html, used when this file fails to load: chainId
// 'rpo-testnet-1' with empty endpoints, i.e. the old "node not live yet"
// behaviour.)
//
// Wallets (user 5 Des 04:16 WIB): ONLY the 3 main Cosmos wallets — Keplr,
// Leap, OKX. Keep it simple: 3 native Cosmos wallets, no extra friction.
// Do NOT add any other wallet without a fresh user decision.
(function (root) {
  var RPO_CHAIN_TESTNET = {
    chainId: 'rpo-testnet-1',
    chainName: 'RPO Testnet',
    rpc: 'http://sg-sgp05.altare.global:25741/rpc',
    rest: 'http://sg-sgp05.altare.global:25741/api',
    bech32Prefix: 'rpo',
    denom: 'urpo',          // 1 RPO = 1,000,000 urpo
    coinDenom: 'RPO',
    decimals: 6,
    coinType: 118,
    gasPriceStep: { low: 0.001, average: 0.001, high: 0.002 },
  };

  // MAINNET (rpo-mainnet-1). Same denom/prefix/coinType as testnet; only
  // chainId + endpoints differ. Public via Altare port 26448 + nginx
  // proxy (verified live 5 Dec 2026). Testnet kept below as fallback.
  var RPO_CHAIN_MAINNET = {
    chainId: 'rpo-mainnet-1',
    chainName: 'RPO',
    rpc: 'http://sg-sgp05.altare.global:26448/rpc',
    rest: 'http://sg-sgp05.altare.global:26448/api',
    bech32Prefix: 'rpo',
    denom: 'urpo',
    coinDenom: 'RPO',
    decimals: 6,
    coinType: 118,
    gasPriceStep: { low: 0.001, average: 0.001, high: 0.002 },
  };

  // ACTIVE chain. MAINNET since 5 Dec 2026 (verified live + public).
  // To flip back to testnet (debug only): change this ONE line to
  // RPO_CHAIN_TESTNET.
  var RPO_CHAIN = RPO_CHAIN_MAINNET;

  var RPO_WALLETS = [
    { key: 'keplr', name: 'Keplr', installUrl: 'https://www.keplr.app/download' },
    { key: 'leap', name: 'Leap', installUrl: 'https://www.leapwallet.io/download' },
    { key: 'okx', name: 'OKX Wallet', installUrl: 'https://www.okx.com/download' },
  ];

  // Keplr-style ChainInfo for experimentalSuggestChain. Overrides let a page
  // point at another node (?l1lcd= / ?l1rpc=) without touching this file.
  function rpoChainInfo(overrides) {
    var o = overrides || {};
    var p = RPO_CHAIN.bech32Prefix;
    return {
      chainId: o.chainId || RPO_CHAIN.chainId,
      chainName: RPO_CHAIN.chainName,
      rpc: o.rpc || RPO_CHAIN.rpc,
      rest: o.rest || RPO_CHAIN.rest,
      bip44: { coinType: RPO_CHAIN.coinType },
      bech32Config: {
        bech32PrefixAccAddr: p,
        bech32PrefixAccPub: p + 'pub',
        bech32PrefixValAddr: p + 'valoper',
        bech32PrefixValPub: p + 'valoperpub',
        bech32PrefixConsAddr: p + 'valcons',
        bech32PrefixConsPub: p + 'valconspub',
      },
      currencies: [{ coinDenom: RPO_CHAIN.coinDenom, coinMinimalDenom: RPO_CHAIN.denom, coinDecimals: RPO_CHAIN.decimals }],
      feeCurrencies: [{ coinDenom: RPO_CHAIN.coinDenom, coinMinimalDenom: RPO_CHAIN.denom, coinDecimals: RPO_CHAIN.decimals, gasPriceStep: RPO_CHAIN.gasPriceStep }],
      stakeCurrency: { coinDenom: RPO_CHAIN.coinDenom, coinMinimalDenom: RPO_CHAIN.denom, coinDecimals: RPO_CHAIN.decimals },
    };
  }

  // Provider lookup. All three wallets expose the same Keplr-compatible API
  // (experimentalSuggestChain / enable / getKey). OKX injects its Cosmos
  // provider at window.okxwallet.keplr.
  function getCosmosProvider(key, win) {
    win = win || root;
    if (!win) return null;
    if (key === 'keplr') return win.keplr || null;
    if (key === 'leap') return win.leap || null;
    if (key === 'okx') return (win.okxwallet && win.okxwallet.keplr) || null;
    return null;
  }

  function walletMeta(key) {
    for (var i = 0; i < RPO_WALLETS.length; i++) if (RPO_WALLETS[i].key === key) return RPO_WALLETS[i];
    return null;
  }

  // Connect one Cosmos wallet. Returns a plain result object — never throws.
  //   { ok:true, wallet, name, address }              — connected
  //   { ok:false, installed:false, wallet, name, installUrl } — not installed
  //   { ok:false, installed:true, wallet, name, error }       — rejected/failed
  async function connectCosmosWallet(key, win) {
    var meta = walletMeta(key);
    if (!meta) return { ok: false, wallet: key, name: key, error: 'Unknown wallet: ' + key };
    var provider = getCosmosProvider(key, win);
    if (!provider) return { ok: false, installed: false, wallet: key, name: meta.name, installUrl: meta.installUrl };
    try {
      if (typeof provider.experimentalSuggestChain === 'function') {
        await provider.experimentalSuggestChain(rpoChainInfo());
      }
      await provider.enable(RPO_CHAIN.chainId);
      var k = await provider.getKey(RPO_CHAIN.chainId);
      var addr = k && k.bech32Address ? k.bech32Address : '';
      if (!addr) return { ok: false, installed: true, wallet: key, name: meta.name, error: 'No address returned by the wallet.' };
      return { ok: true, installed: true, wallet: key, name: meta.name, address: addr };
    } catch (e) {
      return { ok: false, installed: true, wallet: key, name: meta.name, error: (e && e.message) || 'connection failed' };
    }
  }

  root.RPO_CHAIN = RPO_CHAIN;
  root.RPO_CHAIN_TESTNET = RPO_CHAIN_TESTNET;
  root.RPO_CHAIN_MAINNET = RPO_CHAIN_MAINNET;
  root.RPO_WALLETS = RPO_WALLETS;
  root.rpoChainInfo = rpoChainInfo;
  root.getCosmosProvider = getCosmosProvider;
  root.connectCosmosWallet = connectCosmosWallet;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { RPO_CHAIN: RPO_CHAIN, RPO_CHAIN_TESTNET: RPO_CHAIN_TESTNET, RPO_CHAIN_MAINNET: RPO_CHAIN_MAINNET, RPO_WALLETS: RPO_WALLETS, rpoChainInfo: rpoChainInfo, getCosmosProvider: getCosmosProvider, connectCosmosWallet: connectCosmosWallet };
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
