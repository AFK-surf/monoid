import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const scriptSrc = new URL("../.github/deploy-enterprise.sh", import.meta.url);
const GITHUB_ED25519 =
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const FAKE_SHA = "1234567890abcdef1234567890abcdef12345678";
const REAL_BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
assert.ok(REAL_BASH, "bash must be available on PATH");

const GH_JOB_VARS = [
  "GITHUB_STEP_SUMMARY",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STATE",
] as const;

const STRIPPED_PNPM_SECRETS = [
  "CLOUDFLARE_API_TOKEN",
  "DEPLOY_KEYS_JSON",
  "GOOGLE_CLIENT_SECRET",
  "SMTP_PASSWORD",
  "RESEND_API_KEY",
  "TURNSTILE_SECRET",
  "SENTRY_DSN",
  "CLOUD_FORWARD_SECRET",
  "VAPID_JSON",
  "L4ES_OAUTH_JSON",
  "RELAY_TURN_SECRET",
  "CLOUDFLARE_TURN_TOKEN",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "MONOID_ENTERPRISE_DEPLOY_KEY",
  "PION_TOKEN",
] as const;

type FixtureOpts = {
  withRootModules?: boolean;
  withCloudModules?: boolean;
  withCloudWrangler?: boolean;
  withDist?: boolean;
  withAdminBuilder?: boolean;
  withPreDeployCheck?: boolean;
  useRealGit?: boolean;
};

const PRECHECK_SCRIPT = `#!/bin/sh
set -eu
node -e '
const fs = require("node:fs");
const path = require("node:path");
const ent = process.cwd();
const monoidDir = path.join(ent, "monoid");
const seenSecrets = {};
for (const k of ${JSON.stringify([...STRIPPED_PNPM_SECRETS, "STILLFAIL_DEPLOY_DIR"])}) {
  if (k in process.env) seenSecrets[k] = process.env[k];
}
const ghVars = {};
for (const k of ${JSON.stringify(GH_JOB_VARS)}) {
  if (k in process.env) ghVars[k] = process.env[k];
}
const record = {
  tool: "pre-deploy-check",
  args: process.argv.slice(1),
  cwd: ent,
  seenSecrets,
  stillfailDeployDirSet: "STILLFAIL_DEPLOY_DIR" in process.env,
  ghVars,
  stillfailCloud: "STILLFAIL_CLOUD" in process.env ? process.env.STILLFAIL_CLOUD : null,
  monoidIsDir: fs.existsSync(monoidDir) && fs.lstatSync(monoidDir).isDirectory(),
  hasPkg: fs.existsSync(path.join(monoidDir, "package.json")),
  hasCloudSrc: fs.existsSync(path.join(monoidDir, "cloud", "src", "index.ts")),
  hasAdminSrc: fs.existsSync(path.join(monoidDir, "web", "src", "admin", "entry.ts")),
  rootModulesIsLink: fs.existsSync(path.join(monoidDir, "node_modules")) ? fs.lstatSync(path.join(monoidDir, "node_modules")).isSymbolicLink() : false,
  cloudModulesIsLink: fs.existsSync(path.join(monoidDir, "cloud", "node_modules")) ? fs.lstatSync(path.join(monoidDir, "cloud", "node_modules")).isSymbolicLink() : false,
};
fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify(record) + "\\n");
if (process.env.FAKE_PRECHECK_STDOUT) process.stdout.write(process.env.FAKE_PRECHECK_STDOUT);
if (process.env.FAKE_PRECHECK_STDERR) process.stderr.write(process.env.FAKE_PRECHECK_STDERR);
if (process.env.FAKE_PRECHECK_FAIL) process.exit(Number(process.env.FAKE_PRECHECK_FAIL));
' -- "$@"
`;

