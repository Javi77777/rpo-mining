#!/usr/bin/env python3
"""Deploy the RPO site to Cloudflare Pages (project repomining) via the
documented three-step Direct Upload flow (same flow wrangler uses):

  1. GET  /accounts/{id}/pages/projects/{name}/upload-token -> { jwt }
  2. POST /pages/assets/check-missing { hashes } (Bearer jwt) -> missing
  3. POST /pages/assets/upload [{ key, value: base64, metadata, base64 }]
  4. POST /accounts/{id}/pages/projects/{name}/deployments (multipart,
     manifest {"/path": hash}) -> deployment, then poll until success.

A one-shot multipart POST of manifest+files to /deployments returns 200
and a deployment id but the assets never land in the asset store, so
every URL serves HTTP 500. Do NOT go back to that shape.

Asset hash (wrangler's, load-bearing): blake3(base64(fileBytes) +
extensionWithoutDot).hex()[:32]. Needs the `blake3` package — this script
is run with ~/workspace/blake3-venv/bin/python (venv at ~/workspace/blake3-venv (durable; created 4 Dec 2026)).

Auth for the account-scoped calls reuses the registered custom.cloudflare
connection through the surrogate exchange (same pattern as
worker/deploy-worker.py). The short-lived upload JWT is kept in memory
only and never printed. This script never reads, prints or stores the
API token.

Only site files are uploaded: *.html at the root + everything under nft/
except the metadata generator. NEVER the raw repo folder (worker/
contains a live .worker-secret, and .git must stay out).

Usage:
  ~/workspace/blake3-venv/bin/python deploy-pages.py [site-root] [project]
"""
import base64
import hashlib
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

import blake3

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

CONNECTION = "custom.cloudflare"
HOSTS = ["api.cloudflare.com"]
BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT_ID = "792bc07a9a727a04289ee704b5e3244d"
SITE_ROOT = sys.argv[1] if len(sys.argv) > 1 else "/home/hatch/workspace/rpo-mining"
PROJECT = sys.argv[2] if len(sys.argv) > 2 else "repomining"

EXCLUDE_DIRS = {".git", "worker"}
EXCLUDE_FILES = {"gen-metadata.mjs", ".gitignore"}
EXCLUDE_EXTS = {".md", ".py"}


def collect(root):
    files = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in EXCLUDE_DIRS]
        for fn in filenames:
            if fn in EXCLUDE_FILES:
                continue
            if os.path.splitext(fn)[1] in EXCLUDE_EXTS:
                continue
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            files["/" + rel] = full
    return files


def asset_hash(data, rel):
    ext = os.path.splitext(rel)[1].lstrip(".")
    b64 = base64.b64encode(data).decode("ascii")
    return blake3.blake3((b64 + ext).encode("ascii")).hexdigest()[:32]


