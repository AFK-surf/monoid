import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("wave_a4_p1_2_and_p1_3_installers_and_cli_wrappers", () => {
  it("bin/stillfail forwards --json for status, station status, station id, and heap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-cli-"));
    const fakeBin = join(dir, "fake-station.sh");
    await writeFile(fakeBin, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n", "utf8");
    await chmod(fakeBin, 0o755);
    const dataDir = join(dir, "data");
    const env = { ...process.env, STILLFAIL_STATION_BIN: fakeBin, STILLFAIL_DATA: dataDir };
    try {
      for (const [argv, expectedSub] of [
        [["status", "--json"], "status --json --data"],
        [["station", "status", "--json"], "status --json --data"],
        [["station", "id", "--json"], "id --json --data"],
        [["heap", "--json"], "heap --json --data"],
      ] as const) {
        const { stdout } = await execFileAsync("sh", [join(REPO_ROOT, "bin/stillfail"), ...argv], { env });
        assert.ok(
          stdout.includes(expectedSub),
          `bin/stillfail ${argv.join(" ")} must forward --json; got: ${stdout.trim()}`,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bin/stillfail uninstall removes this instance's systemd rescue unit while keeping other instances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-uninst-"));
    const fakeHome = join(dir, "home");
    const xdg = join(fakeHome, ".config");
    const unitDir = join(xdg, "systemd", "user");
    const dataA = join(dir, "data-a");
    const dataB = join(dir, "data-b");
    await mkdir(unitDir, { recursive: true });
    await mkdir(dataA, { recursive: true });
    await mkdir(dataB, { recursive: true });
    const stationUnit = join(unitDir, "stillfail-station.service");
    const rescueUnit = join(unitDir, "stillfail-rescue.service");
    const otherRescueUnit = join(unitDir, "monoid-rescue.service");
    await writeFile(stationUnit, `[Service]\nEnvironment=STILLFAIL_DATA=${dataA}\n`, "utf8");
    await writeFile(rescueUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${dataA}"\n`, "utf8");
    await writeFile(otherRescueUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${dataB}"\n`, "utf8");
    try {
      await execFileAsync("sh", [join(REPO_ROOT, "bin/stillfail"), "uninstall"], {
        env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: xdg, STILLFAIL_DATA: dataA },
      });
      await assert.rejects(() => readFile(rescueUnit, "utf8"), "this instance's rescue unit must be removed");
      const kept = await readFile(otherRescueUnit, "utf8");
      assert.ok(kept.includes(dataB), "other instance's rescue unit must be preserved");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bin/stillfail.ps1 and cloud/src/install-windows.ts include stillfail-station-pion.exe, rescue uninstall, Swap rollback, and arg forwarding", async () => {
    const ps1 = await readFile(join(REPO_ROOT, "bin/stillfail.ps1"), "utf8");
    const installWin = await readFile(join(REPO_ROOT, "cloud/src/install-windows.ts"), "utf8");

    // P1-2: stillfail-station-pion.exe in process stop/cleanup lists
    assert.ok(
      ps1.includes("'stillfail-station-pion.exe'"),
      "bin/stillfail.ps1 $ours must include 'stillfail-station-pion.exe'",
    );
    assert.ok(
      installWin.includes("'stillfail-station-pion.exe'"),
      "cloud/src/install-windows.ts $ours must include 'stillfail-station-pion.exe'",
    );

    // P1-3: rescue task in bin/stillfail.ps1 Uninstall
    assert.ok(
      ps1.includes('"$task rescue"'),
      'bin/stillfail.ps1 Uninstall must stop & unregister "$task rescue"',
    );

    // P1-3: bin/stillfail.ps1 forwards extra flags on status / station status / station id
    assert.ok(
      !ps1.includes("{ $a[0] -eq 'status' -or $_ -eq 'station status' } { Run @('status', '--data', $data) }"),
      "bin/stillfail.ps1 must forward extra args (e.g. --json) for status / station status",
    );
    assert.ok(
      !ps1.includes("'station id' { Run @('id', '--data', $data) }"),
      "bin/stillfail.ps1 must forward extra args (e.g. --json) for station id",
    );

    // P1-3: Swap in install-windows.ts restores $swap.aside -> $app if Move-Item $new $app fails
    const swapIdx = installWin.indexOf("function Swap");
    const swapBlock = installWin.slice(swapIdx, swapIdx + 600);
    assert.ok(
      swapBlock.includes("catch") && swapBlock.includes("Move-Item $swap.aside $app"),
      "install-windows.ts Swap must restore $swap.aside -> $app if Move-Item $new $app fails",
    );

    // P1-3: replace in bin/stillfail.ps1 restores $aside -> $app if Move-Item $stage $app fails
    const repIdx = ps1.indexOf("Move-Item $stage $app");
    const repBlock = ps1.slice(Math.max(0, repIdx - 120), repIdx + 300);
    assert.ok(
      repBlock.includes("catch") && repBlock.includes("Move-Item $aside $app"),
      "bin/stillfail.ps1 replace must restore $aside -> $app if Move-Item $stage $app fails",
    );
  });

  it("cloud/src/install.ts install lock never steals from live holder at 300s and handover validates non-empty startedAt + live pid", async () => {
    const installSh = await readFile(join(REPO_ROOT, "cloud/src/install.ts"), "utf8");
    assert.ok(
      !installSh.includes('|| [ "$waited" -ge 300 ]; then rm -rf "$lock_dir"'),
      "Unix install lock must not forcibly rm -rf $lock_dir at 300s while holder is still alive",
    );
    assert.ok(
      !installSh.includes('elif [ "$(said startedAt)" != "$started" ]; then'),
      "Unix handover must not treat empty/missing station.json as handed=restarted",
    );
  });
});
