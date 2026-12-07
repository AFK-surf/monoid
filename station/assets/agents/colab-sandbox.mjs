// A Colab sandbox's task (station/src/agents/sandbox.ts, kind "colab"): what a job runs in place of its command. It
// takes a Google Colab VM of the sandbox's GPU from the station's pool, runs the task there through sandbox-bridge.mjs
// (its ssh carried by the Colab CLI's ProxyCommand, one connection per task shared by all its ssh: `ensureControlMaster`)
// and hands the VM back, kept warm a while for the chat's next task.
// The pool is a bounded-ephemeral directory of the station's (`pool`, <data>/colab) — authoritative OAuth credentials
// live exclusively in Profiles (`homes/<id>/colab-auth.json`) and are synced into `cli-homes/<id>/` via
// PlaintextKeyring before each CLI invocation:
//
//   venv/                     the Colab CLI (google-colab-cli) + keyrings.alt, installed there the first time needed
//   cli-homes/<profile-id>/   per-profile CLI HOME with PlaintextKeyring seeded from `homes/<id>/colab-auth.json`
//   vms/<vm>.json             the CLI's record of one VM (its endpoint and proxy token)
//   state.json, lock/         the VMs: whose account, which GPU, which chat had it last, who holds it now
//   id_ed25519                the key the station's ssh uses there
//
// Colab never takes a VM back while it runs (its kernel is kept alive), and bills it by the hour: a VM no task holds
// is stopped `KEEP_WARM_MS` after its last one (`reap`, which the station runs: sessions/agents.ts). Measured
// 2026-11-21: an account gets at most 3 VMs of one GPU at a time (a 4th is refused, 412), each GPU counted apart; one
// starts in about 5 s; starting and stopping often is not limited; H100 and A100 answer 503 (Google has none free).
//
//   node colab-sandbox.mjs run '<json>'   {pool, gpu, chat, command, cwd, ports, lostFile, back, bridge, accounts, account?}
//   node colab-sandbox.mjs reap '<json>'  {pool, accounts}
//   node colab-sandbox.mjs drivemount-file <spec.json>   {pool, gpu, chat, accounts, account?, path?} (0600, written by
//                                         the station for a login: `colab drivemount` on the chat's VM, its Google
//                                         consent page printed for the person; the file is left for `reap` to remove,
//                                         so the login's card can start it again)
//
// An account named (`account`: a profile's id, email or name, `resolveAccount`) is the only one a task may take a VM
// of. A VM Google Drive was mounted on, or was about to be (`drivePinned`, noted before the mount starts, so one that
// failed or was killed halfway is too), is its chat's alone for good: its files are that account's Drive, never
// another chat's. Drive is mounted only on a VM no other chat ever had (`exclusiveChat`): what another chat's task
// left running as root there would read it. One mounted is kept warm `DRIVE_KEEP_WARM_MS` after its last use, as
// mounting again asks the person again.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/// The GPUs Colab names, and how many of one an account may hold at once.
export const GPUS = ["T4", "L4", "G4", "A100", "H100"];
export const PER_ACCOUNT = 3;
/// How long a VM no task holds is kept for the next (starting one again and setting it up costs more than this does).
export const KEEP_WARM_MS = 3 * 60_000;
/// How long a VM with Google Drive mounted is kept after its last use (mounting it on a new one asks a person again).
export const DRIVE_KEEP_WARM_MS = 30 * 60_000;
/// How long `drivemount` waits for a VM of the chat's to come free (its login would otherwise wait out its own 15
/// minutes with nothing to show).
export const DRIVE_ACQUIRE_WAIT_MS = 2 * 60_000;
/// How long a drivemount spec file is kept for its login to be started again (`reap` removes it after).
export const MOUNT_SPEC_KEEP_MS = 60 * 60_000;
/// Where `drivemount` mounts Drive when no path is given.
export const DEFAULT_DRIVE_PATH = "/content/drive";
/// How many chats' last accounts `state.json` keeps (`chatAccounts`, a new VM's account for the chat's next task).
const CHAT_ACCOUNTS_KEPT = 256;
/// An account that refused a VM of a GPU (its limit, or Google has none) is not asked for another this long.
export const REFUSED_MS = 60_000;
/// A task that cannot get a VM waits this long at most, then fails saying so.
export const WAIT_MS = 30 * 60_000;
/// The CLI's version the pool installs.
export const CLI = "google-colab-cli==0.8.1";
const CLI_VERSION = CLI.slice(CLI.indexOf("==") + 2);
const CLI_ENV = { PYTHON_KEYRING_BACKEND: "keyrings.alt.file.PlaintextKeyring", COLAB_CLI_ASSIGN_RETRIES: "0", NO_COLOR: "1" };

const KEYRING_SEED_PY = [
  "import keyring, pathlib, sys",
  'keyring.set_password("google-colab-cli", "oauth_token", pathlib.Path(sys.argv[1]).read_text())',
].join("\n");

const CLI_CHECK_PY = [
  "import importlib.metadata, keyrings.alt, sys",
  "sys.exit(0 if importlib.metadata.version('google-colab-cli') == sys.argv[1] else 1)",
].join("\n");

export const PYTHON_CANDIDATES = ["python3.14", "python3.13", "python3.12", "python3.11", "python3.10", "python3"];

