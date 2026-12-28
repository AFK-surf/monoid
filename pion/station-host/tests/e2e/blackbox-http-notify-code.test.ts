// Black-box: a failed turn's ⚠️ reaches still.fail cloud's `/v1/stations/notify` with its code beside its text, as Node's
// notifier sends it: the notice's `noticeCode` is a push's trim of the code the chat's entry keeps (`key` and `args` only,
// after `text`, before `at`). What it does not cover: Comma sends no code (cloud_notify_batch_test.pion,
// station/test/control-plane.test.ts), nor the batching by bytes and the plane check between batches.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, launch, given, readJson, binOf, fresh, plane, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox: a failed turn is told to the control plane with its code beside its text", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const notified: any[] = [];
  const p = await plane(() => ({ ...membership, workspaces: [] }), (path, body) => {
    if (path.split("?")[0] === "/v1/stations/notify") notified.push(...JSON.parse(body).notices);
    return null;
  });
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  // A Claude Code whose every turn ends in an error result, as an upstream failure ends one.
  const bin = binOf("a-reply");
  writeFileSync(join(bin, "claude"), `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) sid="$2"; shift ;; esac
  shift
done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '{"type":"system","subtype":"init","session_id":"%s","model":"default","tools":[],"mcp_servers":[]}\\n' "$sid"
  printf '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"%s","result":"API Error: 500 upstream broke"}\\n' "$sid"
done
`);
  chmodSync(join(bin, "claude"), 0o755);
  const station = await launch(a.data, a.app, { PATH: bin, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const rows = <T>(sql: string, ...args: (string | number)[]): T[] => { const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 }); try { return d.prepare(sql).all(...args) as T[]; } finally { d.close(); } };
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com", name: "Olu" }));
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Breaks" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const tid = rows<{ thread: number }>("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", key)[0]!.thread;
    const said = await ask("POST", `/threads/${tid}/messages`, { text: "run it" });
    assert.equal(said.status, 200, said.text);

    // The ⚠️ the chat shows, with the code the entry keeps; the notice the control plane is told of it.
    const warned = await given("the failure told", () => notified.find((n) => n.kind === "failed" && n.thread === tid), station.err, 60000);
    const entry = rows<{ text: string; notice: string | null }>("SELECT text, notice FROM entries WHERE thread = ? AND author_kind = 'station' AND text LIKE '⚠️%' ORDER BY n DESC LIMIT 1", tid)[0]!;
    assert.ok(entry.notice, `the entry keeps its code: ${JSON.stringify(entry)}`);
    const kept = JSON.parse(entry.notice!);
    assert.deepEqual(Object.keys(warned), ["to", "kind", "session", "thread", "seq", "title", "by", "text", "noticeCode", "at"], JSON.stringify(warned));
    assert.equal(warned.noticeCode.key, kept.key);
    assert.match(warned.noticeCode.key, /^station\./);
    // A push carries only `key` and `args`, and no `failed` or `restAt` (the entry's code has `failed`).
    assert.deepEqual(Object.keys(warned.noticeCode).filter((k) => k !== "key" && k !== "args"), []);
    assert.equal(kept.failed, true);
    assert.deepEqual(warned.noticeCode.args, kept.args);
    assert.ok(Buffer.byteLength(JSON.stringify(warned.noticeCode)) <= 2048);
  } finally {
    await ep.close();
    await station.stop();
  }
});