function setupFixture(opts: FixtureOpts = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "deploy-ent-")));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const runnerTemp = join(base, "tmp");
  const trace = join(base, "trace.jsonl");
  mkdirSync(join(repo, ".github"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "cloud", "src"), { recursive: true });
  mkdirSync(join(repo, "web", "src", "admin"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  copyFileSync(scriptSrc, join(repo, ".github", "deploy-enterprise.sh"));
  writeFileSync(join(repo, "package.json"), '{"name":"core"}\n');
  writeFileSync(join(repo, ".dotfile"), "kept\n");
  writeFileSync(join(repo, "cloud", "src", "index.ts"), "export {};\n");
  writeFileSync(join(repo, "web", "src", "admin", "entry.ts"), "export {};\n");
  if (opts.withRootModules) {
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "marker"), "root\n");
  }
  if (opts.withCloudModules || opts.withCloudWrangler) {
    mkdirSync(join(repo, "cloud", "node_modules"), { recursive: true });
    writeFileSync(join(repo, "cloud", "node_modules", "marker"), "cloud\n");
  }
  if (opts.withCloudWrangler) {
    mkdirSync(join(repo, "cloud", "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "cloud", "node_modules", ".bin", "wrangler"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  if (opts.withDist) {
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(join(repo, "dist", "stale"), "stale\n");
  }

  if (!opts.useRealGit) {
    writeFileSync(join(bin, "git"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const record = {
  tool: "git",
  args,
  ssh: process.env.GIT_SSH_COMMAND || "",
  cfgCount: process.env.GIT_CONFIG_COUNT || "",
  cfgKey0: process.env.GIT_CONFIG_KEY_0 || "",
  cfgVal0: process.env.GIT_CONFIG_VALUE_0 || "",
  lowSpeedLimit: process.env.GIT_HTTP_LOW_SPEED_LIMIT || "",
  lowSpeedTime: process.env.GIT_HTTP_LOW_SPEED_TIME || "",
  sshKeyInfo: null,
  knownHosts: "",
  gitDirEnv: process.env.GIT_DIR || "",
};
const m = record.ssh.match(/-i\\s+'([^']+)'/);
if (m && fs.existsSync(m[1])) {
  const st = fs.statSync(m[1]);
  record.sshKeyInfo = { path: m[1], mode: (st.mode & 0o777).toString(8), content: fs.readFileSync(m[1], "utf8") };
}
const kh = record.ssh.match(/UserKnownHostsFile='([^']+)'/);
if (kh && fs.existsSync(kh[1])) record.knownHosts = fs.readFileSync(kh[1], "utf8");
fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify(record) + "\\n");
if (process.env.FAKE_GIT_FAIL === "1" && args.includes("fetch")) {
  process.stderr.write("fatal: /tmp/secret-ent/monoid-enterprise/src/private-token-abc\\n");
  process.exit(128);
}
if (args[0] === "init" && args[1] === "-q" && args[2]) {
  fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
  if (${Boolean(opts.withAdminBuilder)}) {
    fs.mkdirSync(path.join(args[2], "admin"), { recursive: true });
    fs.writeFileSync(path.join(args[2], "admin", "build-web.sh"), "");
  }
  if (${opts.withPreDeployCheck !== false}) {
    const scriptsDir = path.join(args[2], "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, "pre-deploy-check.sh"), ${JSON.stringify(PRECHECK_SCRIPT)}, { mode: 0o644 });
  }
}
if (args.includes("rev-parse")) {
  process.stdout.write(${JSON.stringify(FAKE_SHA)} + "\\n");
}
if (args.includes("merge-base") && process.env.FAKE_NOT_ANCESTOR === "1") {
  process.exit(1);
}
`, { mode: 0o755 });
  }

  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const seenSecrets = {};
for (const k of ${JSON.stringify(STRIPPED_PNPM_SECRETS)}) {
  if (k in process.env) seenSecrets[k] = process.env[k];
}
const ghVars = {};
for (const k of ${JSON.stringify(GH_JOB_VARS)}) {
  if (k in process.env) ghVars[k] = process.env[k];
}
fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ tool: "pnpm", cwd: process.cwd(), args, seenSecrets, ghVars }) + "\\n");
if (process.env.FAKE_PNPM_FAIL === "1") {
  process.stderr.write("ERR /tmp/secret-ent/monoid-enterprise/src/private\\n");
  process.exit(17);
}
if (args[0] === "--dir" && args[1] && process.env.FAKE_PNPM_SKIP_WRANGLER !== "1") {
  const binDir = path.join(args[1], "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "wrangler"), "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
}
`, { mode: 0o755 });

  writeFileSync(join(bin, "npm"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ tool: "npm", args: process.argv.slice(2) }) + "\\n");
process.exit(99);
`, { mode: 0o755 });

  writeFileSync(join(bin, "bash"), `#!/usr/bin/env node
const fs = require("node:fs");
const cp = require("node:child_process");
const path = require("node:path");
const args = process.argv.slice(2);
const ghVars = {};
for (const k of ${JSON.stringify(GH_JOB_VARS)}) {
  if (k in process.env) ghVars[k] = process.env[k];
}
if (args.includes("scripts/web-tools.sh")) {
  const dir = path.join(process.env.RUNNER_TEMP, "org-tools");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "env"), "export FAKE_PION_TOOL=ok\\n");
  fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ tool: "web-tools", pionToken: process.env.PION_TOKEN || "", sshKey: process.env.MONOID_ENTERPRISE_DEPLOY_KEY || "", ghVars }) + "\\n");
  process.exit(0);
}
if (args.includes("org-console/scripts/build-web.sh")) {
  const out = path.join(process.cwd(), "dist", "cloud-org");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "index.html"), "<html>org_console_web</html>\\n");
  fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({
    tool: "build-web",
    fakePionTool: process.env.FAKE_PION_TOOL || "",
    orgOutEnv: process.env.STILLFAIL_ORG_OUT || "",
    pionToken: process.env.PION_TOKEN || "",
    ghVars,
  }) + "\\n");
  process.exit(0);
}
const r = cp.spawnSync(${JSON.stringify(REAL_BASH)}, args, { stdio: "inherit", env: process.env });
process.exit(r.status ?? 1);
`, { mode: 0o755 });

  writeFileSync(join(bin, "python3"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const script = args[0];
const ent = path.resolve(path.dirname(script), script.endsWith("deploy-org.py") ? "../.." : "..");
const work = path.dirname(ent);
const monoidDir = path.join(ent, "monoid");
const st = fs.lstatSync(monoidDir);
const deployDir = process.env.STILLFAIL_DEPLOY_DIR || "";
const workerMods = path.join(ent, "org-console", "worker", "node_modules");
const ghVars = {};
for (const k of ${JSON.stringify(GH_JOB_VARS)}) {
  if (k in process.env) ghVars[k] = process.env[k];
}
const record = {
  tool: "python3",
  args,
  work,
  sshKeyExistsDuringPy: fs.existsSync(path.join(work, "ssh_key")),
  knownHostsExistsDuringPy: fs.existsSync(path.join(work, "known_hosts")),
  monoidIsSymlink: st.isSymbolicLink(),
  monoidIsDir: st.isDirectory(),
  hasPkg: fs.existsSync(path.join(monoidDir, "package.json")),
  hasDotfile: fs.existsSync(path.join(monoidDir, ".dotfile")),
  hasCloudSrc: fs.existsSync(path.join(monoidDir, "cloud", "src", "index.ts")),
  hasAdminSrc: fs.existsSync(path.join(monoidDir, "web", "src", "admin", "entry.ts")),
  hasGit: fs.existsSync(path.join(monoidDir, ".git")),
  hasDist: fs.existsSync(path.join(monoidDir, "dist")),
  rootModulesIsLink: fs.existsSync(path.join(monoidDir, "node_modules")) ? fs.lstatSync(path.join(monoidDir, "node_modules")).isSymbolicLink() : false,
  rootModulesTarget: fs.existsSync(path.join(monoidDir, "node_modules")) && fs.lstatSync(path.join(monoidDir, "node_modules")).isSymbolicLink() ? fs.readlinkSync(path.join(monoidDir, "node_modules")) : "",
  cloudModulesIsLink: fs.existsSync(path.join(monoidDir, "cloud", "node_modules")) ? fs.lstatSync(path.join(monoidDir, "cloud", "node_modules")).isSymbolicLink() : false,
  cloudModulesTarget: fs.existsSync(path.join(monoidDir, "cloud", "node_modules")) && fs.lstatSync(path.join(monoidDir, "cloud", "node_modules")).isSymbolicLink() ? fs.readlinkSync(path.join(monoidDir, "cloud", "node_modules")) : "",
  workerModulesIsLink: fs.existsSync(workerMods) ? fs.lstatSync(workerMods).isSymbolicLink() : false,
  workerModulesTarget: fs.existsSync(workerMods) && fs.lstatSync(workerMods).isSymbolicLink() ? fs.readlinkSync(workerMods) : "",
  deployFiles: deployDir && fs.existsSync(deployDir) ? fs.readdirSync(deployDir).sort() : [],
  keysMode: deployDir && fs.existsSync(path.join(deployDir, "keys.json")) ? (fs.statSync(path.join(deployDir, "keys.json")).mode & 0o777).toString(8) : "",
  hasDeployKeyEnv: Boolean(process.env.MONOID_ENTERPRISE_DEPLOY_KEY),
  hasPionTokenEnv: Boolean(process.env.PION_TOKEN),
  cfTokenSet: "CLOUDFLARE_API_TOKEN" in process.env,
  ghVars,
};
fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify(record) + "\\n");
if (process.env.FAKE_PY_FAIL) {
  process.stderr.write(process.env.FAKE_PY_STDERR || "boom /tmp/private/monoid-enterprise/src/secret.ts\\n");
  process.exit(Number(process.env.FAKE_PY_FAIL));
}
if (process.env.FAKE_PY_STDOUT) {
  const out = process.env.FAKE_PY_STDOUT.replaceAll("__WORK__", work).replaceAll("__CORE__", process.cwd());
  process.stdout.write(out);
}
`, { mode: 0o755 });

  const run = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
    const env: Record<string, string> = {
      HOME: base,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: runnerTemp,
      FAKE_TRACE: trace,
    };
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return spawnSync("sh", [".github/deploy-enterprise.sh", ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: 10000,
    });
  };

  const readTrace = () =>
    existsSync(trace)
      ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];

  return { base, repo, runnerTemp, run, readTrace, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("fails closed when no enterprise read credential is provided", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  const res = f.run(["--dry-run", "api"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /::error::Missing enterprise read credential/);
  assert.deepEqual(f.readTrace(), []);
});

test("rejects ENTERPRISE_REPO_URL when GITHUB_ACTIONS=true", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  const res = f.run(["--dry-run", "api"], {
    GITHUB_ACTIONS: "true",
    ENTERPRISE_REPO_URL: "/tmp/other-repo",
    PION_TOKEN: "tok",
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /ENTERPRISE_REPO_URL is forbidden/);
  assert.deepEqual(f.readTrace(), []);
});

test("rejects invalid or multiple targets", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  for (const args of [
    [],
    ["api", "admin"],
    ["web"],
    ["--ref"],
    ["--ref", ""],
    ["--ref", "--upload-pack=x", "api"],
    ["--ref", "+refs/heads/side:refs/remotes/origin/main", "api"],
    ["--ref", "side:refs/remotes/origin/main", "api"],
    ["--ref", "main..side", "api"],
    ["--unknown", "api"],
  ]) {
    const res = f.run(args, { PION_TOKEN: "tok" });
    assert.equal(res.status, 2, `args=${JSON.stringify(args)}`);
    assert.deepEqual(f.readTrace(), []);
  }
});

