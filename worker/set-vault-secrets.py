#!/usr/bin/env python3
"""Set the payout-vault secrets on the rpo-game-bank Worker (one-off, 2 Des 2026).
Reads the signer private key from ~/workspace/wallets/rpo-payout-signer.json
(mode 600) and NEVER prints it. Sets RPO_PAYOUT_SIGNER_KEY, RPO_VAULT_ADDRESS,
RPO_VAULT_CHAIN_ID via the same Cloudflare API helper as deploy-worker.py.
Usage: python3 set-vault-secrets.py
"""
import importlib.util
import json
import sys

_spec = importlib.util.spec_from_file_location('deploy_worker', '/home/hatch/workspace/rpo-mining/worker/deploy-worker.py')
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)
api, ACCOUNT_ID = _mod.api, _mod.ACCOUNT_ID

SCRIPT_NAME = 'rpo-game-bank'
VAULT_ADDRESS = '0x7170515C04c8fB0416837eB32dE6B91815A4c800'
VAULT_CHAIN_ID = '97'


def set_secret(name, value):
    body = json.dumps({'name': name, 'text': value, 'type': 'secret_text'}).encode()
    data = api('PUT', '/accounts/%s/workers/scripts/%s/secrets' % (ACCOUNT_ID, SCRIPT_NAME),
               body=body, content_type='application/json')
    result = data.get('result', {})
    ok = result.get('name') == name
    print(json.dumps({'secret_set': ok, 'name': name}))
    if not ok:
        raise SystemExit(1)


def main():
    with open('/home/hatch/workspace/wallets/rpo-payout-signer.json') as fh:
        signer = json.load(fh)
    key = signer['privateKey']
    if not key.startswith('0x') or len(key) != 66:
        print('bad signer key format', file=sys.stderr)
        raise SystemExit(1)
    print(json.dumps({'signer_address': signer['address']}))
    set_secret('RPO_PAYOUT_SIGNER_KEY', key)
    set_secret('RPO_VAULT_ADDRESS', VAULT_ADDRESS)
    set_secret('RPO_VAULT_CHAIN_ID', VAULT_CHAIN_ID)
    print(json.dumps({'done': True}))


if __name__ == '__main__':
    main()
