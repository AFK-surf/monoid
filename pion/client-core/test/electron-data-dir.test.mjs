// still.fail's desktop app's (Electron's) data directory taken whole by the Pion core, macOS alone: a userData made as
// that app and its TypeScript core leave it (`sealed/` with the lock's signing seed and the vault's box key sealed by
// Electron's safeStorage, `core/accounts`, `core/databases/account-<sub>.db` made as `client/core-ts`'s own
// `schema.ts` `migrate` makes it (`fixtures/ts-core-made.json` `migrated`) with a draft, a workspace's pref and the account's
// documents in it), opened by the native
// `core_runtime` (`packages/core_runtime/native/core_runtime_electron_e2e.m`: `core_secure_apple.m` as an app links it,
// the Keychain in memory, the Safe Storage password given) on the real Rust shell:
//   1. `core_secure_apple.m` opens `sealed/lock-signer` (`user: false`) as the core reads this device's keys at start
//      and keeps it in the Keychain again, the same seed; `sealed/vault-box` (`user: true`) opens to the same box key
//      as the person's (`kept_get`, nobody asked) and is kept there too; a key the desktop app never sealed is none;
//   2. the account is the one the file names, signed in; the draft, the pref and the documents the TypeScript core
//      wrote are read back as they were; a draft written by this core is there after it stops, and nothing the
//      TypeScript core wrote is gone or changed (every row of every table but the one written, compared);
//   3. opened a second time (the keys now in the Keychain, the sealed files gone as the desktop app is removed), the
//      same seed is read without them.
// Nothing here switches where an app built in the desktop app's place keeps its data (`stillfail_host_apple.m`):
// this is the evidence that switch waits for.
//
//   PIONC=<pionc> PION_RT_LIB=<libpionrt.a> node --test pion/client-core/test/electron-data-dir.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tsMade } from "./ts-core-made.mjs";


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const darwin = process.platform === "darwin";

const PASSWORD = "e2e Safe Storage password";
const SUB = "u-electron";
const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SEED = crypto.createHash("sha256").update("lock-signer seed of the desktop app").digest();
const BOX = crypto.createHash("sha256").update("vault box key of the desktop app").digest();

// Electron's safeStorage on macOS, as electron_sealed.h opens it: "v10", AES-128-CBC under PBKDF2-HMAC-SHA1 of the
// password ("saltysalt", 1003 rounds), an IV of 16 spaces; still.fail's file: "SFS1", the `user` byte, that sealing of
// "<user>:<base64url value>".
function sealed(value, user) {
  const key = crypto.pbkdf2Sync(PASSWORD, "saltysalt", 1003, 16, "sha1");
  const c = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  const plain = `${user ? 1 : 0}:${value.toString("base64url")}`;
  return Buffer.concat([Buffer.from("SFS1"), Buffer.from([user ? 1 : 0]), Buffer.from("v10"), c.update(plain, "utf8"), c.final()]);
}

// `client/core-ts/src/data.ts` `dbName` (that file needs the core's packages): its subject, what a file name cannot hold
// as `_xx`.
function dbName(sub) {
  return `account-${[...new TextEncoder().encode(sub)].map((b) => (/[A-Za-z0-9-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, "0")}`)).join("")}`;
}

function nodeSql(file) {
  const db = new DatabaseSync(file);
  return {
    raw: db,
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes ?? 0),
    all: (sql, params = []) => {
      const s = db.prepare(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close: () => db.close(),
  };
}

// Every row of every table (sorted), but `skip`'s.
function rowsOf(file, skip = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const out = {};
  for (const t of tables) {
    if (skip.includes(t)) continue;
    out[t] = db.prepare(`SELECT * FROM "${t}"`).all().map((r) => JSON.stringify(r)).sort();
  }
  db.close();
  return out;
}

function findShellLib() {
  const override = process.env.STILLFAIL_SHELL_LIB;
  if (override) return { lib: path.resolve(override), extra: [] };
  const kind = "shell-apple";
  const target = `darwin-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const dir = execFileSync(process.execPath, ["scripts/native.ts", "path", kind, target], { cwd: repoRoot, encoding: "utf8" }).trim();
  const lib = path.join(dir, "libstillfail_shell.a");
  const libs = path.join(dir, "libstillfail_shell.libs");
  return { lib, extra: fs.existsSync(libs) ? fs.readFileSync(libs, "utf8").trim().split(/\s+/).filter(Boolean) : [] };
}

let buildDir = null;
let driverBin = null;

