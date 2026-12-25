import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NO_STATION, mbStationBinary } from "./mb-harness.ts";
import type { Held } from "../src/vault/keeper.ts";
import { Proxy } from "../src/secret-run/proxy.ts";
import { runWith } from "../src/vault/run.ts";
import { makeCa, makeLeaf, pem } from "../src/secret-run/x509.ts";
import { runAdminCli } from "../../bin/admin-cli.ts";
import { givenElsewhere } from "./prereq.ts";

const binary = mbStationBinary();
const skip = givenElsewhere(binary, NO_STATION);

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(raw ? JSON.parse(raw) : {});
    });
    req.on("error", reject);
  });
}

async function startMockCloud() {
  const calls: { method: string; url: string; auth: string | undefined; body: any }[] = [];
  const server = httpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    calls.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== "Bearer sfa_test_secret_key") return send(401, { error: "unauthorized" });
    if (req.url === "/v1/admin/me" && req.method === "GET") {
      return send(200, { email: "alice@example.test", key: { id: "ak_1", name: "Ops", prefix: "sfa_test_sec" } });
    }
    if (req.url === "/v1/admin/users" && req.method === "GET") {
      const nowSec = Math.floor(Date.now() / 1000);
      return send(200, {
        users: [
          { sub: "sub_bob", email: "bob@example.test", name: "Bob", plan: "free", beta: false, blocked: false, admission: "free", created_at: nowSec - 2 * 86_400, last_seen: nowSec - 3600 },
          { sub: "sub_old", email: "old@example.test", name: "Old", plan: "standard", beta: true, blocked: false, admission: "code", created_at: nowSec - 90 * 86_400, last_seen: nowSec - 45 * 86_400 },
        ],
        pending: [
          { email: "newhire@example.test", beta: true, may_create: false, added_at: nowSec - 86_400 },
        ],
      });
    }
    if (req.url === "/v1/admin/invite-codes" && req.method === "GET") {
      const nowSec = Math.floor(Date.now() / 1000);
      return send(200, {
        codes: [
          { code: "OPEN-1111-AAAA", note: "active", beta: false, created_at: nowSec - 86_400, expires_at: nowSec + 7 * 86_400, revoked_at: null, used_at: null, used_by: null },
          { code: "EXPD-2222-BBBB", note: "old", beta: false, created_at: nowSec - 20 * 86_400, expires_at: nowSec - 86_400, revoked_at: null, used_at: null, used_by: null },
          { code: "USED-3333-CCCC", note: "used", beta: false, created_at: nowSec - 10 * 86_400, expires_at: nowSec + 86_400, revoked_at: null, used_at: nowSec - 3600, used_by: { sub: "sub_bob" } },
        ],
      });
    }
    if (req.url === "/v1/admin/users/sub_bob/beta" && req.method === "POST") {
      return send(200, { sub: "sub_bob", beta: body.on });
    }
    if (req.url === "/v1/admin/relays/list" && req.method === "POST") {
      return send(200, {
        relays: [
          { url: "https://hk.relay.example", name: "香港", target: null },
          { url: "https://bj.relay.example:8443", name: "北京入口", target: "https://hk.relay.example" },
        ],
        tokens: [],
      });
    }
    if (req.url === "/v1/admin/relays/put" && req.method === "POST") {
      return send(200, { url: body.url, name: body.name, target: body.target ?? null });
    }
    if (req.url === "/v1/admin/workspaces/ws_1/delete" && req.method === "POST") {
      return send(200, { ok: true });
    }
    if (req.url === "/v1/admin/feedback/FB-42" && req.method === "GET") {
      return send(200, { item: { id: "01JD3FB0000000000000000042", number: 42, status: "new", title: "Bug", body: "details" } });
    }
    if (req.url === "/v1/admin/feedback/01JD3FB0000000000000000042/status" && req.method === "POST") {
      return send(200, { ok: true });
    }
    return send(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { server, origin: `http://127.0.0.1:${port}`, calls };
}

