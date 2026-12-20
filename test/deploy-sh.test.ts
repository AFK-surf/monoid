import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function deploy(args: string[], both: boolean, fail = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-sh-")));
  try {
    mkdirSync(join(root, ".github"));
    mkdirSync(join(root, "cloud"));
    copyFileSync(new URL("../.github/deploy.sh", import.meta.url), join(root, ".github/deploy.sh"));
    // The FIFO only opens when both installers are alive. Bound a regression to serial installs.
    if (both) execFileSync("mkfifo", [join(root, "ready")]);
    writeFileSync(join(root, "pnpm"), `#!/bin/sh
set -eu
[ "$*" = "install --frozen-lockfile --prefer-offline" ] || exit 4
if [ "$PWD" = "$HOME" ]; then part=root; else part=cloud; fi
echo "$part" >> "$HOME/log"
if [ -p "$HOME/ready" ]; then
  if [ "$part" = root ]; then echo ready > "$HOME/ready"; else read -r line < "$HOME/ready"; fi
fi
echo "$part done" >> "$HOME/log"
if [ "$FAIL" = "$part" ]; then exit 27; fi
`, { mode: 0o755 });
    writeFileSync(join(root, "python3"), '#!/bin/sh\necho "$*" >> "$HOME/log"\n', { mode: 0o755 });
    const result = spawnSync("sh", [".github/deploy.sh", ...args], {
      cwd: root, timeout: 10000, encoding: "utf8",
      env: { HOME: root, PATH: root + ":" + process.env.PATH, RUNNER_TEMP: root, DEPLOY_KEYS_JSON: "{}", FAIL: fail },
    });
    assert.ifError(result.error);
    assert.equal(result.status, fail ? 27 : 0, result.stderr);
    const log = readFileSync(join(root, "log"), "utf8").trim().split("\n");
    if (!fail) assert.equal(log.pop(), ["deploy.py", ...args].join(" "));
    assert.deepEqual(log.sort(), both ? ["cloud", "cloud done", "root", "root done"] : ["cloud", "cloud done"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("deploy installs only cloud dependencies when no root build runs", () => {
  for (const args of [
    ["api"], ["--skip-build", "web-beta"], ["--google", "/tmp/g.json", "api"], ["--google=web", "api"],
    ["--check"], ["promote-web", "web"], ["refresh-ci-r2-signer"], ["relay", "org", "status", "site", "site-beta"],
  ]) deploy(args, false);
  deploy(["api"], false, "cloud");
});

test("deploy installs both sets of dependencies in parallel and waits for both", () => {
  for (const args of [[], ["--dry-run", "web-beta"], ["api", "admin"], ["preview"], ["web"]]) deploy(args, true);
  deploy([], true, "root");
  deploy(["--dry-run", "web-beta"], true, "cloud");
});