test("prefers MONOID_ENTERPRISE_DEPLOY_KEY over PION_TOKEN, strips CR, sets SSH timeouts, deletes key right after fetch", (t) => {
  const f = setupFixture({ withRootModules: true, withCloudModules: true, withDist: true });
  t.after(f.cleanup);
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\r\nfake-key\r\n-----END OPENSSH PRIVATE KEY-----";
  const res = f.run(["--dry-run", "--ref", "deadbeef", "api"], {
    MONOID_ENTERPRISE_DEPLOY_KEY: key,
    PION_TOKEN: "should-not-be-used",
    GIT_DIR: "/nonexistent/gitdir",
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`^enterprise-deploy: enterprise_commit=${FAKE_SHA}$`, "m"));
  const calls = f.readTrace();
  const gitCalls = calls.filter((c) => c.tool === "git");
  assert.equal(gitCalls[0].args[0], "init");
  assert.deepEqual(gitCalls[1].args.slice(-2), ["origin", "git@github.com:AFK-surf/monoid-enterprise.git"]);
  assert.deepEqual(gitCalls[2].args.slice(-5), ["-q", "--no-tags", "--no-recurse-submodules", "origin", "refs/heads/main:refs/remotes/origin/main"]);
  assert.deepEqual(gitCalls[4].args.slice(-6), ["-q", "--no-tags", "--no-recurse-submodules", "origin", "--", "deadbeef"]);
  const mergeBaseCall = gitCalls.find((c) => c.args.includes("merge-base"));
  assert.ok(mergeBaseCall, "merge-base ancestry check ran");
  assert.deepEqual(mergeBaseCall.args.slice(-3), ["--is-ancestor", FAKE_SHA, FAKE_SHA]);
  assert.equal(gitCalls[2].cfgCount, "");
  assert.equal(gitCalls[2].gitDirEnv, "");
  assert.match(gitCalls[2].ssh, /StrictHostKeyChecking=yes/);
  assert.match(gitCalls[2].ssh, /IdentitiesOnly=yes/);
  assert.match(gitCalls[2].ssh, /ConnectTimeout=20/);
  assert.match(gitCalls[2].ssh, /ServerAliveInterval=15/);
  assert.match(gitCalls[2].ssh, /ServerAliveCountMax=3/);
  assert.equal(gitCalls[2].knownHosts.trim(), GITHUB_ED25519);
  assert.equal(gitCalls[2].sshKeyInfo.mode, "600");
  assert.equal(gitCalls[2].sshKeyInfo.content, "-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key\n-----END OPENSSH PRIVATE KEY-----\n");
  assert.equal(existsSync(gitCalls[2].sshKeyInfo.path), false, "temporary ssh key removed");
  assert.deepEqual(readdirSync(f.runnerTemp), [], "temporary work directory removed");
  const py = calls.find((c) => c.tool === "python3");
  assert.equal(py.sshKeyExistsDuringPy, false, "ssh_key deleted before downstream execution");
  assert.equal(py.knownHostsExistsDuringPy, false, "known_hosts deleted before downstream execution");
  assert.equal(py.hasDeployKeyEnv, false);
  assert.equal(py.hasPionTokenEnv, false);
});