function execReaderAdmin(argv: string[], env: Record<string, string | undefined>, dataDir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary!, ["admin", ...argv, "--data", dataDir], {
      env: {
        PATH: "",
        HOME: process.env.HOME ?? tmpdir(),
        TMPDIR: tmpdir(),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

test("the station's admin matches admin-cli.ts across commands, filters, guards, and redaction", { skip }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "sf-mb-admin-cli-"));
  const mock = await startMockCloud();
  try {
    const env = { STILLFAIL_ADMIN_ORIGIN: mock.origin, STILLFAIL_ADMIN_KEY: "sfa_test_secret_key" };

    // --help
    const help = await execReaderAdmin(["--help"], {}, dataDir);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /Usage: stillfail admin/);

    // missing key returns 1
    const noKey = await execReaderAdmin(["whoami"], { STILLFAIL_ADMIN_ORIGIN: mock.origin }, dataDir);
    assert.equal(noKey.code, 1);
    assert.match(noKey.stderr, /missing Admin API key/);

    // whoami + --json
    const who = await execReaderAdmin(["--json", "whoami"], env, dataDir);
    assert.equal(who.code, 0, who.stderr);
    assert.deepEqual(JSON.parse(who.stdout), { email: "alice@example.test", key: { id: "ak_1", name: "Ops", prefix: "sfa_test_sec" } });

    // whoami text
    const whoText = await execReaderAdmin(["whoami"], env, dataDir);
    assert.equal(whoText.code, 0, whoText.stderr);
    assert.equal(whoText.stdout, "alice@example.test (key: Ops sfa_test_sec…)\n");

    // users beta resolves email -> sub_bob
    const beta = await execReaderAdmin(["users", "beta", "bob@example.test", "on"], env, dataDir);
    assert.equal(beta.code, 0, beta.stderr);
    assert.ok(mock.calls.some((c) => c.url === "/v1/admin/users/sub_bob/beta" && c.body.on === true));

    // relays rename preserves existing entry target when --target is omitted
    const ren = await execReaderAdmin(["--json", "relays", "rename", "https://bj.relay.example:8443", "北京入口2"], env, dataDir);
    assert.equal(ren.code, 0, ren.stderr);
    assert.deepEqual(JSON.parse(ren.stdout), {
      url: "https://bj.relay.example:8443",
      name: "北京入口2",
      target: "https://hk.relay.example",
    });

    // workspaces delete refuses without --yes
    const noYes = await execReaderAdmin(["workspaces", "delete", "ws_1"], env, dataDir);
    assert.equal(noYes.code, 2);
    assert.match(noYes.stderr, /--yes/);

    // workspaces delete succeeds with --yes
    const withYes = await execReaderAdmin(["workspaces", "delete", "ws_1", "--yes"], env, dataDir);
    assert.equal(withYes.code, 0, withYes.stderr);

    // feedback status resolves FB-42 to ULID
    const fb = await execReaderAdmin(["feedback", "status", "FB-42", "triaged"], env, dataDir);
    assert.equal(fb.code, 0, fb.stderr);
    assert.ok(mock.calls.some((c) => c.url === "/v1/admin/feedback/01JD3FB0000000000000000042/status" && c.body.status === "triaged"));

    // users list filters: active, new, dormant, pending
    const uActive = await execReaderAdmin(["--json", "users", "list", "--filter", "active"], env, dataDir);
    assert.equal(uActive.code, 0, uActive.stderr);
    assert.deepEqual(JSON.parse(uActive.stdout).users.map((u: any) => u.sub), ["sub_bob"]);

    const uNew = await execReaderAdmin(["--json", "users", "list", "--filter", "new"], env, dataDir);
    assert.equal(uNew.code, 0, uNew.stderr);
    assert.deepEqual(JSON.parse(uNew.stdout).users.map((u: any) => u.sub), ["sub_bob"]);

    const uDormant = await execReaderAdmin(["--json", "users", "list", "--filter", "dormant"], env, dataDir);
    assert.equal(uDormant.code, 0, uDormant.stderr);
    assert.deepEqual(JSON.parse(uDormant.stdout).users.map((u: any) => u.sub), ["sub_old"]);

    const uPending = await execReaderAdmin(["users", "list", "--filter", "pending"], env, dataDir);
    assert.equal(uPending.code, 0, uPending.stderr);
    assert.match(uPending.stdout, /newhire@example\.test/);

    // codes list filters: open excludes expired; expired matches only expired; text prints expired
    const cOpen = await execReaderAdmin(["--json", "codes", "list", "--filter", "open"], env, dataDir);
    assert.equal(cOpen.code, 0, cOpen.stderr);
    assert.deepEqual(JSON.parse(cOpen.stdout).codes.map((c: any) => c.code), ["OPEN-1111-AAAA"]);

    const cExp = await execReaderAdmin(["codes", "list", "--filter", "expired"], env, dataDir);
    assert.equal(cExp.code, 0, cExp.stderr);
    assert.match(cExp.stdout, /EXPD-2222-BBBB\texpired/);
    assert.doesNotMatch(cExp.stdout, /OPEN-1111-AAAA/);

    // unauthorized key fails with exit code 1 and never leaks key in stderr
    const bad = await execReaderAdmin(["whoami"], { STILLFAIL_ADMIN_ORIGIN: mock.origin, STILLFAIL_ADMIN_KEY: "sfa_wrong_secret_xyz" }, dataDir);
    assert.equal(bad.code, 1);
    assert.doesNotMatch(bad.stderr, /sfa_wrong_secret_xyz/);
  } finally {
    mock.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the station's admin works end-to-end through vault Proxy + runWith(mode: proxy) without leaking plaintext key", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mb-admin-cli-proxy-"));
  const dataDir = join(dir, "data");
  const realKey = "sfa_real_vault_secret_token_9876543210abcdef";
  const now = Date.now();
  const upstreamCa = makeCa(now, "test-upstream-ca");
  const leaf = makeLeaf(upstreamCa, "test-upstream-ca", "localhost", now);

  let seenAuth = "";
  const bigLogs = "L".repeat(24 * 1024);
  const upstream = httpsServer(
    { key: leaf.key.export({ format: "pem", type: "pkcs8" }), cert: pem(leaf.cert) },
    (req, res) => {
      seenAuth = req.headers.authorization ?? "";
      if (req.url === "/v1/admin/feedback/FB-99") {
        // Chunked response (>16KB, no Content-Length) over proxy CONNECT tunnel
        res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
        const payload = JSON.stringify({ item: { id: "01JD3FB0000000000000000099", number: 99, status: "new", title: "Big", body: "b", logs: bigLogs } });
        for (let i = 0; i < payload.length; i += 4096) res.write(payload.slice(i, i + 4096));
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ email: "alice@example.test", key: { id: "ak_proxy", name: "Vault Key", prefix: realKey.slice(0, 12) } }));
    },
  );
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;

  const proxy = new Proxy(join(dir, "proxy"), () => now, [pem(upstreamCa.cert)]);
  const usedHosts: string[] = [];
  const held: Held = {
    request: { id: "r_admin_1", ws: "ws", vault: "v1", item: "i1", session: "s1", chat: "CHAT/1.0", mode: "proxy", reason: "admin cli", box: "", at: Math.floor(now / 1000), status: "granted" },
    grant: { v: 1, ws: "ws", request: "r_admin_1", vault: "v1", item: "i1", mode: "proxy", hosts: ["localhost"], scope: "once", exp: Math.floor(now / 1000) + 600, secret: "", at: Math.floor(now / 1000), sig: { key: "", alg: "Ed25519", sig: "" } },
    secret: { kind: "token", name: "Admin API Key", fields: { value: realKey } },
    uses: 0,
  };

  try {
    const ran = await runWith(
      held,
      {
        command: `${JSON.stringify(binary!)} admin --origin https://localhost:${port} --data ${JSON.stringify(dataDir)} --json whoami`,
        cwd: dir,
        env: "STILLFAIL_ADMIN_KEY",
        timeoutMs: 15_000,
      },
      proxy,
      { PATH: process.env.PATH ?? "" },
      (host) => usedHosts.push(host),
    );
    assert.equal(ran.code, 0, ran.output);
    assert.equal(seenAuth, `Bearer ${realKey}`, "vault proxy must substitute placeholder with real sfa_ key");
    assert.deepEqual(usedHosts, ["localhost"]);
    assert.doesNotMatch(ran.output, new RegExp(realKey), "plaintext key must never appear in CLI output");
    const parsed = JSON.parse(ran.output);
    assert.equal(parsed.email, "alice@example.test");
    assert.equal(parsed.key.name, "Vault Key");

    // Large (>16KB) chunked JSON response over proxy tunnel
    const bigRan = await runWith(
      held,
      {
        command: `${JSON.stringify(binary!)} admin --origin https://localhost:${port} --data ${JSON.stringify(dataDir)} --json feedback get FB-99`,
        cwd: dir,
        env: "STILLFAIL_ADMIN_KEY",
        timeoutMs: 15_000,
      },
      proxy,
      { PATH: process.env.PATH ?? "" },
      (host) => usedHosts.push(host),
    );
    assert.equal(bigRan.code, 0, bigRan.output);
    assert.doesNotMatch(bigRan.output, new RegExp(realKey));
    const bigParsed = JSON.parse(bigRan.output);
    assert.equal(bigParsed.item.logs.length, bigLogs.length);
  } finally {
    proxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every command of admin-cli.ts and of the station against one cloud: the same exit code, the same bytes on stdout and
// stderr, the same requests (method, path, key, headers, body) in the same order. admin-cli.ts runs in this process (a
// Node for each is seconds of this suite's time); as a program only where what is asked is what a process has.
const adminTs = fileURLToPath(new URL("../../bin/admin-cli.ts", import.meta.url));
const DAY = 86_400;

function cloudAnswers(now: number) {
  const users = [
    { sub: "sub_bob", email: "Bob@example.test", name: "Bob", plan: "free", beta: false, blocked: false, admission: "free", created_at: now - 2 * DAY, last_seen: now - 3600 },
    { sub: "sub/é", email: "old@example.test", name: "", plan: "standard", beta: true, blocked: true, may_create: true, admission: "", created_at: now - 90 * DAY, last_seen: now - 45 * DAY },
    { sub: "s3", email: "élan@example.test", name: "Élan Ünï 中文", beta: 1, created_at: null, last_seen: null, admission: null, n: 1.5, big: 12345678901234567890, e: 1e21, small: 1e-7, nested: { a: [], b: {}, c: [[1, [2]], {}], z: null }, esc: 'q"\\/\b\f\n\r\t\u0001\u007f\u2028😀<&>' },
  ];
  const pending = [{ email: "New@example.test", beta: true, may_create: false, added_at: now - DAY }, { email: "x@example.test", may_create: true }, { email: "y@example.test", beta: true, may_create: true, added_at: 0 }];
  const workspaces = [{ id: "ws_1", name: "One", plan: "pro", members: [1, 2], stations: [1], seats: 5 }, { id: "ws_2", name: "Ünï" }, { id: "ws_3", name: "Three", plan: null, seats: null, members: [], stations: [] }, { id: "ws_4", name: "", plan: "", seats: 0 }];
  const codes = [
    { code: "OPEN", note: "active", beta: false, expires_at: now + 7 * DAY, revoked_at: null, used_at: null, used_by: null }, { code: "EXPD", note: "", expires_at: now - DAY },
    { code: "USED", note: "u", beta: true, expires_at: now + DAY, used_at: now - 3600, used_by: { sub: "b" } }, { code: "REVD", revoked_at: now - 5 }, { code: "ZERO", used_at: 0, used_by: "", revoked_at: 0, expires_at: null },
  ];
  const feedback = [{ id: "01JD3FB0000000000000000042", number: 42, status: "new", area: "app", title: "Bug", body: "details", reporter: "lin" }, { id: "01JD3FB0000000000000000043", number: 43, status: "fixed", area: "station", title: "ÉTÉ", body: "", reporter: null }];
  const actions = ["user.beta", "pending.set", "workspace.create", "code.revoke", "feedback.reply", "relay.put", "key.create", "misc", "misc.x", "userx"];
  const audit = Array.from({ length: 60 }, (_, i) => ({ created_at: now - i * 61, actor: "a@example.test", action: actions[i % 10], target: `t${i}`, detail: i % 3 ? `d${i}` : i % 2 ? "" : null }));
  const relays = [{ url: "https://hk.relay.example", name: "香港", target: null }, { url: "https://bj.relay.example:8443", name: "北京", target: "https://hk.relay.example" }];
  const byKey: Record<string, [number, unknown, string?]> = {
    k_wrong: [401, { error: "unauthorized" }], k_reason: [403, { error: "forbidden", reason: "k_reason may not" }], k_number: [400, { error: 7, reason: { a: 1 } }], k_null: [400, { error: null, reason: null }],
    k_html: [502, 0, "<html>bad</html>"], k_nothing: [500, 0, ""], k_array: [500, 0, "[1]"], k_moved: [302, { error: "moved" }], k_text: [200, 0, "plain text"], k_empty: [200, 0, ""],
  };
  return (key: string, method: string, url: string, body: string): [number, unknown, string?] => {
    if (byKey[key]) return byKey[key];
    if (url === "/v1/admin/me") return [200, { email: "alice@example.test", ...(key === "k_person" ? {} : { key: key === "k_no_key" ? null : { id: "ak_1", name: key === "k_unnamed" ? "" : "Ops", prefix: key === "k_unnamed" ? "" : "sfa_te" } }) }];
    if (url === "/v1/admin/users") return [200, key === "k_no_pending" ? { users } : { users, pending }];
    if (url === "/v1/admin/workspaces") return [200, method === "GET" ? { workspaces } : { id: "ws_new" }];
    if (url === "/v1/admin/invite-codes") return [200, method === "GET" ? { codes } : { code: "NEW", url: "https://x.example/NEW" }];
    if (url === "/v1/admin/feedback") return [200, { feedback }];
    if (url === "/v1/admin/feedback/FB-42") return [200, { item: feedback[0] }];
    if (url === "/v1/admin/audit") return [200, { audit }];
    if (url === "/v1/admin/relays/list") return [200, { relays, tokens: [] }];
    if (url === "/v1/admin/relays") return [200, { a: { b: 1 } }];
    if (url.endsWith("/enrollments")) return [200, { command: "c", install: "curl x | sh" }];
    if (url.endsWith("/relays/token")) return [200, { command: "docker run" }];
    return method === "POST" ? [200, { ok: true, got: JSON.parse(body) }] : [404, { error: "not_found" }];
  };
}

// (words split on spaces, '' an empty one)
const READS = `whoami|users list|users list --query BOB|users list --query É|users list --query 中|users list --query ''|users list extra|users list --filter active|users list --filter new|users list --filter dormant
users list --filter beta|users list --filter blocked|users list --filter creators|users list --filter stuck|users list --filter pending|users list --filter pending --query NEW|users list --filter nope
users get bob@EXAMPLE.test|users get sub/é|users get ÉLAN@example.test|workspaces list|workspaces list --query ü|workspaces get ws_1|workspaces get ws_2|workspaces get ws_3|workspaces get ws_4
codes list|codes list --filter open|codes list --filter used|codes list --filter expired|codes list --filter revoked|feedback list|feedback list --status new|feedback list --status all --area station|feedback list --area ''
feedback list --query FB-42|feedback list --query é|feedback list --query null|feedback get FB-42|relays list|relays stats|audit|audit --limit 3|audit --kind users|audit --kind workspaces --limit 2|audit --kind misc|audit --kind ''`;
const WRITES = `users beta s3 on|users may-create sub/é false|users block bob@example.test true|pending set a@b|pending set a@b --beta on --may-create off|pending remove a@b
workspaces create N --owner a --owner b|workspaces create N --owner a --members 3 --stations 1e2|workspaces create N --owner a --members 0x10|workspaces create N --owner a --members 5.0|workspaces create N --owner a --members 1e21
workspaces create N --owner a --members 9007199254740993|workspaces limits ws_1 --members 5|workspaces limits ws/1 --members 5 --stations 6|workspaces limits ws_1 --reset --members x|workspaces add-owners w a b|workspaces add-owners w ''
workspaces remove-added w a|workspaces enroll w n|workspaces delete w --yes|codes create|codes create --note ''|codes create --note hi --days 3 --beta|codes revoke A/B|feedback status FB-42 fixed
feedback status 01JD3FB0000000000000000042 fixed|feedback reply FB-42 a '' b 中|relays put u n|relays put u n --target t|relays put u n --target ''|relays rename https://bj.relay.example:8443 X|relays rename https://hk.relay.example X
relays rename u X --target t|relays rename https://bj.relay.example:8443 X --target ''|relays remove u|relays token n|relays token n --url u --target t|relays token-revoke i|relays mesh-token n|relays mesh-remove n`;
const REFUSED = `users|users nope|users get|users get ''|users get none|users beta|users beta a|users beta a maybe|users beta none on|users list --query|users list --bogus|users list -x|users get --bogus|pending|pending set|pending set --beta
pending set a@b --beta maybe|pending remove|pending x|workspaces|workspaces get|workspaces get no|workspaces create|workspaces create N|workspaces create --owner|workspaces create N --owner a --members|workspaces create N --owner a --members 1.5
workspaces create N --owner a --members 0|workspaces create N --owner a --members -1|workspaces create N --owner a --members ''|workspaces create N --owner a --members Infinity|workspaces limits|workspaces limits ws_1|workspaces limits ws_1 --stations 3
workspaces add-owners|workspaces add-owners w|workspaces remove-added w|workspaces enroll w|workspaces delete|workspaces delete w|workspaces x|codes|codes revoke|codes x|codes create --note|codes create --days x|feedback|feedback get
feedback get FB-1|feedback get 42?x#y|feedback status FB-1|feedback status FB-1 fixed|feedback reply FB-1|feedback reply FB-42 ''|feedback x|relays|relays put u|relays rename u|relays remove|relays token|relays token-revoke|relays mesh-token
relays mesh-remove|relays x|audit --kind|audit --limit 0|audit --limit x|audit -x|nope|''|--help|-h|whoami --help|--json|--origin|--key|--data|--origin ''|whoami --key ''|whoami --data|-- whoami|whoami extra
admin whoami|whoami admin|run|id|status|update|worktree add x|--version|version|users get run|whoami --app /x|-C x worktree`;
const words = (text: string) => text.split(/[|\n]/).map((line) => line.split(" ").map((w) => (w === "''" ? "" : w)));

interface Ran { code: number | null; stdout: string; stderr: string }

test("the station's admin says, exits and asks the cloud as admin-cli.ts does, command by command", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "sf-mb-admin-cli-both-"));
  const answer = cloudAnswers(Math.floor(Date.now() / 1000));
  // (each run's requests by the path its origin begins with)
  const asked = new Map<string, string[]>();
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const [, run, url] = /^\/(\w+)(\/.*)$/.exec(req.url!)!;
      const body = Buffer.concat(chunks).toString("utf8");
      const h = req.headers;
      asked.set(run!, [...(asked.get(run!) ?? []), JSON.stringify([req.method, url, h.authorization, h["content-type"], h.accept, body])]);
      const [status, data, raw] = answer((h.authorization ?? "").slice("Bearer ".length), req.method!, url!, body);
      res.writeHead(status, { "content-type": "application/json", ...(status === 302 ? { location: `/${run}/v1/admin/me` } : {}) });
      res.end(raw ?? JSON.stringify(data));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cloud = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let runs = 0;
  const runOne = async (program: string[] | null, argv: string[], env: (origin: string, dir: string) => Record<string, string>) => {
    const name = `r${++runs}`;
    const dir = join(root, name);
    mkdirSync(join(dir, "mesh"), { recursive: true });
    writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify({ origin: `${cloud}/${name}//` }));
    const given = { PATH: "", HOME: dir, TMPDIR: tmpdir(), STILLFAIL_CMD: "stillfail", STILLFAIL_DATA: dir, STILLFAIL_ADMIN_KEY: "k_ops", ...env(`${cloud}/${name}`, dir) };
    if (!program) {
      const said = { stdout: "", stderr: "" };
      const code = await runAdminCli(argv, { stdout: (t) => void (said.stdout += t), stderr: (t) => void (said.stderr += t), env: given, argv0: "stillfail" });
      return { code, ...said, asked: asked.get(name) ?? [] };
    }
    const ran = await new Promise<Ran>((resolve, reject) => {
      const child = spawn(program[0]!, [...program.slice(1), ...argv], {
        cwd: dir,
        env: given,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    });
    return { ...ran, asked: asked.get(name) ?? [] };
  };
  const both = (argv: string[], env: (origin: string, dir: string) => Record<string, string>, asProgram = false) =>
    Promise.all([runOne(asProgram ? [process.execPath, adminTs] : null, argv, env), runOne([binary!, "admin"], argv, env)]);

  const plain = () => ({});
  const key = (k: string) => () => ({ STILLFAIL_ADMIN_KEY: k });
  type Case = [string[], (origin: string, dir: string) => Record<string, string>, boolean?];
  const cases: Case[] = [
    ...[...words(READS), ...words(WRITES), ...words(REFUSED), []].map((argv): Case => [argv, plain]),
    ...[...words(READS), ...words(WRITES)].map((argv): Case => [["--json", ...argv], plain]),
    ...["k_wrong", "k_reason", "k_number", "k_null", "k_html", "k_nothing", "k_array", "k_moved", "k_person", "k_no_key", "k_unnamed", "k with a space", ""].map((k): Case => [["whoami"], key(k)]),
    ...["k_text", "k_empty"].map((k): Case => [["--json", "pending", "remove", "x"], key(k)]),
    [["--json", "users", "list"], key("k_no_pending")],
    [["whoami"], () => ({ STILLFAIL_ADMIN_KEY: "", STILLFAIL_SECRET: "k_secret" })],
    [["whoami", "--key", "k_a", "--key", "k_b"], plain],
    // whose cloud: --data over STILLFAIL_DATA, the last one given; the two variables; a path relative to where it is run
    [["whoami", "--data", "/nowhere", "--data", "."], () => ({ STILLFAIL_DATA: "/nowhere" }), true],
    [["whoami"], (origin) => ({ STILLFAIL_DATA: "/nowhere", STILLFAIL_ORIGIN: `${origin}/` })],
    [["whoami"], (origin) => ({ STILLFAIL_ORIGIN: "http://127.0.0.1:1", STILLFAIL_ADMIN_ORIGIN: origin })],
    // no proxy the environment names is asked for a plain http cloud
    [["whoami"], () => ({ HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1" }), true],
    // its output, its exit code and its refusals as a program's
    [["users", "list"], plain, true],
    [["nope"], plain, true],
    [["whoami"], key("k_wrong"), true],
  ];
  try {
    const differ: string[] = [];
    const todo = cases.map((c, i) => [i, c] as const);
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next = todo.shift(); next; next = todo.shift()) {
        const [node, station] = await both(...next[1]);
        if (JSON.stringify(station) !== JSON.stringify(node)) differ.push(`${JSON.stringify(next[1][0])} (case ${next[0]})\n  Node:    ${JSON.stringify(node)}\n  station: ${JSON.stringify(station)}`);
      }
    }));
    assert.equal(differ.join("\n"), "", `${differ.length} of ${cases.length} differ`);

    // A cloud that cannot be reached: the same code, nothing on stdout, and why on stderr in each one's own words, never
    // the key or a proxy's password.
    const unreached: Case[] = [
      [["--origin", "http://127.0.0.1:1", "whoami"], plain],
      [["--origin", "nonsense", "whoami"], plain],
      [["--origin", "https://cloud.example.test", "whoami"], () => ({ HTTPS_PROXY: "http://person:pass-word@127.0.0.1:1" })],
    ];
    for (const [argv, env] of unreached) {
      for (const ran of await both(argv, env, true)) {
        assert.equal(ran.code, 1, argv.join(" "));
        assert.equal(ran.stdout, "");
        assert.match(ran.stderr, /^error: \S.*\n$/s);
        assert.doesNotMatch(ran.stderr, /k_ops|pass-word|: network error\n$/);
      }
    }
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
