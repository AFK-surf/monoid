import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = join(root, "pion", "app");

function envWithoutMoon(): NodeJS.ProcessEnv {
  const pathDirs = (process.env.PATH ?? "")
    .split(":")
    .filter((d) => d && !existsSync(join(d, "moon")) && !existsSync(join(d, "moon.exe")));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: pathDirs.join(":") };
  delete env.STILLFAIL_REAL_MOON;
  delete env.MOON_HOME;
  return env;
}

test("win.sh variant() without MoonBit matches mac-app.sh python fallback across all variants.json variants and rejects bogus", () => {
  const manifest = JSON.parse(readFileSync(join(appDir, "variants.json"), "utf8")) as {
    windows?: { company?: string };
    variants: Record<string, { windows?: { company?: string } }>;
  };
  const variantNames = Object.keys(manifest.variants);
  assert.ok(variantNames.length >= 5, `expected release variants in variants.json, got ${variantNames.length}`);

  for (const variantName of variantNames) {
    const macOut = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
export STILLFAIL_IN_MAC_APP_SH=1 STILLFAIL_VARIANT="$1"
. "$2/scripts/mac-app.sh"
[ -z "\${STILLFAIL_REAL_MOON:-}" ] || { echo "unexpected STILLFAIL_REAL_MOON=\$STILLFAIL_REAL_MOON" >&2; exit 2; }
load_variant
node -e 'process.stdout.write(JSON.stringify({id:process.argv[1],name:process.argv[2],exe:process.argv[3],feed:process.argv[4],zipName:process.argv[5],envKv:process.argv[6],schemes:process.argv[7]}))' "$ID" "$NAME" "$EXE" "$FEED" "$ZIP_NAME" "$ENV_KV" "\${SCHEMES[*]:-}"`,
        "_",
        variantName,
        appDir,
      ],
      { env: envWithoutMoon(), encoding: "utf8" },
    );
    const mac = JSON.parse(macOut) as {
      id: string;
      name: string;
      exe: string;
      feed: string;
      zipName: string;
      envKv: string;
      schemes: string;
    };

    const winOut = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
export STILLFAIL_IN_WIN_SH=1 INVAR_BUILD=9999 STILLFAIL_VARIANT="$1"
. "$2/scripts/win.sh"
[ -z "\${STILLFAIL_REAL_MOON:-}" ] || { echo "unexpected STILLFAIL_REAL_MOON=\$STILLFAIL_REAL_MOON" >&2; exit 2; }
variant
node -e 'process.stdout.write(JSON.stringify({id:process.argv[1],name:process.argv[2],exe:process.argv[3],dir:process.argv[4],company:process.argv[5],schemes:process.argv[6],extra:process.argv[7],appEnv:process.argv[8],stubEnv:process.argv[9]}))' "$id" "$name" "$exe" "$dir" "$company" "$schemes" "$extra" "$(app_env_lines 9999)" "$(stub_env_lines 9999)"`,
        "_",
        variantName,
        appDir,
      ],
      { env: envWithoutMoon(), encoding: "utf8" },
    );
    const win = JSON.parse(winOut) as {
      id: string;
      name: string;
      exe: string;
      dir: string;
      company: string;
      schemes: string;
      extra: string;
      appEnv: string;
      stubEnv: string;
    };

    const expectedExtraLines = [
      `STILLFAIL_UPDATE_FEED=${mac.feed.replace(/^mac/, "win")}`,
      ...(mac.envKv
        ? mac.envKv.split(";").filter((kv) => kv.includes("=") && !kv.startsWith("STILLFAIL_STATION_LABEL="))
        : []),
    ];
    const expectedCompany = manifest.variants[variantName]?.windows?.company ?? manifest.windows?.company ?? "";

    assert.equal(win.id, mac.id, `${variantName}.id`);
    assert.equal(win.name, mac.name, `${variantName}.name`);
    assert.equal(win.exe, variantName === "preview" ? "stillfail" : mac.exe, `${variantName}.exe`);
    assert.equal(win.dir, mac.zipName, `${variantName}.dir`);
    assert.equal(win.company, expectedCompany, `${variantName}.company`);
    assert.equal(win.schemes, mac.schemes.split(" ").filter(Boolean).join(","), `${variantName}.schemes`);
    assert.equal(win.extra, expectedExtraLines.join("\n"), `${variantName}.extra`);
    // the program's and the stub's RCDATA "INVAR_ENV" read back as the pinned Invar's host reads it (KEY=VALUE lines,
    // win_app.c's INVAR_APP_VERSION the version people read)
    for (const [what, text] of [["app", win.appEnv], ["stub", win.stubEnv]] as const) {
      const env = new Map(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      assert.equal(env.get("INVAR_APP_VERSION"), "0.1.9999", `${variantName} ${what}: INVAR_APP_VERSION`);
      assert.equal(env.get("INVAR_BUILD"), "9999", `${variantName} ${what}: INVAR_BUILD`);
      assert.equal(env.get("INVAR_APP_ID"), mac.id, `${variantName} ${what}: INVAR_APP_ID`);
      assert.equal(env.get("INVAR_APP_NAME"), mac.name, `${variantName} ${what}: INVAR_APP_NAME`);
      assert.ok(![...env.keys()].some((k) => k.endsWith("_APP_VERSION") && k !== "INVAR_APP_VERSION"), `${variantName} ${what}: ${text}`);
    }
  }

  assert.throws(
    () =>
      execFileSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
export STILLFAIL_IN_WIN_SH=1 STILLFAIL_VARIANT=bogus
. "$1/scripts/win.sh"
variant`,
          "_",
          appDir,
        ],
        { env: envWithoutMoon(), stdio: "pipe" },
      ),
    "bogus variant should fail",
  );
});

test("pion/app/scripts/assets without MoonBit extracts every carried file valid", () => {
  const outDir = mkdtempSync(join(tmpdir(), "app-assets-nomoon-"));
  try {
    const stdout = execFileSync("bash", [join(appDir, "scripts", "assets"), outDir], {
      env: envWithoutMoon(),
      encoding: "utf8",
    });
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 5);

    const ttf = readFileSync(join(outDir, "jetbrains_mono.ttf"));
    assert.ok(ttf.length > 50_000, `jetbrains_mono.ttf too small: ${ttf.length}`);
    assert.deepEqual([...ttf.subarray(0, 4)], [0x00, 0x01, 0x00, 0x00], "TTF header magic");
    assert.ok(lines.includes(`jetbrains_mono.ttf ${ttf.length}`));

    for (const gzName of ["math_glyphs.gz", "share_400.gz", "share_600.gz", "christmas_recap_2026.html.gz"]) {
      const gz = readFileSync(join(outDir, gzName));
      assert.ok(gz.length > 10_000, `${gzName} too small: ${gz.length}`);
      assert.deepEqual([...gz.subarray(0, 2)], [0x1f, 0x8b], `${gzName} gzip magic`);
      assert.ok(lines.includes(`${gzName} ${gz.length}`));
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