def api_json(method, url, body=None, headers=None, surrogate=False, timeout=300):
    req = urllib.request.Request(url, data=body, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    if surrogate:
        add_surrogate_to_request(req, CONNECTION, allowed_hosts=HOSTS)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        print("HTTP %s on %s %s: %s" % (e.code, method, url,
              e.read().decode("utf-8", "replace")[:2000]), file=sys.stderr)
        raise SystemExit(1)


def api(method, path, body=None, headers=None, surrogate=True, timeout=300):
    data = api_json(method, BASE + path, body=body, headers=headers,
                    surrogate=surrogate, timeout=timeout)
    if isinstance(data, dict) and data.get("success") is False:
        print("API error: %s" % json.dumps(data.get("errors")), file=sys.stderr)
        raise SystemExit(1)
    return data


def main():
    files = collect(SITE_ROOT)
    assets = {}  # hash -> {path, data, content_type}
    manifest = {}
    for rel, full in sorted(files.items()):
        with open(full, "rb") as f:
            data = f.read()
        h = asset_hash(data, rel)
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        manifest[rel] = h
        assets.setdefault(h, {"path": rel, "data": data, "content_type": ctype})
    print("files: %d, unique assets: %d, total bytes: %d"
          % (len(files), len(assets), sum(len(a["data"]) for a in assets.values())))
    for rel in sorted(files):
        print("  %s -> %s" % (rel, manifest[rel]))

    # 1. upload token (account token via surrogate)
    tok = api("GET", "/accounts/%s/pages/projects/%s/upload-token"
              % (ACCOUNT_ID, PROJECT))
    jwt = tok["result"]["jwt"]
    print("upload-token: received (jwt kept in memory, not printed)")

    # 2. check-missing (Bearer jwt, NOT account-scoped)
    hashes = list(assets.keys())
    cm = api_json("POST", BASE + "/pages/assets/check-missing",
                  body=json.dumps({"hashes": hashes}).encode(),
                  headers={"Content-Type": "application/json",
                           "Authorization": "Bearer " + jwt},
                  surrogate=False)
    if cm.get("success") is False:
        print("check-missing error: %s" % json.dumps(cm.get("errors")), file=sys.stderr)
        raise SystemExit(1)
    res = cm.get("result")
    missing = res if isinstance(res, list) else (res or {}).get("missing", [])
    print("check-missing: %d of %d assets missing" % (len(missing), len(hashes)))

    # 3. upload missing assets (Bearer jwt)
    if missing:
        payload = []
        for h in missing:
            a = assets[h]
            payload.append({"key": h,
                            "value": base64.b64encode(a["data"]).decode("ascii"),
                            "metadata": {"contentType": a["content_type"]},
                            "base64": True})
        up = api_json("POST", BASE + "/pages/assets/upload",
                      body=json.dumps(payload).encode(),
                      headers={"Content-Type": "application/json",
                               "Authorization": "Bearer " + jwt},
                      surrogate=False)
        if up.get("success") is False:
            print("upload error: %s" % json.dumps(up.get("errors")), file=sys.stderr)
            raise SystemExit(1)
        print("upload: %d assets uploaded" % len(missing))
    else:
        print("upload: nothing missing, skipping")

    # 4. create deployment (account token via surrogate, manifest only)
    boundary = "----rpo-pages-" + uuid.uuid4().hex
    body = bytearray()
    body += ('--%s\r\nContent-Disposition: form-data; name="manifest"\r\n'
             'Content-Type: application/json\r\n\r\n' % boundary).encode()
    body += json.dumps(manifest).encode()
    body += b"\r\n"
    body += ('--%s\r\nContent-Disposition: form-data; name="branch"\r\n\r\n'
             'main\r\n' % boundary).encode()
    body += ('--%s--\r\n' % boundary).encode()
    req = urllib.request.Request(
        BASE + "/accounts/%s/pages/projects/%s/deployments" % (ACCOUNT_ID, PROJECT),
        data=bytes(body), method="POST")
    req.add_header("Content-Type", "multipart/form-data; boundary=%s" % boundary)
    add_surrogate_to_request(req, CONNECTION, allowed_hosts=HOSTS)
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            data = json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        print("HTTP %s on create deployment: %s"
              % (e.code, e.read().decode("utf-8", "replace")[:2000]), file=sys.stderr)
        raise SystemExit(1)
    if not data.get("success"):
        print("API error: %s" % json.dumps(data.get("errors")), file=sys.stderr)
        raise SystemExit(1)
    dep = data["result"]
    dep_id = dep["id"]
    print("deployment created: %s url=%s" % (dep_id, dep.get("url")))

    # 5. poll until success
    for _ in range(30):
        time.sleep(10)
        cur = api("GET", "/accounts/%s/pages/projects/%s/deployments/%s"
                  % (ACCOUNT_ID, PROJECT, dep_id))
        stage = (cur["result"] or {}).get("latest_stage") or {}
        print("stage: %s %s" % (stage.get("name"), stage.get("status")))
        if stage.get("status") == "success":
            print(json.dumps({"id": dep_id, "url": cur["result"].get("url"),
                              "env": cur["result"].get("environment")}, indent=2))
            return
        if stage.get("status") in ("failure", "failed", "error"):
            print("deployment FAILED: %s" % json.dumps(stage), file=sys.stderr)
            raise SystemExit(1)
    print("deployment did not reach success within 5 minutes", file=sys.stderr)
    raise SystemExit(1)


if __name__ == "__main__":
    main()
