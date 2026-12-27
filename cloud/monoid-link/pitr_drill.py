#!/usr/bin/env python3
"""Disposable Cloudflare Worker PITR bookmark restore drill (`monoid-link-pitr-drill`).

Security & isolation invariants (all fail-closed):
  1. Hardcoded disposable Worker name `monoid-link-pitr-drill` and hostname `link-drill.monoid.build`
     (no CLI flag or input override); `workers_dev: false`, `preview_urls: false`, zero `ratelimits`.
  2. Pre-deploy collision scan checks local `cloud/` configs plus live Cloudflare API confirming
     `link-drill.monoid.build` has no existing Workers custom domain binding and no zone DNS record.
  3. Thin outer wrapper `drill_entry.js` enforces constant-time `X-PITR-Drill-Gate` == `env.DRILL_GATE_TOKEN`
     for every route except `GET /healthz` (zero edits to `monoid-link-server` source).
  4. Non-production isolated vars (`MONOID_LINK_ENV=development`, `MONOID_LINK_ALLOW_PASSWORD_AUTH=true`,
     `ALLOW_TEST_HOOKS=false`); uses only fictional `drill-<rand>@example.com` test accounts.
  5. Ephemeral high-entropy `PITR_ADMIN_TOKEN` and `DRILL_GATE_TOKEN` are passed solely via stdin to
     `wrangler secret put` on the disposable Worker — never written to disk, logs, `GITHUB_ENV`, step summary, or argv.
  6. Refuses all 3xx redirects and summarizes 3xx/non-JSON responses concisely (status, redirect host, HTML `<title>` only).
  7. Always deletes `monoid-link-pitr-drill` (`--force`), removes any residual `link-drill.monoid.build`
     custom domain binding owned by the drill Worker, waits for Cloudflare to auto-reclaim its DNS record
     without ever deleting DNS records directly, verifies all 3 (Worker, custom domain, DNS) are absent,
     and confirms `app.monoid.build` and `link.monoid.build` `/healthz` stay 200.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import html
import http.client
import importlib.util
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_TEMPLATE = HERE / "pitr_drill_wrangler.jsonc"

_DEPLOY_SPEC = importlib.util.spec_from_file_location("monoid_link_deploy_shared", HERE / "deploy.py")
assert _DEPLOY_SPEC and _DEPLOY_SPEC.loader
deploy = importlib.util.module_from_spec(_DEPLOY_SPEC)
_DEPLOY_SPEC.loader.exec_module(deploy)

DRILL_WORKER_NAME = "monoid-link-pitr-drill"
DRILL_DOMAIN = "link-drill.monoid.build"
DRILL_ZONE_NAME = "monoid.build"
DRILL_URL = f"https://{DRILL_DOMAIN}"
DRILL_GATE_HEADER = "x-pitr-drill-gate"
ALLOWED_DRILL_SECRETS = frozenset({"PITR_ADMIN_TOKEN", "DRILL_GATE_TOKEN"})
PROD_LINK_WORKER_NAME = deploy.WORKER_NAME  # "monoid-link-server"
PROD_LINK_HOST = deploy.CUSTOM_DOMAIN  # "link.monoid.build"

DRILL_VARS = {
    "MONOID_CLOUD_ORIGIN": "https://app.monoid.build",
    "MONOID_JWKS_URL": "https://app.monoid.build/.well-known/stillfail-grant-keys",
    "MONOID_IDENTITY_ISSUER": "stillfail-cloud",
    "MONOID_IDENTITY_AUDIENCE": "monoid.link",
    "MONOID_LINK_ENV": "development",
    "MONOID_LINK_ALLOW_PASSWORD_AUTH": "true",
    "POP_SKEW_MS": "300000",
    "ALLOW_TEST_HOOKS": "false",
}

DRILL_ROUTES = [{"pattern": DRILL_DOMAIN, "custom_domain": True}]
DRILL_RULES = [{"type": "ESModule", "globs": ["dist/index.js"]}]

DRILL_TEMPLATE_BASE_CONFIG: dict[str, Any] = {
    "name": DRILL_WORKER_NAME,
    "main": "drill_entry.js",
    "compatibility_date": deploy.COMPATIBILITY_DATE,
    "compatibility_flags": deploy.COMPATIBILITY_FLAGS,
    "workers_dev": False,
    "preview_urls": False,
    "no_bundle": True,
    "rules": DRILL_RULES,
    "routes": DRILL_ROUTES,
    "durable_objects": {"bindings": deploy.EXPECTED_DO_BINDINGS},
    "migrations": deploy.EXPECTED_MIGRATIONS,
    "assets": {
        "directory": "./empty-assets",
        "binding": "CLI_ASSETS",
        "run_worker_first": True,
    },
    "vars": DRILL_VARS,
}

DRILL_ENTRY_JS = """\
import inner, { UserDO, ChannelDO, DirectoryDO, WsConnDO, RelayRoomDO, AccountDO } from "./dist/index.js";

