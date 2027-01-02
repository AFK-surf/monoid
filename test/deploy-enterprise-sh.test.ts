import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const scriptSrc = new URL("../.github/deploy-enterprise.sh", import.meta.url);
const GITHUB_ED25519 =
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const FAKE_SHA = "1234567890abcdef1234567890abcdef12345678";
const REAL_PYTHON = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
const REAL_BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
assert.ok(REAL_BASH, "bash must be available on PATH");
const bashQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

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
  "L4ES_PLATFORM_JSON",
  "REPLICA_R2_JSON",
  "AFK_OIDC_JSON",
  "AFK_OIDC_PRIMARY",
  "STILLFAIL_DEPLOY_DIR",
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
  withPreDeployCheck?: boolean;
  useRealGit?: boolean;
};

const JLIB_SH = `shopt -u patsub_replacement 2>/dev/null || true
_jstr() {
  local s=$1
  s=\${s//\\\\/\\\\\\\\}
  s=\${s//\\"/\\\\\\"}
  s=\${s//$'\\n'/\\\\n}
  s=\${s//$'\\r'/\\\\r}
  s=\${s//$'\\t'/\\\\t}
  _JS="\\"$s\\""
}
_jarr() {
  local sep="" item
  _JA="["
  for item in "$@"; do
    _jstr "$item"
    _JA="\${_JA}\${sep}\${_JS}"
    sep=","
  done
  _JA="\${_JA}]"
}
_jenv() {
  local sep="" k
  _JO="{"
  for k in "$@"; do
    if [ -n "\${!k+x}" ]; then
      _jstr "$k"
      local jk=$_JS
      _jstr "\${!k}"
      _JO="\${_JO}\${sep}\${jk}:\${_JS}"
      sep=","
    fi
  done
  _JO="\${_JO}}"
}
_jbool() {
  if "$@"; then _JB=true; else _JB=false; fi
}
_is_link() { [ -e "$1" ] && [ -L "$1" ]; }
_is_dir() { [ -e "$1" ] && [ -d "$1" ] && [ ! -L "$1" ]; }
_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
`;

const PRECHECK_BODY = `set -eu
${JLIB_SH}
ent=$PWD
monoid_dir="$ent/monoid"
if [ -n "\${FAKE_CLOUD_SNAPSHOT-}" ]; then cp -R "$monoid_dir/cloud" "$FAKE_CLOUD_SNAPSHOT"; fi
_jarr "$@"; j_args=$_JA
_jstr "$ent"; j_cwd=$_JS
_jenv ${STRIPPED_PNPM_SECRETS.map(bashQuote).join(" ")}; j_secrets=$_JO
_jbool test -n "\${STILLFAIL_DEPLOY_DIR+x}"; j_deploy_dir_set=$_JB
_jenv ${GH_JOB_VARS.map(bashQuote).join(" ")}; j_gh=$_JO
if [ -n "\${STILLFAIL_CLOUD+x}" ]; then _jstr "$STILLFAIL_CLOUD"; j_cloud=$_JS; else j_cloud=null; fi
_jbool _is_dir "$monoid_dir"; j_mdir=$_JB
_jbool test -e "$monoid_dir/package.json"; j_pkg=$_JB
_jbool test -e "$monoid_dir/cloud"; j_csrc=$_JB
_jbool test -e "$monoid_dir/web/src/admin"; j_asrc=$_JB
_jbool _is_link "$monoid_dir/node_modules"; j_rmod=$_JB
_jbool _is_link "$monoid_dir/cloud/node_modules"; j_cmod=$_JB
printf '{"tool":"pre-deploy-check","args":%s,"cwd":%s,"seenSecrets":%s,"stillfailDeployDirSet":%s,"ghVars":%s,"stillfailCloud":%s,"monoidIsDir":%s,"hasPkg":%s,"hasCloud":%s,"hasAdminSrc":%s,"rootModulesIsLink":%s,"cloudModulesIsLink":%s}\\n' \\
  "$j_args" "$j_cwd" "$j_secrets" "$j_deploy_dir_set" "$j_gh" "$j_cloud" "$j_mdir" "$j_pkg" "$j_csrc" "$j_asrc" "$j_rmod" "$j_cmod" >> "$FAKE_TRACE"
if [ -n "\${FAKE_PRECHECK_STDOUT-}" ]; then printf '%s' "$FAKE_PRECHECK_STDOUT"; fi
if [ -n "\${FAKE_PRECHECK_STDERR-}" ]; then printf '%s' "$FAKE_PRECHECK_STDERR" >&2; fi
if [ -n "\${FAKE_PRECHECK_FAIL-}" ]; then exit "$FAKE_PRECHECK_FAIL"; fi
`;

const PRECHECK_SCRIPT = `#!/bin/sh
exec ${bashQuote(REAL_BASH)} -c ${bashQuote(PRECHECK_BODY)} _ "$@"
`;

