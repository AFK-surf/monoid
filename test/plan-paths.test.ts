// What one changed file plans (scripts/plan.sh), for the paths the pure-Pion app is built and tested from.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { planMatrix } from "./plan-matrix.ts";

const plan = (file: string, env: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(
    execFileSync("bash", ["scripts/plan.sh"], { input: `${file}\n`, encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push", ...env } })
      .trim().split("\n").map((l) => l.split("=", 2) as [string, string]),
  );

test("the station and its Mac bundle follow the updater's release inputs", () => {
  for (const [file, expected] of [
    ["pion/updater/packages/updater_sys/native/updater_sys.c", "true"],
    ["pion/updater/scripts/build.sh", "true"],
    ["pion/base/packages/base_codec/src/codec.pion", "true"],
    ["pion/updater/scripts/test.sh", "false"],
    ["pion/updater/packages/updater_core/src/core_test.pion", "false"],
    ["pion/updater/AGENTS.md", "false"],
  ] as const) {
    const flags = plan(file);
    assert.equal(flags.station, expected, file);
    assert.equal(flags.mac_build_macos, expected, file);
  }
});

test("a station host source change runs both the queue host and the Windows station checks", () => {
  const file = "pion/station-host/host_main/src/actors.pion";
  const queue = plan(file, { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" });
  assert.equal(queue.station, "true");
  assert.equal(queue.station_host_macos_build, "true");
  assert.equal(plan(file, { GITHUB_EVENT_NAME: "pull_request" }).station_host_macos_build, "false");
});

test("the queue reruns Linux checks and adds platform checks without changing the station release", () => {
  const files = [
    ".github/workflows/pipeline.yml", "client/shell/src/lib.rs", "station/native/helper/main.swift",
    "station/test/runner-windows.test.ts", "cloud/test/install-windows.test.ts", "client/delta-apply.ts",
  ].join("\n");
  const pr = plan(files, { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" });
  const queue = plan(files, { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" });
  for (const flag of ["check_mac", "station_host_macos", "mac_build_macos", "release_smoke", "windows_natives", "launcher_windows", "station_windows_test", "win_installer_test"]) {
    assert.equal(pr[flag], "false", flag);
    assert.equal(queue[flag], "true", flag);
  }
  for (const flag of ["station_host_sessions", "check_rust", "station_tests", "pion_scale", "cold_start", "side_core"]) {
    assert.equal(pr[flag], "true", flag);
    assert.equal(queue[flag], "true", flag);
  }
  assert.equal(queue.check_rust_matrix, pr.check_rust_matrix);
  assert.ok(JSON.parse(queue.check_rust_matrix!).include.length > 0);
  const main = plan(files, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
  const manual = plan(files, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch" });
  assert.equal(main.station_host_sessions, "true", "station_host_sessions");
  assert.equal(manual.station_host_sessions, "true", "station_host_sessions");
  assert.equal(main.station_host_macos, "false", "station_host_macos");
  assert.equal(manual.station_host_macos, "true", "station_host_macos");
  for (const p of [pr, queue, main, manual]) assert.equal(p.station, "true");
});

test("the APK's packer and the tools it is built with release Android's beta", () => {
  for (const f of ["pion/tools/apptools/packages/apk/src/build.pion", "pion/tools/apptools/packages/apk/src/sys.pion", "pion/tools/apptools/pion.toml", "pion/tools/apptools/pion.lock"]) {
    assert.equal(plan(f).android_beta, "true", f);
  }
});

test("the iOS app's own files run the Mac's checks", () => {
  assert.equal(plan("pion/app/ios/Info.plist").check_mac, "true");
});

test("the app's and the core's sources cold start them together on a branch", () => {
  assert.equal(plan("pion/app/packages/sfbase/src/sign_in.pion").cold_start, "true");
  assert.equal(plan("web/src/core/pion-worker.ts").cold_start, "true");
  assert.equal(plan("pion/app/scripts/memory-idb.mjs").cold_start, "true");
  assert.equal(plan("pion/app/scripts/cold-start-web.mjs").cold_start, "true");
  assert.equal(plan("pion/client-core/packages/sync/src/client.pion").cold_start, "true");
  assert.equal(plan("pion/client-core/pion.toml").cold_start, "true");
  assert.equal(plan("pion/client-core/pion.lock").cold_start, "true");
  assert.equal(plan("pion/client-core/test/fixtures/pc-scale.json.gz").cold_start, "false");
  assert.equal(plan("docs/development.md").cold_start, "false");
});

test("the core's end to end runs run on a branch", () => {
  assert.equal(plan("e2e/locks.ts").side_core, "true");
  assert.equal(plan("e2e/pion-core-driver.ts").side_core, "true");
  assert.equal(plan("pion/client-core/packages/core_runtime/native/core_runtime_stdio.c").side_core, "true");
  assert.equal(plan("scripts/e2e-local.sh").side_core, "true");
  // (the builds the runs' devices say are held to these floors: a raise alone must run them, #13686 did not)
  assert.equal(plan("station/src/api/oldest.ts").side_core, "true");
  assert.equal(plan("pion/station-host/host_mesh/src/member_builds.pion").side_core, "true");
  assert.equal(plan("shared/moved-from.ts").side_core, "true");
});

test("station host inputs select the matching Mac shards and Linux session tests on a branch", () => {
  assert.equal(plan("scripts/station-host-macos-cleanup.sh").station_host_macos, "true");
  const check = (path: string, expectedMac: string, expectedSessions = expectedMac) => {
    const p = plan(`pion/station-host/${path}`);
    assert.equal(p.station_host_macos, expectedMac, path);
    assert.equal(p.station_host_sessions, expectedSessions, path);
  };
  for (const path of [
    "tests/e2e/peer-pool-live.test.ts",
    "tests/blackbox/example.test.ts",
    "tests/ci-tap-suites.json",
    "tests/run-node-http-blackbox.mjs",
    "e2e/blackbox-suites.json",
  ]) check(path, "false");
  for (const path of [
    "host_sessions/src/member_reads.pion",
    "pion.toml",
    "pion.lock",
  ]) check(path, "true", "true");
  for (const path of [
    "host_upkeep/tests/integration.mjs",
    "scripts/build.sh",
    "tests/hub_rig/src/main.pion",
    "tests/runtime/src/main.pion",
    "tests/streams/src/main.pion",
  ]) {
    check(path, "true", "false");
    assert.equal(plan(`pion/station-host/${path}`).station_host_macos_build, "true", path);
  }
});

test("the station host's Windows tests alone run them on Windows, releasing no station", () => {
  for (const f of [
    "station/test/runner-windows.test.ts",
    "station/test/terminals.test.ts",
    "station/test/job-cli.test.ts",
    "station/test/windows-handoff.test.ts",
    "station/test/remote-windows-paths.test.ts",
    "station/test/ui-live.test.ts",
    "scripts/windows-checks.ts",
    "pion/station-host/tests/windows_lifecycle.mjs",
    "pion/station-host/host_upkeep/native/command_win_test.c",
    "pion/station-host/host_upkeep/native/memory_watch_win_test.c",
    "pion/station-host/host_runtime/native/tree_win_test.c",
    "pion/station-host/host_main/native/identity_win_test.c",
  ]) {
    const p = plan(f);
    assert.equal(p.station_windows_test, "true", f);
    assert.equal(p.station, "false", f);
  }
  assert.equal(plan("pion/station-host/tests/lifecycle.mjs").station_windows_test, "false");
  assert.equal(plan("station/test/runner.test.ts").station_windows_test, "false");
});

test("the web beta includes changes to the static build, the packer and its file list", () => {
  assert.equal(plan("cloud/build-static.ts").parts, "web-beta admin preview");
  assert.equal(plan("cloud/pack-web.ts").parts, "web-beta");
  assert.equal(plan("shared/brotli-cache.ts").parts, "web-beta");
  assert.equal(plan("shared/brotli-cache.ts").bundle, "true");
  // (the console's Worker imports the web's: web-assets, compat and guests deploy both)
  assert.equal(plan("cloud/src/web-assets.ts").parts, "web-beta admin");
  assert.equal(plan("cloud/src/guests.ts").parts, "web-beta admin");
  // (the console's Worker: its own, which the API's deploy does not carry)
  assert.equal(plan("cloud/src/admin-web.ts").parts, "admin");
  assert.equal(plan("cloud/src/admin-web.ts").api, "false");
});

test("web_beta says whether the web app goes out: only then do the static jobs wait for app-web and the browser's iroh", () => {
  for (const f of ["web/src/admin/app.tsx", "website/index.html", "cloud/src/preview.ts", "cloud/status/index.html"]) {
    const p = plan(f);
    assert.equal(p.static, "true", f);
    assert.equal(p.web_beta, "false", f);
    assert.doesNotMatch(p.parts!, /\bweb-beta\b/, f);
  }
  for (const f of ["web/src/app/boot.ts", "docs/releases/0.1.0.md", "pion/app/packages/sfapp/src/app.pion"]) {
    const p = plan(f);
    assert.equal(p.static, "true", f);
    assert.equal(p.web_beta, "true", f);
    assert.match(p.parts!, /\bweb-beta\b/, f);
  }
  assert.equal(plan("station/src/index.ts").web_beta, "false");
});

test("changes to the SQLite WASM build or its hosts run the Pion scale gate on branches", () => {
  for (const file of [
    "web/src/core/sql-meter.ts",
    "web/src/core/wasm-sql.ts",
    "pion/client-core/test/chat-counts-scale.ts",
    "pion/client-core/scripts/pion-scale-corpus-gen.mjs",
    "pion/client-core/test/scale/core.ts",
    "pion/client-core/test/scale/real-size.ts",
    "package.json",
    "pnpm-lock.yaml",
    ".node-version",
  ]) {
    assert.equal(plan(file).pion_scale, "true", file);
    assert.equal(plan(file, { GITHUB_REF: "refs/heads/main" }).pion_scale, "false", file);
  }
  assert.equal(plan("client/i18n/brand.ts").pion_scale, "false");
});

test("shared client helpers cold start the app only on branches and do not select side-core", () => {
  for (const file of ["base64", "calendar", "format", "json", "whitespace"]) {
    const path = `client/${file}.ts`;
    const branch = plan(path);
    assert.equal(branch.cold_start, "true", path);
    assert.equal(branch.side_core, "false", path);
    assert.equal(plan(path, { GITHUB_REF: "refs/heads/main" }).cold_start, "false", path);
  }
  for (const path of ["client/format.tsx", "client/x/json.ts", "client/other.ts"]) assert.equal(plan(path).cold_start, "false", path);
});

const parts = (p: Record<string, string>) => (p.parts ?? "").split(" ").filter(Boolean);

test("the shared gate driver runs the scale gate without shipping an app or the TUI", () => {
  const p = plan("pion/client-core/packages/core_gate/src/frame_told.pion");
  assert.equal(p.pion_scale, "true");
  assert.ok(!parts(p).includes("web-beta"));
  for (const flag of ["android_beta", "mac_beta", "win_beta", "tui", "cold_start"]) assert.equal(p[flag], "false", flag);
});

test("the shared modules only the deleted TypeScript core bundled deploy no web, console or app", () => {
  for (const f of ["shared/pq-sig.ts", "shared/hub-stream-frame.ts", "shared/tofu-form.ts", "shared/moved-from.ts", "shared/rig-form.ts", "shared/inbox-state.ts"]) {
    const p = plan(f);
    assert.deepEqual(parts(p), [], f);
    for (const flag of ["android_beta", "mac_beta", "win_beta", "cold_start"]) assert.equal(p[flag], "false", `${f} ${flag}`);
    // (what still reads them: the station, and the cloud's API and relay for the keys)
    assert.equal(p.station, "true", f);
  }
  assert.equal(plan("shared/pq-sig.ts").api, "true");
  assert.equal(plan("shared/pq-sig.ts").relay, "true");
  assert.equal(plan("shared/hub-stream-frame.ts").api, "false");
  // (the console's whitespace, through client/whitespace.ts)
  assert.ok(parts(plan("shared/whitespace.ts")).includes("admin"));
});

test("the console and the web app deploy only for what each is built from", () => {
  const console_ = plan("web/src/admin/console.tsx");
  assert.deepEqual(parts(console_), ["admin"]);
  for (const f of ["web/src/app/boot.ts", "web/src/core/pion-worker.ts", "client/shell/src/lib.rs", "web/public/mbui/app.js", "web/app.html", "client/iroh-wasm/src/lib.rs"]) {
    assert.ok(!parts(plan(f)).includes("admin"), f);
  }
  const boot = plan("web/src/app/boot.ts");
  assert.ok(parts(boot).includes("web-beta"));
  // (the cold start runs the core's worker host, web/src/core, never the page's: pion/app/scripts/cold-start-web.mjs)
  assert.equal(boot.cold_start, "false");
  const shell = plan("client/shell/src/lib.rs");
  assert.ok(!parts(shell).includes("web-beta"));
  for (const flag of ["android_beta", "mac_beta", "win_beta"]) assert.equal(shell[flag], "true", flag);
  for (const f of ["web/src/ui.tsx", "web/ui/src/parts.tsx", "web/src/login/page.tsx", "web/src/styles/index.ts", "client/format.ts", "client/i18n/catalog/en/web-login.json", "web/public/favicon.svg", "web/vite.config.ts", "web/admin-build.ts"]) {
    assert.ok(parts(plan(f)).includes("admin"), f);
  }
  // (vite.config.ts imports admin-build.ts in both builds)
  assert.ok(parts(plan("web/admin-build.ts")).includes("web-beta"));
});

test("what signs and makes deltas of the desktop betas releases them, never Android's for the keys, nor the web", () => {
  for (const f of ["shared/release-keys.ts", "shared/release-signed.ts", "shared/delta.ts", "scripts/release-included.ts", "scripts/changelog.ts"]) {
    const p = plan(f);
    for (const flag of ["mac_beta", "win_beta", "station"]) assert.equal(p[flag], "true", `${f} ${flag}`);
    assert.equal(p.cold_start, "false", f);
    for (const part of ["web-beta", "admin"]) assert.ok(!parts(p).includes(part), `${f} ${part}`);
  }
  assert.equal(plan("shared/release-keys.ts").android_beta, "false");
  assert.equal(plan("shared/release-signed.ts").android_beta, "false");
  assert.equal(plan("shared/delta.ts").android_beta, "true");
});

test("the preview host deploys for every file it is made of, the annotate bundle alone", () => {
  for (const f of ["web/src/annotate/frame.ts", "cloud/src/previewSocket.ts", "cloud/src/i18n.ts", "cloud/src/here.ts", "client/i18n/brand.ts", "client/i18n/catalog/en/cloud.json", "client/i18n/catalog/zh/common.json", "cloud/package.json", "cloud/pnpm-lock.yaml", "package.json", "pnpm-lock.yaml"]) {
    const p = plan(f);
    assert.ok(parts(p).includes("preview"), f);
    assert.equal(p.bundle, "true", f);
  }
  assert.deepEqual(parts(plan("web/src/annotate/frame.ts")), ["preview"]);
  for (const f of ["client/i18n/catalog/en/station.json", "cloud/src/index.ts"]) assert.ok(!parts(plan(f)).includes("preview"), f);
});

test("the browser's iroh deploys the web for its vendored crates and native.ts, not for the shell's alone", () => {
  for (const f of ["vendor/netwatch/src/lib.rs", "vendor/noq-udp/src/lib.rs", "vendor/n0-mainline/Cargo.toml", "vendor/iroh-mdns-address-lookup/src/lib.rs", "vendor/swarm-discovery/src/lib.rs", "scripts/native.ts"]) {
    const p = plan(f);
    assert.ok(parts(p).includes("web-beta"), f);
    assert.equal(p.bundle, "true", f);
  }
  const adb = plan("vendor/libadb/src/lib.rs");
  assert.ok(!parts(adb).includes("web-beta"));
  assert.equal(adb.bundle, "false");
  for (const flag of ["android_beta", "mac_beta", "win_beta", "station"]) assert.equal(adb[flag], "true", flag);
});

test("a branch runs only the inline base guards when Linux runs and check-base selects no steps", () => {
  const file = "test/pipeline-gates.test.ts";
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const env = { GITHUB_EVENT_NAME, range: "base..head" };
    const empty = [file, "web/src/admin/console.ts", "pion/app/android/app/src/main/AndroidManifest.xml",
      ".github/workflows/rules.yml\npion/rules/protocol/check.sh"];
    const nonempty = [
      "cloud/src/index.ts", "test/admin-words.ts", "web/src/admin/views/new.ts", "station/src/main.ts",
      "station/test/example.test.ts", "scripts/reader-skips.ts", "test/reader-skips.test.ts",
      "pion/rules/packages/lock/src/lock.pion", "pion/cli/scripts/test.sh", "scripts/check.sh",
      "cloud/AGENTS.md", "station/CLAUDE.md", ".github/AGENTS.md", ".github/workflows/pipeline.yml",
      "unknown/file.ts",
    ];
    const paths = [...empty, ...nonempty.map((p) => file + "\n" + p)];
    const inputs = paths.map((changed) => ({ changed, GITHUB_REF: "refs/heads/branch", ...env }));
    const plans = planMatrix(inputs);
    for (const [i, { flags, raw }] of plans.entries()) {
      const path = paths[i]!;
      assert.equal(flags.check_linux, "true", path);
      assert.equal(flags.check_base, String(i >= empty.length), path);
      // Compare the full CLI response on both sides of the shortcut.
      if (i === 0 || i === empty.length) {
        assert.equal(raw, execFileSync("bash", ["scripts/plan.sh"], {
          input: path + "\n", encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/branch", ...env },
        }));
      }
    }
    assert.equal(plan(file, { ...env, range: "all" }).check_base, "true");
    assert.equal(plan(file, { ...env, range: "" }).check_base, "true");
    assert.equal(plan(file, { ...env, GITHUB_REF: "refs/heads/main" }).check_base, "true");
    assert.equal(plan(file, { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" }).check_base, "true");
  }
});

test("only branch checks with two exact endpoints can move more work into plan", () => {
  const range = "a".repeat(40) + ".." + "b".repeat(40);
  const file = "pion/station-main/packages/station_sys/native/station_sys.c";
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const env = { range, GITHUB_EVENT_NAME };
    assert.equal(plan(file, env).check_linux, "false");
    for (const other of ["unknown/input", ".github/AGENTS.md", ".github/workflows/rules.yml",
      "scripts/station-slice.sh", "scripts/native.ts", "pion/client-core/scripts/gen-pc-scale-fixture.mjs",
      "station/test/pion-station-hygiene.test.ts", "cloud/src/index.ts"]) {
      assert.equal(plan(file + "\n" + other, env).check_linux, "true", other);
    }
    for (const invalid of ["", "all", "x..y", range.replace("..", "...")]) {
      const flags = plan(file, { ...env, range: invalid });
      assert.equal(flags.check_linux, "true");
      assert.equal(flags.check_linux_bounded, "false");
    }
    assert.equal(plan(file, { ...env, GITHUB_REF: "refs/heads/main" }).check_linux, "true");
    for (const extra of ["docs/releases/0.1.1.md", "scripts/changelog.ts", ".github/workflows/pipeline.yml"]) {
      assert.equal(plan(file + "\n" + extra, env).check_linux_bounded, "false", extra);
    }
    assert.equal(plan("test/plan-paths.test.ts", env).check_linux_cache, "false");
    assert.equal(plan("cloud/src/index.ts", env).check_linux_cache, "true");
    assert.equal(plan(".github/workflows/pipeline.yml", env).check_linux_cache, "true");
  }
  assert.equal(plan(file, { range, GITHUB_EVENT_NAME: "workflow_dispatch" }).check_linux, "true");
});

test("new base shortcuts require exact endpoints, a Linux job and no selected base steps", () => {
  const range = "a".repeat(40) + ".." + "b".repeat(40);
  for (const GITHUB_EVENT_NAME of ["pull_request", "merge_group"]) {
    const env = { GITHUB_EVENT_NAME, range };
    for (const file of ["client/i18n/catalog/en/web-pages.json", "pion/launcher/scripts/test-launcher.sh",
      "pion/client-core/test/chat-counts-scale.ts", "web/public/privacy.html"]) {
      const changed = file + "\ntest/pipeline-gates.test.ts";
      const flags = plan(changed, env);
      assert.equal(flags.check_linux, "true", file);
      assert.equal(flags.check_base, "false", file);
      for (const invalid of ["base..head", "all", range.replace("..", "...")]) {
        assert.equal(plan(changed, { ...env, range: invalid }).check_base, "true", file);
      }
    }
    for (const path of ["client/i18n/catalog/en/station.json", "client/i18n/catalog/en/cloud.json",
      "pion/launcher/launcher/src/main.pion", "unknown/file", ".github/workflows/pipeline.yml"]) {
      assert.equal(plan("web/public/privacy.html\n" + path, env).check_base, "true", path);
    }
  }
});

test("enterprise deploy bridge files stay standalone without triggering unrelated suites", () => {
  for (const file of [".github/workflows/deploy-enterprise.yml", ".github/deploy-enterprise.sh"]) {
    const flags = plan(file, { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" });
    for (const flag of ["station_tests", "launcher_windows", "check_mac"]) {
      assert.equal(flags[flag], "false", `${file} ${flag}`);
    }
  }
  const checkSh = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const rule = checkSh.match(/if \[ \$tests_ran = 0 \] && touches '([^']+)'; then\s+step "[^"]+" node --test test\/deploy-enterprise-sh\.test\.ts\s+fi/);
  assert.ok(rule, "scripts/check.sh triggers test/deploy-enterprise-sh.test.ts");
  const re = new RegExp(rule[1]!);
  assert.equal(re.test(".github/deploy-enterprise.sh"), true);
  assert.equal(re.test("test/deploy-enterprise-sh.test.ts"), true);
  assert.equal(re.test(".github/deploy.sh"), false);
});
