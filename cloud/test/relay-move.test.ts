// Movable relay auto-refresh via `move_to` allowlist and `x-stillfail-relay-now` on `POST /v1/relays/load`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digest } from "../src/auth.ts";
import { hasMetricSample } from "../src/relay-metrics.ts";
import { moveTargetAllowed, parseMoveTo, RELAY_MOVE_QUIET_SEC } from "../src/relay-registry.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function connectStation(h: Harness, token: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  const enrolled = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: id, signature: await sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`), version: "0.5.0" }),
  });
  assert.equal(enrolled.status, 200);
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: { upgrade: "websocket", "x-stillfail-station": id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await sign(`stillfail-station-connect-v1:${h.origin}:${id}:${ts}`) },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
  ws.accept();
  await h.heard(ws);
  return { state: () => frames.filter((f) => f.type === "state").at(-1), heard: () => h.heard(ws) };
}

async function listenEvents(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || got.push(JSON.parse(event.data as string))));
  return { take: async () => (await h.heard(ws), got.splice(0).map((e) => e.type)) };
}

test("pure helpers: parseMoveTo, moveTargetAllowed, and hasMetricSample", () => {
  assert.deepEqual(parseMoveTo("203.0.113.10, 203.0.113.20:8443, 203.0.113.10"), ["203.0.113.10", "203.0.113.20:8443"]);
  assert.deepEqual(parseMoveTo(["203.0.113.10", "203.0.113.20:443"]), ["203.0.113.10", "203.0.113.20:443"]);
  assert.equal(parseMoveTo(null), null);
  assert.equal(parseMoveTo(""), null);
  assert.equal(parseMoveTo([]), null);
  assert.equal(parseMoveTo("example.com"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.256"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.10:0"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.10:70000"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.10,"), "invalid_move_to");
  assert.equal(parseMoveTo(Array.from({ length: 17 }, (_, i) => `203.0.113.${i + 1}`)), "invalid_move_to");

  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://203.0.113.10", "https://203.0.113.20"), true);
  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://203.0.113.10:8443", "https://203.0.113.20:8443"), true);
  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://203.0.113.10", "https://203.0.113.20:8443"), false);
  assert.equal(moveTargetAllowed(["203.0.113.20:8443"], "https://203.0.113.10", "https://203.0.113.20:8443"), true);
  assert.equal(moveTargetAllowed(["203.0.113.20:8443"], "https://203.0.113.10", "https://203.0.113.20"), false);
  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://relay.example", "https://203.0.113.20"), false);

  assert.equal(hasMetricSample(""), false);
  assert.equal(hasMetricSample("# only comment\n   \n"), false);
  assert.equal(hasMetricSample("not a valid metric line"), false);
  assert.equal(hasMetricSample("relayserver_bytes_sent_total NaN\n"), false);
  assert.equal(hasMetricSample("relayserver_bytes_sent_total 0\n"), true);
  assert.equal(hasMetricSample("iroh_relay_accepts_total 5\n"), true);
  assert.equal(hasMetricSample("node_load1 0.12\n"), true);
});

