// scripts/station-support-apart.ts: the station's test support stands without station/src, and nothing outside
// station/ goes back to the old places of its modules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { OUTSIDE, wrongs } from "../scripts/station-support-apart.ts";

const root = resolve(import.meta.dirname, "..");
const SEAL = "station/test/support/secret-run/seal.ts";
/// Its old place, put together here: this file is one of those looked at.
const OLD = ["station", "src", "secret-run/seal.ts"].join("/");

/// What is wrong in a repository of these files, beside one of each tree that has to be there.
function of(files: Record<string, string>, then?: (git: (...args: string[]) => void, dir: string) => void): string[] {
  const dir = mkdtempSync(join(tmpdir(), "support-apart-"));
  try {
    const git = (...args: string[]) => { execFileSync("git", args, { cwd: dir, stdio: "ignore" }); };
    git("init", "-q");
    const all = { [SEAL]: "export {};\n", ...Object.fromEntries(OUTSIDE.map((tree) => [`${tree}here.test.ts`, "export {};\n"])), ...files };
    for (const [file, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    git("add", "-A");
    then?.(git, dir);
    return wrongs(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("this repository's support modules stand apart", () => assert.deepEqual(wrongs(root), []));

test("an old place named outside station/ is found: either quote, every extension, every tree", () => {
  for (const tree of OUTSIDE) {
    for (const ext of ["ts", "mts", "cts", "mjs", "cjs", "js"]) {
      for (const quote of ['"', "'"]) {
        const file = `${tree}deep/x.${ext}`;
        assert.deepEqual(of({ [file]: `\nimport { seal } from ${quote}../../${OLD}${quote};\n` }),
          [`${file}:2: names ${OLD}: take it from station/test/support/`]);
      }
    }
  }
  assert.equal(of({ "scripts/x.ts": `join(root, "${OLD}")\n` }).length, 1, "a path from the root");
  assert.deepEqual(of({
    "test/x.ts": 'import "../station/test/support/secret-run/seal.ts";\nimport "../station/src/store/store.ts";\n',
    "station/test/x.test.ts": 'import "../src/secret-run/seal.ts";\n',
  }), [], "the new place, another module, and the station's own tests");
});

test("a support module imports itself, shared/ and packages alone", () => {
  const file = "station/test/support/vault/x.ts";
  for (const line of [
    'import { a } from "../../../src/vault/plain.ts";', "import { a } from '../../../src/vault/plain.ts';",
    'import type { A } from "../../../src/vault/plain.ts";', 'export * from "../../../src/vault/plain.ts";',
    'import "../../../src/vault/plain.ts";', 'await import("../../../src/vault/plain.ts");',
    'require("../../../src/vault/plain.ts");', "import {\n  a,\n} from\n  '../../../src/vault/plain.ts';",
  ]) assert.match(of({ [file]: line }).join("\n"), /^station\/test\/support\/vault\/x\.ts:\d+: imports station\/src\/vault\/plain\.ts$/, line);
  assert.deepEqual(of({ [file]: "require(path);" }), [`${file}:1: imports a path it does not write out`]);
  assert.deepEqual(of({
    [file]: '// import "../../../src/vault/plain.ts"\n/* require("../../../src/a.ts") */\nimport "../secret-run/seal.ts";\n'
      + 'import "../../../../shared/lock.ts";\nimport "node:fs";\nimport "hono";\n',
  }), []);
});

test("a checkout that left files out, or lacks a tree, is refused and not passed", () => {
  const bad = { "test/x.ts": `import "../${OLD}";\n` };
  assert.equal(of(bad).length, 1);
  assert.match(of(bad, (git) => git("sparse-checkout", "set", "--no-cone", "/station/")).join("\n"), /not checked out \(\d+ such files\)/);
  assert.deepEqual(of({}, (git) => git("rm", "-rqf", "e2e")), ["e2e/: no file there, so nothing of it was looked at"]);
});

test("check.sh runs it for a change to any of these trees, in plan or in check-linux", () => {
  const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const found = /\n  if \[ \$full = 1 \] && touches '([^']+)'; then\n    step --inline "[^"]+" index node scripts\/station-support-apart\.ts\n  fi\n/.exec(check);
  assert.ok(found, "an inline step of its own");
  const ts = check.indexOf("\nif part ts; then\n");
  assert.ok(ts > 0 && ts < found.index && found.index < check.indexOf("\nfi\n", ts), "in the ts part, which plan runs on the whole tree when check-linux does not");
  const touches = new RegExp(found[1]!);
  for (const tree of [...OUTSIDE, "station/test/support/", "scripts/"]) {
    for (const ext of ["ts", "mts", "cts", "mjs", "cjs", "js"]) assert.match(`${tree}x.${ext}`, touches);
  }
});
