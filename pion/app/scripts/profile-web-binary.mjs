// Binaryen 134.a records an eight-byte module ID and one 32-bit timestamp per
// defined function. Its numeric names on a stripped module exclude the imports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const modules = ["stillfail_web", "core"];
export const samples = ["login", "migrate", "list", "list-slow", "chat"];
export const digest = data => createHash("sha256").update(data).digest("hex");
const split = process.env.WASM_SPLIT || "wasm-split";
const opt = process.env.PION_WASM_OPT || join(dirname(split), "wasm-opt");

export function hits(profile, count) {
  assert.equal(profile.length, 8 + 4 * count, "Wrong number of profile entries");
  const seen = new Set();
  for (let i = 0; i < count; ++i) {
    if (profile.readUInt32LE(8 + 4 * i)) seen.add(i);
  }
  assert(seen.size, "Empty profile");
  return seen;
}

export function inspect(bytes) {
  const module = new WebAssembly.Module(bytes);
  const [section] = WebAssembly.Module.customSections(module, "pion.provenance");
  assert(section, "Missing Pion provenance");
  const { build } = JSON.parse(Buffer.from(section));
  assert(build.release && build.wasm_opt === "applied", "Use the optimized release bundle");
  assert(!WebAssembly.Module.customSections(module, "name").length, "Use the stripped release bundle");
  assert(!WebAssembly.Module.exports(module).some(e => e.name === "__write_profile"), "Already instrumented");
  // The module is valid. Read just the size prefix of each body in the code section.
  let pos = 8;
  function uint() {
    let x = 0;
    for (let scale = 1; ; scale *= 128) {
      const b = bytes.readUInt8(pos++);
      x += (b & 127) * scale;
      if (b < 128) return x;
    }
  }
  while (pos < bytes.length) {
    const id = uint(), size = uint();
    if (id === 10) {
      return Array.from({ length: uint() }, () => {
        const length = uint();
        pos += length;
        return length;
      });
    }
    pos += size;
  }
  throw Error("Missing Wasm code section");
}

export function summarize(profiles, merged, count) {
  assert.equal(profiles.length, samples.length, "Missing visit profile");
  const union = hits(merged, count);
  const runs = profiles.map(p => {
    assert(p.subarray(0, 8).equals(merged.subarray(0, 8)), "Profiles of different modules");
    return hits(p, count);
  });
  assert.deepEqual(union, new Set(runs.flatMap(s => [...s])), "Merged hits differ from the union");
  const [login, migrate, list, slow, chat] = runs;
  const stats = set => ({ hits: set.size, added: [...set].filter(id => !login.has(id)).length });
  return {
    login: stats(login), list: stats(new Set([...list, ...slow])), migrate: stats(migrate), chat: stats(chat),
    merged: union.size, count,
  };
}

// Pion can outline a stack closure constructor. The first argument points to
// its 24-byte header. The word at +8 is 0x3000600000001 (closure tag 6),
// and the second argument is stored as the first word of the payload.
const stackClosure =
  "(i64.store offset=8(i32.wrap_i64(local.get $0))(i64.const 844450699935745))" +
  "(i64.store offset=16(i32.wrap_i64(local.get $0))(i64.const 0))" +
  "(i64.store(i32.wrap_i64(local.tee $0(i64.add(local.get $0)(i64.const 24))))(local.get $1))";

// Binaryen prints folded expressions. Stop at the matching parenthesis even
// for the last function, which can be followed by data that looks like code.
function afterExpression(text, pos) {
  let depth = 0;
  do {
    const c = text[pos++];
    if (c === "(") depth++;
    if (c === ")") depth--;
  } while (depth && pos < text.length);
  assert.equal(depth, 0, "Unclosed Wasm expression");
  return pos;
}

function stackSlot(text, pos) {
  // Skip the address expression, including any nested conversions and offsets.
  if (text[pos] !== "(") return;
  return /^\(i64\.const (\d+)\)/.exec(text.slice(afterExpression(text, pos)))?.[1];
}