const say = (s) => process.stderr.write(`[colab] ${s}\n`);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const procError = (r) => `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() || (r.error ? r.error.message : (r.signal ? `killed by ${r.signal}` : `exited ${r.status ?? 1}`));

// ── the pool's state ──

export const cliHomeOf = (pool, accountId) => join(pool, "cli-homes", accountId);

/// Ensures `<pool>/cli-homes/<id>` has a PlaintextKeyring entry matching `account.authFile` (checked by mtimeMs + size).
/// Returns `true` if the keyring was written, `false` if already up to date.
export function syncKeyring(pool, account, opts = {}) {
  const st = statSync(account.authFile);
  const stamp = `${st.mtimeMs}:${st.size}`;
  const home = cliHomeOf(pool, account.id);
  const metaFile = join(home, ".seeded-meta");
  if (existsSync(metaFile)) {
    try {
      if (readFileSync(metaFile, "utf8").trim() === stamp) return false;
    } catch {}
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try { chmodSync(home, 0o700); } catch {}
  const python = opts.python ?? join(pool, "venv", "bin", "python");
  const r = (opts.run ?? spawnSync)(python, ["-c", KEYRING_SEED_PY, account.authFile], {
    env: { ...process.env, ...CLI_ENV, HOME: home },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  if ((r.status ?? 1) !== 0) {
    throw new Error(`failed to sync Colab keyring for ${account.id}: ${procError(r).slice(-400)}`);
  }
  writeFileSync(metaFile, `${stamp}\n`, { mode: 0o600 });
  return true;
}

function withDirLock(lock, staleMs, io, f) {
  mkdirSync(dirname(lock), { recursive: true });
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let holder = 0;
      try { holder = Number(readFileSync(join(lock, "pid"), "utf8")); } catch {}
      let age = 0;
      try { age = io.now() - statSync(lock).mtimeMs; } catch {}
      if ((holder > 0 && !io.alive(holder)) || age > staleMs) rmSync(lock, { recursive: true, force: true });
      else io.sleep(50);
    }
  }
  try {
    return f();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/// Runs `f` on the pool's state under its lock (a directory: made atomically; one left by a process gone is taken).
export function locked(pool, io, f) {
  return withDirLock(join(pool, "lock"), 60_000, io, () => {
    const file = join(pool, "state.json");
    let st = {};
    try { st = JSON.parse(readFileSync(file, "utf8")); } catch {}
    st.vms ??= {};
    st.queue ??= [];
    st.refused ??= {};
    st.chatAccounts ??= {};
    const out = f(st);
    writeFileSync(file + ".tmp", JSON.stringify(st, null, 1));
    renameSync(file + ".tmp", file);
    return out;
  });
}

const vmFile = (pool, vm) => join(pool, "vms", `${vm}.json`);
const holderLive = (v, io) => v.holder != null && io.alive(v.holder);

/// The pool's io: the CLI, other commands (`run`, spawnSync's), the clock, sleeping, whether a process lives. Tests
/// give their own.
export function realIo(pool) {
  return {
    now: () => Date.now(),
    sleep: sleepSync,
    run: (cmd, args, opts) => spawnSync(cmd, args, opts),
    alive: (pid) => {
      try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
    },
    colab: (account, vm, args) => {
      syncKeyring(pool, account);
      mkdirSync(join(pool, "vms"), { recursive: true });
      const home = cliHomeOf(pool, account.id);
      const r = spawnSync(join(pool, "venv", "bin", "colab"), ["--config", vm === null ? join(home, "probe.json") : vmFile(pool, vm), ...args], {
        env: { ...process.env, ...CLI_ENV, HOME: home }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000,
      });
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      return { code: r.status ?? 1, out: out || (r.error ? r.error.message : "") };
    },
  };
}

const text = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

export function normalizeAccounts(accounts) {
  if (!Array.isArray(accounts)) return [];
  return accounts
    .filter((a) => a && typeof a.id === "string" && a.id !== "" && typeof a.authFile === "string" && a.authFile !== "")
    .map((a) => ({ id: a.id, authFile: a.authFile, ...(text(a.name) ? { name: text(a.name) } : {}), ...(text(a.email) ? { email: text(a.email) } : {}) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/// The accounts as an error names them: id and email, never a credential's path.
const named = (list) => list.map((a) => (a.email ? `${a.id} (${a.email})` : a.id)).join(", ") || "none";

/// The account `requested` names among `accounts` (agents/sandbox.ts `resolveColabAccount`, the same rules): its
/// profile id exactly, else its email, else its profile name, either ignoring case. Throws when none or several match.
export function resolveAccount(accounts, requested) {
  const list = normalizeAccounts(accounts);
  const want = typeof requested === "string" ? requested.trim() : "";
  if (want === "") throw new Error(`name a Google Colab account by its profile id, email or name: ${named(list)}`);
  const lower = want.toLowerCase();
  for (const match of [(a) => a.id === want, (a) => a.email?.toLowerCase() === lower, (a) => a.name?.toLowerCase() === lower]) {
    const found = list.filter(match);
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new Error(`${found.length} Google Colab accounts are named ${want}: give one's profile id (${named(found)})`);
  }
  throw new Error(`no Google Colab account ${want} on this station for this workspace; its accounts: ${named(list)}`);
}