test("movable relay: allowlist enforcement, source IP check, move broadcast, entry cascade, token revocation, and port change", async () => {
  const IP_A = "203.0.113.10";
  const IP_B = "203.0.113.20";
  const IP_C = "203.0.113.30";
  const URL_A = `https://${IP_A}`;
  const URL_B = `https://${IP_B}`;
  const URL_C_PORT = `https://${IP_C}:8443`;
  const ENTRY = "https://203.0.113.99:8443";
  const OTHER = "https://203.0.113.50";

  const h = await harness({ relayUrls: OTHER, relayNames: { [OTHER]: "其他" } });
  try {
    const tokens = { alice: await h.login("alice") };
    const alice = h.as(tokens.alice);
    const admin = (path: string, body: unknown) =>
      h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const me = async () => (await (await alice("GET", "/v1/me")).json()) as { relay_urls: string[]; relay_entries: string[]; relay_entry_targets: Record<string, string> };

    const w = ((await (await alice("POST", "/v1/workspaces", { name: "Lab" })).json()) as any).id as string;
    const s = await connectStation(h, ((await (await alice("POST", `/v1/workspaces/${w}/enrollments`, { name: "s" })).json()) as any).token);
    const events = await listenEvents(h, tokens.alice.access_token);

    // Enroll relay A
    const tokA = (await (await admin("/v1/admin/relays/token", { name: "L4ES中继", url: URL_A })).json()) as { token: string };
    const enrolled = await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tokA.token, url: URL_A }) });
    assert.equal(enrolled.status, 200);
    const { secret } = (await enrolled.json()) as { secret: string };

    // Add an entry pointing to URL_A and a pending URL-locked token for URL_A
    assert.equal((await admin("/v1/admin/relays/put", { url: ENTRY, name: "入口A", target: URL_A })).status, 200);
    const pendingTok = (await (await admin("/v1/admin/relays/token", { name: "待用", url: URL_A })).json()) as { token: string };

    // Invalid move_to rejected (entry, own, non-IPv4, bad syntax)
    assert.equal((await admin("/v1/admin/relays/put", { url: ENTRY, name: "入口A", target: URL_A, move_to: [IP_B] })).status, 400);
    assert.equal((await admin("/v1/admin/relays/put", { url: h.origin, name: "CF", move_to: [IP_B] })).status, 400);
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_A, name: "L4ES中继", move_to: ["bad.host"] })).status, 400);

    // Configure move_to on URL_A (allows IP_A, IP_B on same port, IP_C on 8443, and OTHER for conflict test)
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_A, name: "L4ES中继", move_to: [IP_A, IP_B, `${IP_C}:8443`, "203.0.113.50"] })).status, 200);
    const listed = (await (await admin("/v1/admin/relays/list", {})).json()) as any;
    const rowA = listed.relays.find((r: any) => r.url === URL_A);
    assert.deepEqual(rowA.move_to, [IP_A, IP_B, `${IP_C}:8443`, "203.0.113.50"]);

    // Drain prior events
    await events.take();

    const postLoad = (headers: Record<string, string>, body = "relayserver_bytes_sent_total 0\n") =>
      h.fetch("/v1/relays/load", { method: "POST", headers, body });

    // Payload validation happens BEFORE relayHeard: empty / garbage / oversized rejected cleanly
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, "")).status, 400);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, "# comment\ngarbage\n")).status, 400);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, "a 1\n".repeat(70_000))).status, 413);

    // M3: Managed row without x-stillfail-relay-now -> 409 relay_now_required
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "cf-connecting-ip": IP_A })).status, 409);

    // M2: Same URL but mismatched or missing cf-connecting-ip -> 403 not_from_relay
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_B })).status, 403);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A })).status, 403);

    // M2: Same URL with matching cf-connecting-ip -> 200 { ok: true, url: URL_A }, zero broadcasts
    const okSame = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A });
    assert.equal(okSame.status, 200);
    assert.deepEqual(await okSame.json(), { ok: true, url: URL_A });
    assert.deepEqual(await events.take(), []);

    // M5: Unlisted target IP or unauthorized port -> 403 relay_move_forbidden
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": "https://203.0.113.77", "cf-connecting-ip": "203.0.113.77" })).status, 403);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": `${URL_B}:9443`, "cf-connecting-ip": IP_B })).status, 403);

    // M6: Target URL already taken by OTHER -> 409 relay_taken
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": OTHER, "cf-connecting-ip": "203.0.113.50" })).status, 409);

    // M7: Incumbent A reported recently (< 150s) -> B rejected with 409 relay_elsewhere
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B })).status, 409);
    assert.deepEqual(await events.take(), []);

    // Advance clock past quiet window (150s) and quarantine URL_A first to verify move clears quarantine too
    const dirs: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = dirs.get(dirs.idFromName("primary"));
    const loads: any = await h.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const loadDo = loads.get(loads.idFromName("primary"));
    await dir.relaySetQuarantined([{ url: URL_A, quarantined_at: h.now() }]);
    await events.take();

    // Put a stale sample on URL_B before the move to verify clearBefore removes it
    await loadDo.record(URL_B, { sent: 999, recv: 999, frames: 99, packets: 99, dropped: 0, accepts: 10, disconnects: 0 });
    await dir.advanceClock(RELAY_MOVE_QUIET_SEC + 10);

    // M4: B claims the row -> 200 { ok: true, url: URL_B }, 1 broadcast, entry target cascaded, pending token revoked
    const moved = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B }, "relayserver_bytes_sent_total 42\n");
    assert.equal(moved.status, 200);
    assert.deepEqual(await moved.json(), { ok: true, url: URL_B });
    await h.settled();
    await s.heard();

    const meAfter = await me();
    assert.deepEqual(meAfter.relay_urls, [h.origin, OTHER, URL_B]);
    assert.deepEqual(meAfter.relay_entries, [ENTRY]);
    assert.deepEqual(meAfter.relay_entry_targets, { [ENTRY]: URL_B });
    assert.deepEqual(s.state().relay_urls, [h.origin, OTHER, URL_B]);
    assert.deepEqual(await events.take(), ["workspaces", "relays"]);

    // Pending token for URL_A was revoked on move
    assert.equal((await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: pendingTok.token, url: URL_A }) })).status, 403);

    // M5: Port change via explicit IP:port entry in move_to works after quiet window
    await dir.advanceClock(RELAY_MOVE_QUIET_SEC + 10);
    const movedPort = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_C_PORT, "cf-connecting-ip": IP_C });
    assert.equal(movedPort.status, 200);
    assert.deepEqual(await movedPort.json(), { ok: true, url: URL_C_PORT });

    // M9: Re-enroll revokes old secret and preserves move_to
    const reTok = (await (await admin("/v1/admin/relays/token", { name: "L4ES中继", url: URL_C_PORT })).json()) as { token: string };
    const reEnrolled = await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: reTok.token, url: URL_C_PORT }) });
    assert.equal(reEnrolled.status, 200);
    const { secret: secret2 } = (await reEnrolled.json()) as { secret: string };
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_C_PORT, "cf-connecting-ip": IP_C })).status, 403);
    assert.equal((await postLoad({ authorization: `Bearer ${secret2}`, "x-stillfail-relay-now": URL_C_PORT, "cf-connecting-ip": IP_C })).status, 200);
    const listedAfter = (await (await admin("/v1/admin/relays/list", {})).json()) as any;
    assert.deepEqual(listedAfter.relays.find((r: any) => r.url === URL_C_PORT).move_to, [IP_A, IP_B, `${IP_C}:8443`, "203.0.113.50"]);
  } finally {
    await h.close();
  }
});