export { UserDO, ChannelDO, DirectoryDO, WsConnDO, RelayRoomDO, AccountDO };

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || b.length === 0) {
    return false;
  }
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (i < a.length ? a.charCodeAt(i) : 0) ^ (i < b.length ? b.charCodeAt(i) : 0);
  }
  return diff === 0;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return inner.fetch(request, env, ctx);
    }
    const expected = typeof env?.DRILL_GATE_TOKEN === "string" ? env.DRILL_GATE_TOKEN.trim() : "";
    const provided = (request.headers.get("x-pitr-drill-gate") || "").trim();
    if (!constantTimeEqual(provided, expected)) {
      return Response.json({ code: "drill_gate_denied" }, { status: 403 });
    }
    return inner.fetch(request, env, ctx);
  },
};
"""

SCRIPT_NOT_FOUND_RE = re.compile(r"not found|does not exist|code:\s*10007", re.I)


def fail(message: str) -> None:
    deploy.fail(message)


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sha256_b64u(raw: bytes) -> str:
    return _b64u(hashlib.sha256(raw).digest())


def _sha256_hex(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _node_ed25519(payload: dict[str, Any]) -> dict[str, str]:
    script = (
        "const crypto = require('node:crypto');"
        "const chunks = [];"
        "process.stdin.on('data', (c) => chunks.push(c));"
        "process.stdin.on('end', () => {"
        "  const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));"
        "  if (req.op === 'keygen') {"
        "    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');"
        "    const spki = publicKey.export({ type: 'spki', format: 'der' });"
        "    const pubRaw = spki.subarray(spki.length - 32);"
        "    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString('utf8');"
        "    process.stdout.write(JSON.stringify({ pub_b64: pubRaw.toString('base64url'), priv_pem: privPem }));"
        "  } else if (req.op === 'keygen_p256') {"
        "    const ec = crypto.createECDH('prime256v1');"
        "    process.stdout.write(JSON.stringify({ pub_b64: ec.generateKeys().toString('base64url') }));"
        "  } else if (req.op === 'sign') {"
        "    const sig = crypto.sign(null, Buffer.from(req.msg_b64, 'base64url'), req.priv_pem);"
        "    process.stdout.write(JSON.stringify({ sig_b64: sig.toString('base64url') }));"
        "  } else {"
        "    throw new Error('unknown op');"
        "  }"
        "});"
    )
    done = subprocess.run(
        ["node", "-e", script],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
    )
    return json.loads(done.stdout)


def ed25519_keygen() -> tuple[str, str]:
    out = _node_ed25519({"op": "keygen"})
    return out["priv_pem"], out["pub_b64"]


def ed25519_sign_b64u(priv_pem: str, msg: bytes) -> str:
    out = _node_ed25519({"op": "sign", "priv_pem": priv_pem, "msg_b64": _b64u(msg)})
    return out["sig_b64"]


def cbor(value: Any) -> bytes:
    """Core deterministic CBOR (RFC 8949, 4.2.1) of what a signed entry has: counts, bytes, text and maps with text keys."""

    def head(major: int, n: int) -> bytes:
        if n < 24:
            return bytes([major << 5 | n])
        size = next(k for k in (1, 2, 4, 8) if n < 1 << 8 * k)
        return bytes([major << 5 | 24 + (1, 2, 4, 8).index(size)]) + n.to_bytes(size, "big")

    if isinstance(value, int):
        return head(0, value)
    if isinstance(value, bytes):
        return head(2, len(value)) + value
    if isinstance(value, str):
        return head(3, len(value.encode("utf-8"))) + value.encode("utf-8")
    items = sorted((cbor(k), cbor(v)) for k, v in value.items())
    return head(5, len(items)) + b"".join(k + v for k, v in items)


ZERO_HASH = bytes(32)


def signed_entry(domain: str, fields: dict[str, Any], priv_pem: str) -> dict[str, str]:
    """`entry_b64` and `entry_hash` of an entry signed as the clients sign it: the server refuses any other."""
    sig = ed25519_sign_b64u(priv_pem, domain.encode("ascii") + b"\0" + cbor(fields))
    raw = cbor({**fields, "sig": _b64u_decode(sig)})
    return {"entry_b64": _b64u(raw), "entry_hash": _sha256_b64u(raw)}


def keychain_genesis(device_id: str, dev_priv: str, dev_pub: str) -> dict[str, Any]:
    """The first entry of the drill account's keychain. Nobody holds the keys it names beside the device's own."""
    now = int(time.time() * 1000)
    fields = {
        "created_at_ms": now,
        "device": {
            "added_at_ms": now,
            "device_id": uuid.UUID(device_id).bytes,
            "hw_presence": "os_keyring",
            "label": "PITR drill",
            "pk_approval_p256": _b64u_decode(_node_ed25519({"op": "keygen_p256"})["pub_b64"]),
            "pk_device_box": secrets.token_bytes(32),
            "pk_device_sign": _b64u_decode(dev_pub),
            "platform": "native_linux",
        },
        "kind": "genesis",
        "pk_backup_box": secrets.token_bytes(32),
        "pk_recovery": _b64u_decode(ed25519_keygen()[1]),
        "prev_hash": ZERO_HASH,
        "seq": 0,
        "signer_id": device_id,
        "signer_kind": "device",
    }
    return {
        "root_id": _sha256_b64u(b"monoid.link/person-genesis/v1\0" + cbor(fields)),
        "seq": 0,
        "prev_hash": _b64u(ZERO_HASH),
        "kind": "genesis",
        "signer_kind": "device",
        "signer_id": device_id,
        "device_id": device_id,
        "pk_device_sign": dev_pub,
        "created_at_ms": now,
        **signed_entry("monoid.link/person-entry/v1", fields, dev_priv),
    }


def roster_entry(
    *,
    kind: str,
    channel_id: str,
    roster_seq: int,
    prev_hash: str,
    epoch_id: int,
    device_id: str,
    root_id: str,
    dev_priv: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    fields = {
        "actor_id": uuid.UUID(device_id).bytes,
        "actor_keychain_seq": 0,
        "actor_kind": "device",
        "actor_root_id": _b64u_decode(root_id),
        "channel_id": uuid.UUID(channel_id).bytes,
        "created_at_ms": int(time.time() * 1000),
        "epoch_id": epoch_id,
        "kind": kind,
        "payload": {"epoch_key_commit": secrets.token_bytes(32), **payload},
        "prev_hash": _b64u_decode(prev_hash),
        "roster_seq": roster_seq,
    }
    return {
        "roster_seq": roster_seq,
        "prev_hash": prev_hash,
        "kind": kind,
        "epoch_id": epoch_id,
        **signed_entry("monoid.link/roster-entry/v1", fields, dev_priv),
    }


def sign_pop_headers(
    *,
    actor_kind: str,
    actor_id: str,
    priv_pem: str,
    method: str,
    path_and_query: str,
    body_bytes: bytes = b"",
) -> dict[str, str]:
    ts_raw = str(int(time.time() * 1000))
    nonce = _b64u(secrets.token_bytes(16))
    body_hex = _sha256_hex(body_bytes)
    msg = (
        f"monoid.link/pop-http/v1\0"
        f"{actor_kind}\n{actor_id}\n{method.upper()}\n{path_and_query}\n{body_hex}\n{ts_raw}\n{nonce}"
    ).encode("utf-8")
    sig = ed25519_sign_b64u(priv_pem, msg)
    return {
        "x-monoid-actor-kind": actor_kind,
        "x-monoid-actor-id": actor_id,
        "x-monoid-timestamp-ms": ts_raw,
        "x-monoid-nonce": nonce,
        "x-monoid-sig": sig,
    }


def write_drill_entry(staging_dir: Path) -> Path:
    entry_path = staging_dir / "drill_entry.js"
    entry_path.write_text(DRILL_ENTRY_JS, encoding="utf-8")
    return entry_path


def assert_exact_drill_template_config(config: dict[str, Any]) -> None:
    if "build" in config:
        fail("drill config template must not contain 'build'")
    if "route" in config:
        fail("drill config template must not define singular 'route'")
    if "ratelimits" in config:
        fail("drill config template must not define 'ratelimits' (namespace_id is account-global)")
    vars_obj = config.get("vars")
    if isinstance(vars_obj, dict):
        for secret_key in sorted(ALLOWED_DRILL_SECRETS):
            if secret_key in vars_obj:
                fail(f"drill config template must not place {secret_key} in 'vars'")
    if not deploy.strict_equal(config, DRILL_TEMPLATE_BASE_CONFIG):
        fail(
            f"drill config template failed strict allowlist check: "
            f"{deploy._diff_summary(config, DRILL_TEMPLATE_BASE_CONFIG)}"
        )


def assert_exact_drill_rendered_config(
    config: dict[str, Any],
    *,
    expected_main: str,
    expected_assets_dir: str,
    account_id: str | None,
) -> None:
    if "build" in config:
        fail("rendered drill config must not contain 'build'")
    if "route" in config:
        fail("rendered drill config must not define singular 'route'")
    if "ratelimits" in config:
        fail("rendered drill config must not define 'ratelimits' (namespace_id is account-global)")
    expected: dict[str, Any] = {
        **DRILL_TEMPLATE_BASE_CONFIG,
        "main": expected_main,
        "assets": {
            "directory": expected_assets_dir,
            "binding": "CLI_ASSETS",
            "run_worker_first": True,
        },
    }
    if account_id is not None:
        if not deploy.ACCOUNT_ID_RE.fullmatch(account_id):
            fail("invalid Cloudflare account_id format")
        expected["account_id"] = account_id
    if not deploy.strict_equal(config, expected):
        fail(
            f"rendered drill config failed strict allowlist check: "
            f"{deploy._diff_summary(config, expected)}"
        )


def assert_no_collision(config: dict[str, Any], cloud_dir: Path = deploy.CLOUD_DIR) -> None:
    existing_names, existing_hosts = deploy.scan_existing_monoid_cloud(cloud_dir)
    existing_names.add(PROD_LINK_WORKER_NAME.lower())
    existing_hosts.add(PROD_LINK_HOST.lower())

    name = config.get("name")
    if name != DRILL_WORKER_NAME:
        fail(f"drill Worker name must be exactly {DRILL_WORKER_NAME!r}, got {name!r}")
    lower_name = name.lower()
    if lower_name in existing_names:
        fail(f"drill Worker name collides with existing Worker: {name}")
    if any(lower_name.startswith(prefix) for prefix in deploy.PROTECTED_WORKER_PREFIXES):
        fail(f"drill Worker name uses reserved Monoid Cloud prefix: {name}")
    if "route" in config:
        fail("drill Worker config must not declare singular 'route'")
    if "ratelimits" in config:
        fail("drill Worker config must not declare ratelimits (namespace_id is account-global)")
    if config.get("workers_dev") is not False:
        fail("drill Worker config must set workers_dev: false")
    if config.get("preview_urls") is not False:
        fail("drill Worker config must set preview_urls: false")
    if not deploy.strict_equal(config.get("routes"), DRILL_ROUTES):
        fail(f"drill Worker routes must be strictly {DRILL_ROUTES!r}, got {config.get('routes')!r}")
    if not deploy.strict_equal(config.get("rules"), DRILL_RULES):
        fail(f"drill Worker rules must be strictly {DRILL_RULES!r}, got {config.get('rules')!r}")
    if DRILL_DOMAIN.lower() in existing_hosts:
        fail(f"drill hostname {DRILL_DOMAIN!r} collides with existing Monoid Cloud host")


def build_rendered_drill_config(
    template_path: Path,
    *,
    staged_main: Path,
    staged_assets: Path,
    account_id: str | None,
    cloud_dir: Path = deploy.CLOUD_DIR,
) -> dict[str, Any]:
    template = deploy.parse_jsonc_strict(template_path)
    assert_exact_drill_template_config(template)
    assert_no_collision(template, cloud_dir)

    rendered: dict[str, Any] = {
        **template,
        "main": str(staged_main.resolve()),
        "assets": {
            **template["assets"],
            "directory": str(staged_assets.resolve()),
        },
    }
    if account_id is not None:
        rendered["account_id"] = account_id

    assert_exact_drill_rendered_config(
        rendered,
        expected_main=str(staged_main.resolve()),
        expected_assets_dir=str(staged_assets.resolve()),
        account_id=account_id,
    )
    assert_no_collision(rendered, cloud_dir)
    return rendered


def _scrub(text: str, secrets_to_scrub: tuple[str, ...] | str) -> str:
    items = (secrets_to_scrub,) if isinstance(secrets_to_scrub, str) else secrets_to_scrub
    out = text
    for s in items:
        if s:
            out = out.replace(s, "[REDACTED]")
    return out


def set_drill_secret(
    secret_name: str,
    secret_value: str,
    *,
    cfg_path: Path,
    cwd: Path,
    env: dict[str, str],
) -> None:
    if secret_name not in ALLOWED_DRILL_SECRETS:
        fail(f"refusing disallowed drill secret name: {secret_name!r}")
    if not secret_value or len(secret_value) < 32:
        fail(f"refusing weak or empty ephemeral {secret_name}")
    if not deploy.WRANGLER_BIN.is_file() or not os.access(deploy.WRANGLER_BIN, os.X_OK):
        fail(f"pinned wrangler binary not found or not executable: {deploy.WRANGLER_BIN}")
    cmd = [
        str(deploy.WRANGLER_BIN),
        "secret",
        "put",
        secret_name,
        "--config",
        str(cfg_path),
    ]
    done = subprocess.run(
        cmd,
        input=secret_value,
        cwd=cwd,
        env=env,
        text=True,
        capture_output=True,
    )
    if done.returncode != 0:
        combined = _scrub(done.stdout + done.stderr, secret_value)
        print(combined, file=sys.stderr, flush=True)
        fail(f"wrangler secret put {secret_name} failed with status {done.returncode}")


def _cf_api_json(
    url: str,
    token: str,
    *,
    method: str = "GET",
    label: str,
) -> dict[str, Any]:
    status, content_type, raw, location = _drill_http_request(
        url,
        method=method,
        headers={"authorization": f"Bearer {token}"},
        timeout=30,
    )
    if not (200 <= status < 300):
        detail = summarize_unexpected_response(status, content_type, raw, location)
        fail(f"Cloudflare {method} {label} failed: {detail}")
    try:
        payload = deploy.parse_json_strict(raw.decode("utf-8"), label)
    except SystemExit:
        raise
    if not isinstance(payload, dict) or payload.get("success") is not True:
        fail(f"Cloudflare {label} returned success != true")
    return payload


def cf_zone_id(token: str, zone_name: str = DRILL_ZONE_NAME) -> str:
    q = urllib.parse.urlencode({"name": zone_name})
    payload = _cf_api_json(
        f"https://api.cloudflare.com/client/v4/zones?{q}",
        token,
        label=f"zones?name={zone_name}",
    )
    result = payload.get("result")
    if not isinstance(result, list):
        fail(f"Cloudflare zones?name={zone_name} returned non-list result")
    matches = [z for z in result if isinstance(z, dict) and str(z.get("name", "")).lower() == zone_name.lower()]
    if len(matches) != 1 or not isinstance(matches[0].get("id"), str) or not matches[0]["id"]:
        fail(f"expected exactly 1 Cloudflare zone for {zone_name!r}, found {len(matches)}")
    return matches[0]["id"]


def list_cloudflare_worker_names(account_id: str, token: str) -> list[str]:
    payload = _cf_api_json(
        f"https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts",
        token,
        label="workers/scripts",
    )
    result = payload.get("result")
    if not isinstance(result, list):
        fail("Cloudflare workers/scripts returned non-list result")
    names: list[str] = []
    for item in result:
        if isinstance(item, dict) and isinstance(item.get("id"), str):
            names.append(item["id"])
    return names


def list_cloudflare_custom_domains(account_id: str, token: str, hostname: str = DRILL_DOMAIN) -> list[dict[str, Any]]:
    payload = _cf_api_json(
        f"https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/domains",
        token,
        label="workers/domains",
    )
    result = payload.get("result")
    if not isinstance(result, list):
        fail("Cloudflare workers/domains returned non-list result")
    target = hostname.lower()
    return [
        item for item in result
        if isinstance(item, dict) and str(item.get("hostname", "")).lower() == target
    ]


def list_cloudflare_dns_records(zone_id: str, token: str, hostname: str = DRILL_DOMAIN) -> list[dict[str, Any]]:
    q = urllib.parse.urlencode({"name": hostname, "per_page": 100})
    payload = _cf_api_json(
        f"https://api.cloudflare.com/client/v4/zones/{zone_id}/dns_records?{q}",
        token,
        label=f"dns_records?name={hostname}",
    )
    result = payload.get("result")
    if not isinstance(result, list):
        fail(f"Cloudflare dns_records?name={hostname} returned non-list result")
    target = hostname.lower()
    return [
        item for item in result
        if isinstance(item, dict) and str(item.get("name", "")).lower() == target
    ]


def assert_drill_domain_unclaimed(account_id: str, zone_id: str, token: str) -> None:
    domains = list_cloudflare_custom_domains(account_id, token, DRILL_DOMAIN)
    if domains:
        services = sorted({str(d.get("service", "unknown")) for d in domains})
        fail(
            f"refusing deploy: custom domain {DRILL_DOMAIN!r} is already bound "
            f"to Worker(s): {', '.join(services)}"
        )
    records = list_cloudflare_dns_records(zone_id, token, DRILL_DOMAIN)
    if records:
        rtypes = sorted({str(r.get("type", "unknown")) for r in records})
        fail(
            f"refusing deploy: DNS record(s) already exist for {DRILL_DOMAIN!r} "
            f"in zone {DRILL_ZONE_NAME!r} (types: {', '.join(rtypes)})"
        )
    print(
        f"Pre-deploy check OK: {DRILL_DOMAIN} has no existing custom domain binding or DNS record in {DRILL_ZONE_NAME}.",
        flush=True,
    )


def delete_drill_worker(
    *,
    account_id: str,
    zone_id: str,
    token: str,
    env: dict[str, str],
    cwd: Path,
    dns_wait_attempts: int = 6,
    dns_wait_interval: float = 5.0,
) -> None:
    if not deploy.WRANGLER_BIN.is_file() or not os.access(deploy.WRANGLER_BIN, os.X_OK):
        fail(f"pinned wrangler binary not found or not executable: {deploy.WRANGLER_BIN}")
    cmd = [
        str(deploy.WRANGLER_BIN),
        "delete",
        "--name",
        DRILL_WORKER_NAME,
        "--force",
    ]
    done = subprocess.run(cmd, cwd=cwd, env=env, text=True, capture_output=True)
    combined = done.stdout + done.stderr
    if done.returncode != 0 and not SCRIPT_NOT_FOUND_RE.search(combined):
        print(_scrub(combined, token), file=sys.stderr, flush=True)
        fail(f"wrangler delete --name {DRILL_WORKER_NAME} exited with status {done.returncode}")
    if combined.strip():
        print(_scrub(combined, token), end="" if combined.endswith("\n") else "\n", flush=True)

    # Remove any residual custom domain binding strictly for DRILL_DOMAIN owned by DRILL_WORKER_NAME.
    domains = list_cloudflare_custom_domains(account_id, token, DRILL_DOMAIN)
    for dom in domains:
        svc = str(dom.get("service", ""))
        dom_id = str(dom.get("id", ""))
        if svc != DRILL_WORKER_NAME:
            fail(f"refusing to delete custom domain {DRILL_DOMAIN!r} owned by unexpected Worker {svc!r}")
        if dom_id:
            _cf_api_json(
                f"https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/domains/{dom_id}",
                token,
                method="DELETE",
                label=f"DELETE workers/domains/{dom_id}",
            )
            print(f"Removed residual custom domain binding {dom_id} for {DRILL_DOMAIN}.", flush=True)

    # Never blindly DELETE zone DNS records: if a pre-existing non-Workers DNS record
    # triggered `assert_drill_domain_unclaimed`, `--cleanup-only` must not delete it.
    # Deleting the Worker and its custom domain binding lets Cloudflare reclaim the managed DNS record.
    domains_after = list_cloudflare_custom_domains(account_id, token, DRILL_DOMAIN)
    names_after = list_cloudflare_worker_names(account_id, token)
    records_after = list_cloudflare_dns_records(zone_id, token, DRILL_DOMAIN)
    for attempt in range(dns_wait_attempts):
        if not records_after:
            break
        if attempt + 1 < dns_wait_attempts:
            # timer: wait for Cloudflare to automatically reclaim DNS record after custom domain deletion
            time.sleep(dns_wait_interval)
            records_after = list_cloudflare_dns_records(zone_id, token, DRILL_DOMAIN)
    errors: list[str] = []
    if DRILL_WORKER_NAME in names_after:
        errors.append(f"Worker {DRILL_WORKER_NAME!r} still exists in workers/scripts")
    else:
        print(f"Verified cleanup [1/3]: Worker {DRILL_WORKER_NAME} absent from Cloudflare workers/scripts.", flush=True)
    if domains_after:
        errors.append(f"custom domain {DRILL_DOMAIN!r} still exists in workers/domains ({len(domains_after)})")
    else:
        print(f"Verified cleanup [2/3]: custom domain {DRILL_DOMAIN} absent from Cloudflare workers/domains.", flush=True)
    if records_after:
        errors.append(f"DNS record {DRILL_DOMAIN!r} still exists in zone {DRILL_ZONE_NAME!r} ({len(records_after)})")
    else:
        print(f"Verified cleanup [3/3]: DNS record {DRILL_DOMAIN} absent from Cloudflare zone {DRILL_ZONE_NAME}.", flush=True)
    if errors:
        fail("disposable PITR drill cleanup incomplete: " + "; ".join(errors))


def check_prod_healthz() -> None:
    for url in (deploy.APP_HEALTHZ_URL, f"{deploy.LINK_BASE_URL}/healthz"):
        try:
            status, content_type, raw, location = _drill_http_request(url, timeout=30)
        except (OSError, http.client.HTTPException) as err:
            fail(f"production health check failed for {url}: {err}")
        if status != 200:
            fail(
                f"production health check {url} failed: "
                f"{summarize_unexpected_response(status, content_type, raw, location)}"
            )
    print(f"Production healthz OK: {deploy.APP_HEALTHZ_URL}=200, {deploy.LINK_BASE_URL}/healthz=200", flush=True)


HTML_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow 3xx redirects (e.g. Cloudflare Access login redirects)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _ = (req, fp, code, msg, headers, newurl)
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _drill_http_request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 30.0,
) -> tuple[int, str, bytes, str]:
    req_headers = {"user-agent": deploy.USER_AGENT}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        resp = _NO_REDIRECT_OPENER.open(req, timeout=timeout)
    except urllib.error.HTTPError as err:
        resp = err
    with resp:
        content_type = resp.headers.get("content-type", "") if resp.headers else ""
        location = resp.headers.get("location", "") if resp.headers else ""
        return resp.status, content_type, resp.read(), location


def summarize_unexpected_response(
    status: int,
    content_type: str,
    raw: bytes,
    location: str = "",
) -> str:
    """Summarize 3xx or non-JSON responses without dumping HTML bodies or redirect query strings."""
    if 300 <= status < 400:
        host = ""
        if location:
            try:
                host = urllib.parse.urlsplit(location).hostname or ""
            except ValueError:
                host = ""
        if host:
            return f"HTTP {status} unexpected redirect to host={host}"
        return f"HTTP {status} unexpected redirect"

    short_ct = content_type.split(";", 1)[0].strip() or "unknown"
    text = raw.decode("utf-8", errors="replace")
    m = HTML_TITLE_RE.search(text)
    if m:
        title = re.sub(r"\s+", " ", html.unescape(m.group(1))).strip()[:120]
        if title:
            return f"HTTP {status} non-JSON response (content-type={short_ct}, title={title!r})"
    return f"HTTP {status} non-JSON response (content-type={short_ct})"


_TRANSIENT_5XX_STATUSES = frozenset(range(500, 600))
_READY_RETRY_NON_JSON_STATUSES = _TRANSIENT_5XX_STATUSES | frozenset({404})
_DEFAULT_REQUEST_TIMEOUT_SECONDS = 30.0
_WAIT_READY_DEADLINE_SECONDS = 180.0
_WAIT_STABILIZE_DEADLINE_SECONDS = 75.0


def _api_json(
    base_url: str,
    method: str,
    path_and_query: str,
    *,
    bearer: str | None = None,
    gate_token: str | None = None,
    body_obj: dict[str, Any] | None = None,
    extra_headers: dict[str, str] | None = None,
    timeout: float = _DEFAULT_REQUEST_TIMEOUT_SECONDS,
    retryable_non_json_statuses: frozenset[int] = frozenset(),
) -> tuple[int, dict[str, Any]]:
    headers: dict[str, str] = {}
    if gate_token:
        headers[DRILL_GATE_HEADER] = gate_token
    if bearer:
        headers["authorization"] = f"Bearer {bearer}"
    raw_body: bytes | None = None
    if body_obj is not None:
        headers["content-type"] = "application/json"
        raw_body = json.dumps(body_obj).encode("utf-8")
    if extra_headers:
        headers.update(extra_headers)
    status, content_type, raw, location = _drill_http_request(
        f"{base_url}{path_and_query}",
        method=method,
        headers=headers,
        body=raw_body,
        timeout=timeout,
    )
    if 300 <= status < 400:
        fail(f"{method} {path_and_query} refused: {summarize_unexpected_response(status, content_type, raw, location)}")
    if not raw:
        return status, {}
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except ValueError:
        summary = summarize_unexpected_response(status, content_type, raw, location)
        if status in retryable_non_json_statuses:
            return status, {"_non_json_summary": summary}
        fail(f"{method} {path_and_query} refused: {summary}")
    if not isinstance(parsed, dict):
        summary = summarize_unexpected_response(status, content_type, raw, location)
        if status in retryable_non_json_statuses:
            return status, {"_non_json_summary": summary}
        fail(f"{method} {path_and_query} refused: {summary}")
    return status, parsed


def _remaining_timeout(deadline: float, cap: float = _DEFAULT_REQUEST_TIMEOUT_SECONDS) -> float | None:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None
    return min(cap, remaining)


def _wait_with_deadline(
    *,
    deadline_seconds: float,
    interval_seconds: float,
    max_attempts: int | None,
    step: Callable[[Callable[[], float | None]], str | None],
) -> str:
    """Run `step(next_timeout)` until it returns None (ok) or deadline/max_attempts expires."""
    deadline = time.monotonic() + deadline_seconds
    last_err = ""
    attempts = 0
    while max_attempts is None or attempts < max_attempts:
        if deadline - time.monotonic() <= 0:
            break
        attempts += 1
        err = step(lambda: _remaining_timeout(deadline))
        if err is None:
            return ""
        last_err = err
        if max_attempts is not None and attempts >= max_attempts:
            break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        # timer: retry wait bounded by caller's monotonic deadline
        time.sleep(min(interval_seconds, remaining))
    return last_err or f"deadline of {deadline_seconds:.0f}s reached"


def _format_api_error(status: int, body: dict[str, Any], fallback_code: str) -> str:
    if "_non_json_summary" in body:
        return str(body["_non_json_summary"])
    return f"HTTP {status} {body.get('code', fallback_code)}"


def _wait_ready(
    base_url: str,
    *,
    deadline_seconds: float = _WAIT_READY_DEADLINE_SECONDS,
    interval_seconds: float = 5.0,
    max_attempts: int | None = None,
) -> None:
    def attempt(next_timeout: Callable[[], float | None]) -> str | None:
        req_timeout = next_timeout()
        if req_timeout is None:
            return "deadline reached"
        try:
            # 3xx and non-JSON 200 (e.g. login pages) fail immediately; 404/5xx (JSON or HTML) retry.
            status, body = _api_json(
                base_url,
                "GET",
                "/healthz",
                timeout=req_timeout,
                retryable_non_json_statuses=_READY_RETRY_NON_JSON_STATUSES,
            )
            if status == 200 and body.get("ok") is True:
                return None
            if "_non_json_summary" in body:
                return str(body["_non_json_summary"])
            return f"HTTP {status}: {body}"
        except (OSError, http.client.HTTPException) as err:
            return str(err)

    last_err = _wait_with_deadline(
        deadline_seconds=deadline_seconds,
        interval_seconds=interval_seconds,
        max_attempts=max_attempts,
        step=attempt,
    )
    if last_err:
        fail(f"drill Worker {base_url}/healthz did not become ready: {last_err}")


def _wait_gate_enforced(
    base_url: str,
    gate_token: str,
    *,
    deadline_seconds: float = _WAIT_STABILIZE_DEADLINE_SECONDS,
    max_attempts: int | None = 15,
    interval_seconds: float = 5.0,
    required_consecutive_ok: int = 3,
) -> None:
    """Confirm DRILL_GATE_TOKEN both rejects missing headers (403) and forwards valid headers (401)."""
    state = {"consecutive_ok": 0}

    def attempt(next_timeout: Callable[[], float | None]) -> str | None:
        req_timeout = next_timeout()
        if req_timeout is None:
            return "deadline reached"
        try:
            st_no, body_no = _api_json(
                base_url,
                "GET",
                "/api/v1/me",
                timeout=req_timeout,
                retryable_non_json_statuses=_TRANSIENT_5XX_STATUSES,
            )
            if not (st_no == 403 and body_no.get("code") == "drill_gate_denied"):
                state["consecutive_ok"] = 0
                return (
                    "without gate header expected 403 drill_gate_denied, "
                    f"got {_format_api_error(st_no, body_no, 'unexpected')}"
                )
            req_timeout2 = next_timeout()
            if req_timeout2 is None:
                state["consecutive_ok"] = 0
                return "deadline reached before gated probe"
            st_ok, body_ok = _api_json(
                base_url,
                "GET",
                "/api/v1/me",
                gate_token=gate_token,
                timeout=req_timeout2,
                retryable_non_json_statuses=_TRANSIENT_5XX_STATUSES,
            )
            if st_ok == 401 and body_ok.get("code") == "unauthorized":
                state["consecutive_ok"] += 1
                if state["consecutive_ok"] >= required_consecutive_ok:
                    return None
                return f"stabilizing {state['consecutive_ok']}/{required_consecutive_ok}"
            state["consecutive_ok"] = 0
            return (
                "with gate header expected 401 unauthorized, "
                f"got {_format_api_error(st_ok, body_ok, 'unexpected')}"
            )
        except (OSError, http.client.HTTPException) as err:
            state["consecutive_ok"] = 0
            return str(err)

    last_err = _wait_with_deadline(
        deadline_seconds=deadline_seconds,
        interval_seconds=interval_seconds,
        max_attempts=max_attempts,
        step=attempt,
    )
    if last_err:
        fail(
            f"drill gate check failed to stabilize ({state['consecutive_ok']}/{required_consecutive_ok} consecutive OK) "
            f"on {base_url}: {last_err}"
        )


def _wait_bookmark(
    base_url: str,
    cid: str,
    pitr_token: str,
    *,
    gate_token: str = "",
    deadline_seconds: float = _WAIT_STABILIZE_DEADLINE_SECONDS,
    max_attempts: int | None = 15,
    interval_seconds: float = 5.0,
    required_consecutive_ok: int = 3,
) -> str:
    state: dict[str, Any] = {"consecutive_ok": 0, "bookmark": ""}

    def attempt(next_timeout: Callable[[], float | None]) -> str | None:
        req_timeout = next_timeout()
        if req_timeout is None:
            return "deadline reached"
        try:
            # 3xx and non-5xx non-JSON fail immediately; HTML/JSON 5xx and connection blips reset & retry.
            status, body = _api_json(
                base_url,
                "POST",
                f"/internal/pitr/channels/{cid}/bookmark",
                bearer=pitr_token,
                gate_token=gate_token or None,
                timeout=req_timeout,
                retryable_non_json_statuses=_TRANSIENT_5XX_STATUSES,
            )
        except (OSError, http.client.HTTPException) as err:
            state["consecutive_ok"] = 0
            return str(err)
        if status == 200 and isinstance(body.get("bookmark"), str) and body["bookmark"]:
            state["consecutive_ok"] += 1
            if state["consecutive_ok"] >= required_consecutive_ok:
                state["bookmark"] = body["bookmark"]
                return None
            return f"stabilizing {state['consecutive_ok']}/{required_consecutive_ok}"
        state["consecutive_ok"] = 0
        detail = _format_api_error(status, body, "error")
        if status != 404 and not (500 <= status < 600):
            fail(
                f"PITR bookmark failed to stabilize (0/{required_consecutive_ok} consecutive OK) "
                f"on drill channel {cid}: {detail}"
            )
        return detail

    last_err = _wait_with_deadline(
        deadline_seconds=deadline_seconds,
        interval_seconds=interval_seconds,
        max_attempts=max_attempts,
        step=attempt,
    )
    if last_err:
        fail(
            f"PITR bookmark failed to stabilize ({state['consecutive_ok']}/{required_consecutive_ok} consecutive OK) "
            f"on drill channel {cid}: {last_err}"
        )
    return str(state["bookmark"])


def _post_envelope_body(
    *,
    epoch_id: int,
    roster_seq: int,
    tail_seq: int,
    label: str,
) -> dict[str, Any]:
    return {
        "expected_epoch_id": epoch_id,
        "expected_roster_seq": roster_seq,
        "expected_tail_seq": tail_seq,
        "sender_tag": _b64u(secrets.token_bytes(16)),
        "client_msg_id": str(uuid.uuid4()),
        "nonce_b64": _b64u(secrets.token_bytes(24)),
        "ct_b64": _b64u(f"pitr-drill-{label}-{secrets.token_hex(8)}".encode("utf-8")),
    }


def run_pitr_drill(
    base_url: str,
    pitr_token: str,
    *,
    gate_token: str = "",
    wait_interval: float = 5.0,
) -> dict[str, Any]:
    if not gate_token or len(gate_token) < 32:
        fail("DRILL_GATE_TOKEN (>=32 chars) is required for PITR drill requests")
    _wait_ready(base_url, interval_seconds=wait_interval)
    _wait_gate_enforced(base_url, gate_token, interval_seconds=wait_interval)

    def api(
        method: str,
        path_and_query: str,
        *,
        bearer: str | None = None,
        body_obj: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        return _api_json(
            base_url,
            method,
            path_and_query,
            bearer=bearer,
            gate_token=gate_token,
            body_obj=body_obj,
            extra_headers=extra_headers,
        )

    # 1. Register fictional password-auth test account and initialize Ed25519 device keychain.
    suffix = secrets.token_hex(6)
    email = f"drill-{suffix}@example.com"
    password = f"DrillPass_{secrets.token_hex(12)}!"
    st, reg = api(
        "POST",
        "/api/v1/auth/register",
        body_obj={"email": email, "password": password, "display_name": f"PITR Drill {suffix}"},
    )
    if st != 201 or not isinstance(reg.get("session_token"), str):
        fail(f"drill register failed: HTTP {st} {reg}")
    uid = str(reg["user_id"])
    session_token = str(reg["session_token"])

    dev_priv, dev_pub = ed25519_keygen()
    device_id = str(uuid.uuid4())
    genesis = keychain_genesis(device_id, dev_priv, dev_pub)
    st, kc = api("POST", "/api/v1/me/keychain/entries", bearer=session_token, body_obj=genesis)
    if st != 201:
        fail(f"drill keychain init failed: HTTP {st} {kc}")
    signer = {"device_id": device_id, "root_id": genesis["root_id"], "dev_priv": dev_priv}

    # 2. Create disposable test channel. Its id is in the signed entry, so it is made here.
    cid = str(uuid.uuid4())
    st, ch = api(
        "POST",
        "/api/v1/channels",
        bearer=session_token,
        body_obj={
            "channel_id": cid,
            "kind": "chat",
            "mode": "persistent",
            "title": f"pitr-drill-{suffix}",
            "roster_entry": roster_entry(
                kind="channel.create",
                channel_id=cid,
                roster_seq=0,
                prev_hash=_b64u(ZERO_HASH),
                epoch_id=1,
                payload={
                    "channel_kind": "chat",
                    "member_user_id": uuid.UUID(uid).bytes,
                    "member_root_id": _b64u_decode(genesis["root_id"]),
                },
                **signer,
            ),
            "epoch_boxes": [
                {
                    "recipient_id": f"user:{uid}",
                    "suite_id": 1,
                    "enc_b64": _b64u(secrets.token_bytes(32)),
                    "ct_b64": _b64u(secrets.token_bytes(48)),
                }
            ],
        },
    )
    if st != 201:
        fail(f"drill channel create failed: HTTP {st} {ch}")
    roster_head = str(ch["roster_head"])
    roster_seq = int(ch["roster_seq"])
    current_epoch = int(ch["current_epoch"])

    # 3. Post baseline message seq=1.
    st, m1 = api(
        "POST",
        f"/api/v1/channels/{cid}/envelopes",
        bearer=session_token,
        body_obj=_post_envelope_body(epoch_id=current_epoch, roster_seq=roster_seq, tail_seq=0, label="seq1"),
    )
    if st != 201 or int(m1.get("seq", -1)) != 1:
        fail(f"drill baseline seq=1 failed: HTTP {st} {m1}")

    # 4. Create, redeem, and admit test agent link BEFORE bookmark, and confirm it works.
    #    That way restoring to the bookmark keeps the link row in `capability_links` so
    #    `checkPitrSafety` genuinely revokes it (410 revoked) rather than missing the row.
    inv_priv, inv_pub = ed25519_keygen()
    ag_priv, ag_pub = ed25519_keygen()
    _, ag_box_pub = ed25519_keygen()
    redeem_raw = secrets.token_bytes(32)
    redeem_key_b64 = _b64u(redeem_raw)
    redeem_hash_b64 = _sha256_b64u(redeem_raw)

    link_expires_at_ms = int(time.time() * 1000) + 3_600_000
    st, lk = api(
        "POST",
        f"/api/v1/channels/{cid}/links",
        bearer=session_token,
        body_obj={
            "kind": "chat_agent",
            "link_mode": "temporary",
            "agent_label": "pitr-drill-bot",
            "pk_invite": inv_pub,
            "redeem_hash_b64": redeem_hash_b64,
            "admission_cert_b64": _b64u(secrets.token_bytes(32)),
            "expires_at_ms": link_expires_at_ms,
        },
    )
    if st != 201:
        fail(f"drill link create failed: HTTP {st} {lk}")
    link_id = str(lk["link_id"])

    delegation_bytes = json.dumps(
        {
            "v": 1,
            "link_id": link_id,
            "channel_id": cid,
            "pk_agent_sign": ag_pub,
            "pk_agent_box": ag_box_pub,
            "agent_label": "pitr-drill-bot",
        }
    ).encode("utf-8")
    delegation_sig = ed25519_sign_b64u(inv_priv, b"monoid.link/agent-delegation/v1\0" + delegation_bytes)
    st, red = api(
        "POST",
        f"/api/v1/links/{link_id}/redeem",
        body_obj={
            "redeem_key_b64": redeem_key_b64,
            "pk_agent_sign": ag_pub,
            "pk_agent_box": ag_box_pub,
            "delegation_b64": _b64u(delegation_bytes),
            "delegation_sig_b64": delegation_sig,
            "agent_label": "pitr-drill-bot",
        },
    )
    if st != 200:
        fail(f"drill link redeem failed: HTTP {st} {red}")

    admit_seq = roster_seq + 1
    admit_epoch = current_epoch + 1
    st, adm = api(
        "POST",
        f"/api/v1/channels/{cid}/links/{link_id}/admit",
        bearer=session_token,
        body_obj={
            "expected_epoch_id": current_epoch,
            "expected_roster_seq": roster_seq,
            "roster_entry": roster_entry(
                kind="agent.admit",
                channel_id=cid,
                roster_seq=admit_seq,
                prev_hash=roster_head,
                epoch_id=admit_epoch,
                payload={
                    "link_id": uuid.UUID(link_id).bytes,
                    "pk_agent_sign": _b64u_decode(ag_pub),
                    "pk_agent_box": _b64u_decode(ag_box_pub),
                    "inviter_root_id": _b64u_decode(genesis["root_id"]),
                    "anchor_seq": 0,
                    "anchor_msg_hash": ZERO_HASH,
                    "expires_at_ms": link_expires_at_ms,
                },
                **signer,
            ),
            "epoch_boxes": [
                {
                    "recipient_id": f"user:{uid}",
                    "suite_id": 1,
                    "enc_b64": _b64u(secrets.token_bytes(32)),
                    "ct_b64": _b64u(secrets.token_bytes(48)),
                },
                {
                    "recipient_id": f"link:{link_id}",
                    "suite_id": 1,
                    "enc_b64": _b64u(secrets.token_bytes(32)),
                    "ct_b64": _b64u(secrets.token_bytes(48)),
                },
            ],
        },
    )
    if st != 200:
        fail(f"drill link admit failed: HTTP {st} {adm}")

    # Confirm the admitted agent link can actively read seq=1 before taking the bookmark.
    pre_read_path = f"/api/v1/channels/{cid}/envelopes?after_seq=0&limit=10"
    ag_read_pop = sign_pop_headers(
        actor_kind="agent",
        actor_id=link_id,
        priv_pem=ag_priv,
        method="GET",
        path_and_query=pre_read_path,
    )
    st, ag_pre = api("GET", pre_read_path, extra_headers=ag_read_pop)
    if st != 200:
        fail(f"admitted agent pre-bookmark read failed: HTTP {st} {ag_pre}")

    # 5. Capture Cloudflare DO SQLite PITR bookmark (3 consecutive 200s to absorb secret propagation).
    bookmark = _wait_bookmark(base_url, cid, pitr_token, gate_token=gate_token, interval_seconds=wait_interval)
    print(f"Captured stabilized PITR bookmark for drill channel {cid} (len={len(bookmark)}).", flush=True)

    # 6. Mutate state AFTER bookmark: post seq=2.
    st, m2 = api(
        "POST",
        f"/api/v1/channels/{cid}/envelopes",
        bearer=session_token,
        body_obj=_post_envelope_body(epoch_id=admit_epoch, roster_seq=admit_seq, tail_seq=1, label="seq2"),
    )
    if st != 201 or int(m2.get("seq", -1)) != 2:
        fail(f"drill post-bookmark seq=2 failed: HTTP {st} {m2}")

    # Sanity-check seq=1 and seq=2 both exist before restore.
    st, pre_list = api(
        "GET",
        f"/api/v1/channels/{cid}/envelopes?after_seq=0&limit=10",
        bearer=session_token,
    )
    pre_seqs = [int(item["seq"]) for item in pre_list.get("tail", [])] if isinstance(pre_list.get("tail"), list) else []
    if st != 200 or pre_seqs != [1, 2]:
        fail(f"unexpected pre-restore envelopes: HTTP {st} seqs={pre_seqs}")

    # 6. Restore to bookmark. Never blindly retry on 504 outcome_unknown!
    st, rest = api(
        "POST",
        f"/internal/pitr/channels/{cid}/restore",
        bearer=pitr_token,
        body_obj={"bookmark": bookmark},
    )
    if st == 504:
        fail(f"PITR restore returned 504 outcome_unknown; stopping without retry: {rest}")
    if st != 200 or rest.get("restored") is not True or rest.get("locked") is not True:
        fail(f"PITR restore failed: HTTP {st} {rest}")

    # 7. Core ground-truth checks after restore:
    #    (a) seq=2 disappeared and seq=1 remains;
    #    (b) owner write is rejected with 409 pitr_locked;
    #    (c) test agent link is rejected with 410 revoked.
    st, post_list = api(
        "GET",
        f"/api/v1/channels/{cid}/envelopes?after_seq=0&limit=10",
        bearer=session_token,
    )
    post_seqs = [int(item["seq"]) for item in post_list.get("tail", [])] if isinstance(post_list.get("tail"), list) else []
    if st != 200 or post_seqs != [1]:
        fail(f"PITR rollback verification FAILED: expected only seq [1], got HTTP {st} seqs={post_seqs}")

    env_path = f"/api/v1/channels/{cid}/envelopes"
    locked_body = _post_envelope_body(epoch_id=admit_epoch, roster_seq=admit_seq, tail_seq=1, label="blocked")
    st, blk = api("POST", env_path, bearer=session_token, body_obj=locked_body)
    if st != 409 or blk.get("code") != "pitr_locked":
        fail(f"expected owner post 409 pitr_locked after restore, got HTTP {st} {blk}")

    ag_body = _post_envelope_body(epoch_id=admit_epoch, roster_seq=admit_seq, tail_seq=1, label="ag-blocked")
    ag_raw = json.dumps(ag_body).encode("utf-8")
    ag_pop = sign_pop_headers(
        actor_kind="agent",
        actor_id=link_id,
        priv_pem=ag_priv,
        method="POST",
        path_and_query=env_path,
        body_bytes=ag_raw,
    )
    st, ag_blk = api("POST", env_path, body_obj=ag_body, extra_headers=ag_pop)
    if st != 410 or ag_blk.get("code") != "revoked":
        fail(f"expected agent link 410 revoked after restore, got HTTP {st} {ag_blk}")

    # 8. Owner unlocks without PITR_ADMIN_TOKEN, can post again, and revoked link stays 410 revoked.
    st, unl = api(
        "POST",
        f"/internal/pitr/channels/{cid}/unlock",
        bearer=session_token,
        body_obj={"confirm_members": True},
    )
    if st != 200 or unl.get("pitr_locked") is not False:
        fail(f"owner unlock failed: HTTP {st} {unl}")

    st, ch_after = api("GET", f"/api/v1/channels/{cid}", bearer=session_token)
    if st != 200:
        fail(f"channel read after unlock failed: HTTP {st} {ch_after}")
    st, m_after = api(
        "POST",
        env_path,
        bearer=session_token,
        body_obj=_post_envelope_body(
            epoch_id=int(ch_after["current_epoch"]),
            roster_seq=int(ch_after["roster_seq"]),
            tail_seq=int(ch_after["next_seq"]) - 1,
            label="post-unlock",
        ),
    )
    if st != 201:
        fail(f"owner post after unlock failed: HTTP {st} {m_after}")

    ag_body2 = _post_envelope_body(
        epoch_id=int(ch_after["current_epoch"]),
        roster_seq=int(ch_after["roster_seq"]),
        tail_seq=int(m_after["seq"]),
        label="ag-still-blocked",
    )
    ag_raw2 = json.dumps(ag_body2).encode("utf-8")
    ag_pop2 = sign_pop_headers(
        actor_kind="agent",
        actor_id=link_id,
        priv_pem=ag_priv,
        method="POST",
        path_and_query=env_path,
        body_bytes=ag_raw2,
    )
    st, ag_blk2 = api("POST", env_path, body_obj=ag_body2, extra_headers=ag_pop2)
    if st != 410 or ag_blk2.get("code") != "revoked":
        fail(f"expected agent link to remain 410 revoked after unlock, got HTTP {st} {ag_blk2}")

    return {
        "channel_id": cid,
        "pre_seqs": pre_seqs,
        "post_seqs": post_seqs,
        "post_unlock_seq": int(m_after["seq"]),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Disposable Cloudflare PITR drill for monoid-link-pitr-drill")
    parser.add_argument("--bundle-dir", type=Path, help="Path to verified dist-bundle directory")
    parser.add_argument("--config-template", default=DEFAULT_TEMPLATE, type=Path, help="Path to pitr_drill_wrangler.jsonc")
    parser.add_argument("--dry-run", action="store_true", help="Render config and run wrangler deploy --dry-run")
    parser.add_argument("--verify-bundle-only", action="store_true", help="Verify bundle allowlist and manifest only")
    parser.add_argument("--cleanup-only", action="store_true", help="Force-delete monoid-link-pitr-drill and verify absence")
    args = parser.parse_args(argv)

    if args.cleanup_only:
        token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
        if not token:
            fail("CLOUDFLARE_API_TOKEN is required for --cleanup-only")
        account_id = deploy.cf_account_id(token)
        zone_id = cf_zone_id(token, DRILL_ZONE_NAME)
        cf_env = {
            **os.environ,
            "CLOUDFLARE_API_TOKEN": token,
            "CLOUDFLARE_ACCOUNT_ID": account_id,
        }
        with tempfile.TemporaryDirectory(prefix="monoid-link-pitr-cleanup-") as tmp:
            delete_drill_worker(
                account_id=account_id,
                zone_id=zone_id,
                token=token,
                env=cf_env,
                cwd=Path(tmp),
            )
        check_prod_healthz()
        return 0

    if not args.bundle_dir:
        fail("--bundle-dir is required unless --cleanup-only is passed")
    bundle_dir = args.bundle_dir.resolve()
    if args.verify_bundle_only:
        verified, _, _ = deploy.validate_and_stage_bundle(bundle_dir, staging_dir=None)
        print(f"Verified bundle ({len(verified)} files): {', '.join(verified)}", flush=True)
        return 0

    with tempfile.TemporaryDirectory(prefix="monoid-link-pitr-drill-") as tmp:
        staging_dir = Path(tmp)
        verified, staged_main, _ = deploy.validate_and_stage_bundle(bundle_dir, staging_dir=staging_dir)
        assert staged_main is not None
        drill_entry = write_drill_entry(staging_dir)
        # Always deploy drill Worker with an empty assets dir (no CLI binaries needed).
        empty_assets = staging_dir / "empty-assets"
        empty_assets.mkdir(parents=True, exist_ok=False)
        print(f"Verified bundle ({len(verified)} files): {', '.join(verified)}", flush=True)

        if args.dry_run:
            rendered = build_rendered_drill_config(
                args.config_template.resolve(),
                staged_main=drill_entry,
                staged_assets=empty_assets,
                account_id=None,
                cloud_dir=deploy.CLOUD_DIR,
            )
            local_cfg = staging_dir / "wrangler.local.json"
            local_cfg.write_text(json.dumps(rendered, indent=2) + "\n", encoding="utf-8")
            print("=== Rendered PITR drill Wrangler config (dry-run, no account_id) ===", flush=True)
            print(json.dumps(rendered, indent=2), flush=True)

            dry_env = {
                k: v for k, v in os.environ.items()
                if k not in (
                    "CLOUDFLARE_API_TOKEN",
                    "CLOUDFLARE_ACCOUNT_ID",
                    "CLOUDFLARE_API_KEY",
                    "CLOUDFLARE_EMAIL",
                    "PITR_ADMIN_TOKEN",
                    "DRILL_GATE_TOKEN",
                )
            }
            out_dir = staging_dir / "wrangler-out"
            print("=== Running pinned wrangler deploy --dry-run ===", flush=True)
            wrangler_out = deploy.run_wrangler(
                ["deploy", "--config", str(local_cfg), "--dry-run", "--outdir", str(out_dir)],
                cwd=staging_dir,
                env=dry_env,
            )
            print(wrangler_out, end="" if wrangler_out.endswith("\n") else "\n", flush=True)
            return 0

        token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
        if not token:
            fail("CLOUDFLARE_API_TOKEN is required for live PITR drill (pass --dry-run for local verification)")

        pitr_token = os.environ.get("PITR_ADMIN_TOKEN", "").strip()
        if not pitr_token:
            pitr_token = secrets.token_hex(32)
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(f"::add-mask::{pitr_token}", flush=True)

        gate_token = os.environ.get("DRILL_GATE_TOKEN", "").strip()
        if not gate_token:
            gate_token = secrets.token_hex(32)
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(f"::add-mask::{gate_token}", flush=True)

        account_id = deploy.cf_account_id(token)
        zone_id = cf_zone_id(token, DRILL_ZONE_NAME)
        assert_drill_domain_unclaimed(account_id, zone_id, token)

        rendered = build_rendered_drill_config(
            args.config_template.resolve(),
            staged_main=drill_entry,
            staged_assets=empty_assets,
            account_id=account_id,
            cloud_dir=deploy.CLOUD_DIR,
        )
        local_cfg = staging_dir / "wrangler.local.json"
        fd = os.open(local_cfg, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(rendered, fh, indent=2)
            fh.write("\n")

        cf_env = {
            **{
                k: v for k, v in os.environ.items()
                if k not in ("PITR_ADMIN_TOKEN", "DRILL_GATE_TOKEN")
            },
            "CLOUDFLARE_API_TOKEN": token,
            "CLOUDFLARE_ACCOUNT_ID": account_id,
        }

        drill_exc: BaseException | None = None
        cleanup_exc: BaseException | None = None
        try:
            print(f"=== Deploying disposable Worker {DRILL_WORKER_NAME} -> {DRILL_URL} ===", flush=True)
            wrangler_out = deploy.run_wrangler(["deploy", "--config", str(local_cfg)], cwd=staging_dir, env=cf_env)
            print(_scrub(wrangler_out, (pitr_token, gate_token)), end="" if wrangler_out.endswith("\n") else "\n", flush=True)

            print(f"=== Setting ephemeral PITR_ADMIN_TOKEN on {DRILL_WORKER_NAME} (stdin only) ===", flush=True)
            set_drill_secret("PITR_ADMIN_TOKEN", pitr_token, cfg_path=local_cfg, cwd=staging_dir, env=cf_env)
            print(f"=== Setting ephemeral DRILL_GATE_TOKEN on {DRILL_WORKER_NAME} (stdin only) ===", flush=True)
            set_drill_secret("DRILL_GATE_TOKEN", gate_token, cfg_path=local_cfg, cwd=staging_dir, env=cf_env)

            print(f"=== Running real Cloudflare PITR restore drill against {DRILL_URL} ===", flush=True)
            result = run_pitr_drill(DRILL_URL, pitr_token, gate_token=gate_token)
            print(f"PITR drill PASS: {json.dumps(result)}", flush=True)
        except BaseException as err:
            drill_exc = err
        finally:
            try:
                print(f"=== Deleting disposable Worker {DRILL_WORKER_NAME} and verifying {DRILL_DOMAIN} absence ===", flush=True)
                delete_drill_worker(
                    account_id=account_id,
                    zone_id=zone_id,
                    token=token,
                    env=cf_env,
                    cwd=staging_dir,
                )
                check_prod_healthz()
            except BaseException as err:
                cleanup_exc = err

        if drill_exc is not None:
            raise drill_exc
        if cleanup_exc is not None:
            raise cleanup_exc
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