/// A VM of `gpu` for `chat`, held by this process: the chat's own when it has one free (what its tasks left there is
/// still there), else any free one of the GPU with no Drive mounted (a mounted one is its chat's alone), else a new one
/// on the account the chat used last or the one holding fewest, else it waits its turn (first come, first served, for
/// each GPU). `requested`: the only account it may be of (`resolveAccount`). Returns the VM's name and account, and
/// whether and where it has Drive mounted.
export function acquire(pool, gpu, chat, accounts, io, waitMs = WAIT_MS, requested = undefined, { forDrive = false } = {}) {
  let list = normalizeAccounts(accounts);
  if (list.length === 0) {
    throw new Error("no Google Colab account is available for this workspace: add one in Settings → Profiles → Add Account → Google → Google Colab (设置 → Profiles → 添加账号 → Google → Google Colab), then start the task again");
  }
  const only = typeof requested === "string" && requested.trim() !== "" ? resolveAccount(list, requested) : null;
  if (only !== null) list = [only];
  const byId = new Map(list.map((a) => [a.id, a]));
  const ticket = `${process.pid}-${io.now()}`;
  const deadline = io.now() + waitMs;
  // (`account`: the one it waits for, none for any: a task waiting for a busy account holds back no task that can go on
  // another)
  const account = only?.id ?? null;
  locked(pool, io, (st) => void st.queue.push({ ticket, gpu, pid: process.pid, account }));
  let told = 0;
  try {
    for (;;) {
      const now = io.now();
      const step = locked(pool, io, (st) => {
        st.queue = st.queue.filter((q) => io.alive(q.pid));
        for (const [k, until] of Object.entries(st.refused)) if (until <= now) delete st.refused[k];
        const waiting = st.queue.filter((q) => q.gpu === gpu);
        const position = waiting.findIndex((q) => q.ticket === ticket);
        // Ahead of it in turn: one that takes any account keeps it waiting (first come, first served); ones that each wait
        // for an account of their own keep it only from those accounts.
        const earlier = position > 0 ? waiting.slice(0, position) : [];
        if (earlier.some((q) => q.account == null)) return { wait: position };
        const blocked = new Set(earlier.map((q) => q.account));
        // (one Drive is or was to be mounted on: its chat's alone; for Drive, only one no other chat ever had)
        const free = Object.entries(st.vms).filter(([, v]) =>
          v.gpu === gpu && v.state === "ready" && !holderLive(v, io) && byId.has(v.account) && !blocked.has(v.account) &&
          (forDrive ? v.chat === chat && v.exclusiveChat === chat : (v.driveMounted !== true && v.drivePinned !== true) || v.chat === chat));
        free.sort(([, a], [, b]) => (b.chat === chat) - (a.chat === chat) || (b.driveMounted === true) - (a.driveMounted === true) || b.used - a.used);
        const leave = () => { st.queue = st.queue.filter((q) => q.ticket !== ticket); };
        const remember = (account) => {
          delete st.chatAccounts[chat];
          st.chatAccounts[chat] = account;
          const kept = Object.keys(st.chatAccounts);
          for (const old of kept.slice(0, Math.max(0, kept.length - CHAT_ACCOUNTS_KEPT))) delete st.chatAccounts[old];
        };
        if (free.length > 0) {
          const [vm, v] = free[0];
          if (v.chat !== chat) v.exclusiveChat = null;
          Object.assign(v, { holder: process.pid, chat, used: now });
          leave();
          remember(v.account);
          return { vm, account: v.account, reused: true, nodeReady: v.nodeReady === true, driveMounted: v.driveMounted === true, drivePath: v.drivePath ?? null };
        }
        const held = (id) => Object.values(st.vms).filter((v) => v.gpu === gpu && v.account === id).length;
        const open = list.filter((a) => held(a.id) < PER_ACCOUNT && !st.refused[`${a.id}:${gpu}`] && !blocked.has(a.id));
        if (open.length === 0) return { wait: position > 0 ? position : 0 };
        const last = open.find((a) => a.id === st.chatAccounts[chat]);
        const chosen = last ?? open.reduce((a, b) => (held(b.id) < held(a.id) ? b : a));
        const vm = `${gpu.toLowerCase()}-${randomBytes(4).toString("hex")}`;
        st.vms[vm] = { account: chosen.id, gpu, state: "starting", holder: process.pid, chat, exclusiveChat: chat, used: now, started: now };
        leave();
        remember(chosen.id);
        return { vm, account: chosen.id, start: true, driveMounted: false, drivePath: null };
      });
      if (step.vm !== undefined && !step.start) {
        say(`reusing VM ${step.vm} (${gpu}, account ${step.account})`);
        return { ...step, ...byId.get(step.account), account: step.account };
      }
      if (step.start) {
        const acct = byId.get(step.account);
        say(`starting a ${gpu} VM on account ${step.account}`);
        const r = io.colab(acct, step.vm, ["new", "-s", step.vm, "--gpu", gpu]);
        const ok = r.code === 0 && /READY/.test(r.out);
        const refused = /precondition|\b412\b/i.test(r.out) ? "its limit of VMs" : /Service Unavailable|\b503\b/.test(r.out) ? "no free machine at Google" : null;
        locked(pool, io, (st) => {
          if (ok) st.vms[step.vm].state = "ready";
          else {
            delete st.vms[step.vm];
            st.refused[`${step.account}:${gpu}`] = io.now() + (refused ? REFUSED_MS : 15_000);
            st.queue.unshift({ ticket, gpu, pid: process.pid, account });
          }
        });
        if (ok) return { ...step, ...acct, account: step.account };
        say(refused ? `account ${step.account} gave no ${gpu} (${refused})` : `starting a VM failed: ${r.out.trim().slice(-400)}`);
        continue;
      }
      if (io.now() > deadline) throw new Error(`no ${gpu} VM came free in ${Math.round(waitMs / 60_000)} minutes: ${only !== null ? `account ${only.id} is at its limit or Google has none; start the task again later, or name no account` : "every account is at its limit or Google has none; start the task again later, or add another Google Colab profile in Settings → Profiles"}`);
      if (io.now() - told > 60_000) {
        say(step.wait > 0 ? `waiting for a ${gpu}: ${step.wait} task(s) ahead` : `waiting for a ${gpu}: every account holds ${PER_ACCOUNT} or was refused one`);
        told = io.now();
      }
      io.sleep(3000);
    }
  } finally {
    locked(pool, io, (st) => { st.queue = st.queue.filter((q) => q.ticket !== ticket); });
  }
}

/// Hands `vm` back: kept warm for KEEP_WARM_MS (reap stops it after).
export function release(pool, vm, io) {
  locked(pool, io, (st) => {
    const v = st.vms[vm];
    if (v && v.holder === process.pid) Object.assign(v, { holder: null, used: io.now() });
  });
}