function setupFixture(opts: FixtureOpts = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "deploy-ent-")));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const runnerTemp = join(base, "tmp");
  const trace = join(base, "trace.jsonl");
  mkdirSync(join(repo, ".github"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  copyFileSync(scriptSrc, join(repo, ".github", "deploy-enterprise.sh"));
  writeFileSync(join(repo, "package.json"), '{"name":"core"}\n');
  writeFileSync(join(repo, ".dotfile"), "kept\n");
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

  const jlibPath = join(bin, ".jlib.sh");
  const precheckSrcPath = join(bin, ".precheck.sh");
  writeFileSync(jlibPath, JLIB_SH);
  writeFileSync(precheckSrcPath, PRECHECK_SCRIPT, { mode: 0o644 });

  if (!opts.useRealGit) {
    writeFileSync(join(bin, "git"), `#!${REAL_BASH}
set -eu
. ${bashQuote(jlibPath)}
ssh=\${GIT_SSH_COMMAND-}
j_key_info=null
re_key="-i[[:space:]]+'([^']+)'"
if [[ $ssh =~ $re_key ]] && [ -e "\${BASH_REMATCH[1]}" ]; then
  kp=\${BASH_REMATCH[1]}
  km=$(_mode "$kp")
  IFS= read -r -d '' kc < "$kp" || true
  _jstr "$kp"; jkp=$_JS
  _jstr "$km"; jkm=$_JS
  _jstr "$kc"; jkc=$_JS
  j_key_info="{\\"path\\":\${jkp},\\"mode\\":\${jkm},\\"content\\":\${jkc}}"
fi
known_hosts=""
re_kh="UserKnownHostsFile='([^']+)'"
if [[ $ssh =~ $re_kh ]] && [ -e "\${BASH_REMATCH[1]}" ]; then
  IFS= read -r -d '' known_hosts < "\${BASH_REMATCH[1]}" || true
fi
_jarr "$@"; j_args=$_JA
_jstr "$ssh"; j_ssh=$_JS
_jstr "\${GIT_CONFIG_COUNT-}"; j_cc=$_JS
_jstr "\${GIT_CONFIG_KEY_0-}"; j_ck=$_JS
_jstr "\${GIT_CONFIG_VALUE_0-}"; j_cv=$_JS
_jstr "\${GIT_HTTP_LOW_SPEED_LIMIT-}"; j_ll=$_JS
_jstr "\${GIT_HTTP_LOW_SPEED_TIME-}"; j_lt=$_JS
_jstr "$known_hosts"; j_kh=$_JS
_jstr "\${GIT_DIR-}"; j_gd=$_JS
printf '{"tool":"git","args":%s,"ssh":%s,"cfgCount":%s,"cfgKey0":%s,"cfgVal0":%s,"lowSpeedLimit":%s,"lowSpeedTime":%s,"sshKeyInfo":%s,"knownHosts":%s,"gitDirEnv":%s}\\n' \\
  "$j_args" "$j_ssh" "$j_cc" "$j_ck" "$j_cv" "$j_ll" "$j_lt" "$j_key_info" "$j_kh" "$j_gd" >> "$FAKE_TRACE"
has_fetch=0; has_rev=0; has_mb=0
for a in "$@"; do
  case "$a" in
    fetch) has_fetch=1 ;;
    rev-parse) has_rev=1 ;;
    merge-base) has_mb=1 ;;
  esac
done
if [ "\${FAKE_GIT_FAIL-}" = "1" ] && [ "$has_fetch" = "1" ]; then
  printf 'fatal: /tmp/secret-ent/monoid-enterprise/src/private-token-abc\\n' >&2
  exit 128
fi
if [ $# -ge 3 ] && [ "$1" = "init" ] && [ "$2" = "-q" ] && [ -n "$3" ]; then
  mkdir -p "$3/.git"
  if [ ${opts.withPreDeployCheck !== false ? "1" : "0"} = "1" ]; then
    mkdir -p "$3/scripts"
    IFS= read -r -d '' _pc < ${bashQuote(precheckSrcPath)} || true
    printf '%s' "$_pc" > "$3/scripts/pre-deploy-check.sh"
    chmod 0644 "$3/scripts/pre-deploy-check.sh"
  fi
fi
if [ "$has_rev" = "1" ]; then
  printf '%s\\n' ${bashQuote(FAKE_SHA)}
fi
if [ "$has_mb" = "1" ] && [ "\${FAKE_NOT_ANCESTOR-}" = "1" ]; then
  exit 1
fi
`, { mode: 0o755 });
  }

  writeFileSync(join(bin, "pnpm"), `#!${REAL_BASH}
set -eu
. ${bashQuote(jlibPath)}
_jstr "$PWD"; j_cwd=$_JS
_jarr "$@"; j_args=$_JA
_jenv ${STRIPPED_PNPM_SECRETS.map(bashQuote).join(" ")}; j_secrets=$_JO
_jenv ${GH_JOB_VARS.map(bashQuote).join(" ")}; j_gh=$_JO
printf '{"tool":"pnpm","cwd":%s,"args":%s,"seenSecrets":%s,"ghVars":%s}\\n' \\
  "$j_cwd" "$j_args" "$j_secrets" "$j_gh" >> "$FAKE_TRACE"
if [ "\${FAKE_PNPM_FAIL-}" = "1" ]; then
  printf 'ERR /tmp/secret-ent/monoid-enterprise/src/private\\n' >&2
  exit 17
fi
if [ $# -ge 2 ] && [ "$1" = "--dir" ] && [ -n "$2" ] && [ "\${FAKE_PNPM_SKIP_WRANGLER-}" != "1" ]; then
  mkdir -p "$2/node_modules/.bin"
  printf '#!/bin/sh\\nexit 0\\n' > "$2/node_modules/.bin/wrangler"
  chmod 0755 "$2/node_modules/.bin/wrangler"
fi
`, { mode: 0o755 });

  writeFileSync(join(bin, "npm"), `#!${REAL_BASH}
set -eu
. ${bashQuote(jlibPath)}
_jarr "$@"; j_args=$_JA
printf '{"tool":"npm","args":%s}\\n' "$j_args" >> "$FAKE_TRACE"
exit 99
`, { mode: 0o755 });

  writeFileSync(join(bin, "bash"), `#!${REAL_BASH}
set -eu
for a in "$@"; do
  case "$a" in
    scripts/web-tools.sh)
      . ${bashQuote(jlibPath)}
      mkdir -p "$RUNNER_TEMP/org-tools"
      printf 'export FAKE_PION_TOOL=ok\\n' > "$RUNNER_TEMP/org-tools/env"
      _jstr "\${PION_TOKEN-}"; j_pt=$_JS
      _jstr "\${MONOID_ENTERPRISE_DEPLOY_KEY-}"; j_sk=$_JS
      _jenv ${GH_JOB_VARS.map(bashQuote).join(" ")}; j_gh=$_JO
      printf '{"tool":"web-tools","pionToken":%s,"sshKey":%s,"ghVars":%s}\\n' "$j_pt" "$j_sk" "$j_gh" >> "$FAKE_TRACE"
      exit 0
      ;;
    org-console/scripts/build-web.sh)
      . ${bashQuote(jlibPath)}
      mkdir -p "$PWD/dist/cloud-org"
      printf '<html>org_console_web</html>\\n' > "$PWD/dist/cloud-org/index.html"
      _jstr "\${FAKE_PION_TOOL-}"; j_ft=$_JS
      _jstr "\${STILLFAIL_ORG_OUT-}"; j_oo=$_JS
      _jstr "\${PION_TOKEN-}"; j_pt=$_JS
      _jenv ${GH_JOB_VARS.map(bashQuote).join(" ")}; j_gh=$_JO
      printf '{"tool":"build-web","fakePionTool":%s,"orgOutEnv":%s,"pionToken":%s,"ghVars":%s}\\n' "$j_ft" "$j_oo" "$j_pt" "$j_gh" >> "$FAKE_TRACE"
      exit 0
      ;;
  esac
done
exec ${bashQuote(REAL_BASH)} "$@"
`, { mode: 0o755 });

  writeFileSync(join(bin, "python3"), `#!${REAL_BASH}
set -eu
. ${bashQuote(jlibPath)}
script=$1
if [ "$script" = - ]; then exec ${bashQuote(REAL_PYTHON)} "$@"; fi
if [ "$script" = -c ]; then
  test "$2" = 'from cloud.deploy import ensure_dependencies; ensure_dependencies()'
  exec pnpm --dir "$PWD/cloud" install --frozen-lockfile --prefer-offline --ignore-scripts
fi
case "$script" in
  /*) abs_script=$script ;;
  *) abs_script="$PWD/$script" ;;
esac
sdir=\${abs_script%/*}
case "$script" in
  *deploy-org.py) ent=\${sdir%/*}; ent=\${ent%/*} ;;
  *) ent=\${sdir%/*} ;;
esac
work=\${ent%/*}
monoid_dir="$ent/monoid"
deploy_dir=\${STILLFAIL_DEPLOY_DIR-}
worker_mods="$ent/org-console/worker/node_modules"
if [ -n "\${EXPECT_AFK_JSON-}" ]; then
  test "$(cat "$deploy_dir/afk-oidc.json")" = "$EXPECT_AFK_JSON"
  test "$(cat "$deploy_dir/l4es-platform.json")" = "$L4ES_PLATFORM_JSON"
  test "$(cat "$deploy_dir/replica-r2.json")" = "$REPLICA_R2_JSON"
fi
link_target() { if _is_link "$1"; then readlink "$1"; fi; }
_jarr "$@"; j_args=$_JA
_jstr "$work"; j_work=$_JS
_jbool test -e "$work/ssh_key"; j_ssh_e=$_JB
_jbool test -e "$work/known_hosts"; j_kh_e=$_JB
_jbool test -L "$monoid_dir"; j_msym=$_JB
_jbool _is_dir "$monoid_dir"; j_mdir=$_JB
_jbool test -e "$monoid_dir/package.json"; j_pkg=$_JB
_jbool test -e "$monoid_dir/.dotfile"; j_dot=$_JB
_jbool test -e "$monoid_dir/cloud"; j_csrc=$_JB
_jbool test -e "$monoid_dir/web/src/admin"; j_asrc=$_JB
_jbool test -e "$monoid_dir/.git"; j_git=$_JB
_jbool test -e "$monoid_dir/dist"; j_dist=$_JB
_jbool _is_link "$monoid_dir/node_modules"; j_rmod=$_JB
_jstr "$(link_target "$monoid_dir/node_modules")"; j_rmodt=$_JS
_jbool _is_link "$monoid_dir/cloud/node_modules"; j_cmod=$_JB
_jstr "$(link_target "$monoid_dir/cloud/node_modules")"; j_cmodt=$_JS
_jbool _is_link "$worker_mods"; j_wmod=$_JB
_jstr "$(link_target "$worker_mods")"; j_wmodt=$_JS
j_dfiles="[]"
if [ -n "$deploy_dir" ] && [ -d "$deploy_dir" ]; then
  LC_ALL=C
  shopt -s dotglob nullglob
  _df=()
  for _f in "$deploy_dir"/*; do
    _df+=("\${_f##*/}")
  done
  shopt -u dotglob nullglob
  if [ \${#_df[@]} -gt 0 ]; then _jarr "\${_df[@]}"; j_dfiles=$_JA; fi
fi
keys_mode=""
if [ -n "$deploy_dir" ] && [ -e "$deploy_dir/keys.json" ]; then
  keys_mode=$(_mode "$deploy_dir/keys.json")
fi
_jstr "$keys_mode"; j_km=$_JS
_jbool test -n "\${MONOID_ENTERPRISE_DEPLOY_KEY-}"; j_hdke=$_JB
_jbool test -n "\${PION_TOKEN-}"; j_hpt=$_JB
_jbool test -n "\${CLOUDFLARE_API_TOKEN+x}"; j_cf=$_JB
_jenv ${GH_JOB_VARS.map(bashQuote).join(" ")}; j_gh=$_JO
printf '{"tool":"python3","args":%s,"work":%s,"sshKeyExistsDuringPy":%s,"knownHostsExistsDuringPy":%s,"monoidIsSymlink":%s,"monoidIsDir":%s,"hasPkg":%s,"hasDotfile":%s,"hasCloud":%s,"hasAdminSrc":%s,"hasGit":%s,"hasDist":%s,"rootModulesIsLink":%s,"rootModulesTarget":%s,"cloudModulesIsLink":%s,"cloudModulesTarget":%s,"workerModulesIsLink":%s,"workerModulesTarget":%s,"deployFiles":%s,"keysMode":%s,"hasDeployKeyEnv":%s,"hasPionTokenEnv":%s,"cfTokenSet":%s,"ghVars":%s}\\n' \\
  "$j_args" "$j_work" "$j_ssh_e" "$j_kh_e" "$j_msym" "$j_mdir" "$j_pkg" "$j_dot" "$j_csrc" "$j_asrc" "$j_git" "$j_dist" "$j_rmod" "$j_rmodt" "$j_cmod" "$j_cmodt" "$j_wmod" "$j_wmodt" "$j_dfiles" "$j_km" "$j_hdke" "$j_hpt" "$j_cf" "$j_gh" >> "$FAKE_TRACE"
if [ -n "\${FAKE_PY_FAIL-}" ]; then
  if [ -n "\${FAKE_PY_STDERR-}" ]; then
    printf '%s' "$FAKE_PY_STDERR" >&2
  else
    printf 'boom /tmp/private/monoid-enterprise/src/secret.ts\\n' >&2
  fi
  exit "$FAKE_PY_FAIL"
fi
if [ -n "\${FAKE_PY_STDOUT-}" ]; then
  out=\${FAKE_PY_STDOUT//__WORK__/$work}
  out=\${out//__CORE__/$PWD}
  printf '%s' "$out"
fi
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

const cleanGitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

/** A real git repository at `dir` (created if missing), its commits signed by a test identity. */
function gitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  const env = cleanGitEnv();
  const gr = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  gr("init", "-q", "-b", "main");
  gr("config", "user.name", "Test");
  gr("config", "user.email", "test@example.com");
  gr("config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (message: string, files: Record<string, string | null>) => {
    for (const [path, body] of Object.entries(files)) {
      if (body === null) gr("rm", "-q", path);
      else {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), body);
        gr("add", path);
      }
    }
    gr("commit", "--no-gpg-sign", "-qm", message);
    return gr("rev-parse", "HEAD");
  };
  return { gr, commit };
}

/** The public checkout as a real repository: the fixture's files, committed as its first commit. */
function coreRepo(f: ReturnType<typeof setupFixture>) {
  const core = gitRepo(f.repo);
  core.gr("add", "package.json", ".dotfile");
  const first = core.commit("k1", { "cloud/src/kept.ts": "kept\n" });
  return { ...core, first };
}

/** An enterprise commit that pins `pinned` as its `monoid` submodule. */
function entCommit(ent: ReturnType<typeof gitRepo>, message: string, pinned: string, files: Record<string, string> = {}) {
  ent.gr("update-index", "--add", "--cacheinfo", `160000,${pinned},monoid`);
  return ent.commit(message, files);
}

test("allows main and historical main commits and rejects non-main refs before checkout", (t) => {
  const f = setupFixture({ withCloudModules: true, useRealGit: true });
  t.after(f.cleanup);
  const core = coreRepo(f);
  const entOrigin = join(f.base, "ent-origin");
  const ent = gitRepo(entOrigin);
  const gr = ent.gr;
  writeFileSync(join(entOrigin, "f.txt"), "v1\n");
  mkdirSync(join(entOrigin, "scripts"), { recursive: true });
  writeFileSync(join(entOrigin, "scripts", "pre-deploy-check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  gr("add", "f.txt", "scripts/pre-deploy-check.sh");
  gr("update-index", "--add", "--cacheinfo", `160000,${core.first},monoid`);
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

  assert.doesNotMatch(rMain.stdout, /rollback_core_commit/);

  const rHist = f.run(["--dry-run", "--ref", c1, "api"], { ENTERPRISE_REPO_URL: entOrigin });
  assert.equal(rHist.status, 0, rHist.stderr);
  assert.match(rHist.stdout, new RegExp(`^enterprise-deploy: enterprise_commit=${c1}$`, "m"));
  assert.match(rHist.stdout, new RegExp(`^enterprise-deploy: rollback_core_commit=${core.first}$`, "m"));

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

  const ok = f.run(["--dry-run", "api"], {
    PION_TOKEN: "tok",
    DEPLOY_KEYS_JSON: '{"a":1}',
    L4ES_PLATFORM_JSON: '{"url":"https://l4es.example.test","org_id":1,"token":"tok"}',
    CLOUDFLARE_API_TOKEN: "",
  });
  assert.equal(ok.status, 0, ok.stderr);
  const py = f.readTrace().find((c) => c.tool === "python3");
  assert.equal(py.keysMode, "600");
  assert.equal(py.cfTokenSet, false);
  assert.deepEqual(py.deployFiles, ["keys.json", "l4es-platform.json"]);
});

test("strips production secrets from pnpm install and unsets GitHub job command files for all tools", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  const secretEnv: Record<string, string> = {};
  for (const k of STRIPPED_PNPM_SECRETS) secretEnv[k] = `secret-${k}`;
  for (const k of GH_JOB_VARS) secretEnv[k] = `/tmp/gh-${k}`;
  const admin = f.run(["--dry-run", "admin"], secretEnv);
  assert.equal(admin.status, 0, admin.stderr);
  const res = f.run(["--dry-run", "org"], secretEnv);
  assert.equal(res.status, 0, res.stderr);
  const calls = f.readTrace();
  const installs = calls.filter((c) => c.tool === "pnpm");
  assert.equal(installs.length, 2);
  for (const call of installs) {
    assert.deepEqual(call.seenSecrets, {});
    assert.deepEqual(call.ghVars, {});
  }
  for (const tool of ["web-tools", "build-web", "python3"]) {
    const c = calls.find((x) => x.tool === tool);
    assert.ok(c, `${tool} ran`);
    assert.deepEqual(c.ghVars, {}, `${tool} sees no GitHub Actions job file vars`);
  }
});

test("main is assembled with this checkout and a rollback with the public commit its enterprise commit pins", (t) => {
  const f = setupFixture({ withCloudModules: true, useRealGit: true });
  t.after(f.cleanup);
  const core = coreRepo(f);
  // The public commit an older enterprise version pinned still has the export it imports; this checkout dropped it.
  const old = core.commit("k2", { "cloud/src/old.ts": "export const gone = 1;\n" });
  const current = core.commit("k3", { "cloud/src/old.ts": null, "cloud/src/new.ts": "export const kept = 1;\n" });
  writeFileSync(join(f.repo, "cloud", "src", "uncommitted.ts"), "in this checkout only\n");
  core.gr("checkout", "-q", "-b", "side", old);
  const side = core.commit("ks", { "cloud/src/side.ts": "never on main\n" });
  core.gr("checkout", "-q", "main");

  const ent = gitRepo(join(f.base, "ent-origin"));
  const check = { "scripts/pre-deploy-check.sh": PRECHECK_SCRIPT };
  const onSide = entCommit(ent, "e1", side, check);
  const rolled = entCommit(ent, "e2", old, { "f.txt": "v2\n" });
  entCommit(ent, "e3", current, { "f.txt": "v3\n" });
  const entOrigin = join(f.base, "ent-origin");

  const assembled = (args: string[]) => {
    const snapshot = join(f.base, `snapshot-${args.join("-")}`);
    const res = f.run(["--dry-run", ...args, "api"], { ENTERPRISE_REPO_URL: entOrigin, FAKE_CLOUD_SNAPSHOT: snapshot });
    const files = existsSync(snapshot) ? readdirSync(join(snapshot, "src")).sort() : null;
    return { res, files };
  };

  const main = assembled([]);
  assert.equal(main.res.status, 0, main.res.stderr);
  assert.deepEqual(main.files, ["kept.ts", "new.ts", "uncommitted.ts"]);
  assert.doesNotMatch(main.res.stdout, /rollback_core_commit/);

  const back = assembled(["--ref", rolled]);
  assert.equal(back.res.status, 0, back.res.stderr);
  assert.deepEqual(back.files, ["kept.ts", "old.ts"]);
  assert.match(back.res.stdout, new RegExp(`^enterprise-deploy: rollback_core_commit=${old}$`, "m"));

  // A pinned commit outside this checkout's history is never assembled.
  const stray = assembled(["--ref", onSide]);
  assert.notEqual(stray.res.status, 0);
  assert.match(stray.res.stderr, new RegExp(`enterprise-deploy: public commit ${side} is not in this checkout's history`));
  assert.equal(stray.files, null);
  assert.doesNotMatch(stray.res.stdout, /rollback_core_commit/);
});

test("a rollback fetches a pinned public commit this checkout lacks and still refuses one off its history", (t) => {
  const f = setupFixture({ withCloudModules: true, useRealGit: true });
  t.after(f.cleanup);
  const core = coreRepo(f);
  core.commit("k2", { "scripts/git-history.sh": readFileSync(new URL("../scripts/git-history.sh", import.meta.url), "utf8") });
  const upstream = gitRepo(join(f.base, "core-origin"));
  upstream.commit("base", { "README.md": "another history\n" });
  const foreign = upstream.commit("elsewhere", { "cloud/src/foreign.ts": "not this checkout's\n" });
  core.gr("remote", "add", "origin", join(f.base, "core-origin"));

  const ent = gitRepo(join(f.base, "ent-origin"));
  const rolled = entCommit(ent, "e1", foreign, { "scripts/pre-deploy-check.sh": PRECHECK_SCRIPT });
  entCommit(ent, "e2", core.first, { "f.txt": "v2\n" });

  const res = f.run(["--dry-run", "--ref", rolled, "api"], { ENTERPRISE_REPO_URL: join(f.base, "ent-origin") });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, new RegExp(`enterprise-deploy: public commit ${foreign} is not in this checkout's history`));
  // Its files came whole and the history above them after (a shallow fetch, then scripts/git-history.sh).
  assert.equal(core.gr("cat-file", "-t", foreign), "commit");
  assert.equal(core.gr("cat-file", "-t", `${foreign}^`), "commit");
  assert.equal(core.gr("rev-parse", "--is-shallow-repository"), "false");
  assert.equal(f.readTrace().filter((c) => c.tool === "pre-deploy-check").length, 0);
});