test("movable relay: persistent incumbent check survives Directory cold start, TOCTOU check rejects concurrent report, and global sample expiry works", async () => {
  const IP_A = "203.0.113.10";
  const IP_B = "203.0.113.20";
  const URL_A = `https://${IP_A}`;
  const URL_B = `https://${IP_B}`;
  const persist = mkdtempSync(join(tmpdir(), "stillfail-relay-move-"));
  let h1: Harness | null = null;
  let h2: Harness | null = null;
  try {
    h1 = await harness({ persist });
    const admin1 = (path: string, body: unknown) =>
      h1!.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h1!.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const tok = (await (await admin1("/v1/admin/relays/token", { name: "L4ES", url: URL_A })).json()) as { token: string };
    const { secret } = (await (await h1.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tok.token, url: URL_A }) })).json()) as { secret: string };
    assert.equal((await admin1("/v1/admin/relays/put", { url: URL_A, name: "L4ES", move_to: [IP_A, IP_B] })).status, 200);

    // A reports once, persisting sample in RelayLoad
    assert.equal((await h1.fetch("/v1/relays/load", { method: "POST", headers: { authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, body: "iroh_relay_accepts_total 1\n" })).status, 200);

    // Close and reopen harness on same persistence dir -> cold Directory (empty in-memory #lastHeard), persisted RelayLoad.lastSampled
    await h1.close();
    h1 = null;
    h2 = await harness({ persist });

    // B attempts move immediately after Directory cold start -> STILL rejected by persistent RelayLoad.lastSampled!
    const coldReject = await h2.fetch("/v1/relays/load", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B },
      body: "iroh_relay_accepts_total 1\n",
    });
    assert.equal(coldReject.status, 409);

    // TOCTOU test: advance clock past quiet window, run relayHeard (gets checkedSeq), then A reports before relayCommitMove -> commit MUST fail 409
    const dirs: any = await h2.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = dirs.get(dirs.idFromName("primary"));
    const loads: any = await h2.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const loadDo = loads.get(loads.idFromName("primary"));
    await dir.advanceClock(RELAY_MOVE_QUIET_SEC + 10);

    const secretHash = await digest(secret);
    const heard = await dir.relayHeard(secretHash, "", IP_B, URL_B);
    assert.equal(heard.kind, "move");
    // Concurrent report from A arrives before commit -> commit MUST reject and leave URL_A unchanged
    const concurrentA = await dir.relayHeard(secretHash, "", IP_A, URL_A);
    assert.equal(concurrentA.kind, "ok");
    await assert.rejects(() => dir.relayCommitMove(secretHash, heard.fromUrl, heard.toUrl, IP_B, null, heard.checkedAt));
    assert.deepEqual((await dir.relaysNow()).listed.map((r: any) => r.url), [URL_A], "TOCTOU concurrent report blocked move");

    // Global sample expiry: advance > 8 days, record on another relay, verify URL_A's expired sample is pruned globally
    await dir.advanceClock(9 * 86_400);
    await loadDo.record(h2.origin, { sent: 1, recv: 1, frames: 1, packets: 1, dropped: 0, accepts: 1, disconnects: 0 });
    assert.equal(await loadDo.lastSampled(URL_A), null, "old URL sample pruned globally after KEEP");
  } finally {
    await h1?.close();
    await h2?.close();
    rmSync(persist, { recursive: true, force: true });
  }
});
