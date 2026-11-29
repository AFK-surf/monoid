// Generic one-time secret (`secret_once` / `POST /vault/once`) in client/core-ts:
// - `secretOnce` feature flag (`experimental`, `betaOnly: true`) gates askAnswers and approve
// - `decisions.ts` parses `vaultAsk.once` even when `name` is empty
// - Every `secret_once` approval requires a fresh biometric check (`secureAsk`, never cached)
// - Failed `fetchCommand` (`{ ok: false, fetchError }`) leaves request pending with `fetchError`
// - Manual fallback (`typed`) seals plaintext under `onceContext(ws, req)` and signs under `TAG.once`
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import * as brand from "../src/brand.ts";
import { cardShown } from "../src/decisions.ts";
import { featureEnabled } from "../src/features.ts";
import type { HttpRequest } from "../src/host.ts";
import { type Entry, Signer, entryHash, signedBytes } from "../src/lock.ts";
import { hex } from "../src/util.ts";
import { TAG, boxPublic, onceContext, openSeal, type OnceGrant, type Request, signedOk } from "../src/vault/crypto.ts";
import { lockSeen } from "../src/views/lock.ts";
import { askAnswers, readStation } from "../src/views/vault.ts";
import { answers, call } from "./helpers.ts";
import { base, started, stationReplies } from "./station-fixture.ts";

const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function lockOf(ws: string, meSigner: { id: string; signBytes: (b: Uint8Array) => string }, deviceId: string, sub = "s1") {
  const e = {
    v: 1,
    ws,
    seq: 0,
    prev: null,
    at: 1000,
    kind: "genesis",
    body: {
      owner: sub,
      origins: ["https://app.still.fail"],
      rp_id: "app.still.fail",
      cloud_keys: { keys: [] },
      members: [{ sub, email: "lin@example.com", role: "owner" }],
      devices: [{ id: deviceId, sub, kind: "app", label: "Mac", sign_key: meSigner.id }],
      passkeys: [],
      stations: [],
      gateways: [],
    },
  } as Omit<Entry, "sig">;
  const h = entryHash(e as Entry);
  const full = { ...e, sig: { key: meSigner.id, alg: "Ed25519", sig: meSigner.signBytes(signedBytes(h)) } } as Entry;
  return { head: { seq: 0, hash: h, genesis: h }, entries: [full], requests: [] };
}

test("secretOnce feature flag is experimental + betaOnly", () => {
  assert.equal(featureEnabled("secretOnce", {}, false), false);
  assert.equal(featureEnabled("secretOnce", {}, true), false);
  assert.equal(featureEnabled("secretOnce", { experimental: { secretOnce: true } }, false), false);
  assert.equal(featureEnabled("secretOnce", { experimental: { secretOnce: true } }, true), true);
});

test("decisions.cardShown parses vaultAsk.once even with empty name", () => {
  const shown = cardShown({
    type: "options",
    options: [],
    vault: {
      request: "r_once_1",
      name: "",
      reason: "Call staging API",
      mode: "proxy",
      hosts: ["api.staging.example.com"],
      command: "curl -H \"Authorization: Bearer $TOKEN\" https://api.staging.example.com/v1/status",
      once: {
        kind: "token",
        fetchCommand: "bw get password staging-api",
        fetchError: "vault is locked",
      },
    },
  });
  assert.ok(shown);
  assert.equal(shown.vault, "r_once_1");
  assert.equal(shown.vaultAsk.once.kind, "token");
  assert.equal(shown.vaultAsk.once.fetchCommand, "bw get password staging-api");
  assert.equal(shown.vaultAsk.once.fetchError, "vault is locked");
  assert.deepEqual(shown.vaultAsk.hosts, ["api.staging.example.com"]);
});

