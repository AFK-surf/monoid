// FB-241 R5 Real Core <-> Real Node Station E2E test suite.
// Drives the compiled real ClientCore (`core_runtime_stdio` + `libstillfail_shell.so` + real SQLite + `core_secure_posix.c`)
// over real loopback HTTP against real Node `station/src/api/routes/vault.ts` (`routes(deps)`),
// `station/src/vault/reset.ts` (`handlePutVaultReset`), `VaultStore`, `Secrets`, `Cloud`, and real SQLite (`DatabaseSync`).
//
// Scenarios:
//   (1) First `outside` reset (real 64-hex `fromRoot`) + real competing ClientCore loses with real HTTP 409, merges winner, clears WAL.
//   (2) Interrupt before `publish_cert` (400 vault_invalid on PUT /vault/boxes), winning device calls `vault.revertReset`,
//       interrupted device reopens same SQLite & resumes `vault.reset` -> real HTTP 409 clears WAL without deadlock;
//       winning replay returns real HTTP 200 idempotent: true.
//   (3) `A -> B` reset -> 24-word recovery `B -> B2` -> real Node `Secrets.save` (no 409, sealed to B2) + client `vault.state === "unlocked"`.
//   (4) Workspace A `create_vault` interrupted (400 on PUT /vault/vaults) -> Workspace B `vault.setup` ->
//       `vault.revealPendingRecovery` + `vault.confirmRecovery` while `resetWal` holds slot ->
//       Workspace A reopens same SQLite & resumes -> no `vault_recovery_lost`, unique `plannedVaultId` intact.
//   (5) 2-station offline replay (two independent Node stations + SQLite DBs) -> `mode: "sync"` replay clears `resetPending` to 0.
//   (6) Safe-mode-off first reset (`gen == 1`): old vault signed by O, safe mode bound X in `lock.json.off`, safe mode off ->
//       real ClientCore signs `gen=1, from=X, to=Y` -> 200 + `publish_cert` + `create_vault` -> `vault.state === "unlocked"`.
//
// Run with:
//   PIONC=... PION_RT_DIR=... node --test --experimental-strip-types pion/client-core/test/fb241-core-node-e2e.test.mjs

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as nodeSign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { entryHash, signedBytes as lockBytes } from "../../../shared/lock.ts";
import { routes as vaultRoutes } from "../../../station/src/api/routes/vault.ts";
import { Cloud, personChainsOf, seenDevicesOf } from "../../../station/src/cloud/state.ts";
import { lockPartRoute } from "../../../station/src/mesh/serve.ts";
import { TAG, certOk, signedBytes, vaultResetHash, vaultResetOk } from "../../../station/test/support/vault/crypto.ts";
import { PlainStore } from "../../../station/src/vault/plain.ts";
import { handlePutVaultReset } from "../../../station/src/vault/reset.ts";
import { Secrets } from "../../../station/src/vault/secrets.ts";
import { VaultStore } from "../../../station/test/support/vault/store.ts";

const execFileAsync = promisify(execFile);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../..");
const pioncBin = process.env.PIONC || "pionc";
const pionRtDir = process.env.PION_RT_DIR || (() => {
  try {
    const out = execFileSync(pioncBin, ["--version"], { encoding: "utf8" });
    void out;
  } catch { /* ignore */ }
  const home = os.homedir();
  const base = path.join(home, ".cache", "pion-ui-toolchain");
  if (fs.existsSync(base)) {
    for (const d of fs.readdirSync(base)) {
      const cand = path.join(base, d, "share", "pion", "runtime");
      if (fs.existsSync(path.join(cand, "pion_rt.c"))) return cand;
    }
  }
  return path.join(repoRoot, "pion-runtime");
})();

const BUILD = "0.1.99999";
const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WS_B = "01ARZ3NDEKTSV4RRFFQ69G5FBV";
const ST1 = "st-fb241-1";
const ST2 = "st-fb241-2";
const SUB = "u-alice";
const EMAIL = "alice@example.com";
const NAME = "Alice";

function findShellLib() {
  for (const lib of ["client/target/debug/libstillfail_shell.so", "client/target/debug/libstillfail_shell.dylib"]) {
    const p = path.join(repoRoot, lib);
    if (fs.existsSync(p)) return { lib: p, extra: [] };
  }
  const kind = process.platform === "darwin" ? "shell-apple" : "shell";
  const target = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const dir = execFileSync(process.execPath, ["scripts/native.ts", "path", kind, target], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  const name = process.platform === "darwin" ? "libstillfail_shell.a" : "libstillfail_shell.so";
  return { lib: path.join(dir, name), extra: [] };
}

function b64url(buf) {
  return buf.toString("base64url");
}

function jwtLike(kind) {
  return `${b64url(Buffer.from('{"alg":"EdDSA","typ":"JWT"}'))}.${b64url(Buffer.from(JSON.stringify({ kind, n: randomBytes(8).toString("hex") })))}.${b64url(randomBytes(24))}`;
}

function keepStorage(dataDir, key, value) {
  const name = [...Buffer.from(key)].map((b) => /[A-Za-z0-9_-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");
  fs.writeFileSync(path.join(dataDir, name), JSON.stringify(value));
}

async function waitUntil(pred, label, timeoutMs = 15_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await pred()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ClientCore opens its account SQLite DB with PRAGMA locking_mode = EXCLUSIVE, so test code cannot readHeld()
// while Core is running. Waiting for GET /vault/cross-uses after a matching 200 GET /vault/boxes proves Core already
// ran vault_take_chains -> vault_take_reset_meta_inner (persisting resetSafeRootsByStation) in vault_took_station.
async function waitForBoxesSafeRoot(proxy, matchBody, startIdx, label, timeoutMs = 15_000) {
  await waitUntil(() => {
    const boxesIdx = proxy.seen.findIndex(
      (e, i) => i >= startIdx && e.method === "GET" && e.path === "/vault/boxes" && e.status === 200 && matchBody(e.body),
    );
    if (boxesIdx < 0) return false;
    return proxy.seen.slice(boxesIdx + 1).some((e) => e.method === "GET" && e.path === "/vault/cross-uses");
  }, label, timeoutMs, 50);
}

function seed32(tag) {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = (tag + i * 17) & 0xff;
  return b;
}

function ed(seed) {
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes) => nodeSign(null, bytes, key).toString("hex") };
}

function signPersonEntry(sub, seq, prev, at, kind, body, authKey) {
  const u = { v: 1, ws: `person:${sub}`, seq, prev, at, kind, body };
  const h = entryHash(u);
  const sig = { key: authKey.id, alg: "Ed25519", sig: authKey.sign(Buffer.from(lockBytes(h))) };
  return { ...u, sig };
}

function signWsEntry(ws, seq, prev, at, kind, body, authKey) {
  const u = { v: 1, ws, seq, prev, at, kind, body };
  const h = entryHash(u);
  const sig = { key: authKey.id, alg: "Ed25519", sig: authKey.sign(Buffer.from(lockBytes(h))) };
  return { ...u, sig };
}

function makePersonGenesis(sub, logSeed, signSeed, at = 1000) {
  const logK = ed(seed32(logSeed));
  const signK = ed(seed32(signSeed));
  const e = signPersonEntry(sub, 0, null, at, "genesis", {
    sub,
    device: { key: logK.id, id: logK.hex, label: `Dev-${logSeed}`, sign_key: signK.id },
  }, logK);
  return { logK, signK, dev: logK.hex, entry: e, chain: [e], root: entryHash(e) };
}

function signReset(ws, sub, gen, prev, from, to, device, at, signK) {
  const base = { v: 1, kind: "vault.reset", ws, sub, gen, prev, from, to, device, at };
  const rec = { ...base, sig: { key: signK.id, alg: "Ed25519", sig: signK.sign(signedBytes(base, TAG.reset)) } };
  return { rec, hash: vaultResetHash(rec) };
}

let buildDir = null;
let driverBin = null;
let shellLibDir = null;

async function buildDriver() {
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-core-node-"));
  const preBin = process.env.E2E_PION_CORE_BIN;
  const preLibDir = process.env.E2E_PION_SHELL_LIB_DIR;
  if (preBin && preLibDir && fs.existsSync(preBin) && fs.existsSync(preLibDir)) {
    driverBin = preBin;
    shellLibDir = preLibDir;
    return;
  }
  const { lib, extra } = findShellLib();
  shellLibDir = path.dirname(lib);
  const host = [`-I${path.join(repoRoot, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
  const staticLib = path.join(buildDir, "libpion_core_runtime.a");
  const strict = ["-Wall", "-Wextra", "-Werror"];
  const hooksC = path.join(buildDir, "fb241_hooks.c");
  fs.writeFileSync(hooksC, [
    "#include <stdint.h>",
    "int32_t pion_core_e2e_device_mode(void) { return 0; }",
    "int32_t pion_core_e2e_handover_auto(void) { return 0; }",
    "int32_t pion_core_e2e_handover_by_tests(void) { return 0; }",
    "int32_t pion_core_e2e_trace_requests(void) { return 0; }",
    "int32_t pion_core_e2e_use_mesh(void) { return 0; }",
    "int32_t pion_core_e2e_hub_timeout_ms(int32_t which) { (void)which; return 0; }",
    "int32_t pion_core_e2e_trace_export_ms(void) { return 0; }",
    "void pion_core_e2e_emit_trace_line(const char *line, int64_t len) { (void)line; (void)len; }",
    "",
  ].join("\n"));
  const ccJobs = [
    ["pion/client-core/packages/core_runtime/native/core_runtime_stdio.c", [...strict, ...host]],
    ["pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", [...strict, "-DPION_CORE_E2E_HOOKS", ...host]],
    [hooksC, strict],
    ["pion/client-core/packages/core_abi/native/core_pion.c", [...strict, ...host, `-I${pionRtDir}`]],
    ["pion/base/packages/shell/native/shell_pion.c", strict],
  ];
  let secureLibs = [];
  if (process.platform === "darwin") {
    ccJobs.push(["pion/client-core/packages/core_runtime/native/core_secure_apple.m", [...strict, "-fobjc-arc", ...host]]);
    secureLibs = ["-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication"];
  } else {
    ccJobs.push(["pion/client-core/packages/core_runtime/native/core_secure_posix.c", strict]);
  }
  ccJobs.push([path.join(pionRtDir, "pion_rt.c"), ["-DPION_RT_WITH_MATH", `-I${pionRtDir}`]]);
  const objs = ccJobs.map(([src]) => path.join(buildDir, `${path.basename(src)}.o`));
  await Promise.all([
    execFileAsync(pioncBin, ["build", "--no-main", "--emit-staticlib", staticLib, "pion/client-core/packages/core_runtime_direct"], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 }),
    ...ccJobs.map(([src, flags], i) =>
      execFileAsync("cc", ["-O2", ...flags, "-c", path.join(src.startsWith("/") ? "" : repoRoot, src), "-o", objs[i]], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 })
    ),
  ]);
  driverBin = path.join(buildDir, "core_runtime_stdio");
  await execFileAsync("cc", ["-O2", ...objs, staticLib, lib, ...extra, ...secureLibs, "-lpthread", "-lm", "-ldl", "-o", driverBin], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
}

class Core {
  constructor(dataDir, origin, extraEnv = {}) {
    const libDirs = [path.join(repoRoot, "client/target/debug"), shellLibDir].join(":");
    const env = { ...process.env, DYLD_LIBRARY_PATH: libDirs, LD_LIBRARY_PATH: libDirs, STILLFAIL_KEYS_IN_FILES: "1", ...extraEnv };
    if (process.platform === "linux") {
      const socket = Buffer.from(path.join(buildDir, "no-session-bus")).toString("hex").replace(/../g, "%$&");
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${socket}`;
    }
    this.proc = spawn(driverBin, [dataDir, origin], { stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      this.stderr += s;
      if (process.env.FB241_TRACE) process.stderr.write(`core! ${s}`);
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (process.env.FB241_TRACE) console.error(`core< ${line.slice(0, 400)}`);
        this.messages.push(msg);
        this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
      }
    });
    this.exited = new Promise((resolve) => this.proc.once("exit", (code, signal) => {
      this.exitError = new Error(`core_runtime_stdio ended (${code ?? signal}): ${this.stderr.slice(-2000)}`);
      for (const w of this.waiters.splice(0)) w.reject(this.exitError);
      resolve();
    }));
  }
  send(obj) {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }
  waitFor(pred, label = "message", timeoutMs = 20_000) {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    if (this.exitError) return Promise.reject(this.exitError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`timed out waiting for ${label}; stderr=${this.stderr.slice(-1000)}; tail=${JSON.stringify(this.messages.slice(-6))}`));
      }, timeoutMs);
      const waiter = {
        pred,
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.waiters.push(waiter);
    });
  }
  async call(id, call, params = {}, timeoutMs = 20_000) {
    this.send({ id, call, params });
    return await this.waitFor((m) => m.id === id && ("ok" in m || "error" in m), `${call}#${id}`, timeoutMs);
  }
  async stop() {
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    let t;
    await Promise.race([this.exited, new Promise((r) => { t = setTimeout(r, 3000); })]).finally(() => clearTimeout(t));
    if (this.proc.exitCode === null) {
      this.proc.kill("SIGKILL");
      await this.exited;
    }
  }
}

