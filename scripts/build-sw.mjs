#!/usr/bin/env node
// Makes web/public/sw.js, the classic service worker the web registers, from its source web/src/sw.js and the modules it
// imports: the SFDELTA1 decoder invar ships (web/vendor/invar-wasm-delta.mjs, invar's web/wasm-delta.mjs byte for byte)
// and the push words' renderer (web/src/push-notice.ts, with shared/plain.ts and client/i18n/brand.ts, which it
// imports). A service worker that imports must be registered as a module and is not one every browser runs, so each
// import is replaced by the module itself (a TypeScript one stripped of its types by node), its exports dropped and its
// names kept in a closure of their own: the importer gains only the names it imported. Only the modules listed in
// INLINED are inlined, and each is checked to give, once inlined, the very exports it gives as a module.
//
//   node scripts/build-sw.mjs                      writes web/public/sw.js
//   node scripts/build-sw.mjs --check              fails when web/public/sw.js is not what it would write
//   node scripts/build-sw.mjs --sync-from <dir>    takes <dir>/wasm-delta.mjs (an invar checkout's web/) as the
//                                                  vendored decoder, then writes web/public/sw.js; nothing is
//                                                  written unless the worker it makes builds and parses
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";

// (node marks stripping types experimental: that one warning is not for a person to read; every other still is)
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (!/stripTypeScriptTypes/.test(warning.message)) console.warn(`${warning.name}: ${warning.message}`);
});

const root = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = "web/src/sw.js";
const VENDOR = "web/vendor/invar-wasm-delta.mjs";
/** The modules the worker may import, each by its path from the root (a module's own imports must be among them). */
const INLINED = [VENDOR, "web/src/push-notice.ts", "shared/plain.ts", "client/i18n/brand.ts"];
const OUT = "web/public/sw.js";
const IMPORT = /^import\s*\{([^}]*)\}\s*from\s*"([^"]+)";[ \t]*$/gm;
const EXPORT = /^export\s+(?:async\s+)?(?:const|let|var|class|function\s*\*?)\s*([A-Za-z_$][\w$]*)/gm;
const NAME = /^[A-Za-z_$][\w$]*$/;

function fail(message) {
  console.error(`build-sw: ${message}`);
  process.exit(1);
}

/** Fails unless the closure made of `body` gives every export the very value the module `path` exports: the rewrite is
 * line based, so an `export` it took from a template literal or a comment would change the module. A function is the
 * same where its text is (a TypeScript one as node strips it), any other value where it is deeply equal. */
async function checkInlined(path, text, body, exported) {
  const names = [...exported];
  const url = path.endsWith(".ts") ? pathToFileURL(join(root, path)).href : `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
  const module = await import(url);
  const closure = vm.runInThisContext(`(() => {\n${body}\nreturn { ${names.join(", ")} };\n})()`, { filename: path });
  // (the types stripped leave blanks at the ends of lines, which the inlined text does not keep: not a difference)
  const source = (f) => String(f).replace(/[ \t]+$/gm, "");
  const same = (a, b) => typeof a === "function" ? typeof b === "function" && source(a) === source(b) : isDeepStrictEqual(a, b);
  for (const name of names) {
    if (!same(closure[name], module[name])) fail(`${path}'s "${name}" is not the same once inlined`);
  }
  if (Object.keys(module).length !== names.length) fail(`${path} has an export this script cannot inline`);
}

/** `path` as a closure's body, the modules it imports inlined in turn, and the names it exports. */
async function inlineModule(path, sources, via) {
  const raw = sources.get(path);
  let text = raw;
  if (path.endsWith(".ts")) {
    try {
      text = stripTypeScriptTypes(raw, { mode: "strip" }).replace(/[ \t]+$/gm, "");
    } catch (error) {
      fail(`${path} cannot be inlined: ${error.message}`);
    }
  }
  const exported = new Set(Array.from(text.matchAll(EXPORT), (m) => m[1]));
  if ((text.match(/^export\b/gm) ?? []).length !== exported.size) fail(`${path} has an export this script cannot inline`);
  const body = await withImports(path, text.replace(/^export\s+/gm, ""), sources, via);
  if (/^\s*(?:import|export)\b/m.test(body)) fail(`${path} has an import or export this script cannot inline`);
  try {
    await checkInlined(path, raw, body, exported);
  } catch (error) {
    fail(`${path} cannot be inlined: ${error.message}`);
  }
  return { body, exported };
}