before(() => {
  if (!darwin) return;
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-electron-e2e-"));
  const { lib: shellLib, extra } = findShellLib();
  const staticLib = path.join(buildDir, "libpion_core_runtime.a");
  execFileSync(pioncBin, ["build", "--no-main", "--emit-staticlib", staticLib, "pion/client-core/packages/core_runtime_direct"], { cwd: repoRoot, stdio: "pipe" });
  const inc = [`-I${path.join(repoRoot, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
  const cc = (src, out, flags = []) => execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", ...flags, ...inc, "-c", path.join(repoRoot, src), "-o", out], { cwd: repoRoot, stdio: "pipe" });
  const objs = [
    ["pion/base/packages/shell/native/shell_pion.c", []],
    ["pion/client-core/packages/core_abi/native/core_pion.c", []],
    ["pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", []],
    ["pion/client-core/packages/core_runtime/native/core_runtime_electron_e2e.m", ["-fobjc-arc"]],
  ].map(([src, flags], i) => {
    const out = path.join(buildDir, `o${i}.o`);
    cc(src, out, flags);
    return out;
  });
  const rt = process.env.PION_RT_LIB ? [process.env.PION_RT_LIB] : [];
  driverBin = path.join(buildDir, "core_runtime_electron_e2e");
  execFileSync(
    "cc",
    [...objs, staticLib, ...rt, shellLib, ...extra, "-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication", "-framework", "CoreFoundation", "-framework", "SystemConfiguration", "-liconv", "-lresolv", "-lpthread", "-lm", "-Wl,-U,_mb_perf_on", "-Wl,-U,_mb_perf_note", "-o", driverBin],
    { cwd: repoRoot, stdio: "pipe" },
  );
});

after(() => {
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

class Driver {
  constructor(dataDir, keychainOut, keychainIn = null) {
    this.proc = spawn(driverBin, [dataDir, "http://127.0.0.1:9"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CORE_E2E_SAFE_STORAGE: PASSWORD, CORE_E2E_APP: "still.fail", CORE_E2E_KEYCHAIN_OUT: keychainOut, CORE_E2E_USER_KEY: "vault-box", ...(keychainIn ? { CORE_E2E_KEYCHAIN_IN: keychainIn } : {}) },
    });
    this.buf = "";
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        this.messages.push(msg);
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          if (this.waiters[i].pred(msg)) this.waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
  }
  send(o) {
    this.proc.stdin.write(`${JSON.stringify(o)}\n`);
  }
  waitFor(pred, label, ms = 8000) {
    const had = this.messages.find(pred);
    if (had) return Promise.resolve(had);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${label}: stderr=${this.stderr.slice(-2000)} msgs=${JSON.stringify(this.messages.slice(-6))}`)), ms);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
  async call(id, call, params, label = call) {
    this.send({ id, call, params });
    return this.waitFor((m) => m.id === id && ("ok" in m || "error" in m), label);
  }
  /// Its input ended and its exit waited for, `ms` at most: one that has not exited by then is killed and the wait fails,
  /// so a driver stuck past EOF fails the test rather than holding it short of its `finally`.
  stop(ms = 5000) {
    this.proc.stdin.end();
    return new Promise((resolve, reject) => {
      const finish = (code, signal) => {
        if (code === 0 && signal === null) {
          resolve();
        } else {
          reject(new Error(`driver exited with code=${code} signal=${signal}: stderr=${this.stderr.slice(-2000)}`));
        }
      };
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        finish(this.proc.exitCode, this.proc.signalCode);
        return;
      }
      const timer = setTimeout(() => {
        this.proc.off("exit", exited);
        this.proc.kill("SIGKILL");
        reject(new Error(`driver did not exit ${ms} ms after its input ended: stderr=${this.stderr.slice(-2000)}`));
      }, ms);
      const exited = (code, signal) => {
        clearTimeout(timer);
        finish(code, signal);
      };
      this.proc.once("exit", exited);
    });
  }
  /// Gone whatever came before (a wait that timed out, a check that failed): its input ended, killed where it has not
  /// exited a few seconds after.
  async close() {
    const gone = () => this.proc.exitCode !== null || this.proc.signalCode !== null;
    if (gone()) return;
    const exited = new Promise((resolve) => this.proc.once("exit", resolve));
    this.proc.stdin.end();
    let timer;
    await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 3000)))]);
    clearTimeout(timer);
    if (!gone()) {
      this.proc.kill("SIGKILL");
      await exited;
    }
  }
}