function callArgs(text, pos) {
  const args = [];
  while (pos < text.length) {
    while (text[pos] === " ") pos++;
    if (text[pos] !== "(") break;
    const end = afterExpression(text, pos);
    args.push(text.slice(pos, end));
    pos = end;
  }
  return args;
}

// Start with measured functions, short table leaves and short host bridges.
// A bridge can make just one direct call, to an import. Keep walking direct
// calls and tagged closure references until every target within the size limit
// on those edges is also hot. A larger target ends that path.
export function smallBranches(wat, measured, sizes) {
  const maxBodyBytes = 1536;
  const table = [];
  for (const [, offset, entries] of wat.matchAll(/\(elem \$\d+ \(i32\.const (\d+)\)((?: \$(?:fimport\$)?\d+)+)\)/g)) {
    let slot = Number(offset);
    for (const [, imported, id] of entries.matchAll(/\$(fimport\$)?(\d+)/g)) {
      table[slot++] = imported ? undefined : Number(id);
    }
  }
  assert(table.length, "Missing function table");
  // Binaryen gives stripped functions decimal names in code section order.
  const bodies = [];
  const constructors = new Set();
  const allocators = new Set();
  for (const header of wat.matchAll(/\(func \$(\d+) \(type /g)) {
    const id = Number(header[1]);
    assert.equal(id, bodies.length, "Unexpected Binaryen function order");
    const body = wat.slice(header.index, afterExpression(wat, header.index));
    bodies.push(body);
    if (body.includes(stackClosure)) constructors.add(id);
    if (body.length < 1500 && /\(param \$0 i32\)\(param \$1 i64\)/.test(body) &&
        /\(i32\.and\(local\.get \$0\)\(i32\.const 15\)\)/.test(body)) {
      allocators.add(id);
    }
  }
  assert.equal(bodies.length, sizes.length, "Unexpected Binaryen function names");
  // wasm-opt can outline a closure allocation behind a helper whose tag and slot
  // parameters are reordered, so match the forwarded positions rather than call syntax.
  const wrappers = new Map();
  for (let id = 0; id < bodies.length; id++) {
    const body = bodies[id];
    if (body.length > 1500) continue;
    const paramBlock = /^\(func \$\d+ \(type \$\d+\)((?:\(param \$\w+ (?:i32|i64|f32|f64)\))+)/.exec(body)?.[1];
    if (!paramBlock) continue;
    const params = [...paramBlock.matchAll(/\(param \$(\w+) (i32|i64|f32|f64)\)/g)].map(m => ({ name: m[1], type: m[2] }));
    for (const match of body.matchAll(/\(call \$(\d+)\(local\.get \$(\w+)\)\(local\.get \$(\w+)\)/g)) {
      if (!allocators.has(Number(match[1]))) continue;
      const tagPos = params.findIndex(p => p.name === match[2] && p.type === "i32");
      const slotPos = params.findIndex(p => p.name === match[3] && p.type === "i64");
      if (tagPos < 0 || slotPos < 0) continue;
      if (!wrappers.has(id)) wrappers.set(id, []);
      wrappers.get(id).push({ tagPos, slotPos });
    }
    for (const match of body.matchAll(/\(call \$(\d+)\(i32\.const (\d+)\)\(local\.get \$(\w+)\)/g)) {
      if (!allocators.has(Number(match[1])) || (Number(match[2]) & 31) !== 6) continue;
      const slotPos = params.findIndex(p => p.name === match[3] && p.type === "i64");
      if (slotPos < 0) continue;
      if (!wrappers.has(id)) wrappers.set(id, []);
      wrappers.get(id).push({ slotPos });
    }
  }
  const hot = new Set(measured);
  for (const id of table) {
    if (id === undefined || sizes[id] > 64) continue;
    const calls = bodies[id].match(/\((?:return_)?call(?:_indirect|_ref)?\b(?: \$fimport\$\d+\b)?/g);
    if (!calls || calls.length === 1 && calls[0].startsWith("(call $fimport$")) hot.add(id);
  }
  // Set iteration visits each new member once, including cycles.
  for (const id of hot) {
    const text = bodies[id];
    for (const call of text.matchAll(/\(call \$(\d+)\b/g)) {
      const target = Number(call[1]);
      assert(target < sizes.length, "Unknown call target");
      if (sizes[target] <= maxBodyBytes) hot.add(target);
      if (constructors.has(target)) {
        const closure = table[stackSlot(text, call.index + call[0].length)];
        if (sizes[closure] <= maxBodyBytes) hot.add(closure);
      }
      const forwarded = wrappers.get(target);
      if (forwarded) {
        const args = callArgs(text, call.index + call[0].length);
        for (const { tagPos, slotPos } of forwarded) {
          const tag = tagPos === undefined ? undefined : /^\(i32\.const (\d+)\)$/.exec(args[tagPos] ?? "")?.[1];
          const slot = /^\(i64\.const (\d+)\)$/.exec(args[slotPos] ?? "")?.[1];
          if ((tagPos === undefined || tag !== undefined && (Number(tag) & 31) === 6) && slot !== undefined) {
            const closure = table[Number(slot)];
            if (closure !== undefined && sizes[closure] <= maxBodyBytes) hot.add(closure);
          }
        }
      }
    }
    // A tagged constructor can take two consecutive table slots. Stop at
    // the second immediate, without searching other arguments or stores.
    const tagged = /\(i32\.const (\d+)\)\(i64\.const (\d+)\)(?:\(i64\.const (\d+)\))?/g;
    for (const [, tag, first, second] of text.matchAll(tagged)) {
      if ((Number(tag) & 31) !== 6) continue;
      for (const slot of [first, second]) {
        const target = table[slot];
        if (sizes[target] <= maxBodyBytes) hot.add(target);
      }
    }
  }
  return [...hot].filter(id => !measured.has(id)).sort((a, b) => a - b);
}

function run(dir, name, params, env = process.env) {
  execFileSync("sh", [join(import.meta.dirname, "split-web-core.sh"), dir, ...(name === "core" ? [] : ["--app"]), ...params],
    { stdio: "inherit", env });
}

export function instrument(dir, name) {
  const dest = join(dir, name + ".instrumented.wasm");
  run(dir, name, ["--instrument", dest]);
  return readFileSync(dest);
}

// Binaryen sorts the cold functions by name, not by the original function
// index. Its symbol map also includes imports. Only definitions have counters.
export function coldIds(symbols, imports, hot, count) {
  const ids = symbols.trim().split("\n").slice(imports).map((line, i) => {
    const match = /^(\d+):(\d+)$/.exec(line);
    assert(match && Number(match[1]) === imports + i, "Unexpected cold symbol");
    const id = Number(match[2]);
    assert(id < count && !hot.has(id), "Unknown or hot cold symbol");
    return id;
  });
  assert.equal(new Set(ids).size, ids.length, "Duplicate cold symbol");
  assert.equal(ids.length + hot.size, count, "Incomplete cold symbol map");
  return ids;
}

function writeKeep(file, ids) {
  writeFileSync(file, ids.length ? ids.join("\n") + "\n" : "");
}

// The trial pair needs a symbol map and an instrumented cold module. Use
// split-web-core.sh's feature set here too. Use the script itself for release.
const flags = ["--enable-bulk-memory", "--enable-sign-ext", "--enable-mutable-globals",
  "--enable-nontrapping-float-to-int", "--enable-multivalue", "--enable-reference-types", "--enable-simd", "--strip-debug"];

function mappedSplit(base, output, list, map) {
  const hot = output + ".hot.wasm", cold = output + ".cold.wasm";
  execFileSync(split, [base + ".wasm", ...flags, "--profile", base + ".prof",
    ...(readFileSync(list).length ? ["--keep-funcs", "@" + list] : []),
    map, "--import-namespace", "primary", "--placeholder-namespace", "deferred", "--export-prefix", "__s_",
    "-o1", hot, "-o2", cold], { stdio: "inherit" });
  return { hot, cold };
}

// Slots depend on this run's profile. On failure keep only a diagnostic text
// file beside the discarded staging directory, never a second release.
export function saveFailureMap(stage, name) {
  const base = join(stage, name);
  const { hot, cold } = mappedSplit(base, base + ".failed", base + ".keep", "--placeholdermap");
  for (const [file, part] of [[hot, ".hot.wasm"], [cold, ".cold.wasm"]]) {
    assert(readFileSync(file).equals(readFileSync(base + part)), "Slot map belongs to a different split");
  }
  const path = stage + "." + name + ".placeholders";
  renameSync(hot + ".placeholders", path);
  return path;
}

export function calibration(dir, name, sizes) {
  const files = samples.map(scene => join(dir, scene + "." + name + ".prof"));
  const base = join(dir, name);
  const merged = base + ".prof";
  execFileSync(split, ["--merge-profiles", ...files, "-o", merged], { stdio: "inherit" });
  const profile = readFileSync(merged);
  const coverage = summarize(files.map(path => readFileSync(path)), profile, sizes.length);
  const wat = execFileSync(opt, [base + ".wasm", "--all-features", "-q", "--print-minified"],
    { encoding: "latin1", maxBuffer: 256 * 1024 * 1024 });
  const measured = hits(profile, sizes.length);
  const keep = smallBranches(wat, measured, sizes);
  const list = base + ".static.keep";
  writeKeep(list, keep);
  const { hot, cold } = mappedSplit(base, base + ".trial", list, "--symbolmap");
  const module = new WebAssembly.Module(readFileSync(cold));
  const imports = WebAssembly.Module.imports(module).filter(i => i.kind === "function").length;
  const ids = coldIds(readFileSync(cold + ".symbols", "utf8"), imports, new Set([...measured, ...keep]), sizes.length);
  const instrumented = base + ".trial.instrumented.wasm";
  execFileSync(split, [cold, ...flags, "--instrument", "-o", instrumented], { stdio: "inherit" });
  return { coverage, keep, ids, inputs: takeTrial(name, hot, cold, instrumented) };
}

export function takeTrial(name, hot, cold, instrumented) {
  const inputs = { [name + ".hot.wasm"]: readFileSync(hot), [name + ".cold.wasm"]: readFileSync(instrumented) };
  for (const file of [hot, cold, hot + ".symbols", cold + ".symbols", instrumented]) unlinkSync(file);
  return inputs;
}

export function calibratedIds(ids, profiles) {
  const seen = new Set();
  const counts = {};
  let first;
  for (const [sample, bytes] of Object.entries(profiles)) {
    if (!bytes) {
      counts[sample] = 0;
      continue;
    }
    const hit = hits(bytes, ids.length);
    first ??= bytes.subarray(0, 8);
    assert(bytes.subarray(0, 8).equals(first), "Mixed cold profiles");
    counts[sample] = hit.size;
    for (const index of hit) seen.add(ids[index]);
  }
  return { counts, extra: [...seen].sort((a, b) => a - b) };
}

export function makeSplit(dir, name, trial, sizes) {
  const profiles = {};
  for (const sample of samples) {
    const file = join(dir, sample + "." + name + ".cold.prof");
    profiles[sample] = existsSync(file) ? readFileSync(file) : null;
  }
  const { counts, extra } = calibratedIds(trial.ids, profiles);
  const keep = [...trial.keep, ...extra].sort((a, b) => a - b);
  const list = join(dir, name + ".keep");
  writeKeep(list, keep);
  const key = name === "core" ? "STILLFAIL_WEB_CORE" : "STILLFAIL_WEB_APP";
  run(dir, name, [], { ...process.env, [key + "_PROFILE"]: join(dir, name + ".prof"), [key + "_KEEP"]: keep.length ? list : "" });
  return { ...trial.coverage, static: trial.keep.length, cold: counts, calibrated: extra.length,
    extra: keep.length, extraBodyBytes: keep.reduce((sum, id) => sum + sizes[id], 0) };
}