/** `text` of the module `path` with each of its imports replaced by the module it names, inlined. */
async function withImports(path, text, sources, via) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(IMPORT)) {
    const target = posix.normalize(posix.join(posix.dirname(path), m[2]));
    if (!INLINED.includes(target)) fail(`${path} imports "${m[2]}", which this script does not inline (${INLINED.join(", ")})`);
    if (via.includes(target)) fail(`${path} imports ${target} in a loop`);
    const dep = await inlineModule(target, sources, [...via, path]);
    const bindings = m[1].split(",").map((s) => s.trim()).filter(Boolean).map((spec) => {
      const [name, local = name, ...rest] = spec.split(/\s+as\s+/);
      if (rest.length || !NAME.test(name) || !NAME.test(local)) fail(`cannot read the import "${spec}" in ${path}`);
      if (!dep.exported.has(name)) fail(`${target} exports no "${name}"`);
      return name === local ? name : `${name}: ${local}`;
    });
    const names = bindings.map((b) => b.split(":")[0]);
    parts.push(text.slice(at, m.index), `const { ${bindings.join(", ")} } = (() => {\n${dep.body.replace(/\n*$/, "\n")}return { ${names.join(", ")} };\n})();`);
    at = m.index + m[0].length;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/** web/public/sw.js as `source` and the modules it imports (`sources`, by path) make it. */
async function buildSw(source, sources) {
  sources.set(SOURCE, source);
  // (the worker itself is no module of the list: its imports are inlined, its own text is kept)
  const rest = await withImports(SOURCE, source, sources, [SOURCE]);
  if (/^\s*(?:import|export)\b/m.test(rest)) fail(`${SOURCE} keeps an import or export a classic worker cannot run`);
  const output = `// Generated by scripts/build-sw.mjs from ${[SOURCE, ...INLINED].join(", ")}: edit those, then run \`node scripts/build-sw.mjs\`.\n${rest}`;
  // The worker is registered as a classic script: what the rewrite made must parse as one (an `import` or `export`
  // the rewrite missed fails here, not in a browser).
  try {
    new vm.Script(output, { filename: OUT });
  } catch (error) {
    fail(`${OUT} as made is not a classic script: ${error.message}`);
  }
  return output;
}

async function main(argv) {
  const check = argv.includes("--check");
  const at = argv.indexOf("--sync-from");
  if (check && at >= 0) fail("--check and --sync-from cannot be used together (--check writes nothing)");
  const sources = new Map(INLINED.map((path) => [path, readFileSync(join(root, path), "utf8")]));
  if (at >= 0) {
    const dir = argv[at + 1];
    if (!dir || dir.startsWith("--")) fail("--sync-from needs an invar checkout's web/ directory");
    const from = join(dir, "wasm-delta.mjs");
    if (!existsSync(from)) fail(`${from} not found`);
    sources.set(VENDOR, readFileSync(from, "utf8"));
  }
  const made = await buildSw(readFileSync(join(root, SOURCE), "utf8"), sources);
  const out = join(root, OUT);
  if (at >= 0) writeFileSync(join(root, VENDOR), sources.get(VENDOR));
  if (check) {
    const have = existsSync(out) ? readFileSync(out, "utf8") : "";
    if (have !== made) fail(`${OUT} is not what ${SOURCE} and ${INLINED.join(", ")} make: run \`node scripts/build-sw.mjs\``);
    return;
  }
  writeFileSync(out, made);
}

await main(process.argv.slice(2));