test("driver stop rejects abnormal exits", async () => {
  for (const beforeStop of [true, false]) {
    for (const outcome of ["code=7", "signal=SIGTERM"]) {
      const driver = Object.create(Driver.prototype);
      const exit = outcome === "code=7" ? "process.exit(7)" : 'process.kill(process.pid, "SIGTERM")';
      const script = beforeStop ? exit : `process.stdin.on("end", () => ${exit}); process.stdin.resume();`;
      driver.proc = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "ignore", "ignore"] });
      driver.stderr = "test driver";
      if (beforeStop) await once(driver.proc, "exit");
      await assert.rejects(driver.stop(), { message: new RegExp(outcome) });
    }
  }
});

function openSfv2(raw, kek, installId, deviceId, key, user) {
  assert.equal(raw.subarray(0, 4).toString("ascii"), "SFV2", "SFV2 magic");
  assert.equal(raw[4], 2, "SFV2 version");
  const hlen = raw.readUInt32LE(5);
  const headerBytes = raw.subarray(9, 9 + hlen);
  const h = JSON.parse(headerBytes.toString("utf8"));
  assert.equal(h.v, 2);
  assert.equal(h.install_id, installId);
  assert.equal(h.device_id, deviceId);
  assert.equal(h.key, key);
  assert.equal(h.user, user);
  const slotKey = Buffer.from(
    crypto.hkdfSync("sha256", kek, Buffer.from(installId, "hex"), Buffer.from("stillfail-secure-v2-slot/1"), 32),
  );
  const nonce = raw.subarray(9 + hlen, 9 + hlen + 12);
  const ctAndTag = raw.subarray(9 + hlen + 12);
  const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
  const tag = ctAndTag.subarray(ctAndTag.length - 16);
  const aad = Buffer.concat([Buffer.from("stillfail-secure-v2\0"), headerBytes]);
  const d = crypto.createDecipheriv("chacha20-poly1305", slotKey, nonce, { authTagLength: 16 });
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function deviceIdOfSeed(seed) {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const priv = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const spki = crypto.createPublicKey(priv).export({ format: "der", type: "spki" });
  return spki.subarray(spki.length - 32).toString("hex");
}

async function waitForFile(p, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(p)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("electron data directory: sealed keys opened and kept, the TypeScript core's database read and written in place", { skip: !darwin && "macOS alone" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pion-electron-home-"));
  // (every driver and the directory let go of however the test ends)
  const drivers = [];
  const driver = (d) => (drivers.push(d), d);
  try {
    const userData = path.join(home, "still.fail");
    const dataDir = path.join(userData, "core");
    fs.mkdirSync(path.join(userData, "sealed"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "databases"), { recursive: true });
    fs.writeFileSync(path.join(userData, "sealed", "lock-signer"), sealed(SEED, false));
    fs.writeFileSync(path.join(userData, "sealed", "vault-box"), sealed(BOX, true));
    fs.writeFileSync(
      path.join(dataDir, "accounts"),
      JSON.stringify([{ sub: SUB, email: "lin@example.com", name: "Lin", picture: "", access: "tok-e", refresh: "ref-e", access_expires: 1900000000, session: "01ARZ3NDEKTSV4RRFFQ69G5FAW" }]),
    );
    const dbFile = path.join(dataDir, "databases", `${dbName(SUB)}.db`);
    const ts = nodeSql(dbFile);
    tsMade(ts, "migrated");
    ts.run("INSERT INTO draft (station, chat, json) VALUES (?, ?, ?)", [`${WS}/st1`, "s-1", JSON.stringify({ text: "written by the desktop app" })]);
    ts.run("INSERT INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", [WS, "place:st1/7", JSON.stringify({ at: 3 })]);
    ts.run("INSERT INTO account_doc (name, json, confirmed) VALUES (?, ?, ?)", ["login_sessions", JSON.stringify({ sessions: [] }), 1]);
    ts.close();
    const before = rowsOf(dbFile);
    const keychain = path.join(home, "keychain.json");

    const v2Dir = path.join(dataDir, "secure", "v2");
    const signerSlot = path.join(v2Dir, `${Buffer.from("lock-signer").toString("hex")}.v2`);
    const core = driver(new Driver(dataDir, keychain));
    core.send({ id: 1, subscribe: { topic: "accounts" } });
    const accounts = await core.waitFor((m) => m.id === 1 && "value" in m, "accounts");
    assert.ok(JSON.stringify(accounts.value).includes("lin@example.com"), `signed in as the file says: ${JSON.stringify(accounts.value)}`);
    const draft = await core.call(2, "draft.get", { key: `${WS}/st1:s-1` });
    assert.equal(draft.ok?.text, "written by the desktop app", `the desktop app's draft read back: ${JSON.stringify(draft)}`);
    const put = await core.call(3, "draft.put", { key: `${WS}/st1:s-2`, value: { text: "written by the Pion core" } });
    assert.ok("ok" in put, `written: ${JSON.stringify(put)}`);
    // Wait for async start_device_identity load_k migration to finish before stopping.
    await waitForFile(signerSlot, 5000);
    await core.stop();

    // 1. the sealed keys: secure/v2 manifest + random install_id KEK in Keychain + zero path-named Keychain writes
    const installPath = path.join(v2Dir, "install");
    const install = JSON.parse(fs.readFileSync(installPath, "utf8"));
    assert.equal(install.v, 2);
    assert.equal(install.backend, "keychain");
    assert.equal(install.stage, "migrating");
    assert.match(install.install_id, /^[0-9a-f]{32}$/);
    const kept = JSON.parse(fs.readFileSync(keychain, "utf8"));
    const kekEntry = Object.entries(kept).find(([k]) => k.endsWith(`\tv2\n${install.install_id}\nkek`));
    assert.ok(kekEntry, `v2 KEK kept in Keychain: ${Object.keys(kept).join(" | ")}`);
    const kek = Buffer.from(kekEntry[1], "base64");
    assert.equal(kek.length, 32, "32-byte v2 KEK");
    assert.ok(!Object.keys(kept).some((k) => k.endsWith("\nlock-signer") || k.endsWith("\nvault-box\nuser")), `no path-named Keychain writes: ${Object.keys(kept).join(" | ")}`);
    assert.equal(Buffer.from(kept.user, "base64").toString("hex"), BOX.toString("hex"), "the vault's box key opened read-only as the person's");
    const devSeed1 = fs.readFileSync(path.join(dataDir, "device"));
    const devId1 = deviceIdOfSeed(devSeed1);
    assert.ok(fs.existsSync(signerSlot), "lock-signer SFV2 slot must exist after migration");
    const openedSeed1 = openSfv2(fs.readFileSync(signerSlot), kek, install.install_id, devId1, "lock-signer", false);
    assert.equal(openedSeed1.toString("hex"), SEED.toString("hex"), "SFV2 lock-signer holds original Electron SEED");

    // 2. the database: what the TypeScript core wrote is all there; this core's draft beside it
    const now = rowsOf(dbFile);
    for (const [t, rows] of Object.entries(before)) {
      if (t === "draft") continue;
      for (const r of rows) assert.ok(now[t]?.includes(r), `${t} kept: ${r}`);
    }
    assert.ok(now.draft.includes(JSON.stringify({ station: `${WS}/st1`, chat: "s-1", json: JSON.stringify({ text: "written by the desktop app" }) })), "the desktop app's draft as it was");
    assert.ok(now.draft.some((r) => r.includes("written by the Pion core")), `this core's draft written: ${now.draft.join(" | ")}`);

    // 3. again with the desktop app gone: v2 KEK + install manifest stay identical, SFV2 lock-signer still yields SEED
    fs.rmSync(path.join(userData, "sealed"), { recursive: true, force: true });
    const keychain2 = path.join(home, "keychain2.json");
    const again = driver(new Driver(dataDir, keychain2, keychain));
    const mine = await again.call(4, "draft.get", { key: `${WS}/st1:s-2` });
    assert.equal(mine.ok?.text, "written by the Pion core", `this core's draft read back: ${JSON.stringify(mine)}`);
    await again.stop();
    const install2 = JSON.parse(fs.readFileSync(installPath, "utf8"));
    assert.equal(install2.install_id, install.install_id, "install_id preserved across reopen");
    const openedSeed2 = openSfv2(fs.readFileSync(signerSlot), kek, install2.install_id, devId1, "lock-signer", false);
    assert.equal(openedSeed2.toString("hex"), SEED.toString("hex"), "reopened SFV2 lock-signer still yields original SEED");
    const second = JSON.parse(fs.readFileSync(keychain2, "utf8"));
    assert.ok(!Object.keys(second).some((k) => k.endsWith("\nlock-signer")), "no path-named Keychain writes on reopen");
    assert.ok(String(second.user).startsWith("error:none"), `sealed gone and not yet migrated -> none (no prompt/resurrection): ${second.user}`);

    // 4. same-path delete `<data>` while keeping parent `sealed/` and original Keychain:
    //    mints fresh install_id + device_id in `ready` stage and NEVER resurrects old SEED.
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(userData, "sealed"), { recursive: true });
    fs.writeFileSync(path.join(userData, "sealed", "lock-signer"), sealed(SEED, false));
    fs.writeFileSync(path.join(userData, "sealed", "vault-box"), sealed(BOX, true));
    const keychainReset = path.join(home, "keychain-reset.json");
    const resetCore = driver(new Driver(dataDir, keychainReset, keychain));
    resetCore.send({ id: 10, subscribe: { topic: "accounts" } });
    await resetCore.waitFor((m) => m.id === 10 && "value" in m, "accounts after reset");
    await resetCore.call(11, "draft.get", { key: `${WS}/st1:s-2` });
    await resetCore.stop();
    const installReset = JSON.parse(fs.readFileSync(installPath, "utf8"));
    assert.equal(installReset.stage, "ready", "deleted-and-reopened dir starts ready, never migrating");
    assert.notEqual(installReset.install_id, install.install_id, "deleted-and-reopened dir gets new install_id");
    const devSeedReset = fs.readFileSync(path.join(dataDir, "device"));
    assert.notEqual(deviceIdOfSeed(devSeedReset), devId1, "deleted-and-reopened dir gets new device_id");
    const resetSignerSlot = path.join(dataDir, "secure", "v2", `${Buffer.from("lock-signer").toString("hex")}.v2`);
    assert.ok(!fs.existsSync(resetSignerSlot), "deleted-and-reopened dir must NOT resurrect old SEED before key creation");
    // Now sign into the already-initialized `ready` dir and turn safe mode on so core_runtime genuinely mints a new signer.
    fs.mkdirSync(path.join(dataDir, "databases"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "accounts"),
      JSON.stringify([{ sub: SUB, email: "lin@example.com", name: "Lin", picture: "", access: "tok-r", refresh: "ref-r", access_expires: 1900000000, session: "01ARZ3NDEKTSV4RRFFQ69G5FAX" }]),
    );
    const resetDbFile = path.join(dataDir, "databases", `${dbName(SUB)}.db`);
    const rdb = nodeSql(resetDbFile);
    tsMade(rdb, "migrated");
    rdb.run("INSERT INTO account_doc (name, json, confirmed) VALUES (?, ?, ?)", [
      "me",
      JSON.stringify({ user: { sub: SUB, email: "lin@example.com" }, workspaces: [{ id: WS, name: "Reset", role: "owner" }] }),
      1,
    ]);
    // (a workspace's own row says it is this person's, as a `/v1/me` taken writes both)
    rdb.run("INSERT INTO workspace (id, json, confirmed) VALUES (?, ?, ?)", [WS, JSON.stringify({ id: WS, name: "Reset", role: "owner" }), 1]);
    rdb.close();
    const keychainReset2 = path.join(home, "keychain-reset2.json");
    const resetMake = driver(new Driver(dataDir, keychainReset2, keychainReset));
    // (no cloud to ask: safe mode is refused, once the key it would be signed with is made)
    const opened = await resetMake.call(12, "lock.open", { workspace: WS });
    await waitForFile(resetSignerSlot, 5000);
    await resetMake.stop();
    assert.ok(fs.existsSync(resetSignerSlot), `new lock-signer SFV2 slot MUST exist after lock.open on reset dir: ${JSON.stringify(opened)}`);
    const keptReset = JSON.parse(fs.readFileSync(keychainReset, "utf8"));
    const resetKekEntry = Object.entries(keptReset).find(([k]) => k.endsWith(`\tv2\n${installReset.install_id}\nkek`));
    assert.ok(resetKekEntry, "new v2 KEK stored for reset dir");
    const resetPlain = openSfv2(
      fs.readFileSync(resetSignerSlot),
      Buffer.from(resetKekEntry[1], "base64"),
      installReset.install_id,
      deviceIdOfSeed(devSeedReset),
      "lock-signer",
      false,
    );
    assert.notEqual(resetPlain.toString("hex"), SEED.toString("hex"), "old SEED must NOT be resurrected");

    // 5. brand-new empty data dir + empty keychain: none, never another key made in its place
    const freshData = path.join(home, "fresh", "core");
    fs.mkdirSync(freshData, { recursive: true });
    const empty = path.join(home, "keychain3.json");
    const none = driver(new Driver(freshData, empty));
    await none.call(5, "draft.get", { key: `${WS}/st1:s-2` });
    await none.stop();
    const third = JSON.parse(fs.readFileSync(empty, "utf8"));
    assert.ok(String(third.user).startsWith("error:none"), `no box key where none is kept: ${third.user}`);
  } finally {
    await Promise.all(drivers.map((d) => d.close()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