function seedCoreAccount(dataDir, access, refresh, wsList = [WS], stationsByWs = null) {
  fs.mkdirSync(dataDir, { recursive: true });
  const devFile = path.join(dataDir, "device");
  if (!fs.existsSync(devFile)) {
    fs.writeFileSync(devFile, randomBytes(32), { mode: 0o600 });
  }
  fs.writeFileSync(path.join(dataDir, "accounts"), JSON.stringify([{
    sub: SUB, email: EMAIL, name: NAME, picture: "", access, refresh, access_expires: 1900000000,
    session: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  }]));
  keepStorage(dataDir, "device/prefs", { device: { workspace: wsList[0] } });
  const owners = Object.fromEntries(wsList.map((w) => [w, SUB]));
  keepStorage(dataDir, "device/choice", { workspaceOwners: owners });
  if (stationsByWs) {
    // Store initial workspaces in account db after first boot or let `/v1/me` + `/v1/workspaces/:id` sync them.
    void stationsByWs;
  }
}

function createFakeCloudPersonalLock() {
  let activeEntries = [];
  const replaced = new Map();
  const headOf = (es) => {
    if (!es || es.length === 0) return null;
    const last = es[es.length - 1];
    return { genesis: entryHash(es[0]), seq: last.seq, hash: entryHash(last), at: last.at };
  };
  return {
    getActive: () => activeEntries,
    getState(root) {
      if (root) {
        const ah = headOf(activeEntries);
        if (ah && ah.genesis === root) return { head: ah, entries: activeEntries, serves: ["person-retire"] };
        const arch = replaced.get(root);
        if (arch) return { head: headOf(arch), entries: arch, serves: ["person-retire"] };
        return { head: null, entries: [], serves: ["person-retire"] };
      }
      return { head: headOf(activeEntries), entries: activeEntries, serves: ["person-retire"] };
    },
    post(body) {
      const entries = Array.isArray(body?.entries) ? body.entries : [];
      if (entries.length === 0) return { status: 400, body: { error: "empty" } };
      const ah = headOf(activeEntries);
      if (typeof body?.root === "string" && body.root.length > 0 && ah?.genesis !== body.root) {
        const prev = replaced.get(body.root) ?? [];
        const merged = [...prev];
        for (const e of entries) {
          const h = entryHash(e);
          if (!merged.some((x) => entryHash(x) === h)) merged.push(e);
        }
        merged.sort((a, b) => a.seq - b.seq);
        replaced.set(body.root, merged);
        return { status: 200, body: { head: headOf(merged), entries: merged, changed: merged.length > prev.length, replacedRoot: true } };
      }
      // Allow concurrent `replace` of the prior 64-hex root (or empty/"outside") so two Cores can race at Station `PUT /vault/reset`.
      if (body?.replace === "outside" || (typeof body?.replace === "string" && body.replace.length === 64)) {
        if (ah && activeEntries.length > 0) replaced.set(ah.genesis, activeEntries);
        activeEntries = entries;
        return { status: 200, body: { head: headOf(activeEntries), entries: activeEntries, changed: true } };
      }
      if (entries[0]?.seq === 0) {
        const incomingGen = entryHash(entries[0]);
        if (!ah || incomingGen === ah.genesis) {
          if (!ah || entries.length > activeEntries.length) {
            activeEntries = entries;
            return { status: 200, body: { head: headOf(activeEntries), entries: activeEntries, changed: true } };
          }
          return { status: 200, body: { head: ah, entries: activeEntries, changed: false } };
        }
        return { status: 409, body: { error: "lock_conflict", head: ah, entries: activeEntries } };
      }
      // Append continuation entries (`seq > 0`) on the active root chain (1:1 with `cloud/src/account.ts`).
      if (ah && entries[0]?.seq === ah.seq + 1 && entries[0]?.prev === ah.hash) {
        activeEntries = [...activeEntries, ...entries];
        return { status: 200, body: { head: headOf(activeEntries), entries: activeEntries, changed: true } };
      }
      if (ah && entries.every((e) => activeEntries.some((x) => entryHash(x) === entryHash(e)))) {
        return { status: 200, body: { head: ah, entries: activeEntries, changed: false } };
      }
      return { status: 409, body: { error: "lock_conflict", head: ah, entries: activeEntries } };
    },
  };
}

