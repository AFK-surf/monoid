// scripts/station-support-apart.ts: the station's test support stands without station/src, nothing outside station/
// goes back to the old places of its modules, and nothing there reaches station/src, itself or by what it imports.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { KEPT, OUTSIDE, UNREAD, readInto, wrongs } from "../scripts/station-support-apart.ts";

const root = resolve(import.meta.dirname, "..");
const SEAL = "station/test/support/secret-run/seal.ts";
/// Its old place, put together here: this file is one of those looked at.
const OLD = ["station", "src", "secret-run/seal.ts"].join("/");

/// What is wrong in a repository of these files, beside one of each tree that has to be there; `kept`: the station's own
/// tests held to it.
function of(files: Record<string, string>, then?: (git: (...args: string[]) => void, dir: string) => void, kept: string[] = []): string[] {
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
    return wrongs(dir, kept);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("this repository's support modules stand apart", () => assert.deepEqual(wrongs(root), []));

test("an old place named outside station/ is found: either quote, every extension, every tree", () => {
  for (const tree of OUTSIDE) {
    for (const ext of ["ts", "mts", "cts", "mjs", "cjs", "js", "tsx", "jsx"]) {
      for (const quote of ['"', "'"]) {
        const file = `${tree}deep/x.${ext}`;
        assert.deepEqual(of({ [file]: `\nimport { seal } from ${quote}../../${OLD}${quote};\n` }),
          [`${file}:2: names ${OLD}: take it from station/test/support/`]);
      }
    }
  }
  assert.equal(of({ "scripts/x.ts": `join(root, "${OLD}")\n` }).length, 1, "a path from the root");
  assert.deepEqual(of({
    "test/x.ts": 'import "../station/test/support/secret-run/seal.ts";\n',
    "station/test/x.test.ts": 'import "../src/secret-run/seal.ts";\n',
  }), [], "the new place, and the station's own tests");
});

test("station/src is reached by nothing outside station/, however far the way there", () => {
  const src = (up: string, file = "store/store.ts") => `${up}station/${"src"}/${file}`;
  for (const line of [
    `import { a } from "${src("../")}";`, `import type { A } from '${src("../")}';`, `export * from "${src("../")}";`,
    `import "${src("../")}";`, `await import("${src("../")}");`, `require("${src("../")}");`, `new URL("${src("../")}", import.meta.url);`,
    `await import(\`${src("../")}\`);`, `import {\n  a,\n} from\n  "${src("../")}";`, `import "${src("../")}?fresh";`,
    `import(/*webpackIgnore: true*/ "${src("../")}");`, `require(\n  // why\n  "${src("../")}");`, `import /* a ** b */ "${src("../")}";`,
    `new URL(/* a */ "${src("../")}", import.meta.url);`, `new/* a */URL("${src("../")}", import.meta.url);`, `new URL/* a */("${src("../")}", import.meta.url);`,
    `new // why\nURL("${src("../")}", import.meta.url);`, `require.resolve("${src("../")}");`, `import.meta.resolve("${src("../")}");`,
  ]) {
    for (const file of ["test/x.ts", "web/x.tsx", "web/x.jsx", "cloud/x.mjs"]) {
      assert.match(of({ [file]: line }).join("\n"), new RegExp(`^${file}:\\d+: names ${src("")}$`), line);
    }
  }
  // A `$` is a letter of a path in quotes; in a template the path is not written out.
  for (const quote of ['"', "'"]) {
    assert.deepEqual(of({ "test/x.ts": `import ${quote}${src("../", "a$b.ts")}${quote};\n` }), [`test/x.ts:1: names ${src("", "a$b.ts")}`]);
  }
  assert.deepEqual(of({ "test/x.ts": `newURL("${src("../")}"); renew URL;\n` }), [], "no `new` of its own");
  // Through a station's test, through two, round a circle, and through a file no commit has yet.
  const [a, b] = ["station/test/a.ts", "station/test/b.ts"];
  const through = { "test/x.ts": '\nimport "../station/test/a.ts";\n', [a]: 'import "./b.ts";\n', [b]: `import "./a.ts";\n\nimport "../${"src"}/main.ts";\n` };
  assert.deepEqual(of(through), [`${b}:3: names ${src("", "main.ts")}, reached from ${a} from test/x.ts`]);
  assert.deepEqual(of(through, (git) => git("rm", "-q", "--cached", b)), [`${b}:3: names ${src("", "main.ts")}, reached from ${a} from test/x.ts`]);
  assert.deepEqual(of({ ...through, "test/x.ts": "export {};\n" }), [], "a station's test nothing outside imports");
  assert.deepEqual(of({ "test/x.ts": `new URL("../station/${"src"}", import.meta.url);\n` }), [`test/x.ts:1: names station/${"src"}`], "the whole of it");
});

test("station/src is reached by an import or a URL a file puts together of what it says itself", () => {
  const [src, main] = ["src", `station/${"src"}/main.ts`];
  const outside = "test/x.ts";
  for (const line of [
    `import("../station/" + "${src}/main.ts");`, `new URL("../station/" + "${src}/main.ts", import.meta.url);`, `require("../station/" + "${src}/main.ts");`,
    `require.resolve("../station/" + "${src}/main.ts");`, `import.meta.resolve("../station/" + "${src}/main.ts");`, `import(/* a */ "../station/" + /* b */ "${src}/main.ts");`,
    `import("../station/${src}/" + "main.ts");`, `new URL("../station/${src}/" + "main.ts", import.meta.url);`, `import("../station/./" + "${src}/main.ts?fresh=" + n);`,
    `import(join(root, "station", "${src}", "main.ts"));`, `import(pathToFileURL(join(import.meta.dirname, "..", "station", "${src}/main.ts")).href);`,
    `new URL("${src}/main.ts", new URL("../station/", import.meta.url));`, `new URL("${src}/main.ts", new URL("../station/test/..", import.meta.url));`,
  ]) assert.deepEqual(of({ [outside]: `\n${line}\n` }), [`${outside}:2: names ${main}`], line);
  // By a constant, by two, in a template; one whose end the file does not say is said as far as it goes.
  for (const line of [`const a = "../station/"; await import(a + "${src}/main.ts");`, `const a = "../station"; const b = \`\${a}/${src}\`; await import(\`\${b}/main.ts\`);`]) {
    assert.deepEqual(of({ [outside]: line }), [`${outside}:1: names ${main}`], line);
  }
  assert.deepEqual(of({ [outside]: `await import(\`../station/${src}/\${name}.ts\`);\n` }), [`${outside}:1: names station/${src}/`]);
  // In a station's test that is kept, a read by a path that goes about too; and each once.
  const kept = "station/test/deep/a.test.ts";
  const says = (text: string) => of({ [kept]: text }, undefined, [kept]);
  assert.deepEqual(says(`const p = "../../"; await import(p + "${src}/main.ts");\n`), [`${kept}:1: names ${main}`]);
  assert.deepEqual(says(`await import(join(root, "station", "${src}", "main.ts"));\n`), [`${kept}:1: names ${main}`]);
  assert.deepEqual(says(`readFileSync("station/./${src}/main.ts");\n`), [`${kept}:1: reads ${main}, which goes with the Node station`]);
  // The way there goes on through a file so named.
  assert.deepEqual(of({ [outside]: 'const b = "../station/test/";\nawait import(b + "b.ts");\n', "station/test/b.ts": `\nimport("../" + "${src}/main.ts");\n` }),
    [`station/test/b.ts:2: names ${main}, reached from ${outside}`]);
  // What is not one: another tree's, a package's, a name a function is given, a path nobody here says.
  for (const line of [
    `import("../pion/station/" + "${src}/main.ts");`, `import("station" + "/${src}/main.ts");`, `const f = (p: string) => import(p);`, `await import(name);`,
    `import("../station/" + name);`, `new URL("/${src}/" + "main.ts", import.meta.url);`, `new URL("station/${src}/" + id, "https://example.com");`,
  ]) assert.deepEqual(of({ [outside]: line }), [], line);
});

test("a module's old place is found however it is written, and each place is said once", () => {
  for (const line of [
    `import "../${OLD}?fresh";`, `await import(\`../${OLD}\`);`, `import(/*webpackIgnore: true*/ "../${OLD}");`,
    `new URL(\`../${OLD}\`, import.meta.url);`, `import "../${OLD.replace(/\.ts$/, "")}";`,
  ]) assert.match(of({ "test/x.ts": line }).join("\n"), /^test\/x\.ts:1: names station\/src\/secret-run\/seal(\.ts)?(: take it from station\/test\/support\/)?$/, line);
  assert.deepEqual(of({ "test/x.ts": `import "../${OLD}"; import "../station/${"src"}/main.ts";\n` }),
    [`test/x.ts:1: names ${OLD}: take it from station/test/support/`, `test/x.ts:1: names station/${"src"}/main.ts`], "two on a line");
  assert.deepEqual(of({ "test/x.ts": `import {\n  a,\n} from\n  "../${OLD}";\n` }), [`test/x.ts:4: names ${OLD}: take it from station/test/support/`]);
});

test("station/src is reached through a file named without its ending, by the .js it is built to, or by its directory", () => {
  const src = `names station/${"src"}/main.ts, reached from`;
  const main = `require("../${"src"}/main.ts");\n`;
  for (const ext of ["ts", "mts", "cts", "js", "mjs", "cjs", "tsx", "jsx"]) {
    assert.deepEqual(of({ "test/x.cjs": 'require("../station/test/a");\n', [`station/test/a.${ext}`]: main }), [`station/test/a.${ext}:1: ${src} test/x.cjs`]);
    assert.deepEqual(of({ "test/x.cjs": 'require("../station/test");\n', [`station/test/index.${ext}`]: main }), [`station/test/index.${ext}:1: ${src} test/x.cjs`]);
  }
  assert.deepEqual(of({ "test/x.cjs": 'require("../station/test/a.js");\n', "station/test/a.js": 'require("./b");\n', "station/test/b/index.js": `require("../../${"src"}/main.ts");\n` }),
    [`station/test/b/index.js:1: ${src} station/test/a.js from test/x.cjs`]);
  for (const [said, there] of [["a.js", "a.ts"], ["a.mjs", "a.mts"], ["a.cjs", "a.cts"], ["a.js", "a.tsx"], ["a.jsx", "a.tsx"]]) {
    assert.deepEqual(of({ "test/x.ts": `import "../station/test/${said}";\n`, [`station/test/${there}`]: main }), [`station/test/${there}:1: ${src} test/x.ts`]);
  }
});

test("a support module imports itself, shared/ and packages alone", () => {
  const file = "station/test/support/vault/x.ts";
  for (const line of [
    'import { a } from "../../../src/vault/plain.ts";', "import { a } from '../../../src/vault/plain.ts';",
    'import type { A } from "../../../src/vault/plain.ts";', 'export * from "../../../src/vault/plain.ts";',
    'import "../../../src/vault/plain.ts";', 'await import("../../../src/vault/plain.ts");',
    'require("../../../src/vault/plain.ts");', "import {\n  a,\n} from\n  '../../../src/vault/plain.ts';",
  ]) assert.match(of({ [file]: line }).join("\n"), /^station\/test\/support\/vault\/x\.ts:\d+: imports station\/src\/vault\/plain\.ts$/, line);
  for (const line of ['new URL("../../../src/vault/plain.ts", import.meta.url);', "new URL(`../../../src/vault/plain.ts`, import.meta.url);"]) {
    assert.deepEqual(of({ [file]: line }), [`${file}:1: names station/${"src"}/vault/plain.ts`], line);
  }
  assert.match(of({ [file]: 'await import(/* a */ "../../../src/vault/plain.ts?fresh");' }).join("\n"), /imports station\/src\/vault\/plain\.ts/);
  assert.notDeepEqual(of({ [file]: "await import(`../../../src/vault/plain.ts`);" }), []);
  assert.deepEqual(of({ [file]: "require(path);" }), [`${file}:1: imports a path it does not write out`]);
  assert.deepEqual(of({
    [file]: '// import "../../../src/vault/plain.ts"\n/* require("../../../src/a.ts") */\nimport "../secret-run/seal.ts";\n'
      + 'import "../../../../shared/lock.ts";\nimport "node:fs";\nimport "hono";\n',
  }), []);
});

test("a station's test that is kept reaches station/src by nothing, and writes no path into it", () => {
  const [a, b] = ["station/test/a.test.ts", "station/test/b.ts"];
  const main = `station/${"src"}/main.ts`;
  const direct = { [a]: `import "../${"src"}/main.ts";\n` };
  assert.deepEqual(of(direct), [], "one that goes with the Node station");
  assert.deepEqual(of(direct, undefined, [a]), [`${a}:1: names ${main}`]);
  assert.deepEqual(of({ [a]: 'import "./b.ts";\n', [b]: `\nimport "../${"src"}/main.ts";\n` }, undefined, [a]), [`${b}:2: names ${main}, reached from ${a}`]);
  assert.deepEqual(of({ [a]: 'import "./support/secret-run/seal.ts";\n' }, undefined, [a]), []);
  for (const written of [`"${main}"`, `'../../${main}'`, `\`\${root}/${main}\``, `"station/${"src"}"`]) {
    assert.match(of({ [a]: `\nread(${written});\n` }, undefined, [a]).join("\n"), /^station\/test\/a\.test\.ts:2: writes .*, which goes with the Node station$/, written);
  }
  assert.deepEqual(of({ [a]: `spawn(node, ["-e", pathToFileURL(join(root, "${b}")).href]);\n`, [b]: `import "../${"src"}/main.ts";\n` }, undefined, [a]), [`${b}:1: names ${main}, reached from ${a}`], "one a program written out imports");
  assert.deepEqual(of({ [a]: `// what ${main} said\n` }, undefined, [a]), [], "a word of it in a comment");
  assert.deepEqual(of({}, undefined, [a]), [`${a}: a kept test that is not there: take it out of KEPT, or put it back`]);
  assert.deepEqual([...KEPT].sort(), KEPT, "in order, so that two changes merge");
  assert.equal(new Set(KEPT).size, KEPT.length);
});

test("a station's test that is kept reads no file of station/src, itself or by a helper two away", () => {
  const [a, b, c] = ["station/test/a.test.ts", "station/test/b.ts", "station/test/deep/c.ts"];
  const [src, main] = ["src", `station/${"src"}/main.ts`];
  const says = (text: string, file = a) => of({ [file]: text }, undefined, [file]);
  for (const line of [
    `readFileSync("../${src}/main.ts");`, `fs.readFileSync("${src}/main.ts", "utf8");`, `await readFile("./${src}/main.ts");`,
    `readFileSync(join(root, "station", "${src}", "main.ts"));`, `join(root, "station", "${src}", "main.ts");`,
    `path.resolve("station", "${src}", "main.ts");`, `readFileSync(resolve(import.meta.dirname, "..", "${src}", "main.ts"));`,
    `join(__dirname, "../${src}/main.ts");`, `readFileSync(join(import.meta.dirname, "../..", "station") + "/${src}/main.ts");`,
    `readFileSync(\`\${import.meta.dirname}/../${src}/main.ts\`);`, `createReadStream(join(dirname(import.meta.dirname), "${src}", "main.ts"));`,
    `const station = join(import.meta.dirname, "..");\nconst from = resolve(station, "${src}");\nreadFileSync(join(from, "main.ts"));`,
    `const up = fileURLToPath(new URL("..", import.meta.url));\nreadFileSync(join(up, "${src}", "main.ts"));`,
  ]) assert.match(says(line).join("\n"), new RegExp(`^${a}:\\d+: reads station/${src}(/main\\.ts)?, which goes with the Node station(\n|$)`), line);
  assert.deepEqual(says(`readdirSync(join(root, "station", "${src}", name));\n`), [`${a}:1: reads station/${src}, which goes with the Node station`], "one of it, whichever");
  // By a helper, and by a helper's helper, whose own directory a path beside it starts from.
  const by = (text: string) => of({ [a]: 'import "./b.ts";\n', [b]: 'import "./deep/c.ts";\n', [c]: text }, undefined, [a]);
  for (const line of [
    `readFileSync("${main}");`, `readFileSync("../../${src}/main.ts");`, `readFileSync(join(root, "station", "${src}", "main.ts"));`,
    `readFileSync(join(import.meta.dirname, "../../${src}/main.ts"));`,
  ]) assert.deepEqual(by(`\n${line}\n`), [`${c}:2: reads ${main}, which goes with the Node station, reached from ${b} from ${a}`], line);
  assert.deepEqual(of({ [a]: 'import "./b.ts";\n', [b]: `readFileSync("${main}");\n` }), [], "one no kept test comes to");
  // What is not one: another tree's src, a comment, words joined, a path from the file system's root.
  assert.deepEqual(by(`// readFileSync("${main}")\n`), []);
  for (const line of [
    `readFileSync(join(root, "pion", "${src}", "main.pion"));`, `readFileSync(join(import.meta.dirname, "${src}/a.ts"));`,
    `["station", "${src}"].join("/");`, `readFileSync("/${"src"}/main.ts");`, `writeFileSync(join(dir, "${src}", "a.ts"), "");`,
  ]) assert.deepEqual(says(line), [], line);
  // Said once where the path is written out in the kept test itself.
  assert.deepEqual(says(`readFileSync("${main}");\n`), [`${a}:1: writes ${main}, which goes with the Node station`]);
});

test("what a helper names of station/src and reads nothing of is still there", () => {
  for (const [file, paths] of Object.entries(UNREAD)) {
    assert.deepEqual(readInto(file, readFileSync(join(root, file), "utf8")).map(({ path }) => path), paths, `${file}: take it out of UNREAD`);
  }
});

test("what a string, a regular expression, a comment or a type holds misleads no reading of what follows", () => {
  const read = (text: string) => readInto("station/test/a.ts", `${text}\nreadFileSync("../${"src"}/main.ts");\n`).map(({ path }) => path);
  for (const before of [
    `const a = /["'\`(]/.test(b) ? 1 : 2;`, `if (a) /[/"]\\//.exec(b);`, `const a = (b + c) / d; const e = f[0] / 2; // it's`, `return /\`/;`,
    "const a = `x ${b ? `(${c[\"}\"]}` : '`'} \\` ${/[}`]/.source}`;", `/* it's ( */ const a = '\\'(';`, `const a: Map<string, () => void> = new Map<string, () => void>();`,
    `const a = <T,>(b: T): b is T => b as unknown === (c satisfies D);`, `class A<B> { #a = 1; get b(): string { return \`\${this.#a}\`; } }`,
  ]) assert.deepEqual(read(before), [`station/${"src"}/main.ts`], before);
  const at = (text: string) => readInto("station/test/a.ts", text).map(({ path }) => path);
  const dir = `const dir = join(import.meta.dirname, "..", "${"src"}")`;
  assert.deepEqual(at(`${dir}\nconst b = readFileSync(\`\${dir}/main.ts\`)`), [`station/${"src"}`, `station/${"src"}/main.ts`], "a line's end ends it, with no semicolon");
  assert.deepEqual(at(`const up = "../${"src"}";\nconst f = (up: string): string => readFileSync(join(up, "a.ts"));`), [], "a name that is also what a function is given");
  assert.deepEqual(at(`resolve(path: "${"src"}/a.ts"): void {}`), [], "a method said, not called");
});

test("it runs, and finds what is wrong, where no package is installed: check.sh runs it before any is", () => {
  // (out of the repository, whose node_modules Node would find above)
  const dir = mkdtempSync(join(tmpdir(), "support-apart-bare-"));
  try {
    for (const file of ["scripts/station-support-apart.ts", "scripts/check-listeners.ts"]) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      copyFileSync(join(root, file), join(dir, file));
    }
    const put = (file: string, text: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    for (const tree of OUTSIDE) put(`${tree}here.test.ts`, "export {};\n");
    put(SEAL, "export {};\n");
    // (each reads a file, so that each is read as code)
    for (const file of KEPT) put(file, `readFileSync(join(root, "pion", "${"src"}", "a.pion"));\n`);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const { NODE_PATH: _, NODE_OPTIONS: __, ...env } = process.env;
    const run = () => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [join(dir, "scripts/station-support-apart.ts")], { cwd: dir, env, encoding: "utf8" });
      return { status, stdout, stderr };
    };
    assert.notEqual(spawnSync(process.execPath, ["-e", 'require("typescript")'], { cwd: dir, env }).status, 0, "no package is found from there");
    assert.deepEqual(run(), { status: 0, stdout: "", stderr: "" });
    put(KEPT[0]!, `readFileSync(join(root, "station", "${"src"}", "main.ts"));\n`);
    assert.deepEqual(run(), { status: 1, stdout: `${KEPT[0]}:1: reads station/${"src"}/main.ts, which goes with the Node station\n`, stderr: "" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checkout that left files out, or lacks a tree, is refused and not passed", () => {
  const bad = { "test/x.ts": `import "../${OLD}";\n` };
  assert.equal(of(bad).length, 1);
  assert.match(of(bad, (git) => git("sparse-checkout", "set", "--no-cone", "/station/")).join("\n"), /not checked out \(\d+ such files\)/);
  // One of the station's own tests, which a way there may go through.
  const through = { "test/x.ts": 'import "../station/test/a.ts";\n', "station/test/a.ts": `import "../${"src"}/main.ts";\n` };
  assert.equal(of(through).length, 1);
  assert.deepEqual(of(through, (git) => git("sparse-checkout", "set", "--no-cone", "/*", "!/station/test/a.ts")),
    ["station/test/a.ts: not checked out (1 such files): run this on a whole checkout"]);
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
    for (const ext of ["ts", "mts", "cts", "mjs", "cjs", "js", "tsx", "jsx"]) assert.match(`${tree}x.${ext}`, touches);
  }
});