/// Notes that `vm` has Node (`ensureNode`), so the next task there need not ask.
export function markNodeReady(pool, vm, io) {
  locked(pool, io, (st) => { if (st.vms[vm]) st.vms[vm].nodeReady = true; });
}

/// Notes that Google Drive is about to be mounted on `vm`, before the mount starts: from now on its chat's alone,
/// whatever becomes of the mount.
export function markDrivePinned(pool, vm, io) {
  locked(pool, io, (st) => { if (st.vms[vm]) st.vms[vm].drivePinned = true; });
}

/// Notes that `vm` has Google Drive mounted at `path` (`drivemount`): from now on its chat's alone.
export function markDriveMounted(pool, vm, path, io) {
  locked(pool, io, (st) => { if (st.vms[vm]) Object.assign(st.vms[vm], { driveMounted: true, drivePath: path, used: io.now() }); });
}

/// The drivemount spec files past MOUNT_SPEC_KEEP_MS removed (their logins long over).
function tidyMountSpecs(pool, io) {
  const dir = join(pool, "mount-specs");
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (io.now() - statSync(file).mtimeMs > MOUNT_SPEC_KEEP_MS) rmSync(file, { force: true });
    } catch {}
  }
}

/// Stops the VMs no live task holds whose last use is KEEP_WARM_MS past (none while a task waits for their GPU; one
/// with Drive mounted: DRIVE_KEEP_WARM_MS, whoever waits, as no other chat may have it), and those whose task died while
/// starting them (Colab made the VM once `vms/<vm>.json` is written, and bills it), and forgets those Colab no longer
/// has. Returns the names stopped.
export function reap(pool, accounts, io) {
  const list = normalizeAccounts(accounts);
  const byId = new Map(list.map((a) => [a.id, a]));
  const now = io.now();
  tidyMountSpecs(pool, io);
  const stop = locked(pool, io, (st) => {
    st.queue = st.queue.filter((q) => io.alive(q.pid));
    const out = [];
    for (const [vm, v] of Object.entries(st.vms)) {
      if (v.state === "starting" && !holderLive(v, io)) {
        if (existsSync(vmFile(pool, vm))) {
          if (!byId.has(v.account)) continue;
          const prev = v.state;
          v.state = "stopping";
          out.push([vm, v.account, prev]);
        } else {
          delete st.vms[vm];
          closeControlMaster(pool, vm, io);
        }
        continue;
      }
      if (v.state !== "ready" || holderLive(v, io)) continue;
      // (one with Drive, or meant to have it, is no other chat's: whoever waits for its GPU, it does not wait for them)
      const kept = v.driveMounted === true ? now - v.used < DRIVE_KEEP_WARM_MS
        : v.drivePinned === true ? now - v.used < KEEP_WARM_MS
        : now - v.used < KEEP_WARM_MS || st.queue.some((q) => q.gpu === v.gpu);
      if (kept) continue;
      if (!byId.has(v.account)) continue;
      const prev = v.state;
      v.state = "stopping";
      out.push([vm, v.account, prev]);
    }
    return out;
  });
  const stopped = [];
  for (const [vm, accountId, prevState] of stop) {
    const acct = byId.get(accountId);
    if (acct === undefined) continue;
    let res;
    try {
      res = io.colab(acct, vm, ["stop", "-s", vm]);
    } catch {
      res = { code: 1, out: "" };
    }
    if (res.code !== 0) {
      locked(pool, io, (st) => {
        if (st.vms[vm]?.state === "stopping") st.vms[vm].state = prevState;
      });
      continue;
    }
    rmSync(vmFile(pool, vm), { force: true });
    closeControlMaster(pool, vm, io);
    locked(pool, io, (st) => void delete st.vms[vm]);
    stopped.push(vm);
    say(`stopped VM ${vm} (idle)`);
  }
  // Those Colab took back or a person stopped: its list of the account's VMs no longer names their endpoint.
  const activeAccounts = locked(pool, io, (st) => new Set(Object.values(st.vms).map((v) => v.account)));
  for (const acct of list) {
    if (!activeAccounts.has(acct.id)) continue;
    let r;
    try { r = io.colab(acct, null, ["sessions"]); } catch { continue; }
    if (r.code !== 0) continue;
    const listed = new Set([...r.out.matchAll(/\]\s+(\S+)\s+\|/g)].map((m) => m[1]));
    locked(pool, io, (st) => {
      for (const [vm, v] of Object.entries(st.vms)) {
        if (v.account !== acct.id || v.state !== "ready" || holderLive(v, io)) continue;
        let endpoint = null;
        try { endpoint = JSON.parse(readFileSync(vmFile(pool, vm), "utf8"))[vm]?.endpoint ?? null; } catch {}
        if (endpoint !== null && !listed.has(endpoint)) {
          delete st.vms[vm];
          rmSync(vmFile(pool, vm), { force: true });
          closeControlMaster(pool, vm, io);
        }
      }
    });
  }
  return stopped;
}

// ── the CLI and the VM ──

const cliReady = (venv, run) => {
  const colabBin = join(venv, "bin", "colab");
  const pythonBin = join(venv, "bin", "python");
  if (!existsSync(colabBin) || !existsSync(pythonBin)) return false;
  return run(pythonBin, ["-c", CLI_CHECK_PY, CLI_VERSION], { stdio: IGNORED, timeout: 15_000 }).status === 0;
};