function createRealNodeStation(stationId, workspaces, cloudLock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fb241-node-st-${stationId}-`));
  fs.mkdirSync(path.join(dir, "mesh"), { recursive: true });
  fs.mkdirSync(path.join(dir, "move"), { recursive: true });
  const ws0 = workspaces[0];
  fs.writeFileSync(path.join(dir, "mesh", "cloud.json"), JSON.stringify({
    workspace: ws0,
    station: stationId,
    name: `Station ${stationId}`,
    origin: "http://127.0.0.1:1",
    peers: [],
    joined: workspaces.slice(1).map((w) => ({ workspace: w, name: w, role: "owner", members: [{ sub: SUB, email: EMAIL, role: "owner" }] })),
    revocations: [],
    members: [{ sub: SUB, email: EMAIL, role: "owner" }],
  }));
  fs.writeFileSync(path.join(dir, "mesh", "person-chains.json"), JSON.stringify({ chains: {} }));
  const dbPath = path.join(dir, "stillfail.db");
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  const vaults = new VaultStore(db, false);
  const plain = new PlainStore(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, ws TEXT, token TEXT, created_by TEXT, archived_at INTEGER);
  `);
  db.prepare("INSERT OR REPLACE INTO sessions (key, ws, token, created_by, archived_at) VALUES ('s-1', ?, 'tok-s1', ?, NULL)").run(ws0, EMAIL);
  const cloud = new Cloud(dir, false);
  const held = {
    version: () => vaults.version(),
    vaults: (w) => vaults.vaults(w),
    boxes: (w) => vaults.boxes(w),
    resets: (w) => vaults.resets(w),
    certOk: (l, c) => certOk(l, c) === null,
    resetOk: (l, r) => vaultResetOk(l, r) === null,
  };
  const lock = (ws, viewer) => {
    if (viewer !== undefined) seenDevicesOf(cloud).remember(viewer.workspace, viewer.sub, viewer.email.toLowerCase(), viewer.role);
    return cloud.vaultLock(ws, held);
  };
  const sseClients = new Set();
  let eventSeq = 0;
  const events = {
    tell(name, data, _key, to) {
      eventSeq += 1;
      const payload = `id: st.${eventSeq}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const c of sseClients) {
        if (!to?.workspace || c.ws === to.workspace) c.res.write(payload);
      }
    },
    follow() {},
  };
  const secrets = new Secrets({
    db,
    vaults,
    plain,
    hub: {
      told: () => {},
      sent: () => {},
      sessionOf: () => "s-1",
      notify: () => {},
      chat: () => ({ post: async () => ({ ts: "1" }) }),
      store: {
        subscribe: () => () => {},
        getSession: (k) => k === "s-1" ? { key: "s-1", ws: ws0, workspace: ws0, createdBy: EMAIL, starter: EMAIL, archivedAt: null } : null,
        starter: (k) => k === "s-1" ? EMAIL : null,
        participants: () => new Map([["s-1", [EMAIL]]]),
        latestThread: () => null,
        withdrawCard: () => {},
        restateCard: () => {},
      },
    },
    cardOutcomes: { save: (_item, run) => run() },
    data: dir,
    home: () => ws0,
    lock,
    personChains: () => [...personChainsOf(cloud).every()],
    now: () => Date.now(),
    title: () => "Test Chat",
    titleIfReady: () => "Test Chat",
    peer: () => null,
    ask: async () => { throw new Error("no peer"); },
    workOf: () => "",
    coming: () => false,
    station: () => stationId,
  });
  secrets.onGrantsChanged((ws) => events.tell("vault-grants-changed", {}, `vault-grants-changed\0${ws}`, { workspace: ws }));
  secrets.listen((r) => {
    const to = secrets.tells(r);
    if (to !== null) events.tell("vault-request", r, `vault-request\0${r.id}`, to);
  });
  const routes = vaultRoutes({
    vaults,
    lock,
    chains: (ws) => cloud.vaultChains(ws, held),
    ownChains: (ws, sub) => cloud.vaultOwnChains(ws, sub),
    chainPaths: (ws) => cloud.vaultChainPaths(ws, held),
    safeRoots: (ws) => cloud.vaultSafeRoots(ws),
    resets: (ws, sub) => vaults.resets(ws, sub),
    putReset: (viewer, rawBody) => handlePutVaultReset({
      db,
      vaults,
      cloud,
      now: () => Date.now(),
      beginReset: (ws, sub, gen) => secrets.beginReset(ws, sub, gen),
      endReset: (ws, sub, prev) => secrets.endReset(ws, sub, prev),
      applyResetCleanup: (ws, sub, ownerEmail, cancelled) => secrets.applyResetCleanup(ws, sub, ownerEmail, cancelled),
      tellReset: (rec, hash) => events.tell("vault-reset", { ...rec, hash }, `vault-reset\0${rec.ws}\0${rec.sub}\0${rec.gen}`, { workspace: rec.ws, subs: [rec.sub] }),
      tellGrantsChanged: (ws) => events.tell("vault-grants-changed", {}, `vault-grants-changed\0${ws}`, { workspace: ws }),
    }, viewer, rawBody, held),
    events,
    boxed: (l, cert) => secrets.boxed(l, cert),
    now: () => Date.now(),
  });
  return {
    id: stationId,
    dir,
    db,
    vaults,
    cloud,
    held,
    lock,
    secrets,
    routes,
    sseClients,
    events,
    cloudLock,
    async close() {
      for (const c of sseClients) { try { c.res.end(); } catch { /* ignore */ } }
      sseClients.clear();
      try { await Promise.race([secrets.close(), new Promise((r) => setTimeout(r, 1500))]); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function startProxyForDevice(station, cloudLock, workspaces, stationListForWs, opts = {}) {
  let boundDevice = opts.device ?? "";
  let listeningPort = 0;
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString("utf8");
      const url = new URL(req.url, `http://127.0.0.1:${listeningPort || server.address()?.port || 0}`);
      const p = url.pathname;
      const ws = opts.wsOverride ?? url.searchParams.get("workspace") ?? workspaces[0];
      const rec = { method: req.method, path: p, search: url.search, raw, status: 0, body: "" };
      seen.push(rec);
      const sendJson = (status, obj, extraHeaders = {}) => {
        const s = typeof obj === "string" ? obj : JSON.stringify(obj);
        rec.status = status;
        rec.body = s;
        if (process.env.FB241_TRACE) {
          console.error(`http ${req.method} ${p}${url.search} -> ${status}${p === "/v1/me/personal-lock" || p === "/vault/reset" || p === "/lock/person" ? ` req=${raw.slice(0, 260)} res=${s.slice(0, 260)}` : ""}`);
        }
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json", "stillfail-build": BUILD, ...extraHeaders });
        res.end(s);
      };
      try {
        if (opts.intercept) {
          const hit = await opts.intercept({ req, res, method: req.method, path: p, url, raw, buf, ws, sendJson, getDevice: () => boundDevice });
          if (hit) return;
        }
        if (p === "/v1/me" && req.method === "GET") {
          return sendJson(200, {
            user: { sub: SUB, email: EMAIL, name: NAME },
            workspaces: workspaces.map((id) => ({ id, name: `WS ${id}`, role: "owner", created_at: 1700000000, stations: stationListForWs(id).length, members: 1 })),
            relay_urls: [],
            invitations: [],
          });
        }
        const wsMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(p);
        if (wsMatch && req.method === "GET") {
          const wid = wsMatch[1];
          const sts = stationListForWs(wid);
          return sendJson(200, { id: wid, name: `WS ${wid}`, rev: 1, role: "owner", members: [{ sub: SUB, email: EMAIL, role: "owner" }], stations: sts });
        }
        if (p === "/v1/me/personal-lock" && req.method === "GET") {
          return sendJson(200, cloudLock.getState(url.searchParams.get("root") || undefined));
        }
        if (p === "/v1/me/personal-lock" && req.method === "POST") {
          const body = JSON.parse(raw || "{}");
          if (Array.isArray(body?.entries) && body.entries[0]?.body?.device?.id && !boundDevice) {
            boundDevice = body.entries[0].body.device.id;
          }
          const ans = cloudLock.post(body);
          return sendJson(ans.status, ans.body);
        }
        if (p === "/v1/auth/sessions" && req.method === "GET") {
          return sendJson(200, { sessions: [{ id: "01J0000000000000000000SESS", name: "Live", created_at: 1700000000, expires_at: 1900000000, refresh_expires_at: 1900000000, current: true }] });
        }
        if (p === "/v1/presence" && req.method === "POST") {
          res.writeHead(204);
          return res.end();
        }
        if (p === "/events" && req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "stillfail-build": BUILD });
          res.write(": connected\n\n");
          const client = { res, ws };
          station.sseClients.add(client);
          res.on("close", () => station.sseClients.delete(client));
          return;
        }
        if (p === "/station-marks" || p === "/sidebar-order" || p === "/ws-records") {
          return sendJson(200, p === "/ws-records" ? { rev: 0, viewer: "", rows: [] } : { marks: {}, orders: {} });
        }
        if (p === "/threads" && req.method === "GET") return sendJson(200, { threads: [] });
        const viewer = { sub: SUB, email: EMAIL, name: NAME, workspace: ws, role: "owner", device: boundDevice || "unregistered" };
        if (p === "/lock/person") {
          if (req.method === "POST") {
            try {
              const parsed = JSON.parse(raw || "{}");
              if (Array.isArray(parsed?.chain) && parsed.chain[0]?.body?.device?.id && !boundDevice) {
                boundDevice = parsed.chain[0].body.device.id;
                viewer.device = boundDevice;
              }
            } catch { /* ignore */ }
          }
          const [status, ans] = lockPartRoute(station.cloud, "person", req.method, buf, viewer);
          return sendJson(status, ans);
        }
        if (p === "/lock") return sendJson(200, { entries: [], head: null, serves: ["person", "devices", "device-keys", "told", "forks", "bodies", "logs", "builds", "carried", "bind", "rootout", "heads", "person-retire", "moved-return", "vault-reset"] });
        if (p.startsWith("/vault/")) {
          const matched = station.routes.find((r) => r.method === req.method && r.pattern.test(p));
          if (!matched) return sendJson(404, { error: "not_found" });
          const reqObj = {
            method: req.method,
            path: p,
            query: [...url.searchParams.entries()],
            headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")])),
            body: buf,
            viewer,
            lang: "en",
          };
          const ans = await matched.handle(reqObj);
          rec.status = ans.status;
          rec.body = Buffer.isBuffer(ans.body) ? ans.body.toString("utf8") : String(ans.body);
          if (process.env.FB241_TRACE) {
            console.error(`http ${req.method} ${p}${url.search} -> ${ans.status} req=${raw.slice(0, 260)} res=${rec.body.slice(0, 260)}`);
          }
          res.writeHead(ans.status, { "content-type": "application/json", "stillfail-build": BUILD, ...(ans.headers ?? {}) });
          return res.end(ans.body);
        }
        return sendJson(404, { error: "not_found" });
      } catch (e) {
        return sendJson(500, { error: String(e?.stack || e) });
      }
    });
  });
  server.on("upgrade", (req, socket) => {
    const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
    const protocol = offered.find((s) => s === "stillfail-events") || "stillfail-events";
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`);
    socket.on("error", () => {});
  });
  const sockets = new Set();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      listeningPort = server.address().port;
      const origin = `http://127.0.0.1:${listeningPort}`;
      resolve({
        origin,
        seen,
        getDevice: () => boundDevice,
        setDevice: (d) => { boundDevice = d; },
        close: () => new Promise((r) => {
          for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
          sockets.clear();
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

async function primeCoreWorkspaces(dataDir, wsList, stationListForWs) {
  const dbPath = path.join(dataDir, "databases", `account-${SUB}.db`);
  if (!fs.existsSync(dbPath)) {
    const tmp = new Core(dataDir, "");
    await tmp.waitFor((m) => m.id === 0 && m.auth, "prime core startup");
    tmp.proc.stdin.end();
    await tmp.exited;
  }
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    const stmt = db.prepare("INSERT OR REPLACE INTO workspace(id, json) VALUES (?, ?)");
    for (const w of wsList) {
      stmt.run(w, JSON.stringify({ id: w, name: `WS ${w}`, role: "owner", stations: stationListForWs(w) }));
    }
  } finally {
    db.close();
  }
}

async function bootCore(dataDir, origin, stationId, ws = WS, prime = null, proxy = null, expectRoot = "") {
  if (prime) await primeCoreWorkspaces(dataDir, prime.workspaces, prime.stationListForWs);
  const seenBefore = proxy ? proxy.seen.length : 0;
  const core = new Core(dataDir, origin);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth, "core startup");
    const devRes = await core.call(1, "client.device", { app: "desktop", build: BUILD });
    assert.ok(!devRes.error, JSON.stringify(devRes));
    const conn = await core.call(2, "station.connect", { station: stationId, workspace: ws });
    assert.ok(!conn.error, JSON.stringify(conn));
    let probeId = 500;
    if (proxy) {
      await waitUntil(() => {
        const fresh = proxy.seen.slice(seenBefore);
        const sawMe = fresh.some((e) => e.method === "GET" && e.path === "/v1/me" && e.status === 200);
        const sawWs = fresh.some((e) => e.method === "GET" && e.path === `/v1/workspaces/${ws}` && e.status === 200);
        const sawPerson = fresh.some((e) => e.method === "GET" && e.path === "/lock/person" && e.status === 200);
        const sawBoxes = fresh.some((e) => e.method === "GET" && e.path === "/vault/boxes" && e.status === 200);
        if ((prime && (!sawMe || !sawWs)) || !sawPerson || !sawBoxes) return false;
        if (expectRoot) {
          const boxesHit = fresh.some((e) => e.method === "GET" && e.path === "/vault/boxes" && e.status === 200 && e.body.includes(expectRoot));
          const personHit = fresh.some((e) => e.method === "GET" && e.path === "/lock/person" && e.status === 200 && e.body.includes(expectRoot));
          const lockHit = fresh.some((e) => e.method === "GET" && e.path === "/v1/me/personal-lock" && e.status === 200 && e.body.includes(expectRoot));
          return boxesHit || personHit || lockHit;
        }
        return true;
      }, `core startup HTTP sync (${stationId}${expectRoot ? `:${expectRoot.slice(0, 8)}` : ""})`, 15_000, 50);
    }
    // Subscribing to lockLive triggers read_personal_shown(ws) so own.checking actually settles (lock.state alone never triggers it).
    core.send({ id: 499, subscribe: { topic: "lockLive", workspace: ws } });
    try {
      await waitUntil(async () => {
        const ls = await core.call(probeId++, "lock.state", { workspace: ws });
        if (ls.error || !ls.ok) return false;
        return !ls.ok.own?.checking;
      }, `core startup sync (${stationId}${expectRoot ? `:${expectRoot.slice(0, 8)}` : ""})`, 15_000, 200);
    } finally {
      if (core.proc.exitCode === null) {
        try { core.send({ id: 499, unsubscribe: true }); } catch { /* ignore */ }
      }
    }
    return core;
  } catch (e) {
    await core.stop();
    throw e;
  }
}

function readHeld(dataDir, ws = WS) {
  const dbPath = path.join(dataDir, "databases", `account-${SUB}.db`);
  if (!fs.existsSync(dbPath)) return null;
  for (let attempt = 0; attempt < 20; attempt++) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
      const row = db.prepare("SELECT json FROM workspace_pref WHERE workspace = ? AND key = 'vault'").get(ws);
      return row ? JSON.parse(row.json) : null;
    } catch (e) {
      if (e?.code === "ERR_SQLITE_ERROR" && String(e.message).includes("locked") && attempt < 4) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      throw e;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  return null;
}

function ensurePionReader() {
  if (process.env.STILLFAIL_PION_READER && fs.existsSync(process.env.STILLFAIL_PION_READER)) return;
  const base = path.join(os.homedir(), ".cache", "stillfail-native", "pion-reader");
  if (fs.existsSync(base)) {
    const cands = fs.readdirSync(base)
      .map((d) => path.join(base, d, process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion"))
      .filter((p) => fs.existsSync(p))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (cands.length > 0) process.env.STILLFAIL_PION_READER = cands[0];
  }
}

before(async () => {
  ensurePionReader();
  await buildDriver();
});

after(() => {
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

test("FB-241 R5 Core<->Node E2E (1)+(2): real competing ClientCore 409, interrupted publish_cert -> revert -> resume 409 clears WAL, idempotent 200", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn-c-"));
  let holdBReset = false;
  let bResetHeld = false;
  const bResetWaiters = [];
  const releaseBReset = () => {
    holdBReset = false;
    for (const r of bResetWaiters.splice(0)) r();
  };
  let failNextBoxPut = false;
  let proxyA;
  let proxyB;
  let proxyC;
  let coreA;
  let coreB;
  let coreC;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList, {
      intercept: async ({ method, path: p, sendJson }) => {
        if (holdBReset && method === "PUT" && p === "/vault/reset") {
          bResetHeld = true;
          await new Promise((r) => { bResetWaiters.push(r); });
          return false;
        }
        if (failNextBoxPut && method === "PUT" && p === "/vault/boxes") {
          failNextBoxPut = false;
          sendJson(400, { error: "injected publish_cert refusal", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS]);
    seedCoreAccount(dirC, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA failed: ${JSON.stringify(setupA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);
    const devA = proxyA.getDevice();
    assert.ok(devA, "device A id captured from real lock/person POST");

    // Scenario (1): Two fresh devices B and C both observe `rootA` and race at gen=1.
    // Hold B's real PUT /vault/reset in flight until C commits gen=1, then release B -> real HTTP 409!
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, rootA);
    await waitUntil(async () => {
      const sB = await coreB.call(801, "lock.state", { workspace: WS });
      const sC = await coreC.call(802, "lock.state", { workspace: WS });
      return !sB.error && !sC.error;
    }, "coreB/coreC lock.state ready");

    holdBReset = true;
    const bRaceP = coreB.call(11, "vault.reset", { workspace: WS });
    bRaceP.catch(() => {});
    await waitUntil(() => bResetHeld, "coreB PUT /vault/reset held in proxy");
    const cReset = await coreC.call(11, "vault.reset", { workspace: WS });
    assert.ok(cReset.ok?.state === "unlocked" && cReset.ok?.gen === 1 && cReset.ok?.from === rootA, `coreC gen=1 reset failed: ${JSON.stringify(cReset)}`);
    releaseBReset();
    const bRace = await bRaceP;
    assert.equal(bRace.error?.code, "vault_reset_conflict", `expected competing coreB vault_reset_conflict: ${JSON.stringify(bRace)}`);
    assert.ok(proxyB.seen.some((e) => e.method === "PUT" && e.path === "/vault/reset" && e.status === 409), "expected real HTTP 409 on competing coreB PUT /vault/reset");
    assert.ok(!proxyB.seen.some((e) => e.method === "PUT" && e.path === "/vault/reset" && e.raw && JSON.parse(e.raw).mode === "sync"), "unconfirmed interactive put_reset must never replay via mode:sync");
    await coreB.stop();
    const heldBAfterRace = readHeld(dirB);
    assert.ok(!heldBAfterRace?.resetWal, `losing coreB WAL must be cleared: ${JSON.stringify(heldBAfterRace?.resetWal)}`);
    const mergedB = heldBAfterRace?.vaultResets?.[SUB] ?? [];
    assert.ok(mergedB.some((r) => r.gen === 1 && r.to === cReset.ok.to && r.from === rootA), `losing coreB must merge C's winning gen=1 reset (${cReset.ok.to}): ${JSON.stringify(mergedB)}`);

    // Scenario (2): Interrupt B right before `publish_cert` (400 vault_invalid on PUT /vault/boxes) at gen=2.
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB, cReset.ok.to);
    let readyProbe = 700;
    await waitUntil(async () => {
      const vs = await coreB.call(readyProbe++, "vault.state", { workspace: WS });
      return Boolean(vs.ok && vs.ok.latestResetGen === 1 && !(vs.ok.legacyStations?.length));
    }, "restarted coreB vault.state reflects gen=1 and servesReset");
    failNextBoxPut = true;
    const resetB2 = await coreB.call(12, "vault.reset", { workspace: WS });
    assert.ok(resetB2.error, `expected B reset interrupted at publish_cert: ${JSON.stringify(resetB2)}`);
    assert.match(String(resetB2.error?.message ?? ""), /injected publish_cert refusal/, `expected injected publish_cert refusal: ${JSON.stringify(resetB2)}`);
    assert.equal(failNextBoxPut, false, "failNextBoxPut must have been consumed by PUT /vault/boxes");
    await coreB.stop();
    const heldB1 = readHeld(dirB);
    assert.equal(heldB1?.resetWal?.step, "publish_cert", `WAL must stop at publish_cert: ${JSON.stringify(heldB1?.resetWal)}`);
    assert.equal(heldB1?.resetWal?.gen, 2, "second reset must be gen=2");
    assert.equal(heldB1?.resetWal?.fromRoot, cReset.ok.to, "gen=2 reset must record C's root as fromRoot");
    const resetRows2 = st1.vaults.resets(WS, SUB);
    assert.equal(resetRows2.length, 2, "Node station persisted gen=1 and gen=2 resets");

    // Wait for C to observe the real SSE `vault-reset`, then revert back to C's root (gen=3).
    let stProbe = 850;
    await waitUntil(async () => {
      const st = await coreC.call(stProbe++, "vault.state", { workspace: WS });
      return st.ok?.canRevertReset === true;
    }, "coreC observes live SSE vault-reset and enables canRevertReset");
    const revC = await coreC.call(13, "vault.revertReset", { workspace: WS });
    assert.ok(revC.ok && revC.ok.gen === 3 && revC.ok.to === cReset.ok.to, `revertReset failed: ${JSON.stringify(revC)}`);

    // Reopen B on the exact same SQLite DB and resume `vault.reset` -> conflict clears WAL (no deadlock).
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    let resumeProbe = 760;
    await waitUntil(async () => {
      const vs = await coreB.call(resumeProbe++, "vault.state", { workspace: WS });
      return vs.ok?.state === "resetting";
    }, "restarted coreB vault.state ready in resetting state before resume");
    const resumeB = await coreB.call(14, "vault.reset", { workspace: WS });
    assert.equal(resumeB.error?.code, "vault_reset_conflict", `expected vault_reset_conflict on stale WAL resume: ${JSON.stringify(resumeB)}`);
    await coreB.stop();
    coreB = null;
    const heldB2 = readHeld(dirB);
    assert.ok(!heldB2?.resetWal, `WAL must be cleared after 409 conflict: ${JSON.stringify(heldB2?.resetWal)}`);

    // Replaying stale gen=2 returns real HTTP 409 with winner gen=3; replaying winning gen=3 returns 200 idempotent: true.
    const resetsAfter = st1.vaults.resets(WS, SUB);
    assert.equal(resetsAfter.length, 3, "real Node SQLite holds gen=1, gen=2, and gen=3 resets");
    const r409 = await fetch(`${proxyB.origin}/vault/reset?workspace=${WS}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: heldB1.resetWal.signedReset }),
    });
    const b409 = await r409.json();
    assert.equal(r409.status, 409, `expected real HTTP 409 for stale gen=2: ${r409.status} ${JSON.stringify(b409)}`);
    assert.equal(b409.code, "vault_reset_conflict");
    assert.equal(b409.winner?.gen, 3);
    const winGen3 = resetsAfter.find((r) => r.gen === 3);
    assert.ok(winGen3, "gen=3 reset exists in Node SQLite");
    const r200Idem = await fetch(`${proxyC.origin}/vault/reset?workspace=${WS}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: winGen3 }),
    });
    const b200Idem = await r200Idem.json();
    assert.equal(r200Idem.status, 200, `expected HTTP 200 idempotent replay: ${r200Idem.status} ${JSON.stringify(b200Idem)}`);
    assert.equal(b200Idem.idempotent, true);
    assert.equal(b200Idem.winnerHash, b409.winnerHash);
  } finally {
    releaseBReset?.();
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await st1.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test("FB-241 R4 Core<->Node E2E (3): A->B reset -> 24-word recovery B->B2 -> real Secrets.save (no 409) + unlocked", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn3-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn3-b-"));
  let proxyA;
  let proxyB;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);

    const rootA = cloudLock.getState().head?.genesis;
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    const resetB = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetB.ok?.words && resetB.ok?.state === "unlocked", `resetB: ${JSON.stringify(resetB)}`);
    const words = resetB.ok.words;
    await coreB.stop();

    // Fresh device C (dirC) recovers B -> B2 using the 24 recovery words!
    const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn3-c-"));
    let proxyC;
    let coreC;
    try {
      proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
      seedCoreAccount(dirC, jwtLike("access"), jwtLike("refresh"), [WS]);
      coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, resetB.ok.to);
      const recC = await coreC.call(12, "vault.recover", { workspace: WS, words });
      assert.ok(recC.ok && !recC.error, `recover B->B2 failed: ${JSON.stringify(recC)}`);
      const stC = await coreC.call(13, "vault.state", { workspace: WS });
      assert.equal(stC.ok?.state, "unlocked", `recovering device vault.state must be unlocked: ${JSON.stringify(stC)}`);

      // Real Node `Secrets.save` after A->B->B2 MUST succeed with no 409 and seal to B2!
      let savedReqId = "";
      await st1.secrets.save("s-1", {
        name: "API Token",
        kind: "token",
        reason: "FB-241 R4 E2E check",
        value: "tok-e2e-value-123",
        cwd: st1.dir,
        quiet: (id) => { savedReqId = id; },
      });
      assert.ok(savedReqId, "Secrets.save succeeded without 409 after A->B->B2");
      const row = st1.db.prepare("SELECT body FROM vault_requests WHERE ws=? AND id=?").get(WS, savedReqId);
      const body = JSON.parse(row.body);
      assert.ok(Array.isArray(body.sealed) && body.sealed.some((s) => s.device === proxyC.getDevice()), `expected sealed entry for B2 (${proxyC.getDevice()}): ${row.body}`);
    } finally {
      await coreC?.stop();
      await proxyC?.close();
      fs.rmSync(dirC, { recursive: true, force: true });
    }
  } finally {
    if (process.env.FB241_TRACE) console.error("finally: stopping coreA/coreB");
    await coreA?.stop();
    await coreB?.stop();
    if (process.env.FB241_TRACE) console.error("finally: closing proxyA/proxyB");
    await proxyA?.close();
    await proxyB?.close();
    if (process.env.FB241_TRACE) console.error("finally: closing st1");
    await st1.close();
    if (process.env.FB241_TRACE) console.error("finally: rm dirs");
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    if (process.env.FB241_TRACE) console.error("finally: done");
  }
});

test("FB-241 R4 Core<->Node E2E (4): Workspace A create_vault interrupted -> Workspace B setup -> reopen same SQLite & resume keeps unique plannedVaultId", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS, WS_B], cloudLock);
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn4-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn4-b-"));
  let failVaultPut = false;
  let proxyA;
  let proxyB;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList, {
      intercept: ({ method, path: p, sendJson }) => {
        if (failVaultPut && method === "PUT" && p === "/vault/vaults") {
          failVaultPut = false;
          sendJson(400, { error: "injected create_vault refusal", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made);

    const rootA = cloudLock.getState().head?.genesis;
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyB, rootA);
    failVaultPut = true;
    const rInt = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(rInt.error, `expected create_vault interrupt: ${JSON.stringify(rInt)}`);

    // Init Workspace B on the exact same ClientCore before resuming Workspace A!
    const connB = await coreB.call(21, "station.connect", { station: ST1, workspace: WS_B });
    assert.ok(!connB.error, JSON.stringify(connB));
    let wsBProbe = 880;
    await waitUntil(async () => {
      const ls = await coreB.call(wsBProbe++, "lock.state", { workspace: WS_B });
      return Boolean(ls.ok && !ls.ok.own?.checking);
    }, "WS_B lock.state ready", 15_000, 200);
    const sWsB = await coreB.call(12, "vault.setup", { workspace: WS_B });
    assert.ok(sWsB.ok?.made, `WS_B setup failed: ${JSON.stringify(sWsB)}`);

    // R5 Astra P1-3: Reveal and confirm recovery words while `resetWal` still holds the unique slot!
    await coreB.stop();
    const walMid = readHeld(dirB, WS)?.resetWal;
    assert.equal(walMid?.step, "create_vault", JSON.stringify(walMid));
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    const revealRes = await coreB.call(14, "vault.revealPendingRecovery", { workspace: WS });
    assert.ok(!revealRes.error, `revealPendingRecovery failed: ${JSON.stringify(revealRes)}`);
    const confirmRes = await coreB.call(15, "vault.confirmRecovery", { workspace: WS, recoveryId: walMid.recoveryPub });
    assert.ok(!confirmRes.error, `confirmRecovery failed: ${JSON.stringify(confirmRes)}`);

    // Stop and inspect WAL checkpoint persisted across Workspace B setup + confirmRecovery, then reopen exact same SQLite DB and resume Workspace A.
    await coreB.stop();
    const walBefore = readHeld(dirB, WS)?.resetWal;
    assert.equal(walBefore?.step, "create_vault", JSON.stringify(walBefore));
    const plannedId = walBefore?.plannedVaultId;
    const slotA = walBefore?.recoverySlot;
    assert.ok(plannedId && slotA, `missing plannedVaultId/recoverySlot: ${JSON.stringify(walBefore)}`);
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    let resumeProbe4 = 760;
    await waitUntil(async () => {
      const vs = await coreB.call(resumeProbe4++, "vault.state", { workspace: WS });
      return vs.ok?.state === "resetting";
    }, "restarted coreB vault.state ready in resetting state before resume");
    const rResumed = await coreB.call(13, "vault.reset", { workspace: WS });
    assert.ok(rResumed.ok?.state === "unlocked", `resume after confirmRecovery must succeed (no vault_recovery_lost): ${JSON.stringify(rResumed)}`);
    assert.equal(rResumed.ok.made, plannedId, "resumed vault must reuse exact plannedVaultId");
    const wsVaultRows = st1.db.prepare("SELECT id FROM vaults WHERE ws=?").all(WS);
    assert.ok(wsVaultRows.some((r) => r.id === plannedId), "plannedVaultId persisted on real Node station");
    assert.equal(wsVaultRows.filter((r) => r.id !== sA.ok.made).length, 1, "no duplicate vault created on resume");
    // R6 Astra P2-1: Recovery words were already confirmed before resume; `plannedVault` replay must NOT re-stage a pending keep,
    // and async cleanup must delete the unique reset slot file from disk.
    const slotHexA = Buffer.from(slotA, "utf8").toString("hex");
    const slotFileA = path.join(dirB, "secure", slotHexA);
    const slotUserFileA = path.join(dirB, "secure", `${slotHexA}.user`);
    const keepFileB = path.join(dirB, `personal-tofu-rec-keep-${Buffer.from(SUB, "utf8").toString("hex")}`);
    await waitUntil(() => !fs.existsSync(slotFileA) && !fs.existsSync(slotUserFileA), `reset slot file ${slotA} removed after resume`, 15_000, 50);
    if (fs.existsSync(keepFileB)) {
      const keepRaw = fs.readFileSync(keepFileB, "utf8");
      assert.ok(!keepRaw.includes(walMid.recoveryPub), `keeps must not re-contain confirmed recoveryPub ${walMid.recoveryPub}: ${keepRaw}`);
    }
    const revAfter = await coreB.call(16, "vault.revealPendingRecovery", { workspace: WS });
    assert.ok(revAfter.error || !revAfter.ok?.recoveryId || revAfter.ok.recoveryId !== walMid.recoveryPub, `confirmed recovery words must not reappear as pending: ${JSON.stringify(revAfter)}`);
  } finally {
    if (process.env.FB241_TRACE) console.error("finally: stopping coreA/coreB");
    await coreA?.stop();
    await coreB?.stop();
    if (process.env.FB241_TRACE) console.error("finally: closing proxyA/proxyB");
    await proxyA?.close();
    await proxyB?.close();
    if (process.env.FB241_TRACE) console.error("finally: closing st1");
    await st1.close();
    if (process.env.FB241_TRACE) console.error("finally: rm dirs");
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    if (process.env.FB241_TRACE) console.error("finally: done");
  }
});

test("FB-241 R4 Core<->Node E2E (5): 2-station offline replay clears resetPending to 0", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const st2 = createRealNodeStation(ST2, [WS], cloudLock);
  const stList1First = () => [{ id: ST1, name: "Station One", online: true }, { id: ST2, name: "Station Two", online: false }];
  const stList2First = () => [{ id: ST2, name: "Station Two", online: true }, { id: ST1, name: "Station One", online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn5-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn5-b-"));
  let proxyA;
  let proxyB1;
  let proxyB2;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList1First);
    proxyB1 = await startProxyForDevice(st1, cloudLock, [WS], stList1First);
    proxyB2 = await startProxyForDevice(st2, cloudLock, [WS], stList2First);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1First }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made);

    const rootA = cloudLock.getState().head?.genesis;
    coreB = await bootCore(dirB, proxyB1.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1First }, proxyB1, rootA);
    const rPartial = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.equal(rPartial.ok?.state, "partial", `expected partial with st-2 offline: ${JSON.stringify(rPartial)}`);
    await coreB.stop();
    const held5 = readHeld(dirB);
    assert.ok(held5?.resetPending?.[SUB], `resetPending recorded while st-2 offline; held=${JSON.stringify(held5)}`);

    // Point B at Station 2 (independent SQLite DB2) with st-2 listed first so Core replays `mode: "sync"`.
    proxyB2.setDevice(proxyB1.getDevice());
    const accDbPath = path.join(dirB, "databases", `account-${SUB}.db`);
    const accDb = new DatabaseSync(accDbPath, { timeout: 5000 });
    try {
      accDb.prepare("UPDATE workspace SET json = ? WHERE id = ?").run(JSON.stringify({ id: WS, name: `WS ${WS}`, role: "owner", stations: stList2First() }), WS);
    } finally {
      accDb.close();
    }
    coreB = await bootCore(dirB, proxyB2.origin, ST2, WS, null, proxyB2);
    await waitUntil(() => st2.vaults.resets(WS, SUB).length === 1, "Station 2 persisted replayed gen=1 reset in db2");
    const syncPut = proxyB2.seen.find((e) => e.method === "PUT" && e.path === "/vault/reset");
    assert.ok(syncPut && JSON.parse(syncPut.raw).mode === "sync", `expected mode:"sync" replay to Station 2: ${JSON.stringify(syncPut)}`);
    await waitUntil(() => proxyB2.seen.some((e) => e.method === "PUT" && e.path === "/vault/reset" && e.status === 200), "Station 2 replay HTTP 200");
    let stProbe = 900;
    await waitUntil(async () => {
      const vs = await coreB.call(stProbe++, "vault.state", { workspace: WS });
      return Boolean(vs.ok && !(vs.ok.blockedStations?.length) && !(vs.ok.legacyStations?.length));
    }, "vault.state reflects cleared resetPending after Station 2 replay", 15_000, 100);
    await coreB.stop();
    coreB = null;
    assert.ok(!readHeld(dirB)?.resetPending?.[SUB], `resetPending must clear to 0 after Station 2 replay: ${JSON.stringify(readHeld(dirB)?.resetPending)}`);
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await proxyA?.close();
    await proxyB1?.close();
    await proxyB2?.close();
    await st1.close();
    await st2.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("FB-241 R5 Core<->Node E2E (6): safe-mode-off first reset (gen=1, from=X -> Y) completes publish_cert + create_vault -> unlocked", { timeout: 90_000 }, async () => {
  const gO = makePersonGenesis(SUB, 41, 141, 1000);
  const gX = makePersonGenesis(SUB, 42, 142, 1050);
  const admK = ed(seed32(149));
  const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
    owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
    members: [{ sub: SUB, email: EMAIL, role: "owner" }],
    devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
    passkeys: [], stations: [], gateways: [],
  }, admK);
  const gWsH = entryHash(gWs);
  const bindX = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: gX.root }, admK);

  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const dirY = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn6-y-"));
  let proxyY;
  let coreY;
  try {
    fs.writeFileSync(path.join(st1.dir, "mesh", "person-chains.json"), JSON.stringify({
      chains: { [gO.root]: gO.chain, [gX.root]: gX.chain },
    }));
    fs.writeFileSync(path.join(st1.dir, "mesh", "lock.json.off"), JSON.stringify({
      genesis: [gWsH],
      logs: { [gWsH]: { entries: [gWs, bindX], aside: [] } },
    }));
    // Seed an old personal vault signed by O's sign_key.
    const oldVBase = {
      v: 1, ws: WS, id: "v_01J0000000000000000000OLD1", seq: 0, owner: SUB, name: "Old O",
      members: [SUB], epoch: 0, keys: [], at: 1000,
    };
    const oldV = { ...oldVBase, sig: { key: gO.signK.id, alg: "Ed25519", sig: gO.signK.sign(signedBytes(oldVBase, TAG.vault)) } };
    st1.db.prepare("INSERT INTO vaults (ws, id, seq, body) VALUES (?, ?, 0, ?)").run(WS, oldV.id, JSON.stringify(oldV));

    const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
    proxyY = await startProxyForDevice(st1, cloudLock, [WS], stList);
    seedCoreAccount(dirY, jwtLike("access"), jwtLike("refresh"), [WS]);
    coreY = await bootCore(dirY, proxyY.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyY, gX.root);
    await waitForBoxesSafeRoot(proxyY, (b) => b.includes(gX.root), 0, "coreY processed GET /vault/boxes safeRoots=X");

    const resetY = await coreY.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetY.ok?.state === "unlocked", `safe-mode-off gen=1 reset failed: ${JSON.stringify(resetY)}`);
    assert.equal(resetY.ok.gen, 1, "must be first reset gen=1");
    assert.equal(resetY.ok.from, gX.root, "must record safe_root X as from");
    assert.notEqual(resetY.ok.to, gX.root, "new root Y must differ from X");
    assert.notEqual(resetY.ok.to, gO.root, "new root Y must differ from O");
    const rows = st1.vaults.resets(WS, SUB);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].from, gX.root);
    assert.equal(rows[0].to, resetY.ok.to);
    const stY = await coreY.call(12, "vault.state", { workspace: WS });
    assert.equal(stY.ok?.state, "unlocked", `vault.state after safe-mode-off gen=1 reset must be unlocked: ${JSON.stringify(stY)}`);
  } finally {
    await coreY?.stop();
    await proxyY?.close();
    await st1.close();
    fs.rmSync(dirY, { recursive: true, force: true });
  }
});