test("uses PION_TOKEN via GIT_CONFIG_COUNT extraheader with HTTPS timeouts and no disk credentials", (t) => {
  const f = setupFixture({ withCloudModules: true });
  t.after(f.cleanup);
  const token = "ghs_fake_token_123";
  const res = f.run(["--dry-run", "api"], { PION_TOKEN: token });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`^enterprise-deploy: enterprise_commit=${FAKE_SHA}$`, "m"));
  const gitCalls = f.readTrace().filter((c) => c.tool === "git");
  assert.deepEqual(gitCalls[1].args.slice(-2), ["origin", "https://github.com/AFK-surf/monoid-enterprise.git"]);
  assert.equal(gitCalls[2].ssh, "");
  assert.equal(gitCalls[2].cfgCount, "1");
  assert.equal(gitCalls[2].cfgKey0, "http.https://github.com/.extraheader");
  const expected = "AUTHORIZATION: basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
  assert.equal(gitCalls[2].cfgVal0, expected);
  assert.equal(gitCalls[2].lowSpeedLimit, "1024");
  assert.equal(gitCalls[2].lowSpeedTime, "20");
  assert.deepEqual(readdirSync(f.runnerTemp), []);
});

test("allows main and historical main commits and rejects non-main refs before checkout", (t) => {
  const f = setupFixture({ withCloudModules: true, useRealGit: true });
  t.after(f.cleanup);
  const entOrigin = join(f.base, "ent-origin");
  mkdirSync(entOrigin, { recursive: true });
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const gr = (...args: string[]) => execFileSync("git", args, { cwd: entOrigin, env: cleanEnv, encoding: "utf8" }).trim();
  gr("init", "-q", "-b", "main");
  gr("config", "user.name", "Test");
  gr("config", "user.email", "test@example.com");
  gr("config", "uploadpack.allowAnySHA1InWant", "true");
  writeFileSync(join(entOrigin, "f.txt"), "v1\n");
  mkdirSync(join(entOrigin, "scripts"), { recursive: true });
  writeFileSync(join(entOrigin, "scripts", "pre-deploy-check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  gr("add", "f.txt", "scripts/pre-deploy-check.sh");
  gr("commit", "--no-gpg-sign", "-qm", "c1");
  const c1 = gr("rev-parse", "HEAD");
  writeFileSync(join(entOrigin, "f.txt"), "v2\n");
  gr("add", "f.txt");
  gr("commit", "--no-gpg-sign", "-qm", "c2");
  const c2 = gr("rev-parse", "HEAD");
  gr("checkout", "-q", "-b", "side");
  writeFileSync(join(entOrigin, "f.txt"), "side\n");
  gr("add", "f.txt");
  gr("commit", "--no-gpg-sign", "-qm", "c3");
  const c3 = gr("rev-parse", "HEAD");

  const rMain = f.run(["--dry-run", "--ref", "main", "api"], { ENTERPRISE_REPO_URL: entOrigin });
  assert.equal(rMain.status, 0, rMain.stderr);
  assert.match(rMain.stdout, new RegExp(`^enterprise-deploy: enterprise_commit=${c2}$`, "m"));

  const rHist = f.run(["--dry-run", "--ref", c1, "api"], { ENTERPRISE_REPO_URL: entOrigin });
  assert.equal(rHist.status, 0, rHist.stderr);
  assert.match(rHist.stdout, new RegExp(`^enterprise-deploy: enterprise_commit=${c1}$`, "m"));

  const pyCountBefore = f.readTrace().filter((c) => c.tool === "python3").length;
  const rSide = f.run(["--dry-run", "--ref", "side", "api"], { ENTERPRISE_REPO_URL: entOrigin });
  assert.equal(rSide.status, 1);
  assert.match(rSide.stderr, /enterprise-deploy: ref must be on main/);

  const rSideSha = f.run(["--dry-run", "--ref", c3, "api"], { ENTERPRISE_REPO_URL: entOrigin });
  assert.equal(rSideSha.status, 1);
  assert.match(rSideSha.stderr, /enterprise-deploy: ref must be on main/);

  for (const badRef of ["+refs/heads/side:refs/remotes/origin/main", "side:refs/remotes/origin/main"]) {
    const rInj = f.run(["--dry-run", "--ref", badRef, "api"], { ENTERPRISE_REPO_URL: entOrigin });
    assert.equal(rInj.status, 2, badRef);
    assert.match(rInj.stderr, /usage:/);
  }
  assert.equal(f.readTrace().filter((c) => c.tool === "python3").length, pyCountBefore, "never runs deploy for non-main ref");
});

test("sanitizes clone failures and leaks no private paths or stderr", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  const res = f.run(["--dry-run", "api"], { PION_TOKEN: "tok", FAKE_GIT_FAIL: "1" });
  assert.equal(res.status, 128);
  assert.match(res.stderr, /::error::enterprise clone failed \(exit 128\)/);
  assert.doesNotMatch(res.stdout + res.stderr, /secret-ent|monoid-enterprise\/src|private-token-abc/);
  assert.deepEqual(readdirSync(f.runnerTemp), []);
});

test("fails closed before git clone on non-dry-run api without DEPLOY_KEYS_JSON", (t) => {
  const f = setupFixture({ withCloudModules: true });
  t.after(f.cleanup);
  const res = f.run(["api"], { PION_TOKEN: "tok" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /DEPLOY_KEYS_JSON is not set/);
  assert.deepEqual(f.readTrace(), [], "does not invoke git or python3 before key check");

  const ok = f.run(["api"], {
    PION_TOKEN: "tok",
    DEPLOY_KEYS_JSON: '{"a":1}',
    CLOUDFLARE_API_TOKEN: "",
  });
  assert.equal(ok.status, 0, ok.stderr);
  const py = f.readTrace().find((c) => c.tool === "python3");
  assert.equal(py.keysMode, "600");
  assert.equal(py.cfTokenSet, false);
  assert.deepEqual(py.deployFiles, ["keys.json"]);
});

test("strips production secrets from pnpm install and unsets GitHub job command files for all tools", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  const secretEnv: Record<string, string> = {};
  for (const k of STRIPPED_PNPM_SECRETS) secretEnv[k] = `secret-${k}`;
  for (const k of GH_JOB_VARS) secretEnv[k] = `/tmp/gh-${k}`;
  const res = f.run(["--dry-run", "org"], secretEnv);
  assert.equal(res.status, 0, res.stderr);
  const calls = f.readTrace();
  const pnpmCall = calls.find((c) => c.tool === "pnpm");
  assert.ok(pnpmCall, "pnpm ran to install missing cloud wrangler");
  assert.deepEqual(pnpmCall.seenSecrets, {});
  assert.deepEqual(pnpmCall.ghVars, {});
  for (const tool of ["web-tools", "build-web", "python3"]) {
    const c = calls.find((x) => x.tool === tool);
    assert.ok(c, `${tool} ran`);
    assert.deepEqual(c.ghVars, {}, `${tool} sees no GitHub Actions job file vars`);
  }
});

test("assembles real monoid directory, links existing node_modules, and skips excluded dirs", (t) => {
  const f = setupFixture({ withRootModules: true, withCloudModules: true, withDist: true });
  t.after(f.cleanup);
  const res = f.run(["--dry-run", "admin"], { PION_TOKEN: "tok" });
  assert.equal(res.status, 0, res.stderr);
  const calls = f.readTrace();
  assert.equal(calls.filter((c) => c.tool === "pnpm").length, 0);
  const py = calls.find((c) => c.tool === "python3");
  assert.equal(py.monoidIsSymlink, false);
  assert.equal(py.monoidIsDir, true);
  assert.equal(py.hasPkg, true);
  assert.equal(py.hasDotfile, true);
  assert.equal(py.hasCloudSrc, true);
  assert.equal(py.hasAdminSrc, true);
  assert.equal(py.hasGit, false);
  assert.equal(py.hasDist, false);
  assert.equal(py.rootModulesIsLink, true);
  assert.equal(py.rootModulesTarget, join(f.repo, "node_modules"));
  assert.equal(py.cloudModulesIsLink, true);
  assert.equal(py.cloudModulesTarget, join(f.repo, "cloud", "node_modules"));
});

test("installs locked pnpm deps only when missing and org links cloud wrangler without npm", (t) => {
  const api = setupFixture();
  t.after(api.cleanup);
  assert.equal(api.run(["--dry-run", "api"], { PION_TOKEN: "tok" }).status, 0);
  assert.equal(api.readTrace().filter((c) => c.tool === "pnpm").length, 1);

  const failDeps = setupFixture();
  t.after(failDeps.cleanup);
  const depRes = failDeps.run(["--dry-run", "api"], { PION_TOKEN: "tok", FAKE_PNPM_FAIL: "1" });
  assert.equal(depRes.status, 17);
  assert.match(depRes.stderr, /::error::enterprise api dependencies failed \(exit 17\)/);
  assert.doesNotMatch(depRes.stdout + depRes.stderr, /secret-ent|monoid-enterprise\/src|src\/private/);

  const admin = setupFixture();
  t.after(admin.cleanup);
  assert.equal(admin.run(["--dry-run", "admin"], { PION_TOKEN: "tok" }).status, 0);
  assert.equal(admin.readTrace().filter((c) => c.tool === "pnpm").length, 2);

  const org = setupFixture();
  t.after(org.cleanup);
  const orgOut = join(org.base, "org-dist");
  const r1 = org.run(["--dry-run", "org"], { PION_TOKEN: "tok", STILLFAIL_ORG_OUT: orgOut });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(existsSync(join(orgOut, "index.html")), true);
  const firstCalls = org.readTrace();
  assert.equal(firstCalls.filter((c) => c.tool === "npm").length, 0, "never calls unlocked npm install");
  assert.equal(firstCalls.filter((c) => c.tool === "pnpm").length, 1, "installs cloud/node_modules for wrangler");
  assert.deepEqual(firstCalls.find((c) => c.tool === "pnpm").args, ["--dir", join(org.repo, "cloud"), "install", "--frozen-lockfile", "--prefer-offline"]);
  assert.equal(firstCalls.filter((c) => c.tool === "web-tools").length, 1);
  assert.equal(firstCalls.filter((c) => c.tool === "build-web").length, 1);
  assert.equal(firstCalls.find((c) => c.tool === "web-tools").pionToken, "tok");
  assert.equal(firstCalls.find((c) => c.tool === "build-web").fakePionTool, "ok");
  assert.equal(firstCalls.find((c) => c.tool === "build-web").orgOutEnv, "");
  const py1 = firstCalls.find((c) => c.tool === "python3");
  assert.equal(py1.workerModulesIsLink, true);
  assert.equal(py1.workerModulesTarget, join(org.repo, "cloud", "node_modules"));

  const r2 = org.run(["--dry-run", "org"], { PION_TOKEN: "tok", STILLFAIL_ORG_OUT: orgOut });
  assert.equal(r2.status, 0, r2.stderr);
  const allCalls = org.readTrace();
  assert.equal(allCalls.filter((c) => c.tool === "web-tools").length, 1, "reuses existing org-dist");
  assert.equal(allCalls.filter((c) => c.tool === "build-web").length, 1, "reuses existing org-dist");
  assert.equal(allCalls.filter((c) => c.tool === "pnpm").length, 1, "reuses existing cloud/node_modules wrangler");
  assert.equal(allCalls.filter((c) => c.tool === "npm").length, 0);

  const missingWrangler = setupFixture();
  t.after(missingWrangler.cleanup);
  const mwRes = missingWrangler.run(["--dry-run", "org"], {
    PION_TOKEN: "tok",
    STILLFAIL_ORG_OUT: orgOut,
    FAKE_PNPM_SKIP_WRANGLER: "1",
  });
  assert.equal(mwRes.status, 1);
  assert.match(mwRes.stderr, /missing wrangler in cloud\/node_modules/);
});

test("filters success logs by allowlist including runner paths and redacts failure output", (t) => {
  const f = setupFixture({ withCloudModules: true });
  t.after(f.cleanup);
  const ok = f.run(["--dry-run", "api"], {
    PION_TOKEN: "tok",
    FAKE_PY_STDOUT: [
      "bundling api (stillfail-cloud)",
      "note: safe note",
      "stillfail-org [{'pattern': 'org.monoid.build'}]",
      "check api https://app.still.fail/healthz 200",
      "deployed /tmp/leak",
      "deployed api from /home/runner/work/_temp/enterprise-deploy.Ab12Cd/ent/cloud/worker.ts",
      "deployed __WORK__/ent/cloud/worker.ts",
      "note: __CORE__/cloud/index.ts",
      "note: RUNNER_TEMP leak",
      "kept monoid-enterprise leak",
      "bundling /src/secret.ts",
      "unlisted noise line",
      "bundled api",
      "",
    ].join("\n"),
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, [
    `enterprise-deploy: enterprise_commit=${FAKE_SHA}`,
    "bundling api (stillfail-cloud)",
    "note: safe note",
    "stillfail-org [{'pattern': 'org.monoid.build'}]",
    "check api https://app.still.fail/healthz 200",
    "bundled api",
    "",
  ].join("\n"));

  const fail = f.run(["--dry-run", "api"], {
    PION_TOKEN: "tok",
    FAKE_PY_FAIL: "42",
    FAKE_PY_STDERR: "ERROR /home/runner/work/_temp/enterprise-deploy.Ab12Cd/ent/src/key.ts\n",
  });
  assert.equal(fail.status, 42);
  assert.match(fail.stderr, /::error::enterprise api failed \(exit 42\) — reproduce in private repo CI/);
  assert.doesNotMatch(fail.stdout + fail.stderr, /_temp|enterprise-deploy\.|monoid-enterprise|secret|key\.ts|\/tmp\//);

  const transient = f.run(["--dry-run", "admin"], {
    PION_TOKEN: "tok",
    FAKE_PY_FAIL: "7",
    FAKE_PY_STDERR: "Cloudflare [code: 10013] /tmp/monoid-enterprise/src/a.ts\n",
  });
  assert.equal(transient.status, 7);
  assert.match(transient.stderr, /::error::enterprise admin failed \(exit 7; transient network\/Cloudflare error\)/);
  assert.doesNotMatch(transient.stdout + transient.stderr, /monoid-enterprise|\/src\//);
});

test("fails closed when scripts/pre-deploy-check.sh is missing without calling deploy scripts", (t) => {
  for (const part of ["api", "admin", "org"] as const) {
    const f = setupFixture({ withRootModules: true, withCloudModules: true, withCloudWrangler: true, withPreDeployCheck: false });
    t.after(f.cleanup);
    const res = f.run(["--dry-run", part], { PION_TOKEN: "tok", STILLFAIL_CLOUD: "monoid" });
    assert.equal(res.status, 1, part);
    assert.match(res.stderr, new RegExp(`::error::enterprise ${part} pre-deploy check missing — reproduce in private repo CI`));
    assert.equal(f.readTrace().filter((c) => c.tool === "python3").length, 0, `${part} must not invoke deploy scripts`);
    assert.equal(f.readTrace().filter((c) => c.tool === "build-web").length, 0, `${part} must not build org web`);
  }
});

test("redacts pre-deploy check failures and never leaks private stdout or stderr", (t) => {
  const f = setupFixture({ withRootModules: true, withCloudModules: true });
  t.after(f.cleanup);
  const res = f.run(["--dry-run", "api"], {
    PION_TOKEN: "tok",
    GITHUB_ACTIONS: "true",
    ENTERPRISE_DEPLOY_VERBOSE: "1",
    FAKE_PRECHECK_STDOUT: "FAIL /tmp/secret-ent/monoid-enterprise/scripts/check-upstream-org-parity.mjs\n",
    FAKE_PRECHECK_STDERR: "STACK Error at /home/runner/work/_temp/enterprise-deploy.Ab12Cd/ent/src/private.ts:42\n",
    FAKE_PRECHECK_FAIL: "23",
  });
  assert.equal(res.status, 23);
  assert.match(res.stderr, /::error::enterprise api pre-deploy check failed \(exit 23\) — reproduce in private repo CI/);
  assert.doesNotMatch(
    res.stdout + res.stderr,
    /secret-ent|monoid-enterprise|check-upstream-org-parity|_temp|enterprise-deploy\.|private\.ts|STACK/,
  );
  assert.equal(f.readTrace().filter((c) => c.tool === "python3").length, 0, "must abort before deploy.py");
  assert.deepEqual(readdirSync(f.runnerTemp), [], "temporary work directory removed");

  const localVerbose = f.run(["--dry-run", "api"], {
    PION_TOKEN: "tok",
    ENTERPRISE_DEPLOY_VERBOSE: "1",
    FAKE_PRECHECK_STDERR: "local-debug-marker\n",
    FAKE_PRECHECK_FAIL: "19",
  });
  assert.equal(localVerbose.status, 19);
  assert.match(localVerbose.stderr, /local-debug-marker/);
});

test("strips deploy secrets and STILLFAIL_DEPLOY_DIR while running pre-deploy-check.sh", (t) => {
  const f = setupFixture({ withRootModules: true, withCloudModules: true, withCloudWrangler: true });
  t.after(f.cleanup);
  const secretEnv: Record<string, string> = {
    STILLFAIL_DEPLOY_DIR: "/tmp/caller-deploy-dir",
  };
  for (const k of STRIPPED_PNPM_SECRETS) secretEnv[k] = `secret-${k}`;
  for (const k of GH_JOB_VARS) secretEnv[k] = `/tmp/gh-${k}`;
  const res = f.run(["api"], secretEnv);
  assert.equal(res.status, 0, res.stderr);
  const calls = f.readTrace();
  const check = calls.find((c) => c.tool === "pre-deploy-check");
  assert.ok(check, "pre-deploy-check ran");
  assert.deepEqual(check.args, ["api"]);
  assert.deepEqual(check.seenSecrets, {});
  assert.equal(check.stillfailDeployDirSet, false);
  assert.deepEqual(check.ghVars, {});
  assert.equal(check.monoidIsDir, true);
  assert.equal(check.hasPkg, true);
  assert.equal(check.hasCloudSrc, true);
  assert.equal(check.hasAdminSrc, true);
  assert.equal(check.rootModulesIsLink, true);
  assert.equal(check.cloudModulesIsLink, true);
  const py = calls.find((c) => c.tool === "python3");
  assert.ok(py, "deploy.py ran after check passed");
  assert.ok(calls.indexOf(check) < calls.indexOf(py), "pre-deploy-check runs before deploy.py");
  assert.equal(py.keysMode, "600", "deploy.py still receives deploy dir secrets after check passes");
});

test("runs pre-deploy-check.sh with target part on --dry-run and proceeds to deploy on success", (t) => {
  for (const { part, extraEnv, scriptSuffix } of [
    { part: "api", extraEnv: {}, scriptSuffix: "cloud/deploy.py" },
    { part: "admin", extraEnv: {}, scriptSuffix: "cloud/deploy.py" },
    { part: "org", extraEnv: {}, scriptSuffix: "org-console/worker/deploy-org.py" },
    { part: "org", extraEnv: { STILLFAIL_CLOUD: "stillfail" }, scriptSuffix: "org-console/worker/deploy-org.py" },
    { part: "org", extraEnv: { STILLFAIL_CLOUD: "monoid" }, scriptSuffix: "org-console/worker/deploy-org.py" },
  ] as const) {
    const f = setupFixture({ withRootModules: true, withCloudModules: true, withCloudWrangler: true });
    t.after(f.cleanup);
    const res = f.run(["--dry-run", part], {
      PION_TOKEN: "tok",
      FAKE_PRECHECK_STDOUT: "check private-success-marker\n",
      FAKE_PRECHECK_STDERR: "private-stderr-marker\n",
      ...extraEnv,
    });
    assert.equal(res.status, 0, `${part}: ${res.stderr}`);
    assert.doesNotMatch(res.stdout + res.stderr, /private-success-marker|private-stderr-marker/);
    const calls = f.readTrace();
    const check = calls.find((c) => c.tool === "pre-deploy-check");
    const py = calls.find((c) => c.tool === "python3");
    assert.ok(check, `${part} ran pre-deploy-check`);
    assert.ok(py, `${part} ran python3 deploy script`);
    assert.deepEqual(check.args, [part]);
    assert.ok(py.args[0].endsWith(scriptSuffix), `${part} invoked ${scriptSuffix}`);
    assert.ok(py.args.includes("--dry-run"), `${part} kept --dry-run`);
    assert.ok(calls.indexOf(check) < calls.indexOf(py), `${part} checked before deploy`);
    if ("STILLFAIL_CLOUD" in extraEnv) {
      assert.equal(check.stillfailCloud, extraEnv.STILLFAIL_CLOUD);
    } else {
      assert.equal(check.stillfailCloud, null);
    }
  }
});

test("only Monoid with a compatible private revision prebuilds admin assets", (t) => {
  for (const [cloud, withAdminBuilder, expected] of [
    ["monoid", true, true], ["monoid", false, false], ["", true, false],
  ] as const) {
    const f = setupFixture({ withAdminBuilder });
    t.after(f.cleanup);
    const result = f.run(["--dry-run", "admin"], { STILLFAIL_CLOUD: cloud, PION_TOKEN: "fixture" });
    assert.equal(result.status, 0, result.stderr);
    const calls = f.readTrace().filter((c) => c.tool === "python3");
    assert.deepEqual(calls.map((c) => c.args.slice(1)), expected
      ? [["--build-only", "admin"], ["--dry-run", "--skip-build", "admin"]]
      : [["--dry-run", "admin"]]);
    if (expected) {
      const [build] = calls;
      assert.equal(build.hasPionTokenEnv, false);
      assert.equal(build.hasDeployKeyEnv, false);
      assert.equal(build.cfTokenSet, false);
      assert.deepEqual(build.deployFiles, []);
    }
  }
});
