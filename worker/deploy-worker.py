#!/usr/bin/env python3
"""Deploy the RPO Game Bank Worker to Cloudflare Workers via the REST API.

Auth reuses the registered custom.cloudflare connection through the
surrogate exchange (same pattern as the AURA deploy-worker.py). This
script never reads, prints or stores the API token. The Worker secret
is generated here, written to ~/workspace/rpo-mining/worker/.worker-secret
(mode 600), and never printed.

Usage:
  deploy-worker.py <script-file> <script-name> [--account-id ID] [--kv-title TITLE]

  --kv-title TITLE: use/create a KV namespace with this title instead of
  RPO_GAME_BANK_KV (for a second instance, e.g. the mainnet Worker).
"""
import json
import os
import secrets
import sys
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

CONNECTION = "custom.cloudflare"
HOSTS = ["api.cloudflare.com"]
BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT_ID = "792bc07a9a727a04289ee704b5e3244d"
KV_TITLE = "RPO_GAME_BANK_KV"
SECRET_NAME = "RPO_GAME_BANK_SECRET"
SECRET_FILE = "/home/hatch/workspace/rpo-mining/worker/.worker-secret"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def call(method, url, body=None, content_type=None, timeout=300):
    req = urllib.request.Request(url, data=body, method=method)
    if content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, CONNECTION, allowed_hosts=HOSTS)
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        print("HTTP %s: %s" % (e.code, detail), file=sys.stderr)
        raise
    try:
        return json.loads(raw.decode("utf-8"))
    except ValueError:
        return {"raw": raw.decode("utf-8", "replace")}


def api(method, path, body=None, content_type=None, timeout=300):
    data = call(method, BASE + path, body=body, content_type=content_type, timeout=timeout)
    if isinstance(data, dict) and data.get("success") is False:
        print("API error: %s" % json.dumps(data.get("errors")), file=sys.stderr)
        raise SystemExit(1)
    return data


def get_or_create_kv(account_id, kv_title=KV_TITLE):
    data = api("GET", "/accounts/%s/storage/kv/namespaces" % account_id)
    for ns in data.get("result", []):
        if ns.get("title") == kv_title:
            print(json.dumps({"kv_namespace": "existing", "id": ns.get("id"), "title": ns.get("title")}))
            return ns.get("id")
    body = json.dumps({"title": kv_title}).encode()
    data = api("POST", "/accounts/%s/storage/kv/namespaces" % account_id,
               body=body, content_type="application/json")
    result = data.get("result", {})
    print(json.dumps({"kv_namespace": "created", "id": result.get("id"), "title": result.get("title")}))
    return result.get("id")


def get_subdomain(account_id):
    try:
        data = api("GET", "/accounts/%s/workers/subdomain" % account_id)
        result = data.get("result", {})
        return result.get("subdomain"), result.get("enabled")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None, False
        raise


def enable_subdomain(account_id):
    body = json.dumps({"enabled": True}).encode()
    data = api("PUT", "/accounts/%s/workers/subdomain" % account_id,
               body=body, content_type="application/json")
    result = data.get("result", {})
    print(json.dumps({"subdomain_enabled": result.get("enabled"), "subdomain": result.get("subdomain")}))
    return result.get("subdomain")


def build_multipart_script(metadata_json, script_bytes):
    boundary = "----workers-boundary-7d3f1a9c"
    buf = bytearray()
    buf += ("--" + boundary + "\r\n").encode()
    buf += b'Content-Disposition: form-data; name="metadata"\r\n'
    buf += b"Content-Type: application/json\r\n\r\n"
    buf += metadata_json.encode() + b"\r\n"
    buf += ("--" + boundary + "\r\n").encode()
    buf += b'Content-Disposition: form-data; name="worker.js"; filename="worker.js"\r\n'
    buf += b"Content-Type: application/javascript+module\r\n\r\n"
    buf += script_bytes + b"\r\n"
    buf += ("--" + boundary + "--\r\n").encode()
    return bytes(buf), "multipart/form-data; boundary=" + boundary