test("FB-241 R6 Core<->Node E2E (7): concurrent stalled boxes PUT on WS_A + WS_B vault.setup keeps independent recovery slots", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS, WS_B], cloudLock);
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn7-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn7-b-"));
  let holdBoxPut = false;
  let boxPutHeld = false;
  let failVaultPutA = false;
  const boxWaiters = [];
  const releaseBoxPut = () => {
    holdBoxPut = false;
    for (const r of boxWaiters.splice(0)) r();
  };
  let proxyA;
  let proxyB;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList, {
      intercept: async ({ method, path: p, ws, sendJson }) => {
        if (holdBoxPut && method === "PUT" && p === "/vault/boxes" && ws === WS) {
          boxPutHeld = true;
          await new Promise((r) => { boxWaiters.push(r); });
          return false;
        }
        if (failVaultPutA && method === "PUT" && p === "/vault/vaults" && ws === WS) {
          failVaultPutA = false;
          sendJson(400, { error: "injected create_vault refusal", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made, `setupA failed: ${JSON.stringify(sA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyB, rootA);
    const connB = await coreB.call(21, "station.connect", { station: ST1, workspace: WS_B });
    assert.ok(!connB.error, JSON.stringify(connB));
    let wsBProbe = 880;
    await waitUntil(async () => {
      const ls = await coreB.call(wsBProbe++, "lock.state", { workspace: WS_B });
      return Boolean(ls.ok && !ls.ok.own?.checking);
    }, "WS_B lock.state ready before concurrent boxes PUT", 15_000, 200);

    // Pause WS_A's PUT /vault/boxes (before WAL records recoverySlot), then run WS_B vault.setup to completion.
    holdBoxPut = true;
    failVaultPutA = true;
    const rResetAP = coreB.call(11, "vault.reset", { workspace: WS });
    rResetAP.catch(() => {});
    await waitUntil(() => boxPutHeld, "WS_A PUT /vault/boxes held in flight", 15_000, 25);
    const secureDir = path.join(dirB, "secure");
    const slotBaseNames = () => fs.existsSync(secureDir)
      ? [...new Set(fs.readdirSync(secureDir).filter((f) => !f.endsWith(".new")).map((f) => f.replace(/\.user$/, "")))]
      : [];
    const slotExists = (slotHex) => fs.existsSync(path.join(secureDir, slotHex)) || fs.existsSync(path.join(secureDir, `${slotHex}.user`));
    const slotsBeforeB = slotBaseNames();
    const sWsB = await coreB.call(12, "vault.setup", { workspace: WS_B });
    assert.ok(sWsB.ok?.made, `WS_B setup while WS_A boxes PUT stalled failed: ${JSON.stringify(sWsB)}`);
    const slotsAfterB = slotBaseNames();
    const slotHexesAddedByB = slotsAfterB.filter((f) => !slotsBeforeB.includes(f));

    // Verify WS_A's slot (if already written before boxes PUT) was not overwritten, then release boxes PUT and interrupt create_vault.
    releaseBoxPut();
    const rInt = await rResetAP;
    assert.ok(rInt.error, `expected WS_A create_vault interruption after releasing boxes PUT: ${JSON.stringify(rInt)}`);
    await coreB.stop();

    const walA = readHeld(dirB, WS)?.resetWal;
    assert.equal(walA?.step, "create_vault", JSON.stringify(walA));
    const slotA = walA?.recoverySlot;
    const plannedId = walA?.plannedVaultId;
    assert.ok(slotA && plannedId, `missing WS_A recoverySlot/plannedVaultId: ${JSON.stringify(walA)}`);
    const keepFile = path.join(dirB, `personal-tofu-rec-keep-${Buffer.from(SUB, "utf8").toString("hex")}`);
    assert.ok(fs.existsSync(keepFile), "recovery keeps file must exist");
    const keeps = JSON.parse(fs.readFileSync(keepFile, "utf8"));
    const keepA = keeps.find((k) => k.ws === WS);
    const keepB = keeps.find((k) => k.ws === WS_B);
    assert.ok(keepA && keepB, `expected independent keeps for WS_A and WS_B: ${JSON.stringify(keeps)}`);
    assert.notEqual(keepA.recoverySlot, keepB.recoverySlot, `WS_A and WS_B must use distinct recovery slots: ${JSON.stringify(keeps)}`);
    assert.equal(keepA.recoverySlot, slotA, "WS_A keep recoverySlot must match WAL recoverySlot");
    const slotHexA = Buffer.from(keepA.recoverySlot, "utf8").toString("hex");
    const slotHexB = Buffer.from(keepB.recoverySlot, "utf8").toString("hex");
    assert.ok(slotExists(slotHexA), `WS_A slot file missing: ${keepA.recoverySlot}`);
    assert.ok(slotExists(slotHexB), `WS_B slot file missing: ${keepB.recoverySlot}`);
    assert.ok(slotHexesAddedByB.includes(slotHexB) && !slotHexesAddedByB.includes(slotHexA), `unexpected slot overlap: before=${slotsBeforeB} added=${slotHexesAddedByB} A=${slotHexA} B=${slotHexB}`);

    // Reopen same SQLite DB and resume WS_A reset; both WS_A and WS_B remain unlocked and independent.
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    let resumeProbe7 = 760;
    await waitUntil(async () => {
      const vs = await coreB.call(resumeProbe7++, "vault.state", { workspace: WS });
      return vs.ok?.state === "resetting";
    }, "restarted coreB WS_A vault.state ready in resetting state before resume");
    const rResumed = await coreB.call(13, "vault.reset", { workspace: WS });
    assert.ok(rResumed.ok?.state === "unlocked", `WS_A resume failed: ${JSON.stringify(rResumed)}`);
    assert.equal(rResumed.ok.made, plannedId, "WS_A resume must reuse plannedVaultId");
    const stA = await coreB.call(14, "vault.state", { workspace: WS });
    const stB = await coreB.call(15, "vault.state", { workspace: WS_B });
    assert.equal(stA.ok?.state, "unlocked", `WS_A vault.state must be unlocked: ${JSON.stringify(stA)}`);
    assert.equal(stB.ok?.state, "unlocked", `WS_B vault.state must be unlocked: ${JSON.stringify(stB)}`);
    assert.ok(slotExists(slotHexB), "WS_B slot must remain intact after WS_A resume");
    const revB = await coreB.call(16, "vault.revealPendingRecovery", { workspace: WS_B });
    assert.ok(!revB.error && revB.ok?.words, `WS_B pending recovery words must remain readable: ${JSON.stringify(revB)}`);
  } finally {
    releaseBoxPut();
    await coreA?.stop();
    await coreB?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await st1.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("FB-241 R7 Core<->Node E2E (8a): A->B(gen1)->recover B2->safe ON(B2)->OFF->D reset(gen2 from=B2)->B2 revert(gen3 to=B2)", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8a-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8a-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8a-c-"));
  const dirD = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8a-d-"));
  let proxyA;
  let proxyB;
  let proxyC;
  let proxyD;
  let coreA;
  let coreB;
  let coreC;
  let coreD;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyD = await startProxyForDevice(st1, cloudLock, [WS], stList);
    for (const d of [dirA, dirB, dirC, dirD]) seedCoreAccount(d, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);
    await coreA.stop();
    coreA = null;

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    const resetB = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetB.ok?.words && resetB.ok?.state === "unlocked" && resetB.ok?.gen === 1, `resetB: ${JSON.stringify(resetB)}`);
    const rootB = resetB.ok.to;
    const words = resetB.ok.words;
    await coreB.stop();
    coreB = null;

    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, rootB);
    const recC = await coreC.call(12, "vault.recover", { workspace: WS, words });
    assert.ok(recC.ok && !recC.error, `recover B->B2 failed: ${JSON.stringify(recC)}`);
    const rootB2 = cloudLock.getState().head?.genesis;
    assert.ok(rootB2 && rootB2 !== rootA && rootB2 !== rootB, `expected distinct B2 root, got ${rootB2}`);

    // Safe mode ON (binding B2) -> verify PUT /vault/reset returns 403 vault_safe_mode -> turn OFF.
    const admK = ed(seed32(181));
    const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
      owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
      members: [{ sub: SUB, email: EMAIL, role: "owner" }],
      devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
      passkeys: [], stations: [], gateways: [],
    }, admK);
    const gWsH = entryHash(gWs);
    const bindB2 = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: rootB2 }, admK);
    const lockPath = path.join(st1.dir, "mesh", "lock.json");
    const offPath = path.join(st1.dir, "mesh", "lock.json.off");
    fs.writeFileSync(lockPath, JSON.stringify({ entries: [gWs, bindB2], aside: [] }));
    st1.cloud.reloadLock();
    const gDummy = makePersonGenesis(SUB, 182, 183, 1200);
    const rSafeBlocked = signReset(WS, SUB, 2, resetB.ok.hash, rootB2, gDummy.root, gDummy.dev, 2500, gDummy.signK);
    const blockedRes = handlePutVaultReset(
      { db: st1.db, vaults: st1.vaults, cloud: st1.cloud, now: () => 2_500_000 },
      { sub: SUB, email: EMAIL, name: "Alice", workspace: WS, role: "owner", device: gDummy.dev },
      { reset: rSafeBlocked.rec, toChain: gDummy.chain },
      st1.held,
    );
    assert.equal(blockedRes.status, 403, `safe mode ON must block reset: ${JSON.stringify(blockedRes)}`);
    assert.equal(blockedRes.body.code, "vault_safe_mode");

    fs.unlinkSync(lockPath);
    fs.writeFileSync(offPath, JSON.stringify({ genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindB2], aside: [] } } }));
    st1.cloud.reloadLock();
    st1.cloud.offLogs?.clear();

    // New device D resets -> gen=2, from=B2, D unlocked.
    coreD = await bootCore(dirD, proxyD.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyD, rootB2);
    await waitForBoxesSafeRoot(proxyD, (b) => {
      try { return JSON.parse(b).safeRoots?.[SUB] === rootB2; } catch { return false; }
    }, 0, "coreD processed GET /vault/boxes safeRoots[SUB]=B2");
    const resetD = await coreD.call(13, "vault.reset", { workspace: WS });
    assert.ok(resetD.ok?.state === "unlocked", `resetD failed: ${JSON.stringify(resetD)}`);
    assert.equal(resetD.ok.gen, 2, `resetD must be gen=2: ${JSON.stringify(resetD.ok)}`);
    assert.equal(resetD.ok.from, rootB2, `resetD must sign from=B2: ${JSON.stringify(resetD.ok)}`);
    const rootD = resetD.ok.to;
    assert.notEqual(rootD, rootB2);
    const stD = await coreD.call(14, "vault.state", { workspace: WS });
    assert.equal(stD.ok?.state, "unlocked", `coreD must be unlocked: ${JSON.stringify(stD)}`);

    // B2 device C reverts to B2 -> gen=3, station 200, station selects B2.
    let probe = 900;
    await waitUntil(async () => {
      const s = await coreC.call(probe++, "vault.state", { workspace: WS });
      return Boolean(s.ok?.canRevertReset);
    }, "coreC (B2) sees canRevertReset after gen=2", 15_000, 150);
    const revC = await coreC.call(15, "vault.revertReset", { workspace: WS });
    assert.ok(revC.ok?.gen === 3 && revC.ok?.to === rootB2, `revC must revert to B2 at gen=3: ${JSON.stringify(revC)}`);
    const rows = st1.vaults.resets(WS, SUB);
    assert.equal(rows.length, 3, `expected 3 reset rows, got ${rows.length}`);
    assert.equal(rows.find((r) => r.gen === 3)?.to, rootB2);
    const boxesAfter = await (await fetch(`${proxyC.origin}/vault/boxes?workspace=${WS}`)).json();
    assert.equal(entryHash(boxesAfter.chains[SUB][0]), rootB2, `station must select B2 after gen=3 revert: ${JSON.stringify(boxesAfter.chains[SUB]?.[0])}`);
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await coreD?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await proxyD?.close();
    await st1.close();
    for (const d of [dirA, dirB, dirC, dirD]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("FB-241 R7 Core<->Node E2E (8b, Opus P1-1): A->B(gen1)->recover B2->safe ON(B2)->OFF->old device A reverts (from=B2, to=A, 200)", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8b-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8b-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn8b-c-"));
  let proxyA;
  let proxyB;
  let proxyC;
  let coreA;
  let coreB;
  let coreC;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    for (const d of [dirA, dirB, dirC]) seedCoreAccount(d, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    const resetB = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetB.ok?.words && resetB.ok?.state === "unlocked", `resetB: ${JSON.stringify(resetB)}`);
    const rootB = resetB.ok.to;
    const words = resetB.ok.words;
    await coreB.stop();
    coreB = null;

    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, rootB);
    const recC = await coreC.call(12, "vault.recover", { workspace: WS, words });
    assert.ok(recC.ok && !recC.error, `recover B->B2 failed: ${JSON.stringify(recC)}`);
    const rootB2 = cloudLock.getState().head?.genesis;
    assert.ok(rootB2 && rootB2 !== rootA && rootB2 !== rootB, `expected distinct B2 root, got ${rootB2}`);
    await coreC.stop();
    coreC = null;

    // Safe mode ON (binding B2) -> verify 403 -> OFF.
    const admK = ed(seed32(185));
    const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
      owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
      members: [{ sub: SUB, email: EMAIL, role: "owner" }],
      devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
      passkeys: [], stations: [], gateways: [],
    }, admK);
    const gWsH = entryHash(gWs);
    const bindB2 = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: rootB2 }, admK);
    const lockPath = path.join(st1.dir, "mesh", "lock.json");
    const offPath = path.join(st1.dir, "mesh", "lock.json.off");
    fs.writeFileSync(lockPath, JSON.stringify({ entries: [gWs, bindB2], aside: [] }));
    st1.cloud.reloadLock();
    const blockedA = handlePutVaultReset(
      { db: st1.db, vaults: st1.vaults, cloud: st1.cloud, now: () => 2_500_000 },
      { sub: SUB, email: EMAIL, name: "Alice", workspace: WS, role: "owner", device: proxyA.getDevice() },
      { reset: signReset(WS, SUB, 2, resetB.ok.hash, rootB2, rootA, proxyA.getDevice(), 2500, ed(seed32(186))).rec, toChain: cloudLock.getState().head ? [] : [] },
      st1.held,
    );
    assert.equal(blockedA.status, 403);
    assert.equal(blockedA.body.code, "vault_safe_mode");

    fs.unlinkSync(lockPath);
    fs.writeFileSync(offPath, JSON.stringify({ genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindB2], aside: [] } } }));
    st1.cloud.reloadLock();
    st1.cloud.offLogs?.clear();

    // Restart old device A so it performs a fresh GET /vault/boxes receiving safeRoots=[B2] and B2's chain.
    await coreA.stop();
    const seenBefore = proxyA.seen.length;
    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, null, proxyA);
    await waitForBoxesSafeRoot(proxyA, (b) => {
      try { return JSON.parse(b).safeRoots?.[SUB] === rootB2; } catch { return false; }
    }, seenBefore, "old device A processed GET /vault/boxes safeRoots[SUB]=B2");
    let probe = 920;
    await waitUntil(async () => {
      const s = await coreA.call(probe++, "vault.state", { workspace: WS });
      return Boolean(s.ok?.canRevertReset);
    }, "old device A sees canRevertReset after safe mode OFF", 15_000, 150);

    const revA = await coreA.call(16, "vault.revertReset", { workspace: WS });
    assert.ok(revA.ok && !revA.error, `old device A revert must succeed: ${JSON.stringify(revA)}`);
    assert.equal(revA.ok.gen, 2, `revert must be gen=2: ${JSON.stringify(revA.ok)}`);
    assert.equal(revA.ok.from, rootB2, `Opus P1-1: revert MUST sign from=B2 (safe_root), got ${revA.ok.from}`);
    assert.equal(revA.ok.to, rootA, `revert MUST target old root A, got ${revA.ok.to}`);
    const row2 = st1.vaults.resets(WS, SUB).find((r) => r.gen === 2);
    assert.ok(row2 && row2.from === rootB2 && row2.to === rootA, `DB row gen=2 mismatch: ${JSON.stringify(row2)}`);
    const boxesAfter = await (await fetch(`${proxyA.origin}/vault/boxes?workspace=${WS}`)).json();
    assert.equal(entryHash(boxesAfter.chains[SUB][0]), rootA, `station must select A after revert: ${JSON.stringify(boxesAfter.chains[SUB]?.[0])}`);
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await st1.close();
    for (const d of [dirA, dirB, dirC]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("FB-241 R10 Core<->Node E2E (9): dual-station safe mode pause -> full Core kill & reopen on same SQLite -> resume keeps resetHash & plannedVaultId", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = createRealNodeStation(ST1, [WS], cloudLock);
  const st2 = createRealNodeStation(ST2, [WS], cloudLock);
  const stList1Only = () => [{ id: ST1, name: "Station One", online: true }];
  const stList1First = () => [
    { id: ST1, name: "Station One", online: true },
    { id: ST2, name: "Station Two", online: false },
  ];
  const stList2First = () => [
    { id: ST2, name: "Station Two", online: true },
    { id: ST1, name: "Station One", online: true },
  ];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn9-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cn9-b-"));
  let failBoxesPutOnce = false;
  let failVaultPutOnce = false;
  let proxyA;
  let proxyB1;
  let proxyB2;
  let coreA;
  let core1;
  let core2;
  let core3;
  let core4;
  let core5;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList1Only);
    proxyB1 = await startProxyForDevice(st1, cloudLock, [WS], stList1First, {
      intercept: async ({ method, path: p, ws, sendJson }) => {
        if (failBoxesPutOnce && method === "PUT" && p === "/vault/boxes" && ws === WS) {
          failBoxesPutOnce = false;
          sendJson(400, { error: "injected publish_cert pause", code: "vault_invalid" });
          return true;
        }
        if (failVaultPutOnce && method === "PUT" && p === "/vault/vaults" && ws === WS) {
          failVaultPutOnce = false;
          sendJson(400, { error: "injected create_vault pause", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    proxyB2 = await startProxyForDevice(st2, cloudLock, [WS], stList2First);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1Only }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made, `setupA failed: ${JSON.stringify(sA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);
    await coreA.stop();
    coreA = null;

    // Core1: S1 accepts PUT /vault/reset (200), then pause before publish_cert so WAL records ackedStations=[ST1].
    core1 = await bootCore(dirB, proxyB1.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1First }, proxyB1, rootA);
    failBoxesPutOnce = true;
    const r1 = await core1.call(11, "vault.reset", { workspace: WS });
    assert.ok(r1.error, `expected publish_cert interruption: ${JSON.stringify(r1)}`);
    assert.equal(st1.vaults.resets(WS, SUB).length, 1, "S1 must persist reset row");
    assert.equal(st2.vaults.resets(WS, SUB).length, 0, "S2 must not yet have reset row");
    await core1.stop();
    core1 = null;

    const wal1 = readHeld(dirB, WS)?.resetWal;
    assert.equal(wal1?.step, "publish_cert", `expected WAL at publish_cert: ${JSON.stringify(wal1)}`);
    const resetHash = wal1?.resetHash;
    assert.match(resetHash, /^[0-9a-f]{64}$/);
    assert.ok(wal1?.ackedStations?.includes(ST1), `expected ST1 acked in WAL: ${JSON.stringify(wal1)}`);

    // Enable real safe mode on S1 (binding rootA); Core2 reopens same SQLite -> hits 403 vault_safe_mode -> keeps WAL intact.
    const admK = ed(seed32(191));
    const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
      owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
      members: [{ sub: SUB, email: EMAIL, role: "owner" }],
      devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
      passkeys: [], stations: [], gateways: [],
    }, admK);
    const gWsH = entryHash(gWs);
    const bindA = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: rootA }, admK);
    const lockPath1 = path.join(st1.dir, "mesh", "lock.json");
    const offPath1 = path.join(st1.dir, "mesh", "lock.json.off");
    fs.writeFileSync(lockPath1, JSON.stringify({ entries: [gWs, bindA], aside: [] }));
    st1.cloud.reloadLock();

    const core2SeenStart = proxyB1.seen.length;
    core2 = await bootCore(dirB, proxyB1.origin, ST1, WS, null, proxyB1);
    const stMid1 = await core2.call(12, "vault.state", { workspace: WS });
    assert.equal(stMid1.ok?.state, "resetting", `Core2 must reopen in resetting state: ${JSON.stringify(stMid1)}`);
    await waitUntil(() => proxyB1.seen.slice(core2SeenStart).some((e) => e.path === "/vault/boxes" && e.status === 200), "Core2 must read safe-mode GET /vault/boxes from S1", 10_000, 50);
    const r2 = await core2.call(13, "vault.reset", { workspace: WS });
    assert.equal(r2.error?.code, "vault_safe_mode", `expected real 403 vault_safe_mode from S1: ${JSON.stringify(r2)}`);
    await core2.stop();
    core2 = null;

    const held2 = readHeld(dirB, WS);
    assert.equal(held2?.servesReset?.[ST1], true, `safe-mode GET /vault/boxes must keep servesReset[ST1]=true: ${JSON.stringify(held2?.servesReset)}`);
    const wal2 = held2?.resetWal;
    assert.equal(wal2?.resetHash, resetHash, "vault_safe_mode with prior ack must keep WAL resetHash intact");
    assert.ok(wal2?.ackedStations?.includes(ST1), "vault_safe_mode must keep ST1 ack intact");

    // Disable S1 safe mode; Core3 reopens same SQLite, pauses at create_vault to persist plannedVaultId.
    fs.unlinkSync(lockPath1);
    fs.writeFileSync(offPath1, JSON.stringify({ genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindA], aside: [] } } }));
    st1.cloud.reloadLock();
    st1.cloud.offLogs?.clear();

    core3 = await bootCore(dirB, proxyB1.origin, ST1, WS, null, proxyB1);
    const stMid2 = await core3.call(14, "vault.state", { workspace: WS });
    assert.equal(stMid2.ok?.state, "resetting", `Core3 must reopen in resetting state: ${JSON.stringify(stMid2)}`);
    failVaultPutOnce = true;
    const r3 = await core3.call(15, "vault.reset", { workspace: WS });
    assert.equal(r3.error?.code, "vault_invalid", `expected injected create_vault pause: ${JSON.stringify(r3)}`);
    assert.match(String(r3.error?.message ?? ""), /injected create_vault pause/);
    await core3.stop();
    core3 = null;

    const wal3 = readHeld(dirB, WS)?.resetWal;
    assert.equal(wal3?.step, "create_vault", `expected WAL at create_vault: ${JSON.stringify(wal3)}`);
    assert.equal(wal3?.resetHash, resetHash, "Core3 must reuse exact resetHash");
    const plannedId = wal3?.plannedVaultId;
    assert.ok(plannedId, `expected plannedVaultId persisted in SQLite: ${JSON.stringify(wal3)}`);

    // Core4 reopens same SQLite and resumes -> same resetHash, same plannedVaultId, only 1 new vault on S1.
    core4 = await bootCore(dirB, proxyB1.origin, ST1, WS, null, proxyB1);
    const stMid3 = await core4.call(16, "vault.state", { workspace: WS });
    assert.equal(stMid3.ok?.state, "resetting", `Core4 must reopen in resetting state: ${JSON.stringify(stMid3)}`);
    const r4 = await core4.call(17, "vault.reset", { workspace: WS });
    assert.equal(r4.ok?.state, "partial", `expected partial before S2 replay: ${JSON.stringify(r4)}`);
    assert.equal(r4.ok.hash, resetHash, "Core4 resume must keep exact resetHash");
    assert.equal(r4.ok.made, plannedId, "Core4 resume must keep exact plannedVaultId");
    const newVaults = st1.vaults.vaults(WS).filter((v) => v.id !== sA.ok.made);
    assert.equal(newVaults.length, 1, `expected exactly 1 new vault, got ${JSON.stringify(newVaults)}`);
    assert.equal(newVaults[0].id, plannedId);
    await core4.stop();
    core4 = null;

    // Core5 reopens same SQLite pointed at real S2 -> mode:"sync" replay confirms S2 with same resetHash -> unlocked.
    proxyB2.setDevice(proxyB1.getDevice());
    const accDbPath = path.join(dirB, "databases", `account-${SUB}.db`);
    const accDb = new DatabaseSync(accDbPath, { timeout: 5000 });
    try {
      accDb.prepare("UPDATE workspace SET json = ? WHERE id = ?").run(JSON.stringify({ id: WS, name: `WS ${WS}`, role: "owner", stations: stList2First() }), WS);
    } finally {
      accDb.close();
    }
    core5 = await bootCore(dirB, proxyB2.origin, ST2, WS, null, proxyB2);
    await waitUntil(() => st2.vaults.resets(WS, SUB).length === 1, "S2 persisted replayed reset row");
    assert.equal(st1.vaults.resets(WS, SUB).length, 1);
    assert.equal(vaultResetHash(st1.vaults.resets(WS, SUB)[0]), resetHash);
    assert.equal(vaultResetHash(st2.vaults.resets(WS, SUB)[0]), resetHash);
    let probe = 940;
    await waitUntil(async () => {
      const vs = await core5.call(probe++, "vault.state", { workspace: WS });
      return vs.ok?.state === "unlocked" && !(vs.ok.blockedStations?.length) && !(vs.ok.legacyStations?.length);
    }, "Core5 vault.state reaches unlocked after S2 sync replay", 15_000, 100);
    await core5.stop();
    core5 = null;
    assert.ok(!readHeld(dirB, WS)?.resetPending?.[SUB], "resetPending must be cleared after both S1 and S2 confirm");
  } finally {
    await coreA?.stop();
    await core1?.stop();
    await core2?.stop();
    await core3?.stop();
    await core4?.stop();
    await core5?.stop();
    await proxyA?.close();
    await proxyB1?.close();
    await proxyB2?.close();
    await st1.close();
    await st2.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
