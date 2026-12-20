import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { LoginManager } from "../src/accounts/login.ts";
import { startCopilotDevice } from "../src/accounts/copilot.ts";
import {
  applyPoolEgressLoginProxyEnv,
  clearPendingPoolEgress,
  profileFetch,
  readPoolEgressFrom,
  reconcilePendingPoolEgress,
  registerPendingPoolEgress,
  resolvePoolEgress,
  setPoolEgressTcpProxyEnsurer,
  withProfileEgress,
} from "../src/ops/agent-env.ts";
import { closeAllPoolEgressTcpProxies, ensurePoolEgressTcpProxy } from "../src/ops/pool-egress-tcp-proxy.ts";
import { POOL_LOGIN_WORDS, PoolLoginRefused, PoolLogins } from "../src/share/pool-login.ts";

async function writeEnvDumpScript(dir: string, name: string, outFile: string): Promise<string> {
  const script = join(dir, name);
  const body = `#!/usr/bin/env node
import fs from "node:fs";
const keys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
const out = {};
for (const k of keys) out[k] = process.env[k] ?? null;
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(out));
console.log("https://claude.ai/oauth/authorize?client_id=test&response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Foauth%2Fcode%2Fcallback&scope=user&state=abc&code_challenge=xyz&code_challenge_method=S256");
setTimeout(() => process.exit(0), 200);
`;
  await writeFile(script, body, { mode: 0o755 });
  await chmod(script, 0o755);
  return script;
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(file, "utf8");
      if (content.length > 0) return content;
    } catch {}
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${file}`);
}

describe("pool login CLI egress binding and provisional post-login egress", () => {
  test("applyPoolEgressLoginProxyEnv sets all proxy vars and strips NO_PROXY to loopback", () => {
    const out = applyPoolEgressLoginProxyEnv(
      {
        HTTPS_PROXY: "http://stale:8080",
        HTTP_PROXY: "http://stale:8080",
        ALL_PROXY: "socks5://stale:1080",
        NO_PROXY: "*,api.anthropic.com,.claude.ai,corp.internal",
        no_proxy: "*",
        PATH: "/usr/bin",
      },
      "http://u:pass@127.0.0.1:43210",
    );
    assert.equal(out.HTTPS_PROXY, "http://u:pass@127.0.0.1:43210");
    assert.equal(out.https_proxy, "http://u:pass@127.0.0.1:43210");
    assert.equal(out.HTTP_PROXY, "http://u:pass@127.0.0.1:43210");
    assert.equal(out.http_proxy, "http://u:pass@127.0.0.1:43210");
    assert.equal(out.ALL_PROXY, "http://u:pass@127.0.0.1:43210");
    assert.equal(out.all_proxy, "http://u:pass@127.0.0.1:43210");
    assert.equal(out.NO_PROXY, "127.0.0.1,localhost,::1");
    assert.equal(out.no_proxy, "127.0.0.1,localhost,::1");
  });

  test("fresh start_pool_login with egress_source_ip injects bound proxy env and strips NO_PROXY", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-pool-login-cli-egress-"));
    const dumpFile = join(dir, "env.json");
    const fakeClaude = await writeEnvDumpScript(dir, "fake-claude.mjs", dumpFile);
    const logins = new LoginManager(
      dir,
      { claude: fakeClaude, codex: fakeClaude },
      () => ({
        PATH: process.env.PATH ?? "",
        NO_PROXY: "*,api.anthropic.com,.claude.ai",
        no_proxy: "*,anthropic.com",
        ALL_PROXY: "socks5://127.0.0.1:9999",
      }),
    );
    setPoolEgressTcpProxyEnsurer((ip, hosts) => ensurePoolEgressTcpProxy(ip, hosts));
    try {
      const pool = new PoolLogins({
        isPool: () => true,
        now: () => Date.now(),
        profile: () => undefined,
        newLogin: async (input, egress) => {
          const key = "login-fresh-1";
          const home = join(dir, "homes", key);
          const job = await logins.start({ id: key, runtime: String(input.runtime) as "claude", home, pool: true, egress });
          return { id: key, job };
        },
        startLogin: async () => { throw new Error("unexpected startLogin"); },
        dropLogin: async (key) => { logins.cancel(key); return true; },
        cancel: (key) => logins.cancel(key),
        job: (key) => logins.get(key),
        pending: () => null,
        submitCode: (key, code) => logins.submitCode(key, code),
      });

      const snap = await pool.start({ id: "pl-fresh-1", runtime: "claude", egress_source_ip: "127.0.0.1" });
      assert.equal(snap.runtime, "claude");

      const dumped = JSON.parse(await waitForFile(dumpFile)) as Record<string, string | null>;
      assert.match(dumped.HTTPS_PROXY ?? "", /^http:\/\/u:[^@]+@127\.0\.0\.1:\d+$/);
      assert.equal(dumped.https_proxy, dumped.HTTPS_PROXY);
      assert.equal(dumped.HTTP_PROXY, dumped.HTTPS_PROXY);
      assert.equal(dumped.http_proxy, dumped.HTTPS_PROXY);
      assert.equal(dumped.ALL_PROXY, dumped.HTTPS_PROXY);
      assert.equal(dumped.all_proxy, dumped.HTTPS_PROXY);
      assert.equal(dumped.NO_PROXY, "127.0.0.1,localhost,::1");
      assert.equal(dumped.no_proxy, "127.0.0.1,localhost,::1");

      await pool.close();
    } finally {
      await logins.close();
      setPoolEgressTcpProxyEnsurer(null);
      await closeAllPoolEgressTcpProxies();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("re-login binds directive egress_source_ip and falls back to existing account_egress slot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-pool-relogin-egress-"));
    const dumpSlot = join(dir, "env-slot.json");
    const dumpDirective = join(dir, "env-directive.json");
    const fakeSlot = await writeEnvDumpScript(dir, "fake-claude-slot.mjs", dumpSlot);
    const fakeDirective = await writeEnvDumpScript(dir, "fake-claude-dir.mjs", dumpDirective);
    const seenEnsurerCalls: Array<{ ip: string; hosts: readonly string[] }> = [];

    setPoolEgressTcpProxyEnsurer(async (ip, hosts) => {
      seenEnsurerCalls.push({ ip, hosts });
      return `http://u:tok@127.0.0.1:${ip === "127.0.0.1" ? 41001 : 41002}`;
    });
    readPoolEgressFrom(() => ({
      role: "pool",
      egress_strict: true,
      account_egress: {
        "prof-slot": { source_ip: "127.0.0.1" },
      },
    }));

    const loginsSlot = new LoginManager(dir, { claude: fakeSlot, codex: fakeSlot }, () => ({ PATH: process.env.PATH ?? "", NO_PROXY: "*" }));
    const loginsDir = new LoginManager(dir, { claude: fakeDirective, codex: fakeDirective }, () => ({ PATH: process.env.PATH ?? "", NO_PROXY: "*" }));
    try {
      const profiles: Record<string, unknown> = {
        "prof-slot": { id: "prof-slot", runtime: "claude", access: { kind: "subscription" }, home: join(dir, "homes", "prof-slot") },
        "prof-unmapped": { id: "prof-unmapped", runtime: "claude", access: { kind: "subscription" }, home: join(dir, "homes", "prof-unmapped") },
      };

      // Case A: re-login without directive egress_source_ip inherits existing account_egress slot.
      const poolA = new PoolLogins({
        isPool: () => true,
        now: () => Date.now(),
        profile: (id) => profiles[id],
        newLogin: async () => { throw new Error("unexpected newLogin"); },
        startLogin: async (id, egress) => loginsSlot.start({ id, runtime: "claude", home: join(dir, "homes", id), pool: true, egress }),
        dropLogin: async () => true,
        cancel: (key) => loginsSlot.cancel(key),
        job: (key) => loginsSlot.get(key),
        pending: () => null,
        submitCode: (key, code) => loginsSlot.submitCode(key, code),
      });
      await poolA.start({ id: "pl-relogin-slot", profile_id: "prof-slot" });
      const envSlot = JSON.parse(await waitForFile(dumpSlot)) as Record<string, string | null>;
      assert.equal(envSlot.HTTPS_PROXY, "http://u:tok@127.0.0.1:41001");
      assert.equal(envSlot.HTTP_PROXY, "http://u:tok@127.0.0.1:41001");
      assert.equal(envSlot.ALL_PROXY, "http://u:tok@127.0.0.1:41001");
      assert.equal(envSlot.NO_PROXY, "127.0.0.1,localhost,::1");
      assert.deepEqual(seenEnsurerCalls[0], { ip: "127.0.0.1", hosts: [] });

      // Under egress_strict: true, unmapped re-login without directive egress_source_ip fails closed.
      await assert.rejects(
        () => poolA.start({ id: "pl-relogin-unmapped", profile_id: "prof-unmapped" }),
        (err: unknown) => err instanceof PoolLoginRefused && err.status === 502 && err.message === POOL_LOGIN_WORDS.notStarted,
      );
      await poolA.close();

      // Case B: directive egress_source_ip takes precedence over existing account_egress.
      const poolB = new PoolLogins({
        isPool: () => true,
        now: () => Date.now(),
        profile: (id) => profiles[id],
        newLogin: async () => { throw new Error("unexpected newLogin"); },
        startLogin: async (id, egress) => loginsDir.start({ id, runtime: "claude", home: join(dir, "homes", id), pool: true, egress }),
        dropLogin: async () => true,
        cancel: (key) => loginsDir.cancel(key),
        job: (key) => loginsDir.get(key),
        pending: () => null,
        submitCode: (key, code) => loginsDir.submitCode(key, code),
      });
      await poolB.start({ id: "pl-relogin-override", profile_id: "prof-slot", egress_source_ip: "127.0.0.2" });
      const envDir = JSON.parse(await waitForFile(dumpDirective)) as Record<string, string | null>;
      assert.equal(envDir.HTTPS_PROXY, "http://u:tok@127.0.0.1:41002");
      assert.deepEqual(seenEnsurerCalls[1], { ip: "127.0.0.2", hosts: [] });
      await poolB.close();
    } finally {
      await loginsSlot.close();
      await loginsDir.close();
      readPoolEgressFrom(() => null);
      setPoolEgressTcpProxyEnsurer(null);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fail-closed: refuses pool login when egress proxy fails to start and never spawns CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-pool-login-failclosed-"));
    const spawnMarker = join(dir, "spawned.txt");
    const fakeClaude = await writeEnvDumpScript(dir, "fake-claude.mjs", spawnMarker);
    const logins = new LoginManager(dir, { claude: fakeClaude, codex: fakeClaude }, () => ({ PATH: process.env.PATH ?? "" }));

    setPoolEgressTcpProxyEnsurer(async (ip) => {
      throw new Error(`cannot bind ${ip}`);
    });
    try {
      const pool = new PoolLogins({
        isPool: () => true,
        now: () => Date.now(),
        profile: () => undefined,
        newLogin: async (input, egress) => {
          const key = "login-fail-1";
          const job = await logins.start({ id: key, runtime: String(input.runtime) as "claude", home: join(dir, "homes", key), pool: true, egress });
          return { id: key, job };
        },
        startLogin: async () => { throw new Error("unexpected"); },
        dropLogin: async () => true,
        cancel: (key) => logins.cancel(key),
        job: (key) => logins.get(key),
        pending: () => null,
        submitCode: (key, code) => logins.submitCode(key, code),
      });

      await assert.rejects(
        () => pool.start({ id: "pl-fail-1", runtime: "claude", egress_source_ip: "192.0.2.1" }),
        (err: unknown) => err instanceof PoolLoginRefused && err.status === 502 && err.message === POOL_LOGIN_WORDS.notStarted,
      );
      await new Promise((r) => setTimeout(r, 100));
      let spawned = false;
      try {
        await readFile(spawnMarker, "utf8");
        spawned = true;
      } catch {}
      assert.equal(spawned, false, "CLI must never be spawned when egress proxy fails");
      await pool.close();
    } finally {
      await logins.close();
      setPoolEgressTcpProxyEnsurer(null);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("provisional post-login egress binds profileFetch before PUT /v1/pool/config (even under egress_strict) and yields to Console config", async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/api/oauth/profile`;

    let poolConfig: { role: string; egress_strict?: boolean; account_egress?: Record<string, { source_ip: string; dns_server?: string; hosts?: string[] }> } = {
      role: "pool",
      egress_strict: true,
      account_egress: {},
    };
    readPoolEgressFrom(() => poolConfig);

    try {
      // Before registration: unmapped profile fails closed under egress_strict.
      assert.equal(resolvePoolEgress("new-prof-1").kind, "refused");

      // Immediately after fresh login creates profile: provisional egress binds 127.0.0.1.
      registerPendingPoolEgress("new-prof-1", { sourceIp: "127.0.0.1" });
      const provisional = resolvePoolEgress("new-prof-1");
      assert.deepEqual(provisional, { kind: "bind", sourceIp: "127.0.0.1", hosts: [] });

      // First post-login profileFetch succeeds via bound loopback instead of leaking or being refused.
      const res = await withProfileEgress("new-prof-1", () => profileFetch(url));
      assert.equal(res.status, 200);
      assert.equal(hits, 1);

      // Console later pushes PUT /v1/pool/config with explicit account_egress -> Console wins & cleans provisional.
      poolConfig = {
        role: "pool",
        egress_strict: true,
        account_egress: {
          "new-prof-1": { source_ip: "192.0.2.55", hosts: ["api.anthropic.com"] },
        },
      };
      reconcilePendingPoolEgress(poolConfig);
      assert.deepEqual(resolvePoolEgress("new-prof-1"), {
        kind: "bind",
        sourceIp: "192.0.2.55",
        hosts: ["api.anthropic.com"],
      });

      // If Console subsequently removes new-prof-1 from account_egress, provisional was already cleared -> refused.
      poolConfig = { role: "pool", egress_strict: true, account_egress: {} };
      reconcilePendingPoolEgress(poolConfig);
      assert.equal(resolvePoolEgress("new-prof-1").kind, "refused");

      // Leaving pool role clears any remaining provisional entries.
      registerPendingPoolEgress("new-prof-2", { sourceIp: "127.0.0.1" });
      assert.equal(resolvePoolEgress("new-prof-2").kind, "bind");
      poolConfig = { role: "none" };
      reconcilePendingPoolEgress(poolConfig);
      assert.equal(resolvePoolEgress("new-prof-2").kind, "default");
    } finally {
      clearPendingPoolEgress();
      readPoolEgressFrom(() => null);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("Copilot HTTP device flow fails closed when bound to unassignable egress_source_ip", async () => {
    await assert.rejects(
      () => startCopilotDevice({ sourceIp: "192.0.2.1" }),
      (err: unknown) => err instanceof Error && err.message.length > 0,
    );
  });
});