/// The Colab CLI installed in the pool, rebuilt when missing, broken (such as a dangling Python symlink), or on
/// another version than `CLI` (Python 3.10 or newer is needed). Returns `true` when it installed or rebuilt the venv.
export function ensureCli(pool, opts = {}) {
  const io = opts.io ?? realIo(pool);
  const run = opts.run ?? io.run;
  const venv = join(pool, "venv");
  const lock = join(pool, "venv.lock");
  if (!existsSync(lock) && cliReady(venv, run)) return false;
  return withDirLock(lock, 300_000, io, () => {
    if (cliReady(venv, run)) return false;
    const hadColab = existsSync(join(venv, "bin", "colab"));
    say(hadColab ? `rebuilding the Colab CLI venv for ${CLI}` : "installing the Colab CLI (once)");
    const candidates = opts.pythons ?? PYTHON_CANDIDATES;
    const python = candidates.find((p) => run(p, ["-c", "import sys; sys.exit(sys.version_info < (3, 10))"], { stdio: IGNORED, timeout: 15_000 }).status === 0);
    if (python === undefined) throw new Error("the Colab CLI needs Python 3.10 or newer on this station: install it, then start the task again");
    const runStep = (cmd, args) => {
      const r = run(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
      if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed${r.error ? `: ${r.error.message}` : ""}`);
    };
    rmSync(venv, { recursive: true, force: true });
    runStep(python, ["-m", "venv", venv]);
    runStep(join(venv, "bin", "pip"), ["install", "-q", CLI, "keyrings.alt"]);
    return true;
  });
}

function ensureKey(pool) {
  const key = join(pool, "id_ed25519");
  if (!existsSync(key)) spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "stillfail-colab", "-f", key]);
  return key;
}

const HOST = "root@colab-runtime";
const quoted = (w) => `'${w.replace(/'/g, `'\\''`)}'`;

/// ssh's options to `vm`: its connection carried by `colab ssh --proxy-mode` (`proxyTail` added to that command).
function sshOptions(pool, vm, accountId, proxyTail = "") {
  const key = join(pool, "id_ed25519");
  const env = Object.entries({ ...CLI_ENV, HOME: cliHomeOf(pool, accountId) }).map(([k, v]) => `${k}=${v}`);
  const proxy = ["env", ...env, join(pool, "venv", "bin", "colab"), "--config", vmFile(pool, vm), "ssh", "--proxy-mode", "-s", vm, "--identity", key]
    .map(quoted).join(" ") + proxyTail;
  return ["-T", "-o", "BatchMode=yes", "-o", `ProxyCommand=${proxy}`, "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-i", key, "-o", "IdentitiesOnly=yes"];
}

/// ssh's command line to `vm`, up to the remote command: through the task's shared connection at `sock`
/// (`ensureControlMaster`) when given, else (or should that connection be gone) its own `colab ssh --proxy-mode`.
export function sshTo(pool, vm, accountId, sock = null) {
  const mux = sock ? ["-o", "ControlMaster=no", "-o", `ControlPath=${sock}`] : [];
  return ["ssh", ...mux, ...sshOptions(pool, vm, accountId), HOST];
}

// ── one connection to a VM, shared ──
//
// Each `colab ssh --proxy-mode` asks Colab's API for the VM's tunnel, and a few within seconds are refused (429): a
// task's ssh (Node's check, the task, the results brought back) all go through one master connection instead, kept
// MUX_PERSIST_S after its last use for the chat's next task on the warm VM and closed when reap stops the VM. Not on
// Windows (its OpenSSH has no ControlMaster). The master is started with nothing of this process's open (stdio
// ignored, ssh's log and the proxy's stderr to a file): this process's stdout and stderr are the job's pipes, which
// would never close while a master outliving the task held them.

/// How long a master connection stays after its last ssh (more than KEEP_WARM_MS: reap closes it with the VM).
export const MUX_PERSIST_S = 240;
/// Waits before starting a master again after Colab refused (429) or the connection broke (a VM just started).
export const MUX_RETRY_MS = [2000, 5000];
const TRANSIENT = /\b429\b|too many requests|rate.?limit|kex_exchange_identification|connection (?:closed|reset|refused|timed out)|timed out|UNKNOWN port|unexpected_eof|eof occurred/i;
const IGNORED = ["ignore", "ignore", "ignore"];

/// The master connection's socket for `vm`: short, as a Unix socket's path is at most 104 bytes on macOS (ssh adds
/// 17 while making it), in a directory of this user's; the pool's hash keeps stations of one user apart.
export function controlPathOf(pool, vm) {
  const uid = typeof process.getuid === "function" ? process.getuid() : "";
  const name = `${createHash("sha256").update(pool).digest("hex").slice(0, 8)}-${vm}.sock`;
  const path = join(tmpdir(), `sfc${uid}`, name);
  return Buffer.byteLength(path) <= 84 ? path : join("/tmp", `sfc${uid}`, name);
}

/// The socket's directory, made only this user's: false when it is someone else's (their socket would get the task).
function ownDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const s = lstatSync(dir);
    if (!s.isDirectory() || (typeof process.getuid === "function" && s.uid !== process.getuid())) return false;
    if ((s.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

const muxAlive = (sock, io) => (io.run("ssh", ["-O", "check", "-S", sock, "-o", "BatchMode=yes", HOST], { stdio: IGNORED, timeout: 15_000 }).status ?? 1) === 0;

/// The master connection to `vm`, started when there is none alive: its socket, for `sshTo`, or null where there is
/// none to share (Windows, a socket directory not this user's). Throws when Colab keeps refusing or the VM is
/// unreachable.
export function ensureControlMaster(pool, vm, accountId, io, { platform = process.platform } = {}) {
  if (platform === "win32") return null;
  const sock = controlPathOf(pool, vm);
  if (!ownDir(dirname(sock))) {
    say(`${dirname(sock)} is not this user's: each ssh to the VM connects on its own`);
    return null;
  }
  if (existsSync(sock) && muxAlive(sock, io)) return sock;
  const errFile = `${sock}.err`;
  for (let attempt = 0; ; attempt++) {
    rmSync(sock, { force: true });
    rmSync(errFile, { force: true });
    const r = io.run("ssh", ["-M", "-N", "-f", "-E", errFile, "-o", "ControlMaster=yes", "-o", `ControlPath=${sock}`, "-o", `ControlPersist=${MUX_PERSIST_S}`,
      ...sshOptions(pool, vm, accountId, ` 2>>${quoted(errFile)}`), HOST], { stdio: IGNORED, timeout: 120_000 });
    if ((r.status ?? 1) === 0 && muxAlive(sock, io)) {
      rmSync(errFile, { force: true });
      return sock;
    }
    let err = "";
    try { err = readFileSync(errFile, "utf8").trim(); } catch {}
    rmSync(errFile, { force: true });
    const why = err.slice(-400) || (r.error ? r.error.message : `ssh exited ${r.status ?? r.signal}`);
    if (attempt >= MUX_RETRY_MS.length || !(TRANSIENT.test(err) || r.error?.code === "ETIMEDOUT")) {
      throw new Error(`could not connect to the Colab VM ${vm} (tried ${attempt + 1} times): ${why}; start the task again in a few minutes`);
    }
    say(`connecting to VM ${vm} failed (${why.split("\n").pop()}); again in ${MUX_RETRY_MS[attempt] / 1000} s`);
    io.sleep(MUX_RETRY_MS[attempt]);
  }
}

/// Ends `vm`'s master connection, when it has one.
export function closeControlMaster(pool, vm, io, { platform = process.platform } = {}) {
  if (platform === "win32") return;
  const sock = controlPathOf(pool, vm);
  if (!existsSync(sock)) return;
  io.run("ssh", ["-O", "exit", "-S", sock, "-o", "BatchMode=yes", HOST], { stdio: IGNORED, timeout: 15_000 });
  rmSync(sock, { force: true });
}

/// Node on the VM (the bridge's far side runs on it; Colab's image has none): this Node's version, from nodejs.org.
function ensureNode(ssh) {
  const v = process.version;
  const script = `command -v node >/dev/null || { curl -fsSL https://nodejs.org/dist/${v}/node-${v}-linux-x64.tar.xz | tar xJ -C /usr/local --strip-components=1; }`;
  const r = spawnSync(ssh[0], [...ssh.slice(1), script], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) throw new Error("could not put Node on the VM");
}

const bridged = (bridge, spec, env = process.env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [bridge, "host", JSON.stringify(spec)], { stdio: "inherit", env });
  const handlers = ["SIGTERM", "SIGINT", "SIGHUP"].map((s) => {
    const fn = () => child.kill(s);
    process.on(s, fn);
    return [s, fn];
  });
  child.on("exit", (code, signal) => {
    for (const [s, fn] of handlers) process.off(s, fn);
    resolve(code ?? (signal ? 128 : 1));
  });
});

/// What a task is told of where it runs (the bridge sends its environment to the command there): the account and
/// VM it got, and where Drive is mounted ("" when it is not).
export function colabEnv(got, gpu) {
  return {
    STILLFAIL_COLAB_ACCOUNT: got.account,
    STILLFAIL_COLAB_EMAIL: got.email ?? "",
    STILLFAIL_COLAB_PROFILE: got.name ?? "",
    STILLFAIL_COLAB_VM: got.vm,
    STILLFAIL_COLAB_GPU: gpu,
    STILLFAIL_COLAB_DRIVE_MOUNT: got.driveMounted === true && typeof got.drivePath === "string" ? got.drivePath : "",
  };
}

/// The task log's line naming the VM and account a task runs on.
export function activeLine(got, gpu) {
  const drive = got.driveMounted === true && typeof got.drivePath === "string" ? got.drivePath : "unmounted";
  return `active vm=${got.vm} gpu=${gpu} account=${got.account}${got.email ? ` email=${got.email}` : ""}${got.name ? ` profile=${got.name}` : ""} drive=${drive}`;
}

async function runTask(o) {
  if (!GPUS.includes(o.gpu)) throw new Error(`no GPU ${o.gpu} at Colab (${GPUS.join(", ")})`);
  ensureCli(o.pool);
  ensureKey(o.pool);
  const io = realIo(o.pool);
  const got = acquire(o.pool, o.gpu, o.chat, o.accounts, io, WAIT_MS, o.account);
  const { vm, account, authFile, nodeReady } = got;
  try {
    syncKeyring(o.pool, { id: account, authFile });
    say(activeLine(got, o.gpu));
    const sock = ensureControlMaster(o.pool, vm, account, io);
    const ssh = sshTo(o.pool, vm, account, sock);
    if (!nodeReady) {
      ensureNode(ssh);
      markNodeReady(o.pool, vm, io);
    }
    const env = { ...process.env, ...colabEnv(got, o.gpu) };
    const rootPath = o.data ?? dirname(o.pool);
    const base = { root: { path: rootPath }, dirs: [o.cwd] };
    const runSpec = {
      ...base,
      ports: Array.isArray(o.ports) ? o.ports : [],
      sync: [{ path: o.cwd, mode: "whole", back: false, dir: true }],
      program: "/bin/sh",
      args: ["-c", o.command],
      cwd: o.cwd,
      lostFile: o.lostFile,
      own: "all",
    };
    const backPaths = Array.isArray(o.back) ? o.back : [];
    const backSpec = backPaths.length === 0 ? null : {
      ...base,
      sync: backPaths.map((b) => ({ path: join(o.cwd, b), mode: "whole", push: false, dir: false })),
    };
    const code = await bridged(o.bridge, { ...runSpec, ssh }, env);
    // What it brings back, on the master connection started again should it be gone; once more when that failed
    // (seen once on a VM just started: the first connection after the task's own never answered).
    const back = () => {
      if (sock !== null) {
        try { ensureControlMaster(o.pool, vm, account, io); } catch (e) { say(e.message); }
      }
      return bridged(o.bridge, { ...backSpec, ssh });
    };
    if (backSpec && (await back()) !== 0) {
      say("bringing the results back failed; once more");
      await back();
    }
    return code;
  } finally {
    release(o.pool, vm, io);
  }
}

// ── Google Drive on a chat's VM ──

/// `path` as `drivemount` takes it: an absolute path of plain words (none, DEFAULT_DRIVE_PATH), no `.` or `..` in it.
export function drivePathOf(path) {
  if (path === undefined || path === null || path === "") return DEFAULT_DRIVE_PATH;
  const words = typeof path === "string" ? path.replace(/\/+$/, "") : "";
  if (!/^\/[A-Za-z0-9._/-]+$/.test(words) || words.length > 255 || words.split("/").some((w) => w === "." || w === "..")) {
    throw new Error(`path ${JSON.stringify(path)} is not one Drive can be mounted at: an absolute path of letters, digits, ., _, - and /, like ${DEFAULT_DRIVE_PATH}`);
  }
  return words;
}

/// Mounts the account's Google Drive in the VM's kernel the way `colab drivemount` does (google-colab-cli's own
/// runtime, credentials and helpers), but for a person away from this machine: the consent page is printed for them
/// (its login's card, naming the Google account to pick), and the station looks every 5 seconds whether Google has
/// the consent (dry run) and goes on at once when it does; Enter on the login's terminal goes on as well.
/// argv: config session path email account [poll seconds]. Exit 0 once mounted, 1 (saying why) when not.
export const DRIVEMOUNT_PY = String.raw`import select, sys, time
from colab_cli.common import state
from colab_cli.runtime import ColabRuntime
from colab_cli.auth import get_credentials
from colab_cli.utils import get_status_code
from colab_cli.commands.automation import INTERACTIVE_AUTOMATION_TIMEOUT_SEC, _parse_propagation_response, _send_colab_reply, drive_propagation_failure_message
config, name, path, email, account = sys.argv[1:6]
poll = float(sys.argv[6]) if len(sys.argv) > 6 else 5.0
who = email or account
state.config_path = config
s = state.get_session(name)
runtime = ColabRuntime(s.url, s.token, session_name=s.name, history=state.history)
outcome = {"failed": None, "asked": False}
stdin_open = [True]
def say(text):
    sys.stdout.write(text + "\n")
    sys.stdout.flush()
def entered(seconds):
    if stdin_open[0]:
        try:
            ready = select.select([sys.stdin], [], [], seconds)[0]
        except (OSError, ValueError):
            ready = None
        if ready is not None:
            if not ready:
                return False
            if sys.stdin.readline() != "":
                return True
        stdin_open[0] = False
    time.sleep(seconds)
    return False
def hook(msg, ws):
    if msg.get("content", {}).get("request", {}).get("authType") != "dfs_ephemeral":
        return False
    msg_id = msg.get("metadata", {}).get("colab_msg_id")
    try:
        url = f"{state.client.colab_domain}/tun/m/credentials-propagation/{s.endpoint}"
        creds = get_credentials(state.client_oauth_config, provider=state.auth_provider)
        def params(dry):
            return {"authuser": "0", "authtype": "dfs_ephemeral", "version": "2", "dryrun": dry, "propagate": "true", "record": "false"}
        def ask():
            resp = creds.request("GET", url, params=params("true"))
            data = _parse_propagation_response(resp)
            token = data.get("token") if get_status_code(resp) == 200 else None
            if not token:
                return None, data, get_status_code(resp)
            headers = {"x-goog-colab-token": token}
            resp = creds.request("POST", url, params=params("true"), headers=headers, files={"file_id": (None, "empty.ipynb")})
            return headers, _parse_propagation_response(resp), get_status_code(resp)
        headers, data, status = ask()
        if headers is None:
            outcome["failed"] = drive_propagation_failure_message(status, data)
            return True
        if not data.get("success"):
            uri = data.get("unauthorized_redirect_uri")
            if not uri:
                outcome["failed"] = drive_propagation_failure_message(status, data)
                return True
            outcome["asked"] = True
            say(f"[colab] Google Drive authorization required for account {who} (VM {name}). Select {who} in Google's account chooser.")
            say(f"Please visit:\n\n{uri}\n")
            deadline = time.monotonic() + INTERACTIVE_AUTOMATION_TIMEOUT_SEC
            while True:
                if time.monotonic() > deadline:
                    outcome["failed"] = f"[colab] Google Drive was not authorized for {who} within {INTERACTIVE_AUTOMATION_TIMEOUT_SEC // 60} minutes."
                    return True
                by_enter = entered(poll)
                fresh, data, status = ask()
                if fresh is not None:
                    headers = fresh
                if by_enter or (fresh is not None and data.get("success")):
                    break
        say("[colab] Authorizing the VM...")
        resp = creds.request("POST", url, params=params("false"), headers=headers, files={"file_id": (None, "empty.ipynb")})
        status = get_status_code(resp)
        if status != 200:
            outcome["failed"] = drive_propagation_failure_message(status, _parse_propagation_response(resp))
        else:
            say("[colab] Credentials propagated. Resuming mount...")
        return True
    except Exception as e:
        outcome["failed"] = f"[colab] Drive credentials could not be propagated: {type(e).__name__}: {e}"
        return True
    finally:
        _send_colab_reply(ws, msg, msg_id)
runtime.colab_request_hook = hook
try:
    outputs = runtime.execute_code(f"from google.colab import drive\ndrive.mount({path!r})", allow_stdin=True, stdin_hook=lambda prompt: "", timeout=INTERACTIVE_AUTOMATION_TIMEOUT_SEC + 60)
except Exception as e:
    outputs = [{"output_type": "error", "ename": type(e).__name__, "evalue": str(e)}]
finally:
    runtime.stop()
failed = outcome["failed"]
for out in outputs:
    if "text" in out:
        sys.stdout.write(out["text"])
    elif out.get("output_type") == "error" and failed is None:
        failed = f"[colab] {out.get('ename', 'Error')}: {out.get('evalue', '')}"
sys.stdout.flush()
if failed:
    sys.stderr.write(failed + "\n")
    if outcome["asked"]:
        sys.stderr.write(f"[colab] The consent must be given as {who}: if the browser chose another Google account, start it again and pick {who}.\n")
    sys.exit(1)
`;

/// What `driveMount` does outside this process, the real ones by default (a test gives its own): the CLI and key made
/// ready, the account's keyring synced, whether Drive is still mounted at `path` on the VM, and the mount itself (its
/// exit code).
function realDriveDeps(pool, io) {
  return {
    prepare: () => { ensureCli(pool); ensureKey(pool); },
    sync: (account) => syncKeyring(pool, account),
    mounted: (vm, account, path) => {
      const sock = ensureControlMaster(pool, vm, account, io);
      const ssh = sshTo(pool, vm, account, sock);
      const p = quoted(path);
      return (io.run(ssh[0], [...ssh.slice(1), `mountpoint -q ${p} || test -d ${p}/MyDrive`], { stdio: IGNORED, timeout: 60_000 }).status ?? 1) === 0;
    },
    mount: (vm, got, path) => {
      const r = spawnSync(join(pool, "venv", "bin", "python"), ["-u", "-c", DRIVEMOUNT_PY, vmFile(pool, vm), vm, path, got.email ?? "", got.account], {
        env: { ...process.env, ...CLI_ENV, HOME: cliHomeOf(pool, got.account) }, stdio: "inherit", timeout: 15 * 60_000,
      });
      return r.status ?? 1;
    },
  };
}

/// `drivemount`: the chat's VM of `o.gpu` (its own, or a new one, of `o.account` when named) with the account's Google
/// Drive mounted at `o.path`, held while its person consents (reap leaves a held VM) and handed back warm for the
/// chat's next task. One mounted there already is checked and taken as it is. Returns the exit code.
export function driveMount(o, io = realIo(o.pool), deps = realDriveDeps(o.pool, io)) {
  if (!GPUS.includes(o.gpu)) throw new Error(`no GPU ${o.gpu} at Colab (${GPUS.join(", ")})`);
  if (typeof o.chat !== "string" || o.chat === "") throw new Error("drivemount needs the chat whose VM it is");
  const path = drivePathOf(o.path);
  deps.prepare();
  const got = acquire(o.pool, o.gpu, o.chat, o.accounts, io, DRIVE_ACQUIRE_WAIT_MS, o.account, { forDrive: true });
  const who = got.email ? `${got.account}, ${got.email}` : got.account;
  try {
    deps.sync({ id: got.account, authFile: got.authFile });
    if (got.driveMounted && got.drivePath === path && deps.mounted(got.vm, got.account, path)) {
      process.stdout.write(`[colab] Google Drive is mounted at ${path} already (vm=${got.vm}, account=${got.account}${got.email ? `, email=${got.email}` : ""})\n`);
      return 0;
    }
    say(`mounting Google Drive at ${path} on VM ${got.vm} (account ${who})`);
    markDrivePinned(o.pool, got.vm, io);
    const code = deps.mount(got.vm, got, path);
    if (code !== 0) {
      say(`Google Drive was not mounted at ${path} (vm=${got.vm}, account ${who})${got.email ? `: authorize it as ${got.email}` : ""}`);
      return 1;
    }
    markDriveMounted(o.pool, got.vm, path, io);
    process.stdout.write(`[colab] Mounted Google Drive at ${path} (vm=${got.vm}, account=${got.account}${got.email ? `, email=${got.email}` : ""})\n`);
    return 0;
  } finally {
    release(o.pool, got.vm, io);
  }
}

/// `drivemount-file`: the spec in a file of the station's (0600, `<pool>/mount-specs/`), kept for `reap` to remove so
/// that the login can be started again from its card.
export function readMountSpec(file) {
  const o = JSON.parse(readFileSync(file, "utf8"));
  if (o === null || typeof o !== "object" || typeof o.pool !== "string" || typeof o.gpu !== "string" || typeof o.chat !== "string") {
    throw new Error("a drivemount spec is {pool, gpu, chat, accounts, account?, path?}");
  }
  return o;
}

async function main() {
  const [what, json] = process.argv.slice(2);
  try {
    if (what === "drivemount-file") process.exit(driveMount(readMountSpec(json ?? "")));
    const o = JSON.parse(json ?? "{}");
    if (what === "run") process.exit(await runTask(o));
    if (what === "drivemount") process.exit(driveMount(o));
    if (what === "reap") {
      if (!existsSync(join(o.pool, "venv", "bin", "colab"))) return;
      if (!existsSync(join(o.pool, "venv", "bin", "python"))) {
        let hasVms = false;
        try { hasVms = Object.keys(JSON.parse(readFileSync(join(o.pool, "state.json"), "utf8")).vms ?? {}).length > 0; } catch {}
        if (!hasVms) return;
        ensureCli(o.pool);
      }
      reap(o.pool, o.accounts ?? [], realIo(o.pool));
      return;
    }
    throw new Error("colab-sandbox.mjs run|reap|drivemount '<json>', or drivemount-file <spec.json>");
  } catch (e) {
    say(e.message);
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