def upload_script(account_id, script_name, script_bytes, kv_id):
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2026-11-07",
        # workers_dev MUST be explicit: without it the script uploads
        # fine but is NOT reachable on <name>.<subdomain>.workers.dev
        # (Cloudflare serves the "nothing here yet" placeholder).
        # Root cause of the 2026-11-08 404 — fixed 2026-11-08.
        "workers_dev": True,
        "bindings": [
            {"type": "kv_namespace", "name": "RPO_GAME_BANK_KV", "namespace_id": kv_id},
            {"type": "durable_object_namespace", "name": "GAME_BANK_DO", "class_name": "WalletLock"},
        ],
        # Durable Object migration (WalletLock, 1 Des 2026) — APPLIED on the
        # first deploy with the DO. Re-sending it fails (API 10074: the class
        # is already depended on by existing Durable Objects), so it is only
        # sent when CF_DO_MIGRATE=1 is set in the environment.
        **({"migrations": {"new_sqlite_classes": ["WalletLock"], "tag": "v1"}} if os.environ.get("CF_DO_MIGRATE") == "1" else {}),
    }
    body, ctype = build_multipart_script(json.dumps(metadata), script_bytes)
    data = api("PUT", "/accounts/%s/workers/scripts/%s" % (account_id, script_name),
               body=body, content_type=ctype, timeout=600)
    result = data.get("result", {})
    print(json.dumps({"script": result.get("id"), "uploaded": True}))
    return result


def enable_script_subdomain(account_id, script_name):
    """Enable workers.dev serving for THIS script.

    Root cause of the 2026-11-08 404 (found 2026-11-08 ~09:25 WIB):
    Cloudflare defaults a new script's per-script workers.dev to
    enabled=false. The `workers_dev: true` upload-metadata flag and the
    PATCH-settings calls did NOT flip it — GET .../scripts/<name>/subdomain
    returned {"enabled": false} even after three "successful" PATCHes and
    two re-uploads. The per-script endpoint below is the one that actually
    turns the route on. Without it Cloudflare serves the "nothing here
    yet" placeholder at <script>.<subdomain>.workers.dev.
    """
    body = json.dumps({"enabled": True}).encode()
    data = api("POST", "/accounts/%s/workers/scripts/%s/subdomain" % (account_id, script_name),
               body=body, content_type="application/json")
    result = data.get("result", {})
    print(json.dumps({"script_workers_dev": result.get("enabled"),
                      "previews_enabled": result.get("previews_enabled")}))
    return result.get("enabled")


def get_or_create_secret():
    if os.path.exists(SECRET_FILE):
        with open(SECRET_FILE, "r") as fh:
            value = fh.read().strip()
        if value:
            print(json.dumps({"secret": "reused from file (not printed)"}))
            return value
    value = secrets.token_hex(32)
    fd = os.open(SECRET_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(value + "\n")
    print(json.dumps({"secret": "generated and stored in .worker-secret (mode 600, not printed)"}))
    return value


def set_secret(account_id, script_name, value):
    body = json.dumps({"name": SECRET_NAME, "text": value, "type": "secret_text"}).encode()
    data = api("PUT", "/accounts/%s/workers/scripts/%s/secrets" % (account_id, script_name),
               body=body, content_type="application/json")
    result = data.get("result", {})
    print(json.dumps({"secret_set": result.get("name") == SECRET_NAME, "name": result.get("name")}))
    return result


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        sys.exit(2)
    script_file, script_name = argv[1], argv[2]
    account_id = ACCOUNT_ID
    if "--account-id" in argv:
        account_id = argv[argv.index("--account-id") + 1]
    # --kv-title (5 Des 2026): deploy a SECOND instance with its own KV
    # namespace (e.g. RPO_GAME_BANK_KV_MAINNET for the mainnet Worker).
    # Default is the original title, so existing deploys are unchanged.
    kv_title = KV_TITLE
    if "--kv-title" in argv:
        kv_title = argv[argv.index("--kv-title") + 1]
    with open(script_file, "rb") as fh:
        script_bytes = fh.read()
    print(json.dumps({"bundle_bytes": len(script_bytes)}))
    kv_id = get_or_create_kv(account_id, kv_title)
    subdomain, enabled = get_subdomain(account_id)
    print(json.dumps({"workers_subdomain": subdomain, "enabled": enabled}))
    if not subdomain:
        subdomain = enable_subdomain(account_id)
    upload_script(account_id, script_name, script_bytes, kv_id)
    enable_script_subdomain(account_id, script_name)
    secret = get_or_create_secret()
    set_secret(account_id, script_name, secret)
    url = "https://%s.%s.workers.dev" % (script_name, subdomain)
    print(json.dumps({"worker_url": url, "kv_namespace_id": kv_id}))


if __name__ == "__main__":
    main(sys.argv)
