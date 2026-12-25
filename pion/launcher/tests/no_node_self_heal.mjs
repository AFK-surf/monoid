// On Linux, scripts/isolated.sh owns PID 1. On macOS, require CI_RUNNER_ENVIRONMENT=github-hosted.
// The station stand-in uses only sh and the real launcher control socket, even from a saved slot.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unwatchFile, watch, watchFile, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { bundledInstallScript } from "../../../cloud/src/install.ts";

if (process.platform === "linux") {
  assert.equal(process.ppid, 1);
} else if (process.platform === "darwin") {
  assert.equal(process.env.CI_RUNNER_ENVIRONMENT, "github-hosted");
} else {
  assert.fail(`unsupported platform for no-Node self-heal test: ${process.platform}`);
}
const root = realpathSync(mkdtempSync(tmpdir() + "/launcher-heal-"));
const platform = (process.platform === "darwin" ? "darwin-" : "linux-") + process.arch;
const binary = "station/stillfail-station-pion";
const launcher = "mesh/target/release/stillfail-station";
const updater = process.env.STILLFAIL_UPDATER_TEST_BIN;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
const key = sha(raw).slice(0, 16);
const installer = bundledInstallScript("en");
function put(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file + ".new", text, { mode: 0o755 });
  renameSync(file + ".new", file);
}
function read(path) {
  try { return readFileSync(path, "utf8").trim(); }
  catch (e) { if (e.code !== "ENOENT") throw e; return ""; }
}
const engine = `#!/bin/sh
build=$(cat "$(dirname "$0")/../BUILD") || exit 1
if [ "$1" = --version ]; then
  echo "stillfail-station-pion 0.1.$build roles:whole commands:status"
  exit 0
fi
echo "$build" >> "$HOME/starts"
[ ! -f "$HOME/crash-$build" ] || exit 1
echo '{"ready":true,"version":"0.1.'"$build"'"}' >&5
echo '{"serving":"admin","port":1}' >&5
echo '{"serving":"mcp","port":2}' >&5
while read -r op <&5; do
  case "$op" in
    *stop*|*handover*) exit 0 ;;
    *drain*) exit 1 ;;
  esac
done
`;
function release(app, n) {
  put(app + "/BUILD", n + "\n");
  put(app + "/VERSION", "0.1." + n);
  put(app + "/" + binary, engine);
  put(app + "/bin/install.en.sh", installer);
  mkdirSync(dirname(app + "/" + launcher), { recursive: true });
  copyFileSync(process.argv[2], app + "/" + launcher);
  const dest = app + "/station/stillfail-updater";
  if (updater) copyFileSync(updater, dest);
  else copyFileSync(import.meta.dirname + "/fixture-updater.mjs", dest);
  assert(!existsSync(app + "/node") && !existsSync(app + "/station/main.js"));
}

function signed(build, tar, corrupt) {
  const artifact = { sha256: sha(tar), size: tar.length, nodeSha256: "0".repeat(64) };
  const words = Buffer.from(JSON.stringify({ kind: "stillfail-station-release", version: "0.1." + build,
    build, commit: "deadbeef1234", node: "", builds: { [platform]: artifact } }));
  const signature = sign(null, words, privateKey);
  if (corrupt) signature[0] ^= 1;
  return JSON.stringify({ key, signature: signature.toString("base64"), release: words.toString("base64") });
}