test("a rollback in a partial checkout fetches the pinned commit's files without the deploy secrets", (t) => {
  const f = setupFixture({ useRealGit: true });
  t.after(f.cleanup);
  // The public repository, whose older commit an enterprise rollback pins.
  const upstream = gitRepo(join(f.base, "core-origin"));
  upstream.gr("config", "uploadpack.allowFilter", "true");
  const shared = { ".github/deploy-enterprise.sh": readFileSync(scriptSrc, "utf8"), "package.json": '{"name":"core"}\n', "pnpm-lock.yaml": "same\n" };
  const old = upstream.commit("k1", { ...shared, "cloud/src/old.ts": "export const gone = 1;\n" });
  const current = upstream.commit("k2", { "cloud/src/old.ts": null, "cloud/src/new.ts": "export const kept = 1;\n" });

  // This checkout: a partial clone with every commit but only the current commit's files. Its fetches of the rest go
  // through an upload-pack that writes down the environment it was started with.
  rmSync(f.repo, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${join(f.base, "core-origin")}`, f.repo], { env: cleanGitEnv() });
  const seenEnv = join(f.base, "upload-pack-env");
  const uploadPack = join(f.base, "upload-pack");
  writeFileSync(uploadPack, `#!/bin/sh\nenv > ${bashQuote(seenEnv)}\nexec git upload-pack "$@"\n`, { mode: 0o755 });
  execFileSync("git", ["-C", f.repo, "config", "remote.origin.uploadpack", uploadPack], { env: cleanGitEnv() });
  mkdirSync(join(f.repo, "node_modules"));
  assert.equal(execFileSync("git", ["-C", f.repo, "cat-file", "-t", old], { env: cleanGitEnv(), encoding: "utf8" }).trim(), "commit");
  assert.equal(execFileSync("git", ["-C", f.repo, "rev-parse", "--is-shallow-repository"], { env: cleanGitEnv(), encoding: "utf8" }).trim(), "false");

  const ent = gitRepo(join(f.base, "ent-origin"));
  const rolled = entCommit(ent, "e1", old, { "scripts/pre-deploy-check.sh": PRECHECK_SCRIPT });
  entCommit(ent, "e2", current, { "f.txt": "v2\n" });

  const secrets: Record<string, string> = {};
  for (const k of STRIPPED_PNPM_SECRETS) secrets[k] = `secret-${k}`;
  secrets.AFK_OIDC_PRIMARY = "1";
  secrets.AFK_OIDC_JSON = "{}";
  const snapshot = join(f.base, "snapshot");
  const res = f.run(["--dry-run", "--ref", rolled, "api"], { ...secrets, ENTERPRISE_REPO_URL: join(f.base, "ent-origin"), FAKE_CLOUD_SNAPSHOT: snapshot });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`^enterprise-deploy: rollback_core_commit=${old}$`, "m"));
  assert.deepEqual(readdirSync(join(snapshot, "src")), ["old.ts"]);
  assert.ok(existsSync(seenEnv), "the pinned commit's files were fetched");
  const names = readFileSync(seenEnv, "utf8").split("\n").map((l) => l.split("=")[0]);
  for (const k of STRIPPED_PNPM_SECRETS) assert.ok(!names.includes(k), `the fetch sees no ${k}`);

  // The Admin of a rollback installs its public commit's own packages, never linking this checkout's.
  const admin = f.run(["--dry-run", "--ref", rolled, "admin"], { ENTERPRISE_REPO_URL: join(f.base, "ent-origin") });
  assert.equal(admin.status, 0, admin.stderr);
  const installs = f.readTrace().filter((c) => c.tool === "pnpm");
  assert.equal(installs.length, 1);
  assert.match(installs[0].cwd, /\/ent\/monoid$/);
  assert.equal(f.readTrace().filter((c) => c.tool === "pre-deploy-check").at(-1).rootModulesIsLink, false);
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
  assert.equal(py.hasCloud, false);
  assert.equal(py.hasAdminSrc, false);
  assert.equal(py.hasGit, false);
  assert.equal(py.hasDist, false);
  assert.equal(py.rootModulesIsLink, true);
  assert.equal(py.rootModulesTarget, join(f.repo, "node_modules"));
  assert.equal(py.cloudModulesIsLink, false);
  assert.equal(py.cloudModulesTarget, "");
});

