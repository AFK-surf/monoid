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
    ["--check"], ["promote-web", "web"], ["refresh-ci-r2-signer"], ["relay", "status", "site", "site-beta"],
  ]) deploy(args, false);
  deploy(["api"], false, "cloud");
});

test("deploy installs both sets of dependencies in parallel and waits for both", () => {
  for (const args of [[], ["--dry-run", "web-beta"], ["api", "admin"], ["preview"], ["web"]]) deploy(args, true);
  deploy([], true, "root");
  deploy(["--dry-run", "web-beta"], true, "cloud");
});

test("deploy refuses non-dry-run enterprise api/admin or default parts in GitHub Actions, and missing keys for relay", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deploy-sh-ci-")));
  try {
    mkdirSync(join(root, ".github"));
    mkdirSync(join(root, "cloud"));
    copyFileSync(new URL("../.github/deploy.sh", import.meta.url), join(root, ".github/deploy.sh"));
    writeFileSync(join(root, "pnpm"), '#!/bin/sh\necho "pnpm $*" >> "$HOME/log"\n', { mode: 0o755 });
    writeFileSync(join(root, "python3"), '#!/bin/sh\necho "python3 $*" >> "$HOME/log"\n', { mode: 0o755 });
    const run = (args: string[], extra: Record<string, string | undefined> = {}) => {
      const env: Record<string, string> = {
        HOME: root, PATH: root + ":" + process.env.PATH, RUNNER_TEMP: root,
        GITHUB_ACTIONS: "true", DEPLOY_KEYS_JSON: "{}",
      };
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      return spawnSync("sh", [".github/deploy.sh", ...args], {
        cwd: root, timeout: 10000, encoding: "utf8", env,
      });
    };
    for (const args of [[], ["api"], ["admin"], ["web-beta", "admin"]]) {
      const res = run(args);
      assert.equal(res.status, 2, `args=${JSON.stringify(args)}`);
      assert.match(res.stderr, /deploy-enterprise\.sh/);
    }
    assert.throws(() => readFileSync(join(root, "log")));
    const noKeys = run(["relay"], { GITHUB_ACTIONS: undefined, DEPLOY_KEYS_JSON: undefined });
    assert.equal(noKeys.status, 1);
    assert.match(noKeys.stderr, /DEPLOY_KEYS_JSON is not set/);
    assert.doesNotMatch(readFileSync(join(root, "log"), "utf8"), /^python3 /m);
    for (const args of [["--check"], ["--dry-run", "api"], ["--dry-run", "admin"], ["relay", "web-beta"], ["--google", "api", "web-beta"]]) {
      const res = run(args);
      assert.equal(res.status, 0, `args=${JSON.stringify(args)} stderr=${res.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
