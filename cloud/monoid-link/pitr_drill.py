#!/usr/bin/env python3
"""Disposable Cloudflare Worker PITR bookmark restore drill (`monoid-link-pitr-drill`).

Security & isolation invariants (all fail-closed):
  1. Hardcoded disposable Worker name `monoid-link-pitr-drill` (no CLI flag or input override).
  2. No `routes` / no Custom Domain binding; uses only temporary `https://monoid-link-pitr-drill.*.workers.dev`.
  3. Collision scan reuses `deploy.py` and also forbids overlap with `monoid-link-server` / `link.monoid.build`.
  4. Non-production isolated vars (`MONOID_LINK_ENV=development`, `MONOID_LINK_ALLOW_PASSWORD_AUTH=true`,
     `ALLOW_TEST_HOOKS=false`); uses only fictional `drill-<rand>@example.com` test accounts.
  5. Ephemeral high-entropy `PITR_ADMIN_TOKEN` is passed solely via stdin to `wrangler secret put` on the
     disposable Worker — never written to disk, logs, `GITHUB_ENV`, step summary, or argv.
  6. Always deletes `monoid-link-pitr-drill` (`--force`) and verifies it is absent from Cloudflare's
     Worker script list, then confirms `app.monoid.build` and `link.monoid.build` `/healthz` stay 200.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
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
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_TEMPLATE = HERE / "pitr_drill_wrangler.jsonc"

_DEPLOY_SPEC = importlib.util.spec_from_file_location("monoid_link_deploy_shared", HERE / "deploy.py")
assert _DEPLOY_SPEC and _DEPLOY_SPEC.loader
deploy = importlib.util.module_from_spec(_DEPLOY_SPEC)
_DEPLOY_SPEC.loader.exec_module(deploy)

DRILL_WORKER_NAME = "monoid-link-pitr-drill"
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

DRILL_TEMPLATE_BASE_CONFIG: dict[str, Any] = {
    "name": DRILL_WORKER_NAME,
    "main": "dist/index.js",
    "compatibility_date": deploy.COMPATIBILITY_DATE,
    "compatibility_flags": deploy.COMPATIBILITY_FLAGS,
    "workers_dev": True,
    "preview_urls": False,
    "no_bundle": True,
    "durable_objects": {"bindings": deploy.EXPECTED_DO_BINDINGS},
    "migrations": deploy.EXPECTED_MIGRATIONS,
    "assets": {
        "directory": "./empty-assets",
        "binding": "CLI_ASSETS",
        "run_worker_first": True,
    },
    "vars": DRILL_VARS,
}

WORKERS_DEV_URL_RE = re.compile(
    r"https://monoid-link-pitr-drill\.[a-z0-9-]+\.workers\.dev(?=$|[\s/])",
    re.I,
)
SCRIPT_NOT_FOUND_RE = re.compile(r"not found|does not exist|code:\s*10007", re.I)


def fail(message: str) -> None:
    deploy.fail(message)


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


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


def assert_exact_drill_template_config(config: dict[str, Any]) -> None:
    if "build" in config:
        fail("drill config template must not contain 'build'")
    if "routes" in config or "route" in config:
        fail("drill config template must not define 'routes' or 'route'")
    if "ratelimits" in config:
        fail("drill config template must not define 'ratelimits' (namespace_id is account-global)")
    vars_obj = config.get("vars")
    if isinstance(vars_obj, dict) and "PITR_ADMIN_TOKEN" in vars_obj:
        fail("drill config template must not place PITR_ADMIN_TOKEN in 'vars'")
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
    if "routes" in config or "route" in config:
        fail("rendered drill config must not define 'routes' or 'route'")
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
    if "routes" in config or "route" in config:
        fail("drill Worker config must not declare routes or custom domains")
    if "ratelimits" in config:
        fail("drill Worker config must not declare ratelimits (namespace_id is account-global)")
    if config.get("workers_dev") is not True:
        fail("drill Worker config must set workers_dev: true")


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


def parse_workers_dev_url(wrangler_output: str) -> str:
    match = WORKERS_DEV_URL_RE.search(wrangler_output)
    if not match:
        fail("could not locate https://monoid-link-pitr-drill.*.workers.dev URL in wrangler deploy output")
    url = match.group(0).rstrip("/")
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if (
        parsed.scheme != "https"
        or not host.startswith(f"{DRILL_WORKER_NAME}.")
        or not host.endswith(".workers.dev")
        or host == PROD_LINK_HOST
    ):
        fail(f"refusing non-drill URL: {url!r}")
    return url


def _scrub(text: str, secret: str) -> str:
    return text.replace(secret, "[REDACTED]") if secret else text


def set_drill_secret(
    secret_value: str,
    *,
    cfg_path: Path,
    cwd: Path,
    env: dict[str, str],
) -> None:
    if not secret_value or len(secret_value) < 32:
        fail("refusing weak or empty ephemeral PITR_ADMIN_TOKEN")
    if not deploy.WRANGLER_BIN.is_file() or not os.access(deploy.WRANGLER_BIN, os.X_OK):
        fail(f"pinned wrangler binary not found or not executable: {deploy.WRANGLER_BIN}")
    cmd = [
        str(deploy.WRANGLER_BIN),
        "secret",
        "put",
        "PITR_ADMIN_TOKEN",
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
        fail(f"wrangler secret put PITR_ADMIN_TOKEN failed with status {done.returncode}")


def list_cloudflare_worker_names(account_id: str, token: str) -> list[str]:
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts"
    status, _, raw = deploy._http_request(
        url,
        headers={"authorization": f"Bearer {token}"},
        timeout=30,
    )
    if not (200 <= status < 300):
        fail(f"Cloudflare GET workers/scripts failed with HTTP {status}")
    payload = deploy.parse_json_strict(raw.decode("utf-8"), "Cloudflare workers/scripts")
    if not isinstance(payload, dict) or payload.get("success") is not True:
        fail("Cloudflare workers/scripts returned success != true")
    result = payload.get("result")
    if not isinstance(result, list):
        fail("Cloudflare workers/scripts returned non-list result")
    names: list[str] = []
    for item in result:
        if isinstance(item, dict) and isinstance(item.get("id"), str):
            names.append(item["id"])
    return names


def delete_drill_worker(
    *,
    account_id: str,
    token: str,
    env: dict[str, str],
    cwd: Path,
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

    names = list_cloudflare_worker_names(account_id, token)
    if DRILL_WORKER_NAME in names:
        fail(f"disposable Worker {DRILL_WORKER_NAME!r} still exists in Cloudflare after delete!")
    print(f"Verified deletion: {DRILL_WORKER_NAME} is absent from Cloudflare account workers list.", flush=True)


def check_prod_healthz() -> None:
    for url in (deploy.APP_HEALTHZ_URL, f"{deploy.LINK_BASE_URL}/healthz"):
        try:
            status, _, _ = deploy._http_request(url, timeout=30)
        except (OSError, http.client.HTTPException) as err:
            fail(f"production health check failed for {url}: {err}")
        if status != 200:
            fail(f"production health check {url} returned HTTP {status}, expected 200")
    print(f"Production healthz OK: {deploy.APP_HEALTHZ_URL}=200, {deploy.LINK_BASE_URL}/healthz=200", flush=True)


def _api_json(
    base_url: str,
    method: str,
    path_and_query: str,
    *,
    bearer: str | None = None,
    body_obj: dict[str, Any] | None = None,
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, Any]]:
    headers: dict[str, str] = {}
    if bearer:
        headers["authorization"] = f"Bearer {bearer}"
    raw_body: bytes | None = None
    if body_obj is not None:
        headers["content-type"] = "application/json"
        raw_body = json.dumps(body_obj).encode("utf-8")
    if extra_headers:
        headers.update(extra_headers)
    status, _, raw = deploy._http_request(
        f"{base_url}{path_and_query}",
        method=method,
        headers=headers,
        body=raw_body,
        timeout=30,
    )
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
    except ValueError:
        parsed = {"_raw": raw.decode("utf-8", errors="replace")}
    if not isinstance(parsed, dict):
        parsed = {"_raw": parsed}
    return status, parsed


def _wait_ready(
    base_url: str,
    *,
    max_attempts: int = 12,
    interval_seconds: float = 5.0,
) -> None:
    last_err = ""
    for attempt in range(max_attempts):
        try:
            status, body = _api_json(base_url, "GET", "/healthz")
            if status == 200 and body.get("ok") is True:
                return
            last_err = f"HTTP {status}: {body}"
        except (OSError, http.client.HTTPException) as err:
            last_err = str(err)
        if attempt + 1 < max_attempts:
            # timer: wait for newly deployed workers.dev edge route propagation
            time.sleep(interval_seconds)
    fail(f"drill Worker {base_url}/healthz did not become ready: {last_err}")


def _wait_bookmark(
    base_url: str,
    cid: str,
    pitr_token: str,
    *,
    max_attempts: int = 12,
    interval_seconds: float = 5.0,
) -> str:
    last_err = ""
    for attempt in range(max_attempts):
        status, body = _api_json(
            base_url,
            "POST",
            f"/internal/pitr/channels/{cid}/bookmark",
            bearer=pitr_token,
        )
        if status == 200 and isinstance(body.get("bookmark"), str) and body["bookmark"]:
            return body["bookmark"]
        last_err = f"HTTP {status}: {body.get('code', body)}"
        if status != 404 and not (500 <= status < 600):
            break
        if attempt + 1 < max_attempts:
            # timer: wait for ephemeral PITR_ADMIN_TOKEN secret version propagation on workers.dev
            time.sleep(interval_seconds)
    fail(f"PITR bookmark failed on drill channel {cid}: {last_err}")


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
    wait_interval: float = 5.0,
) -> dict[str, Any]:
    _wait_ready(base_url, interval_seconds=wait_interval)

    # 1. Register fictional password-auth test account and initialize Ed25519 device keychain.
    suffix = secrets.token_hex(6)
    email = f"drill-{suffix}@example.com"
    password = f"DrillPass_{secrets.token_hex(12)}!"
    st, reg = _api_json(
        base_url,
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
    root_id = str(uuid.uuid4())
    st, kc = _api_json(
        base_url,
        "POST",
        "/api/v1/me/keychain/entries",
        bearer=session_token,
        body_obj={
            "root_id": root_id,
            "seq": 0,
            "prev_hash": "",
            "entry_hash": _sha256_b64u(f"kc:{root_id}:0:{device_id}".encode("utf-8")),
            "kind": "genesis",
            "signer_kind": "device",
            "signer_id": device_id,
            "device_id": device_id,
            "pk_device_sign": dev_pub,
            "entry_b64": _b64u(secrets.token_bytes(24)),
            "created_at_ms": int(time.time() * 1000),
        },
    )
    if st != 201:
        fail(f"drill keychain init failed: HTTP {st} {kc}")
    _ = dev_priv

    # 2. Create disposable test channel.
    st, ch = _api_json(
        base_url,
        "POST",
        "/api/v1/channels",
        bearer=session_token,
        body_obj={
            "kind": "chat",
            "mode": "persistent",
            "title": f"pitr-drill-{suffix}",
            "roster_entry": {
                "roster_seq": 0,
                "prev_hash": "",
                "entry_hash": _sha256_b64u(f"ch:{suffix}:0".encode("utf-8")),
                "kind": "channel.create",
                "epoch_id": 1,
                "entry_b64": _b64u(secrets.token_bytes(24)),
            },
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
    cid = str(ch["channel_id"])
    roster_head = str(ch["roster_head"])
    roster_seq = int(ch["roster_seq"])
    current_epoch = int(ch["current_epoch"])

    # 3. Post baseline message seq=1.
    st, m1 = _api_json(
        base_url,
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

    st, lk = _api_json(
        base_url,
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
            "expires_at_ms": int(time.time() * 1000) + 3_600_000,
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
    st, red = _api_json(
        base_url,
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
    st, adm = _api_json(
        base_url,
        "POST",
        f"/api/v1/channels/{cid}/links/{link_id}/admit",
        bearer=session_token,
        body_obj={
            "expected_epoch_id": current_epoch,
            "expected_roster_seq": roster_seq,
            "roster_entry": {
                "roster_seq": admit_seq,
                "prev_hash": roster_head,
                "entry_hash": _sha256_b64u(f"admit:{link_id}:{admit_seq}".encode("utf-8")),
                "kind": "agent.admit",
                "epoch_id": admit_epoch,
                "entry_b64": _b64u(secrets.token_bytes(24)),
            },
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
    st, ag_pre = _api_json(base_url, "GET", pre_read_path, extra_headers=ag_read_pop)
    if st != 200:
        fail(f"admitted agent pre-bookmark read failed: HTTP {st} {ag_pre}")

    # 5. Capture Cloudflare DO SQLite PITR bookmark (includes seq=1 and live admitted link).
    bookmark = _wait_bookmark(base_url, cid, pitr_token, interval_seconds=wait_interval)
    print(f"Captured PITR bookmark for drill channel {cid} (len={len(bookmark)}).", flush=True)

    # 6. Mutate state AFTER bookmark: post seq=2.
    st, m2 = _api_json(
        base_url,
        "POST",
        f"/api/v1/channels/{cid}/envelopes",
        bearer=session_token,
        body_obj=_post_envelope_body(epoch_id=admit_epoch, roster_seq=admit_seq, tail_seq=1, label="seq2"),
    )
    if st != 201 or int(m2.get("seq", -1)) != 2:
        fail(f"drill post-bookmark seq=2 failed: HTTP {st} {m2}")

    # Sanity-check seq=1 and seq=2 both exist before restore.
    st, pre_list = _api_json(
        base_url,
        "GET",
        f"/api/v1/channels/{cid}/envelopes?after_seq=0&limit=10",
        bearer=session_token,
    )
    pre_seqs = [int(item["seq"]) for item in pre_list.get("tail", [])] if isinstance(pre_list.get("tail"), list) else []
    if st != 200 or pre_seqs != [1, 2]:
        fail(f"unexpected pre-restore envelopes: HTTP {st} seqs={pre_seqs}")

    # 6. Restore to bookmark. Never blindly retry on 504 outcome_unknown!
    st, rest = _api_json(
        base_url,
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
    st, post_list = _api_json(
        base_url,
        "GET",
        f"/api/v1/channels/{cid}/envelopes?after_seq=0&limit=10",
        bearer=session_token,
    )
    post_seqs = [int(item["seq"]) for item in post_list.get("tail", [])] if isinstance(post_list.get("tail"), list) else []
    if st != 200 or post_seqs != [1]:
        fail(f"PITR rollback verification FAILED: expected only seq [1], got HTTP {st} seqs={post_seqs}")

    env_path = f"/api/v1/channels/{cid}/envelopes"
    locked_body = _post_envelope_body(epoch_id=admit_epoch, roster_seq=admit_seq, tail_seq=1, label="blocked")
    st, blk = _api_json(base_url, "POST", env_path, bearer=session_token, body_obj=locked_body)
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
    st, ag_blk = _api_json(base_url, "POST", env_path, body_obj=ag_body, extra_headers=ag_pop)
    if st != 410 or ag_blk.get("code") != "revoked":
        fail(f"expected agent link 410 revoked after restore, got HTTP {st} {ag_blk}")

    # 8. Owner unlocks without PITR_ADMIN_TOKEN, can post again, and revoked link stays 410 revoked.
    st, unl = _api_json(
        base_url,
        "POST",
        f"/internal/pitr/channels/{cid}/unlock",
        bearer=session_token,
        body_obj={"confirm_members": True},
    )
    if st != 200 or unl.get("pitr_locked") is not False:
        fail(f"owner unlock failed: HTTP {st} {unl}")

    st, ch_after = _api_json(base_url, "GET", f"/api/v1/channels/{cid}", bearer=session_token)
    if st != 200:
        fail(f"channel read after unlock failed: HTTP {st} {ch_after}")
    st, m_after = _api_json(
        base_url,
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
    st, ag_blk2 = _api_json(base_url, "POST", env_path, body_obj=ag_body2, extra_headers=ag_pop2)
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
        cf_env = {
            **os.environ,
            "CLOUDFLARE_API_TOKEN": token,
            "CLOUDFLARE_ACCOUNT_ID": account_id,
        }
        with tempfile.TemporaryDirectory(prefix="monoid-link-pitr-cleanup-") as tmp:
            delete_drill_worker(account_id=account_id, token=token, env=cf_env, cwd=Path(tmp))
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
        # Always deploy drill Worker with an empty assets dir (no CLI binaries needed).
        empty_assets = staging_dir / "empty-assets"
        empty_assets.mkdir(parents=True, exist_ok=False)
        print(f"Verified bundle ({len(verified)} files): {', '.join(verified)}", flush=True)

        if args.dry_run:
            rendered = build_rendered_drill_config(
                args.config_template.resolve(),
                staged_main=staged_main,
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

        account_id = deploy.cf_account_id(token)
        rendered = build_rendered_drill_config(
            args.config_template.resolve(),
            staged_main=staged_main,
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
            **{k: v for k, v in os.environ.items() if k != "PITR_ADMIN_TOKEN"},
            "CLOUDFLARE_API_TOKEN": token,
            "CLOUDFLARE_ACCOUNT_ID": account_id,
        }

        drill_exc: BaseException | None = None
        cleanup_exc: BaseException | None = None
        try:
            print(f"=== Deploying disposable Worker {DRILL_WORKER_NAME} ===", flush=True)
            wrangler_out = deploy.run_wrangler(["deploy", "--config", str(local_cfg)], cwd=staging_dir, env=cf_env)
            print(_scrub(wrangler_out, pitr_token), end="" if wrangler_out.endswith("\n") else "\n", flush=True)
            drill_url = parse_workers_dev_url(wrangler_out)

            print(f"=== Setting ephemeral PITR_ADMIN_TOKEN on {DRILL_WORKER_NAME} (stdin only) ===", flush=True)
            set_drill_secret(pitr_token, cfg_path=local_cfg, cwd=staging_dir, env=cf_env)

            print(f"=== Running real Cloudflare PITR restore drill against {drill_url} ===", flush=True)
            result = run_pitr_drill(drill_url, pitr_token)
            print(f"PITR drill PASS: {json.dumps(result)}", flush=True)
        except BaseException as err:
            drill_exc = err
        finally:
            try:
                print(f"=== Deleting disposable Worker {DRILL_WORKER_NAME} ===", flush=True)
                delete_drill_worker(account_id=account_id, token=token, env=cf_env, cwd=staging_dir)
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