test("the API gets only the public cloud sources, self-hosted runtime, migrations and side tests present at checkout", (t) => {
  const files: Record<string, string> = { src: "install.ts", relay: "relay-worker.ts", selfhost: "static.ts", migrations: "release-bucket.ts", side: "selfhost.test.ts" };
  for (const dirs of [["src", "relay", "selfhost", "migrations", "side"], ["src"], ["relay"], ["selfhost", "migrations", "side"]]) {
    const f = setupFixture({ withCloudModules: true });
    t.after(f.cleanup);
    const cloud = join(f.repo, "cloud");
    writeFileSync(join(cloud, "package.json"), "{}");
    writeFileSync(join(cloud, "pnpm-lock.yaml"), "excluded");
    mkdirSync(join(cloud, "static"));
    const expected: string[] = [];
    for (const dir of dirs) {
      const file = files[dir]!;
      mkdirSync(join(cloud, dir, "nested", "node_modules"), { recursive: true });
      writeFileSync(join(cloud, dir, "nested", "node_modules", "marker"), "excluded");
      symlinkSync(join(cloud, "node_modules"), join(cloud, dir, "node_modules"), "dir");
      writeFileSync(join(cloud, dir, file), file);
      writeFileSync(join(cloud, dir, "nested", "shared.ts"), dir);
      expected.push(dir, join(dir, file), join(dir, "nested"), join(dir, "nested", "shared.ts"));
    }
    const snapshot = join(f.base, "snapshot");
    const res = f.run(["--dry-run", "api"], { PION_TOKEN: "tok", FAKE_CLOUD_SNAPSHOT: snapshot });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(readdirSync(snapshot, { recursive: true }).sort(), expected.sort());
    for (const dir of dirs) assert.equal(readFileSync(join(snapshot, dir, "nested", "shared.ts"), "utf8"), dir);
    assert.equal(f.readTrace().filter((c) => c.tool === "pnpm").length, 0);
  }
});

