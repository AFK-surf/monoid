// Black-box tests for the native pure-Pion `stillfail-station-pion colab-sandbox run|reap`
// subcommand (plus legacy `colab-sandbox.mjs` argv compatibility). Detailed pool/acquire/reap/
// ControlMaster unit coverage lives in pion/station-host/host_sessions/src/colab_sandbox_native_test.pion.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { NO_STATION, mbStationBinary } from "./mb-harness.ts";
import { givenElsewhere } from "./prereq.ts";

const bin = mbStationBinary();
const skip = givenElsewhere(bin, NO_STATION);

let root = "";
let pool = "";
let homesDir = "";

function runCmd(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(bin!, args, { encoding: "utf8", env });
}

describe("native colab-sandbox CLI", { skip }, () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "colab-native-cli-"));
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
    mkdirSync(venvBin, { recursive: true });
    mkdirSync(vmsDir, { recursive: true });
    mkdirSync(acctHome, { recursive: true });
    writeFileSync(authFile, JSON.stringify({ token: "t", refresh_token: "r" }));

    writeFileSync(join(venvBin, "python"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(venvBin, "python"), 0o755);
    writeFileSync(
      join(venvBin, "colab"),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${logFile}'
case " $* " in
  *" stop "*) printf '[colab] Session terminated.\\n'; exit 0 ;;
  *" sessions "*) printf '[colab] No active sessions found on server.\\n'; exit 0 ;;
esac
exit 1
`,
    );
    chmodSync(join(venvBin, "colab"), 0o755);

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
  });
});