async function scenario(n) {
  const data = root + "/" + n, app = data + "/app", run = data + "/run/";
  const latch = run + "engine-circuit-breaker.json";
  const json = path => JSON.parse(read(path) || "{}");
  const station = () => json(run + "station.json");
  const events = () => read(run + "launcher-events.jsonl").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const starts = () => read(data + "/starts").split("\n");
  const crash = build => put(data + "/crash-" + build, "1");
  mkdirSync(run + "pion-last-good", { recursive: true });
  // Pair fs.watch with fs.watchFile (as e2e/move.ts does) so macOS FSEvents startup cannot drop writes.
  const watchedFiles = [
    run + "pion-last-good/meta.json",
    run + "station.json",
    run + "launcher-events.jsonl",
    run + "drained",
    run + "update.exit",
  ];
  const pending = new Set();
  const notify = () => { for (const fn of [...pending]) fn(); };
  for (const file of watchedFiles) watchFile(file, { persistent: false, interval: 50 }, notify);
  put(data + "/config.json", '{"engine":"pion","http":{"port":0}}');
  const checks = [];
  let server, child, done, log = "", requests = 0, downloads = 0, origin = "";
  if (n === 4 || n === 5) {
    release(data + "/stillfail", 16819);
    const tar = execFileSync("tar", ["-C", data, "-czf", "-", "stillfail"], { maxBuffer: 32 << 20 });
    server = createServer((req, res) => {
      if (req.url === "/releases/station.json") {
        checks.push(performance.now());
        requests++;
        res.end(n === 5 ? signed(16818, tar, false) : signed(requests <= 3 ? 16818 : 16819, tar, requests === 4));
      } else if (req.url === "/releases/station/archive/stable/16819-" + sha(tar) + "-" + platform + ".tar.gz") {
        assert(requests >= 5);
        downloads++;
        res.end(tar);
      } else res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
    put(data + "/mesh/cloud.json", JSON.stringify({ origin }));
  }
  function start() {
    child = spawn(app + "/" + launcher, ["run", "--app", app, "--data", data, "--port", "0"], {
      env: { HOME: data, PATH: process.env.PATH, TMPDIR: data, STILLFAIL_CONTAINER: "1", STILLFAIL_NO_RESCUE: "1",
        STILLFAIL_RELEASE_KEYS: raw.toString("base64"), NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", TEST_ORIGIN: origin,
        STILLFAIL_LAUNCHER_TIMES: n === 5
          ? "backoff=10,backoff_max=20,stable=200,heal_backoff=50,heal_backoff_max=160,heal_retry=500,heal_retry_max=2000"
          : "backoff=10,backoff_max=20,stable=30,heal_backoff=50,heal_backoff_max=160,heal_retry=600000" },
    });
    assert(child.pid > 1);
    child.stderr.on("data", b => { log += b; });
    done = once(child, "close");
  }
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (done) assert.deepEqual(await done, [0, null]);
  }
  function expect(label, predicate) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const watchers = [run, run + "pion-last-good"].map(dir => watch(dir, check));
      const timeout = AbortSignal.timeout(15000);
      timeout.onabort = () => finish(new Error(label));
      const active = child;
      active.once("exit", died);
      function died() { finish(new Error("launcher exited before " + label)); }
      function finish(error) {
        if (settled) return;
        settled = true;
        timeout.onabort = null;
        pending.delete(check);
        active.off("exit", died);
        for (const watcher of watchers) watcher.close();
        if (error) reject(error); else resolve();
      }
      function check() {
        try { if (predicate()) finish(); } catch (e) { finish(e); }
      }
      pending.add(check);
      check();
    });
  }
  try {
    if (n === 1) {
      put(run + "pion-last-good/stillfail-station-pion", engine);
      put(run + "pion-last-good/meta.json", '{"version":"0.1.16157","stamp":"legacy"}');
    } else {
      release(app, 16817);
      start();
      await expect("saved 16817", () => json(run + "pion-last-good/meta.json").version === "0.1.16817");
      await stop();
    }
    release(app, 16818);
    if (n !== 2) crash(16818);
    if (n === 4 || n === 5) crash(16817);
    start();
    if (n === 2) {
      await expect("rotated", () => json(run + "pion-last-good/meta.json").version === "0.1.16818");
      assert.equal(read(run + "pion-last-good-prev/BUILD"), "16817");
      crash(16818);
      child.kill("SIGUSR1");
    }
    if (n === 2 || n === 3) {
      await expect("previous serving", () => station().pid === child.pid && station().version === "0.1.16817");
      assert.equal(json(latch).fallbackEngine, "pion-prev");
      assert.deepEqual(starts(), ["16817", "16818", "16818", "16818", "16817"]);
    } else {
      await expect("waiting", () => events().some(e => e.kind === "engine_self_heal_waiting"));
      assert.equal(json(latch).fallbackEngine, "none");
      assert.equal(station().pid, child.pid);
      if (n === 1) {
        child.kill("SIGUSR1");
        await expect("idle drain", () => read(run + "drained") === "0");
        await expect("backoff", () => events().filter(e => e.kind === "engine_self_heal_waiting").length >= 2);
        assert.deepEqual(starts(), ["16818", "16818", "16818"]);
      } else if (n === 5) {
        const initial = ["16817", "16818", "16818", "16818", "16817", "16817", "16817"];
        const breaker = read(latch);
        await expect("first trial failed", () => events().some(e => e.kind === "engine_self_heal_retry_failed"));
        const first = events();
        assert(first.some(e => e.kind === "engine_self_heal_checked" && e.update === false));
        const trial = first.findIndex(e => e.kind === "engine_self_heal_retrying");
        assert(trial >= 0 && first.slice(trial).some(e => e.kind === "node_crashed" && e.engine === "pion"));
        const failure = first.find(e => e.kind === "engine_self_heal_retry_failed");
        assert.equal(failure.delayMs, 1000);
        assert.deepEqual(starts(), [...initial, "16818"]);
        assert.equal(read(latch), breaker);
        rmSync(data + "/crash-16818");
        await expect("same release serving", () => station().version === "0.1.16818");
        assert.equal(read(latch), breaker);
        await expect("stable trial", () => events().some(e => e.kind === "engine_self_heal_recovered" && e.pionVersion === "0.1.16818"));
        const trials = events().filter(e => e.kind === "engine_self_heal_retrying");
        assert.equal(trials.length, 2);
        assert(trials[1].at - trials[0].at >= failure.delayMs - 1);
        assert.deepEqual(starts(), [...initial, "16818", "16818"]);
        assert(!existsSync(latch));
        assert.equal(station().pid, child.pid);
        assert(station().startedAt > 0 && station().version === "0.1.16818");
        assert(requests > 0);
        assert.equal(downloads, 0);
      } else {
        await expect("bad signature rejected", () => requests === 4 && events().some(e => e.kind === "engine_self_heal_failed"));
        assert.equal(downloads, 0);
        for (const [i, ms] of [100, 160, 160].entries()) assert(checks[i + 1] - checks[i] >= ms - 1);
        assert.equal(json(latch).fallbackEngine, "none");
        const waits = events().filter(e => e.kind === "engine_self_heal_waiting");
        assert.deepEqual(waits.slice(0, 4).map(e => e.delayMs), [50, 100, 160, 160]);
        assert.equal(events().filter(e => e.kind === "engine_self_heal_checked").length, 3);
        await expect("installer exit", () => read(run + "update.exit") !== "");
        assert.equal(read(run + "update.exit"), "0");
        assert.equal(station().version, "0.1.16819");
        assert.equal(station().pid, child.pid);
        assert(station().startedAt > 0 && !existsSync(latch));
        assert.equal(downloads, 1);
        assert.equal(read(app + "/BUILD"), "16819");
        assert.deepEqual(starts(), ["16817", "16818", "16818", "16818", "16817", "16817", "16817", "16819"]);
      }
    }
    assert.equal(child.exitCode, null);
    await stop();
    assert.doesNotMatch(log, /Node |ENOENT.*node/);
    console.log("no Node scenario", n, "passed", starts(), { requests, downloads });
  } catch (e) {
    console.error(n, log, events(), read(run + "pion-last-good/meta.json"), read(run + "update.log"));
    throw e;
  } finally {
    for (const file of watchedFiles) unwatchFile(file, notify);
    server?.close();
    await stop();
  }
}
try {
  await Promise.all([1, 2, 3, 4].map(scenario));
  await scenario(5);
} finally {
  rmSync(root, { recursive: true, force: true });
}
