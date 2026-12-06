// Black-box HTTP member-door parity tests: selection-intent inference via keyed chat-completions provider
// (corresponds to station/test/selection-intent.test.ts: POST /threads/:id/selection-intent
// calls a keyed chat-completions provider when no Claude profile is available, parses plain JSON,
// fenced JSON, and plain-text fallback responses, enforces viewer 403 RBAC, 400 validation,
// 404 unknown thread & workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /threads/:id/selection-intent parses plain JSON, fenced JSON & plain-text fallback over mock completions", { skip, timeout: 60000 }, async () => {
  let replyContent = '{"intent":"Explain error","reply":"Port 8787 is already in use."}';
  const calls: any[] = [];
  const llmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      calls.push({ url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: replyContent } }],
      }));
    });
  });
  await new Promise<void>((r) => llmServer.listen(0, "127.0.0.1", r));
  const llmBase = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}/v1`;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      {
        id: "fast-api",
        name: "Fast API",
        runtime: "dsh",
        home: "homes/fast-api",
        access: { kind: "api-provider", provider: "custom", key: "sk-test-intent", endpoint: llmBase, protocol: "chat_completions" },
        models: ["fast-small"],
      },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok && w2Owner.helloReply.ok);

    const ask = async (c: typeof member, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const created = await ask(member, "POST", "/sessions", { runtime: "dsh", profile: "fast-api", model: "fast-small", title: "Intent Chat" });
    if (created.status !== 200) {
      const ovDbg = await ask(member, "GET", "/overview");
      assert.fail(`POST /sessions failed (${created.status}): ${created.text}; profiles=${JSON.stringify(ovDbg.json?.profiles)}`);
    }
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;

    // 1. Plain JSON answer from completions server.
    const rPlain = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "EADDRINUSE 127.0.0.1:8787" });
    assert.equal(rPlain.status, 200, rPlain.text);
    assert.equal(rPlain.json?.intent, "Explain error");
    assert.equal(rPlain.json?.reply, "Port 8787 is already in use.");
    assert.ok(calls.length >= 1 && calls[0].url === "/v1/chat/completions");

    // 2. Fenced JSON answer.
    replyContent = '```json\n{"intent":"Translate","reply":"Hello world"}\n```';
    const rFenced = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "你好世界" });
    assert.equal(rFenced.status, 200, rFenced.text);
    assert.equal(rFenced.json?.intent, "Translate");
    assert.equal(rFenced.json?.reply, "Hello world");

    // 3. Plain-text fallback answer.
    replyContent = "Restart the service directly.";
    const rFallback = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "service stuck" });
    assert.equal(rFallback.status, 200, rFallback.text);
    assert.equal(rFallback.json?.intent, "");
    assert.equal(rFallback.json?.reply, "Restart the service directly.");

    // 4. Viewer 403, empty selection 400, cross-workspace w2 404.
    assert.equal((await ask(viewer, "POST", `/threads/${tid}/selection-intent`, { selection: "x" })).status, 403);
    assert.equal((await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "   " })).status, 400);
    assert.equal((await ask(w2Owner, "POST", `/threads/${tid}/selection-intent`, { selection: "x" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    llmServer.closeAllConnections();
    await new Promise<void>((r) => llmServer.close(() => r()));
  }
});