test("installs locked pnpm deps only when missing and org links cloud wrangler without npm", (t) => {
  const api = setupFixture();
  t.after(api.cleanup);
  assert.equal(api.run(["--dry-run", "api"], { PION_TOKEN: "tok" }).status, 0);
  assert.equal(api.readTrace().filter((c) => c.tool === "pnpm").length, 0);

  const failDeps = setupFixture();
  t.after(failDeps.cleanup);
  const depRes = failDeps.run(["--dry-run", "admin"], { PION_TOKEN: "tok", FAKE_PNPM_FAIL: "1" });
  assert.equal(depRes.status, 17);
  assert.match(depRes.stderr, /::error::enterprise admin dependencies failed \(exit 17\)/);
  assert.doesNotMatch(depRes.stdout + depRes.stderr, /secret-ent|monoid-enterprise\/src|src\/private/);

  const admin = setupFixture();
  t.after(admin.cleanup);
  assert.equal(admin.run(["--dry-run", "admin"], { PION_TOKEN: "tok" }).status, 0);
  const installs = admin.readTrace().filter((c) => c.tool === "pnpm");
  assert.equal(installs.length, 1);
  assert.equal(installs[0].cwd, join(admin.readTrace().find((c) => c.tool === "python3").work, "ent", "monoid"));
  assert.deepEqual(installs[0].args, ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"]);

  const org = setupFixture({ withCloudWrangler: true });
  t.after(org.cleanup);
  const orgOut = join(org.base, "org-dist");
  const r1 = org.run(["--dry-run", "org"], { PION_TOKEN: "tok", STILLFAIL_ORG_OUT: orgOut });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(existsSync(join(orgOut, "index.html")), true);
  const firstCalls = org.readTrace();
  assert.equal(firstCalls.filter((c) => c.tool === "npm").length, 0, "never calls unlocked npm install");
  assert.equal(firstCalls.filter((c) => c.tool === "pnpm").length, 1, "installs cloud/node_modules for wrangler");
  const privateCloud = join(firstCalls.find((c) => c.tool === "pre-deploy-check").cwd, "cloud");
  assert.deepEqual(firstCalls.find((c) => c.tool === "pnpm").args, ["--dir", privateCloud, "install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts"]);
  assert.equal(firstCalls.filter((c) => c.tool === "web-tools").length, 1);
  assert.equal(firstCalls.filter((c) => c.tool === "build-web").length, 1);
  assert.equal(firstCalls.find((c) => c.tool === "web-tools").pionToken, "tok");
  assert.equal(firstCalls.find((c) => c.tool === "build-web").fakePionTool, "ok");
  assert.equal(firstCalls.find((c) => c.tool === "build-web").orgOutEnv, "");
  const py1 = firstCalls.find((c) => c.tool === "python3");
  assert.equal(py1.workerModulesIsLink, true);
  assert.equal(py1.workerModulesTarget, join(privateCloud, "node_modules"));

  const r2 = org.run(["--dry-run", "org"], { PION_TOKEN: "tok", STILLFAIL_ORG_OUT: orgOut });
  assert.equal(r2.status, 0, r2.stderr);
  const allCalls = org.readTrace();
  assert.equal(allCalls.filter((c) => c.tool === "web-tools").length, 1, "reuses existing org-dist");
  assert.equal(allCalls.filter((c) => c.tool === "build-web").length, 1, "reuses existing org-dist");
  assert.equal(allCalls.filter((c) => c.tool === "pnpm").length, 2, "each private checkout gets its own Wrangler");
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
  secretEnv.AFK_OIDC_PRIMARY = "1";
  secretEnv.AFK_OIDC_JSON = "{}";
  const res = f.run(["--dry-run", "api"], secretEnv);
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
  assert.equal(check.hasCloud, false);
  assert.equal(check.hasAdminSrc, false);
  assert.equal(check.rootModulesIsLink, false);
  assert.equal(check.cloudModulesIsLink, false);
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

test("API forwards optional deployment settings and preserves an embedded primary flag", (t) => {
  const f = setupFixture();
  t.after(f.cleanup);
  const env = {
    PION_TOKEN: "tok",
    L4ES_PLATFORM_JSON: '{"org_id":1}',
    REPLICA_R2_JSON: '{"bucket":"acme"}',
    AFK_OIDC_JSON: '{"name":"Acme","primary":true}',
  };
  for (const [flag, expected] of [
    ["", env.AFK_OIDC_JSON],
    ["1", '{"name": "Acme", "primary": true}'],
    ["false", '{"name": "Acme", "primary": false}'],
  ] as const) {
    const result = f.run(["--dry-run", "api"], { ...env, AFK_OIDC_PRIMARY: flag, EXPECT_AFK_JSON: expected });
    assert.equal(result.status, 0, result.stderr);
    const deploy = f.readTrace().findLast((c) => c.tool === "python3");
    assert.deepEqual(deploy.deployFiles, ["afk-oidc.json", "l4es-platform.json", "replica-r2.json"]);
  }
  for (const override of [{ AFK_OIDC_PRIMARY: "typo" }, { AFK_OIDC_PRIMARY: "1", AFK_OIDC_JSON: "" }]) {
    const result = f.run(["--dry-run", "api"], { ...env, ...override });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /AFK_OIDC_PRIMARY/);
    assert.doesNotMatch(result.stderr, /Acme|typo/);
  }
});

test("all API deployments forward the same settings", () => {
  for (const name of ["pipeline", "deploy-enterprise", "monoid", "move-cloud"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    const steps = workflow.split(/^      - /m).filter((step) =>
      name === "move-cloud" ? step.includes("sh .github/deploy-enterprise.sh api") : step.startsWith("name: Deploy api"),
    );
    assert.equal(steps.length, name === "monoid" ? 1 : 2);
    for (const step of steps) {
      assert.ok(
        step.includes("AFK_OIDC_PRIMARY: ${{ secrets.AFK_OIDC_PRIMARY || vars.AFK_OIDC_PRIMARY }}"),
        `${name}: AFK_OIDC_PRIMARY must include || vars.AFK_OIDC_PRIMARY`,
      );
      for (const key of ["L4ES_PLATFORM_JSON", "REPLICA_R2_JSON"]) {
        assert.ok(step.includes(`${key}: \${{ secrets.${key}`), `${name}: missing ${key}`);
      }
    }
  }
});

test("modified workflows have no duplicate keys inside any step env block", () => {
  for (const name of ["pipeline", "deploy-enterprise", "monoid", "move-cloud", "contributions-cloud"]) {
    const lines = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8").split(/\r?\n/);
    let envIndent: number | null = null;
    let seen = new Map<string, number>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = line.length - line.trimStart().length;
      if (envIndent !== null) {
        if (indent <= envIndent) {
          envIndent = null;
          seen = new Map();
        } else {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(trimmed);
          if (m) {
            const key = m[1]!;
            assert.equal(seen.has(key), false, `${name}.yml:${i + 1} duplicates env key ${key} (first defined at line ${seen.get(key)})`);
            seen.set(key, i + 1);
          }
          continue;
        }
      }
      if (/^env:\s*(#.*)?$/.test(trimmed)) {
        envIndent = indent;
        seen = new Map();
      }
    }
  }
});