test("Vaults.approve for secret_once requires biometrics every time (never cached), handles fetchError, and seals manual fallback under onceContext", async () => {
  const prevTestChannel = brand.isTestChannel();
  brand.setTestChannel(true);
  try {
    const ws = "ws";
    const reqId = "r_01ARZ3NDEKTSV4RRFFQ69G5F88";
    const boxPriv = fill(0x44);
    const boxPub = boxPublic(boxPriv);
    const requests: Request[] = [];
    const postedOnce: OnceGrant[] = [];
    const deviceId = hex(fill(0x55));
    let signer!: Signer;

    const s = await started(base(), 0, undefined, (x) => {
      x.host.appKeys = true;
      x.host.testChannel = () => true;
      signer = Effect.runSync(Signer.make(x.host));
      stationReplies(x.host, (req: HttpRequest) => {
        const path = req.url.replace("https://stillfail.test/admin/api", "");
        if (path === "/lock") return lockOf(ws, signer, deviceId);
        if (!path.startsWith("/vault/")) return undefined;
        const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
        if (req.method === "GET" && path === "/vault/vaults") return { vaults: [] };
        if (req.method === "POST" && path === "/vault/vaults/latest") return { vaults: [] };
        if (req.method === "GET" && path.startsWith("/vault/items")) return { items: [] };
        if (req.method === "GET" && path === "/vault/boxes") return { boxes: [] };
        if (req.method === "GET" && path === "/vault/requests") return { requests };
        if (req.method === "GET" && path === "/vault/uses") return { uses: [] };
        if (req.method === "GET" && path === "/vault/cross-uses") return { uses: [] };
        if (req.method === "POST" && path === "/vault/once") {
          postedOnce.push(body);
          if (body.action === "fetch") {
            for (const q of requests) if (q.id === body.request && q.once) q.once.fetchError = "bw vault is locked";
            return { ok: false, fetchError: "bw vault is locked" };
          }
          for (const q of requests) if (q.id === body.request) q.status = "granted";
          return { ok: true };
        }
        return undefined;
      });
    });

    const { core, host } = s;
    const ui = core.connect();
    const inner = core.inner;
    let callId = 1;
    const invoke = async (method: string, params: Record<string, unknown>) => {
      const id = callId++;
      host.takeEmitted();
      call(core, ui, id, method, params);
      await host.time.pass(100);
      const res = answers(host.takeEmitted(), id);
      assert.ok(res, `expected response for ${method}`);
      if ("error" in res) throw new Error(JSON.stringify(res.error));
      return res.ok;
    };
    requests.push({
      id: reqId,
      ws,
      vault: "",
      item: "",
      session: "s1",
      chat: "CHAT/1.0",
      mode: "env",
      hosts: [],
      command: "curl https://api.example.com",
      reason: "Check status",
      box: boxPub,
      at: 2000,
      status: "pending",
      owner: "lin@example.com",
      once: { kind: "token", fetchCommand: "bw get password api", env: "API_TOKEN" },
    });

    const lock = lockOf(ws, signer, deviceId);
    inner.data.put("lock", ws, lock);
    lockSeen(inner);
    await Effect.runPromise(readStation(inner, `${ws}/st`, { force: true }));

    // Feature off by default -> askAnswers says "elsewhere".
    assert.deepEqual(askAnswers(inner, ws, [{ request: reqId, save: false, once: true }]), [{ answer: "elsewhere" }]);

    // Enable experimental `secretOnce` switch on test channel -> askAnswers says "approve" / "once".
    await invoke("prefs.set", { experimental: { secretOnce: true } });
    assert.deepEqual(askAnswers(inner, ws, [{ request: reqId, save: false, once: true }]), [{ answer: "approve", lasts: "once" }]);

    // 1. User cancels biometrics -> rejected without posting /vault/once.
    host.secureRefused = true;
    await assert.rejects(
      () => invoke("vault.approve", { workspace: ws, request: reqId, scope: "once" }),
      /cancelled|refused|取消|拒绝|验证/i,
    );
    assert.equal(postedOnce.length, 0);
    host.secureRefused = false;

    // 2. First approval (`action: "fetch"`) prompts biometrics, receives { ok: false, fetchError }, stays pending.
    const beforeAsked = host.secureAsked.length;
    const res1 = (await invoke("vault.approve", { workspace: ws, request: reqId, scope: "once" })) as { ok: boolean; fetchError?: string };
    assert.equal(host.secureAsked.length, beforeAsked + 1, "first approval must prompt biometrics");
    assert.equal(res1.ok, false);
    assert.equal(res1.fetchError, "bw vault is locked");
    assert.equal(postedOnce.length, 1);
    assert.equal(postedOnce[0]!.action, "fetch");
    assert.equal(signedOk(postedOnce[0]!, TAG.once), true);

    // 3. Second approval (manual `typed` fallback) MUST prompt biometrics AGAIN (never cached!).
    const res2 = (await invoke("vault.approve", {
      workspace: ws,
      request: reqId,
      scope: "once",
      typed: { secret: "manual_once_tok_777" },
    })) as { scope: string };
    assert.equal(host.secureAsked.length, beforeAsked + 2, "second approval must prompt biometrics again (never cached)");
    assert.equal(res2.scope, "once");
    assert.equal(postedOnce.length, 2);
    const typedGrant = postedOnce[1]!;
    assert.equal(typedGrant.action, "typed");
    assert.equal(signedOk(typedGrant, TAG.once), true);
    assert.ok(typedGrant.secret);
    const decrypted = JSON.parse(new TextDecoder().decode(openSeal(boxPriv, typedGrant.secret!, onceContext(ws, reqId))));
    assert.deepEqual(decrypted, { kind: "token", name: "", fields: { value: "manual_once_tok_777" } });

    await core.close();
  } finally {
    brand.setTestChannel(prevTestChannel);
  }
});
