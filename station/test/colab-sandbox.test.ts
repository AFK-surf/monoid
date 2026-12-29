// Black-box tests for the native pure-Pion `stillfail-station-pion colab-sandbox run|reap`
// subcommand (plus legacy `colab-sandbox.mjs` argv compatibility). Detailed pool/acquire/reap/
// ControlMaster unit coverage lives in pion/station-host/host_sessions/src/colab_sandbox_native_test.pion.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { NO_STATION, mbStationBinary } from "./mb-harness.ts";
import { givenElsewhere } from "./prereq.ts";

const bin = mbStationBinary();
const skip = givenElsewhere(bin, NO_STATION);
const BRIDGE_MJS = new URL("../assets/agents/sandbox-bridge.mjs", import.meta.url);
const SHM_BASE = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

let root = "";
let pool = "";
let homesDir = "";

function runCmd(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(bin!, args, { encoding: "utf8", env });
}

function makeFakeVenv(venvDir: string, colabBody = "#!/bin/sh\nexit 0\n") {
  mkdirSync(venvDir, { recursive: true });
  writeFileSync(join(venvDir, "python"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(venvDir, "python"), 0o755);
  writeFileSync(join(venvDir, "colab"), colabBody);
  chmodSync(join(venvDir, "colab"), 0o755);
}

function writeFakeBridgeSshScript(path: string, nodeExec: string, mode: "slow-recv" | "silent" | "signal-exit" | "colab-signal" | "slow-file"): string {
  const helper = `
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, basename } from "node:path";

const T = { init: 0, stdin: 1, stdinEnd: 2, signal: 3, ping: 4, prepare: 7, put: 8, want: 9, stdout: 10, stderr: 11, exit: 12, synced: 16, manifest: 17, file: 18 };
const mode = process.env.FAKE_BRIDGE_MODE;
const store = process.env.FAKE_BRIDGE_STORE || "";
const logFile = process.env.FAKE_BRIDGE_LOG || "";
const delayMs = Number(process.env.FAKE_BRIDGE_DELAY_MS || "0");
const maxFileCount = Number(process.env.FAKE_BRIDGE_DISCARD_LARGE || "0");
const sendFrame = (type, stream, payload = Buffer.alloc(0)) => {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const head = Buffer.alloc(9);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(stream, 1);
  head.writeUInt32BE(body.length, 5);
  process.stdout.write(Buffer.concat([head, body]));
};
const packed = (header, bytes = Buffer.alloc(0)) => {
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length, 0);
  return Buffer.concat([len, h, bytes]);
};
const unpacked = (payload) => {
  const n = payload.readUInt32BE(0);
  return [JSON.parse(payload.subarray(4, 4 + n).toString()), payload.subarray(4 + n)];
};

let chunks = [];
let buffered = 0;
let needHead = true;
let curType = 0;
let curStream = 0;
let curLen = 0;
let curDiscard = false;
let isRun = true;
let syncEntries = [];
const puts = [];
let totalPutBytes = 0;
let sawInit = false;
let initObj = null;
let readyWritten = false;
let processing = false;
let pingTimer = null;

if (mode !== "silent" && mode !== "slow-file") {
  pingTimer = setInterval(() => sendFrame(T.ping, 0, Buffer.alloc(0)), 5000);
  pingTimer.unref();
}

const takeBytes = (n) => {
  if (n === 0) return Buffer.alloc(0);
  if (chunks[0].length === n) {
    const out = chunks.shift();
    buffered -= n;
    return out;
  }
  if (chunks[0].length > n) {
    const out = chunks[0].subarray(0, n);
    chunks[0] = chunks[0].subarray(n);
    buffered -= n;
    return out;
  }
  const out = Buffer.allocUnsafe(n);
  let off = 0;
  while (off < n) {
    const c = chunks[0];
    const take = Math.min(c.length, n - off);
    c.copy(out, off, 0, take);
    off += take;
    buffered -= take;
    if (take === c.length) chunks.shift();
    else chunks[0] = c.subarray(take);
  }
  return out;
};

let discardSkip = 0;
let putHdrLen = -1;
let putHdr = null;
let putSha = null;
let putBodyLeft = 0;
let putBodySize = 0;

const finishSlowRecv = () => {
  if (pingTimer) clearInterval(pingTimer);
  if (logFile) {
    writeFileSync(logFile, JSON.stringify({ count: puts.length, totalPutBytes, sawInit, own: initObj?.own ?? null, puts }));
  }
  sendFrame(T.stdout, 0, Buffer.from("recv-ok:" + puts.length));
  sendFrame(T.exit, 0, JSON.stringify({ code: 0, signal: null }));
  setTimeout(() => process.exit(0), 20);
};

const handleFrame = (type, _stream, payload) => {
  if (type === T.prepare) {
    const asked = JSON.parse(payload.toString());
    syncEntries = asked.sync ?? [];
    isRun = syncEntries.some((e) => e.dir !== false);
    if (mode === "silent") {
      sendFrame(T.manifest, 0, JSON.stringify({}));
      return;
    }
    if (mode === "signal-exit") {
      sendFrame(T.manifest, 0, JSON.stringify({}));
      return;
    }
    if (mode === "colab-signal" && !isRun) {
      const man = {};
      for (const e of syncEntries) {
        const sp = join(store, basename(e.path));
        if (existsSync(sp)) {
          const b = readFileSync(sp);
          man[e.path] = { [e.path]: ["f", b.length, Date.now(), null, false] };
        } else {
          man[e.path] = {};
        }
      }
      sendFrame(T.manifest, 0, JSON.stringify(man));
      return;
    }
    if (mode === "slow-file" && !isRun) {
      const man = {};
      for (const e of syncEntries) {
        const sp = join(store, basename(e.path));
        const b = readFileSync(sp);
        man[e.path] = { [e.path]: ["f", b.length, Date.now(), null, false] };
      }
      sendFrame(T.manifest, 0, JSON.stringify(man));
      return;
    }
    const man = {};
    for (const e of syncEntries) man[e.path] = {};
    sendFrame(T.manifest, 0, JSON.stringify(man));
  } else if (type === T.want) {
    if (mode === "slow-file" && !isRun) {
      const req = JSON.parse(payload.toString());
      const sp = join(store, basename(req.path));
      const b = readFileSync(sp);
      const body = packed({ path: req.path, mtime: Date.now(), exec: false }, b);
      const head = Buffer.alloc(9);
      head.writeUInt8(T.file, 0);
      head.writeUInt32BE(0, 1);
      head.writeUInt32BE(body.length, 5);
      const full = Buffer.concat([head, body]);
      // Drip one frame across 12 chunks spaced 60ms apart (total ~720ms > silentMs=500, gap << silentMs) with zero pings.
      const step = Math.ceil(full.length / 12);
      let off = 0;
      const sendNext = () => {
        if (off >= full.length) {
          sendFrame(T.synced, 0, Buffer.alloc(0));
          setTimeout(() => process.exit(0), 20);
          return;
        }
        const next = Math.min(full.length, off + step);
        process.stdout.write(full.subarray(off, next));
        off = next;
        setTimeout(sendNext, 60);
      };
      sendNext();
      return;
    }
    if (mode === "colab-signal" && !isRun) {
      const req = JSON.parse(payload.toString());
      const sp = join(store, basename(req.path));
      if (existsSync(sp)) {
        const b = readFileSync(sp);
        sendFrame(T.file, 0, packed({ path: req.path, mtime: Date.now(), exec: false }, b));
      }
    }
  } else if (type === T.synced) {
    if (mode === "slow-file") return;
    if (mode === "colab-signal" && !isRun) {
      sendFrame(T.synced, 0, Buffer.alloc(0));
      setTimeout(() => process.exit(0), 20);
    }
  } else if (type === T.init) {
    sawInit = true;
    initObj = JSON.parse(payload.toString());
    if (mode === "silent") return;
    if (mode === "signal-exit") {
      if (pingTimer) clearInterval(pingTimer);
      sendFrame(T.exit, 0, JSON.stringify({ code: null, signal: "SIGTERM" }));
      setTimeout(() => process.exit(0), 20);
      return;
    }
    if (mode === "colab-signal" && isRun) {
      if (!readyWritten && logFile) {
        readyWritten = true;
        mkdirSync(store, { recursive: true });
        writeFileSync(logFile + ".ready", "ready");
        sendFrame(T.stdout, 0, Buffer.from("READY\\n"));
      }
      return;
    }
    finishSlowRecv();
  } else if (type === T.signal) {
    if (mode === "colab-signal") {
      if (pingTimer) clearInterval(pingTimer);
      const sigName = payload.toString();
      writeFileSync(join(store, "sig.txt"), sigName);
      writeFileSync(join(store, "out.txt"), "after-" + sigName);
      sendFrame(T.stdout, 0, Buffer.from("handled-" + sigName));
      sendFrame(T.exit, 0, JSON.stringify({ code: 0, signal: null }));
      setTimeout(() => process.exit(0), 20);
    }
  }
};

const drain = () => {
  if (processing) return;
  processing = true;
  try {
    while (true) {
      if (needHead) {
        if (buffered < 9) break;
        const head = takeBytes(9);
        curType = head.readUInt8(0);
        curStream = head.readUInt32BE(1);
        curLen = head.readUInt32BE(5);
        needHead = false;
        if (curType === T.put) {
          curDiscard = true;
          putHdrLen = -1;
          putHdr = null;
          putSha = maxFileCount > 0 ? null : createHash("sha256");
          putBodyLeft = curLen;
          putBodySize = 0;
        } else {
          curDiscard = false;
        }
      }
      if (curDiscard) {
        if (putHdrLen < 0) {
          if (buffered < 4) break;
          putHdrLen = takeBytes(4).readUInt32BE(0);
          putBodyLeft -= 4;
        }
        if (putHdr === null) {
          if (buffered < putHdrLen) break;
          putHdr = JSON.parse(takeBytes(putHdrLen).toString());
          putBodyLeft -= putHdrLen;
          putBodySize = putBodyLeft;
        }
        while (putBodyLeft > 0 && buffered > 0) {
          const c = chunks[0];
          const take = Math.min(c.length, putBodyLeft);
          const part = take === c.length ? chunks.shift() : c.subarray(0, take);
          if (take < c.length) chunks[0] = c.subarray(take);
          buffered -= take;
          putBodyLeft -= take;
          if (putSha) putSha.update(part);
        }
        if (putBodyLeft === 0) {
          totalPutBytes += putBodySize;
          puts.push({ path: basename(putHdr.path), size: putBodySize, sha: putSha ? putSha.digest("hex") : "discarded" });
          needHead = true;
          curDiscard = false;
        } else {
          break;
        }
      } else {
        if (buffered < curLen) break;
        const payload = takeBytes(curLen);
        needHead = true;
        handleFrame(curType, curStream, payload);
      }
    }
  } finally {
    processing = false;
  }
  if (delayMs > 0) {
    process.stdin.pause();
    setTimeout(() => process.stdin.resume(), delayMs);
  }
};

process.stdin.on("data", (chunk) => {
  chunks.push(chunk);
  buffered += chunk.length;
  drain();
});
process.stdin.on("end", () => {
  if (mode === "silent") return;
  if (mode === "colab-signal" && isRun) return;
});
`;
  const jsPath = path + ".mjs";
  writeFileSync(jsPath, helper);
  writeFileSync(
    path,
    `#!/bin/sh
case "$1" in
  -O)
    shift; op="$1"; shift; sock=""
    while [ $# -gt 0 ]; do
      if [ "$1" = "-S" ]; then sock="$2"; shift 2; else shift; fi
    done
    if [ "$op" = "check" ]; then [ -e "$sock" ] && exit 0 || exit 255; fi
    if [ "$op" = "exit" ]; then rm -f "$sock"; exit 0; fi
    exit 0 ;;
  -M)
    for a do
      case "$a" in ControlPath=*) : > "\${a#ControlPath=}" ;; esac
    done
    exit 0 ;;
esac
exec ${JSON.stringify(nodeExec)} ${JSON.stringify(jsPath)}
`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe("native colab-sandbox CLI", { skip }, () => {
  beforeEach(() => {
    root = mkdtempSync(join(SHM_BASE, "colab-native-cli-"));
    pool = join(root, "pool");
    homesDir = join(root, "homes");
    mkdirSync(pool, { recursive: true });
    mkdirSync(homesDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("reap succeeds with no Node on PATH when venv is absent or state has no VMs", () => {
    const emptyBin = join(root, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    const env = { HOME: root, TMPDIR: root, PATH: emptyBin };

    const r1 = runCmd(["colab-sandbox", "reap", JSON.stringify({ pool, accounts: [] })], env);
    assert.equal(r1.status, 0, r1.stderr);

    // Legacy colab-sandbox.mjs argv path remains accepted during upgrade transitions.
    const r2 = runCmd(["/legacy/app/station/colab-sandbox.mjs", "reap", JSON.stringify({ pool, accounts: [] })], env);
    assert.equal(r2.status, 0, r2.stderr);

    // Missing python with empty vms exits 0 without touching Node or installing venv.
    mkdirSync(join(pool, "venv", "bin"), { recursive: true });
    writeFileSync(join(pool, "venv", "bin", "colab"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(pool, "venv", "bin", "colab"), 0o755);
    writeFileSync(join(pool, "state.json"), JSON.stringify({ vms: {}, queue: [], refused: {} }));
    const r3 = runCmd(["colab-sandbox", "reap", JSON.stringify({ pool, accounts: [] })], env);
    assert.equal(r3.status, 0, r3.stderr);
  });

  test("reap stops an idle VM and removes its record file via fake colab CLI with zero Node dependency", () => {
    const venvBin = join(pool, "venv", "bin");
    const vmsDir = join(pool, "vms");
    const acctHome = join(homesDir, "a");
    const authFile = join(acctHome, "colab-auth.json");
    const logFile = join(root, "colab.log");
    mkdirSync(vmsDir, { recursive: true });
    mkdirSync(acctHome, { recursive: true });
    writeFileSync(authFile, JSON.stringify({ token: "t", refresh_token: "r" }));

    makeFakeVenv(
      venvBin,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${logFile}'
case " $* " in
  *" stop "*) printf '[colab] Session terminated.\\n'; exit 0 ;;
  *" sessions "*) printf '[colab] No active sessions found on server.\\n'; exit 0 ;;
esac
exit 1
`,
    );

    const vm = "g4-deadbeef";
    writeFileSync(join(vmsDir, `${vm}.json`), JSON.stringify({ [vm]: { endpoint: "m-1" } }));
    writeFileSync(
      join(pool, "state.json"),
      JSON.stringify({
        vms: { [vm]: { account: "a", gpu: "G4", state: "ready", holder: null, chat: "s1", ws: "", used: 1 } },
        queue: [],
        refused: {},
      }),
    );

    const emptyBin = join(root, "no-node-bin");
    mkdirSync(emptyBin, { recursive: true });
    const r = runCmd(
      ["colab-sandbox", "reap", JSON.stringify({ pool, accounts: [{ id: "a", authFile }] })],
      { HOME: root, TMPDIR: root, PATH: emptyBin },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(vmsDir, `${vm}.json`)), false);
    const st = JSON.parse(readFileSync(join(pool, "state.json"), "utf8"));
    assert.deepEqual(st.vms, {});
    assert.match(readFileSync(logFile, "utf8"), /stop -s g4-deadbeef/);
  });

  test("run validates GPU, accounts, and pool, and unknown modes fail cleanly", () => {
    const badMode = runCmd(["colab-sandbox", "bogus", "{}"]);
    assert.equal(badMode.status, 1);
    assert.match(badMode.stderr, /colab-sandbox run\|reap/);

    const badGpu = runCmd(["colab-sandbox", "run", JSON.stringify({ pool, gpu: "V100", accounts: [] })]);
    assert.equal(badGpu.status, 1);
    assert.match(badGpu.stderr, /no GPU V100 at Colab/);

    const missingPool = runCmd(["colab-sandbox", "reap", JSON.stringify({ accounts: [] })]);
    assert.equal(missingPool.status, 1);
    assert.match(missingPool.stderr, /missing Colab pool path/);

    const badJson = runCmd(["colab-sandbox", "run", "{broken"]);
    assert.equal(badJson.status, 1);
    assert.match(badJson.stderr, /invalid spec JSON/);

    // P2-6: with healthy fake venv, empty or malformed accounts fail specifically on account validation.
    makeFakeVenv(join(pool, "venv", "bin"));
    writeFileSync(join(pool, "id_ed25519"), "fake-key");
    const noAccts = runCmd(["colab-sandbox", "run", JSON.stringify({ pool, gpu: "G4", accounts: [] })]);
    assert.equal(noAccts.status, 1);
    assert.match(noAccts.stderr, /no Google Colab account/);

    const malformedAccts = runCmd([
      "colab-sandbox",
      "run",
      JSON.stringify({ pool, gpu: "G4", accounts: [{ id: "only-id" }, { authFile: "/tmp/no-id" }] }),
    ]);
    assert.equal(malformedAccts.status, 1);
    assert.match(malformedAccts.stderr, /no Google Colab account/);
  });

  test("sandbox-bridge streams >64 MiB (72 x 1 MiB) and 2500 small files under slow fake ssh without dropping INIT", () => {
    const appDir = join(root, "app");
    const bridgePath = join(appDir, "sandbox-bridge.mjs");
    mkdirSync(appDir, { recursive: true });
    copyFileSync(BRIDGE_MJS, bridgePath);
    const fakeSsh = writeFakeBridgeSshScript(join(root, "fake-ssh"), process.execPath, "slow-recv");

    // (a) 72 x 1 MiB files (> 64 MiB STS_STDIN_QUEUE_MAX) under throttled stdin reads.
    const bigDir = join(root, "big-sync");
    mkdirSync(bigDir, { recursive: true });
    const wantBig = new Map<string, string>();
    for (let i = 0; i < 72; i++) {
      const name = `f-${String(i).padStart(3, "0")}.bin`;
      const buf = Buffer.alloc(1024 * 1024, (i * 17 + 3) & 0xff);
      buf.writeInt32BE(i, 0);
      writeFileSync(join(bigDir, name), buf);
      wantBig.set(name, createHash("sha256").update(buf).digest("hex"));
    }
    const bigLog = join(root, "big-log.json");
    const bigSpec = {
      ssh: [fakeSsh],
      root: { path: root },
      dirs: [bigDir],
      sync: [{ path: bigDir, mode: "whole", back: false, dir: true }],
      program: "/bin/sh",
      args: ["-c", "true"],
      cwd: bigDir,
      own: "all",
    };
    const rBig = runCmd([bridgePath, "host", JSON.stringify(bigSpec)], {
      ...process.env,
      FAKE_BRIDGE_MODE: "slow-recv",
      FAKE_BRIDGE_LOG: bigLog,
      FAKE_BRIDGE_DELAY_MS: "2",
    });
    assert.equal(rBig.status, 0, rBig.stderr);
    assert.match(rBig.stdout, /recv-ok:72/);
    const bigRes = JSON.parse(readFileSync(bigLog, "utf8"));
    assert.equal(bigRes.sawInit, true);
    assert.equal(bigRes.own, "all");
    assert.equal(bigRes.count, 72);
    assert.equal(bigRes.totalPutBytes, 72 * 1024 * 1024);
    for (const p of bigRes.puts) {
      assert.equal(p.sha, wantBig.get(p.path), `sha mismatch for ${p.path}`);
    }
    rmSync(bigDir, { recursive: true, force: true });

    // (b) 2500 small files under slow fake ssh without dropping INIT or hanging.
    const smallDir = join(root, "small-sync");
    mkdirSync(smallDir, { recursive: true });
    for (let i = 0; i < 2500; i++) {
      writeFileSync(join(smallDir, `s-${String(i).padStart(4, "0")}.txt`), `row-${i}\n`);
    }
    const smallLog = join(root, "small-log.json");
    const smallSpec = {
      ssh: [fakeSsh],
      root: { path: root },
      dirs: [smallDir],
      sync: [{ path: smallDir, mode: "whole", back: false, dir: true }],
      program: "/bin/sh",
      args: ["-c", "true"],
      cwd: smallDir,
    };
    const rSmall = runCmd([bridgePath, "host", JSON.stringify(smallSpec)], {
      ...process.env,
      FAKE_BRIDGE_MODE: "slow-recv",
      FAKE_BRIDGE_LOG: smallLog,
      FAKE_BRIDGE_DELAY_MS: "1",
    });
    assert.equal(rSmall.status, 0, rSmall.stderr);
    const smallRes = JSON.parse(readFileSync(smallLog, "utf8"));
    assert.equal(smallRes.sawInit, true);
    assert.equal(smallRes.own, null);
    assert.equal(smallRes.count, 2500);
    rmSync(smallDir, { recursive: true, force: true });

    // (c) Over SBX_MAX_PUSH (512 MiB) using 9 sparse 60 MiB files logs the exact overflow line.
    const overDir = join(root, "over-sync");
    mkdirSync(overDir, { recursive: true });
    for (let i = 0; i < 9; i++) {
      const fp = join(overDir, `sparse-${i}.bin`);
      const fd = openSync(fp, "w");
      try {
        ftruncateSync(fd, 60 * 1024 * 1024);
      } finally {
        closeSync(fd);
      }
    }
    const overLog = join(root, "over-log.json");
    const overSpec = {
      ssh: [fakeSsh],
      root: { path: root },
      dirs: [overDir],
      sync: [{ path: overDir, mode: "whole", back: false, dir: true }],
      program: "/bin/sh",
      args: ["-c", "true"],
      cwd: overDir,
    };
    const rOver = runCmd([bridgePath, "host", JSON.stringify(overSpec)], {
      ...process.env,
      FAKE_BRIDGE_MODE: "slow-recv",
      FAKE_BRIDGE_LOG: overLog,
      FAKE_BRIDGE_DISCARD_LARGE: "1",
    });
    assert.equal(rOver.status, 0, rOver.stderr);
    assert.match(rOver.stderr, /sandbox: over 536870912 bytes to copy there; .+sparse-\d+\.bin and what follows left out/);
    const overRes = JSON.parse(readFileSync(overLog, "utf8"));
    assert.equal(overRes.sawInit, true);
    assert.equal(overRes.count, 8);
    rmSync(overDir, { recursive: true, force: true });
  });

  test("sandbox-bridge enforces silentMs timeout and maps signal exit to 128", () => {
    const appDir = join(root, "app");
    const bridgePath = join(appDir, "sandbox-bridge.mjs");
    mkdirSync(appDir, { recursive: true });
    copyFileSync(BRIDGE_MJS, bridgePath);
    const fakeSsh = writeFakeBridgeSshScript(join(root, "fake-ssh-ctl"), process.execPath, "silent");
    const workDir = join(root, "work-ctl");
    mkdirSync(workDir, { recursive: true });

    const t0 = Date.now();
    const rSilent = runCmd(
      [
        bridgePath,
        "host",
        JSON.stringify({
          ssh: [fakeSsh],
          root: { path: root },
          dirs: [workDir],
          sync: [{ path: workDir, mode: "whole", back: false, dir: true }],
          program: "/bin/sh",
          args: ["-c", "sleep 60"],
          cwd: workDir,
          silentMs: 250,
        }),
      ],
      { ...process.env, FAKE_BRIDGE_MODE: "silent" },
    );
    const elapsed = Date.now() - t0;
    assert.equal(rSilent.status, 75, `expected LOST_EXIT 75, got ${rSilent.status}: ${rSilent.stderr}`);
    assert.ok(elapsed < 5000, `expected silentMs kill well under 5s, took ${elapsed}ms`);

    const rSigExit = runCmd(
      [
        bridgePath,
        "host",
        JSON.stringify({
          ssh: [fakeSsh],
          root: { path: root },
          dirs: [workDir],
          sync: [{ path: workDir, mode: "whole", back: false, dir: true }],
          program: "/bin/sh",
          args: ["-c", "true"],
          cwd: workDir,
        }),
      ],
      { ...process.env, FAKE_BRIDGE_MODE: "signal-exit" },
    );
    assert.equal(rSigExit.status, 128, rSigExit.stderr);
  });

  test("colab-sandbox run forwards SIGTERM over SBX_T_SIGNAL, runs back, and clears VM holder", { timeout: 30_000 }, async () => {
    const appDir = join(root, "app");
    const bridgePath = join(appDir, "sandbox-bridge.mjs");
    const fakeBin = join(root, "sig-bin");
    const store = join(root, "remote-store");
    const workDir = join(root, "sig-work");
    const acctHome = join(homesDir, "sig-a");
    const authFile = join(acctHome, "colab-auth.json");
    const sigLog = join(root, "sig-log");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(store, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(acctHome, { recursive: true });
    copyFileSync(BRIDGE_MJS, bridgePath);
    writeFileSync(authFile, JSON.stringify({ token: "tok", refresh_token: "ref" }));
    writeFileSync(join(pool, "id_ed25519"), "fake-key");
    makeFakeVenv(
      join(pool, "venv", "bin"),
      `#!/bin/sh
case " $* " in
  *" new "*) printf '[colab] Session READY.\\n'; exit 0 ;;
esac
exit 0
`,
    );
    writeFakeBridgeSshScript(join(fakeBin, "ssh"), process.execPath, "colab-signal");

    const spec = {
      pool,
      data: root,
      gpu: "G4",
      chat: "sig-chat",
      ws: "",
      bridge: bridgePath,
      cwd: workDir,
      command: "sleep 60",
      back: ["out.txt"],
      accounts: [{ id: "sig-a", authFile }],
    };
    const child = spawn(bin!, ["colab-sandbox", "run", JSON.stringify(spec)], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${fakeBin}:/usr/bin:/bin`,
        HOME: root,
        TMPDIR: root,
        FAKE_BRIDGE_MODE: "colab-signal",
        FAKE_BRIDGE_STORE: store,
        FAKE_BRIDGE_LOG: sigLog,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    const readyFile = sigLog + ".ready";
    const ready = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
      child.stdout.on("data", () => { if (stdout.includes("READY\n")) done(true); });
      child.once("close", () => done(existsSync(readyFile)));
    });
    assert.equal(ready && existsSync(readyFile), true, `remote never became ready; stderr=${stderr}`);

    // Send SIGTERM to the task's process group (just like station stop does).
    process.kill(-child.pid!, "SIGTERM");
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code));
    });
    assert.equal(exitCode, 0, `expected graceful exit 0, got ${exitCode}; stdout=${stdout} stderr=${stderr}`);
    assert.equal(readFileSync(join(store, "sig.txt"), "utf8"), "SIGTERM");
    assert.equal(readFileSync(join(workDir, "out.txt"), "utf8"), "after-SIGTERM");
    const st = JSON.parse(readFileSync(join(pool, "state.json"), "utf8"));
    const vms = Object.values(st.vms) as any[];
    assert.equal(vms.length, 1);
    assert.equal(vms[0].holder, null, "VM holder must be released after SIGTERM + back");
  });

  test("sandbox-bridge keeps a slow chunked FILE frame alive past silentMs", { timeout: 15_000 }, () => {
    const appDir = join(root, "app");
    const bridgePath = join(appDir, "sandbox-bridge.mjs");
    const store = join(root, "slow-file-store");
    const workDir = join(root, "slow-file-work");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(store, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    copyFileSync(BRIDGE_MJS, bridgePath);
    const body = Buffer.alloc(64 * 1024);
    for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
    const expectedSha = createHash("sha256").update(body).digest("hex");
    writeFileSync(join(store, "result.bin"), body);
    const fakeSsh = writeFakeBridgeSshScript(join(root, "fake-ssh-slow-file"), process.execPath, "slow-file");
    const t0 = Date.now();
    const r = runCmd(
      [
        bridgePath,
        "host",
        JSON.stringify({
          ssh: [fakeSsh],
          root: { path: root },
          dirs: [workDir],
          sync: [{ path: join(workDir, "result.bin"), mode: "whole", push: false, dir: false }],
          silentMs: 500,
        }),
      ],
      { ...process.env, FAKE_BRIDGE_MODE: "slow-file", FAKE_BRIDGE_STORE: store },
    );
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 0, r.stderr);
    assert.ok(elapsed >= 500, `expected chunked transfer past silentMs=500, finished in ${elapsed}ms`);
    const gotSha = createHash("sha256").update(readFileSync(join(workDir, "result.bin"))).digest("hex");
    assert.equal(gotSha, expectedSha);
  });

  test("colab-sandbox run keeps VM record when colab new is signaled after writing vm file and reap stops it", { timeout: 30_000 }, async () => {
    const appDir = join(root, "app");
    const bridgePath = join(appDir, "sandbox-bridge.mjs");
    const acctHome = join(homesDir, "new-sig-a");
    const authFile = join(acctHome, "colab-auth.json");
    const workDir = join(root, "new-sig-work");
    const logFile = join(root, "new-sig-colab.log");
    const sshFlag = join(root, "ssh-was-called");
    const fakeBin = join(root, "new-sig-bin");
    const markerDir = join(root, "markers");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(acctHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(markerDir, { recursive: true });
    copyFileSync(BRIDGE_MJS, bridgePath);
    writeFileSync(authFile, JSON.stringify({ token: "tok", refresh_token: "ref" }));
    writeFileSync(join(pool, "id_ed25519"), "fake-key");
    writeFileSync(join(fakeBin, "ssh"), `#!/bin/sh\n: > '${sshFlag}'\nexit 1\n`);
    chmodSync(join(fakeBin, "ssh"), 0o755);

    const waitForFile = (file: string, child: ReturnType<typeof spawn>) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        const watcher = watch(markerDir, () => {
          if (existsSync(file)) done(true);
        });
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          watcher.close();
          resolve(ok);
        };
        if (existsSync(file)) { done(true); return; }
        child.once("close", () => done(existsSync(file)));
      });

    // (a) colab new writes vms/<vm>.json, signals parent SIGTERM, and dies from SIGTERM -> starting VM retained, reap stops it.
    const startedA = join(markerDir, "started-a");
    const goA = join(markerDir, "go-a");
    makeFakeVenv(
      join(pool, "venv", "bin"),
      `#!/bin/sh
cfg=""; vm=""; prev=""
for a do
  if [ "$prev" = "--config" ]; then cfg="$a"; fi
  if [ "$prev" = "-s" ]; then vm="$a"; fi
  prev="$a"
done
printf '%s\\n' "$*" >> '${logFile}'
case " $* " in
  *" new "*)
    printf '{"%s":{"endpoint":"m-sig"}}\\n' "$vm" > "$cfg"
    : > '${startedA}'
    while [ ! -e '${goA}' ]; do sleep 0.02; done
    sleep 0.1
    kill -TERM $$ ;;
  *" stop "*) printf '[colab] Session terminated.\\n'; exit 0 ;;
  *" sessions "*) printf '[colab] No active sessions found on server.\\n'; exit 0 ;;
esac
exit 1
`,
    );
    const spec = {
      pool,
      data: root,
      gpu: "G4",
      chat: "new-sig-chat",
      ws: "",
      bridge: bridgePath,
      cwd: workDir,
      command: "true",
      accounts: [{ id: "new-sig-a", authFile }],
    };
    const childA = spawn(bin!, ["colab-sandbox", "run", JSON.stringify(spec)], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin`, HOME: root, TMPDIR: root },
    });
    let errA = "";
    childA.stderr.on("data", (d) => (errA += d.toString()));
    assert.equal(await waitForFile(startedA, childA), true, `colab new (a) never started; stderr=${errA}`);
    process.kill(childA.pid!, "SIGTERM");
    writeFileSync(goA, "go");
    const codeA = await new Promise<number | null>((resolve) => childA.on("close", resolve));
    assert.equal(codeA, 143, `expected exit 143 when colab new died on SIGTERM; stderr=${errA}`);
    const stA = JSON.parse(readFileSync(join(pool, "state.json"), "utf8"));
    const vmNamesA = Object.keys(stA.vms);
    assert.equal(vmNamesA.length, 1, `expected starting VM retained: ${JSON.stringify(stA)}`);
    const vmA = vmNamesA[0]!;
    assert.equal(stA.vms[vmA].state, "starting");
    assert.equal(existsSync(join(pool, "vms", `${vmA}.json`)), true);
    const rReap = runCmd(["colab-sandbox", "reap", JSON.stringify({ pool, accounts: [{ id: "new-sig-a", authFile }] })], {
      ...process.env,
      PATH: `${fakeBin}:/usr/bin:/bin`,
      HOME: root,
      TMPDIR: root,
    });
    assert.equal(rReap.status, 0, rReap.stderr);
    assert.match(readFileSync(logFile, "utf8"), new RegExp(`stop -s ${vmA}`));
    assert.equal(existsSync(join(pool, "vms", `${vmA}.json`)), false);
    assert.deepEqual(JSON.parse(readFileSync(join(pool, "state.json"), "utf8")).vms, {});

    // (b) colab new runs in its own pgid so parent -pgid SIGTERM does not abort it after writing vms/<vm>.json before exiting 0.
    const readyB = join(markerDir, "ready-b");
    const goB = join(markerDir, "go-b");
    makeFakeVenv(
      join(pool, "venv", "bin"),
      `#!/bin/sh
cfg=""; vm=""; prev=""
for a do
  if [ "$prev" = "--config" ]; then cfg="$a"; fi
  if [ "$prev" = "-s" ]; then vm="$a"; fi
  prev="$a"
done
case " $* " in
  *" new "*)
    printf '{"%s":{"endpoint":"m-pgid"}}\\n' "$vm" > "$cfg"
    : > '${readyB}'
    while [ ! -e '${goB}' ]; do sleep 0.02; done
    printf '[colab] Session READY.\\n'
    exit 0 ;;
esac
exit 0
`,
    );
    const childB = spawn(bin!, ["colab-sandbox", "run", JSON.stringify(spec)], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin`, HOME: root, TMPDIR: root },
    });
    let errB = "";
    childB.stderr.on("data", (d) => (errB += d.toString()));
    assert.equal(await waitForFile(readyB, childB), true, `colab new (b) never wrote vm file; stderr=${errB}`);
    process.kill(-childB.pid!, "SIGTERM");
    writeFileSync(goB, "go");
    const codeB = await new Promise<number | null>((resolve) => childB.on("close", resolve));
    assert.equal(codeB, 143, `expected exit 143 after signaled colab new completed; stderr=${errB}`);
    assert.equal(existsSync(sshFlag), false, "ssh must not run after SIGTERM");
    const stB = JSON.parse(readFileSync(join(pool, "state.json"), "utf8"));
    const vmNamesB = Object.keys(stB.vms);
    assert.equal(vmNamesB.length, 1);
    assert.equal(stB.vms[vmNamesB[0]!].state, "ready");
    assert.equal(stB.vms[vmNamesB[0]!].holder, null);
    assert.equal(existsSync(join(pool, "vms", `${vmNamesB[0]!}.json`)), true);
  });
});
