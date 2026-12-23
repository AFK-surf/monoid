import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The container's entrypoint (station/docker/entrypoint.sh) on a volume with a station in it, the cloud's installer
// and the station itself stand-ins (the real image: station/docker/smoke.sh).
const entrypoint = join(import.meta.dirname, "..", "..", "station", "docker", "entrypoint.sh");

function volume() {
  const root = mkdtempSync(join(tmpdir(), "entrypoint-test-"));
  const home = join(root, "home");
  const data = join(home, ".stillfail");
  mkdirSync(join(root, "stub"), { recursive: true });
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(join(data, "app", "bin"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), '{"origin":"https://app.still.fail"}');
  writeFileSync(join(data, "app", "bin", "stillfail"), '#!/bin/sh\necho $$ > "$HOME/pid"\necho started >> "$HOME/said"\nexec sleep 60\n', { mode: 0o755 });
  // (the installer it fetches: says what it was given, ends as $HOME/ends says)
  writeFileSync(join(root, "stub", "curl"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && printf '%s\\n' 'echo "install $*" >> "$HOME/said"; exit "$(cat "$HOME/ends")"' > "$2"; shift; done\n`, { mode: 0o755 });
  /** The container started with `args` until its station runs, then stopped: what was said. */
  const start = async (args: string[], ends: number): Promise<string[]> => {
    const said = join(home, "said");
    writeFileSync(said, "");
    writeFileSync(join(home, "ends"), String(ends));
    const child = spawn("sh", [entrypoint, ...args], { stdio: "ignore", env: { HOME: home, PATH: `${join(root, "stub")}:/usr/bin:/bin`, STILLFAIL_NO_RESCUE: "1" } as unknown as NodeJS.ProcessEnv });
    const ended = new Promise<void>((r) => child.on("close", () => r()));
    await new Promise<void>((r) => {
      const seen = watch(said, () => check());
      const check = () => { if (readFileSync(said, "utf8").includes("started")) { seen.close(); r(); } };
      child.on("close", () => { seen.close(); r(); });
      check();
    });
    child.kill("SIGTERM");
    await ended;
    return readFileSync(said, "utf8").trim().split("\n");
  };
  return { data, start, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a new code on a volume with a station joins it once, a used one or a token is not tried again", { skip: process.platform !== "linux" && "the image is Linux's" }, async () => {
  const v = volume();
  try {
    assert.deepEqual(await v.start(["K7M-4X2"], 0), ["install K7M-4X2", "started"]);
    assert.deepEqual(await v.start(["K7M-4X2"], 0), ["started"], "the same container started again");
    assert.deepEqual(await v.start(["B".repeat(43)], 0), ["started"], "a token, as before codes");
    assert.deepEqual(await v.start([], 0), ["started"]);
    // One that is over: the station goes on, and the code is let be.
    assert.deepEqual(await v.start(["9QT-3RW"], 3), ["install 9QT-3RW", "started"]);
    assert.deepEqual(await v.start(["9QT-3RW"], 3), ["started"]);
    // The cloud not reached: the station goes on, the code tried at the next start.
    assert.deepEqual(await v.start(["2AB-CD4"], 1), ["install 2AB-CD4", "started"]);
    assert.deepEqual(await v.start(["2AB-CD4"], 0), ["install 2AB-CD4", "started"]);
    assert.ok(!existsSync(join(v.data, "install.sh")));
  } finally {
    v.done();
  }
});
