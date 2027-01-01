// Binaryen 134.a records an eight-byte module ID and one 32-bit timestamp per
// defined function. Its numeric names on a stripped module exclude the imports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const modules = ["stillfail_web", "core"];
export const samples = ["login", "migrate", "list", "list-slow", "chat"];
// Which short functions a sign-in or an opened chat calls depends on how its
// replies fall between frames, so one visit misses some that the next one needs.
// Repeat those two visits beside the main ones, each time in a new browser.
// A chat whose messages come late also shows made-up ones first, which one visit
// in twelve does by chance. The slow visit always does. It comes first, because the
// app opens a chat that it knows at once, with no blank New chat before it.
export const repeats = ["repeat-1", "repeat-2"];
export const repeated = [["login"], ["migrate", "chat-slow", "chat"]];
const visitFiles = (dir, suffix) => [...samples, ...repeats.flatMap(r => repeated.flat().map(s => join(r, s)))]
  .map(visit => ({ visit, file: join(dir, visit + suffix) }));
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
  assert(profiles.length >= samples.length, "Missing visit profile");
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

// Pion can also outline just the header. The caller passes the closure's tag
// and stores the table slot at the address the helper returns.
const headerParams = "(param $0 i64)(param $1 i32)(result i64)";
const headerWord =
  "(i64.or(i64.shl(i64.extend_i32_u(local.get $1))(i64.const 32))(i64.const 1))";
const closureTag = tag => (Number(tag) & 31) === 6;
const isClosureHeader = value => {
  const header = BigInt(value);
  return (header & 0xffffffffn) === 1n && closureTag(Number((header >> 32n) & 0xffffffffn));
};
// A helper's call is the address of the closure's first payload word.
const payloadStore = /\(i64\.store\(i32\.wrap_i64(?:\(local\.tee \$\w+)?$/;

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

// The value stored at each closure payload whose header an outlined helper wrote.
function headerSlots(text, headers) {
  const values = [];
  for (const call of text.matchAll(/\(call \$(\d+)\b/g)) {
    if (!headers.has(Number(call[1]))) continue;
    const tag = /^\(i32\.const (\d+)\)$/.exec(callArgs(text, call.index + call[0].length)[1] ?? "")?.[1];
    if (tag === undefined || !closureTag(tag)) continue;
    if (!payloadStore.test(text.slice(Math.max(0, call.index - 80), call.index))) continue;
    // Leave the address expression. The stored value is its next sibling.
    let pos = afterExpression(text, call.index);
    while (text[pos] === ")") pos++;
    if (text[pos] === "(") values.push(text.slice(pos, afterExpression(text, pos)));
  }
  return values;
}

// An inline stack closure writes its header at +8, zero at +16, and the first
// payload word at base + 24. Binaryen prints align=4 on i32 locals and omits
// it when wrapping an i64 base local.
const inlineHeaderStore =
  /\(i64\.store offset=8(?: align=\d+)?\((?:i32\.wrap_i64\(local\.get \$(\w+)\)|local\.get \$(\w+))\)\(i64\.const (-?\d+)\)\)/g;

function inlineStackClosures(text) {
  const values = [];
  for (const match of text.matchAll(inlineHeaderStore)) {
    const [, i64Base, i32Base, header] = match;
    if (!isClosureHeader(header)) continue;
    const base = i64Base ?? i32Base;
    const zero = i64Base
      ? `\\(i64\\.store offset=16(?: align=\\d+)?\\(i32\\.wrap_i64\\(local\\.get \\$${base}\\)\\)\\(i64\\.const 0\\)\\)`
      : `\\(i64\\.store offset=16(?: align=\\d+)?\\(local\\.get \\$${base}\\)\\(i64\\.const 0\\)\\)`;
    const add = i64Base
      ? `\\(i64\\.add\\(local\\.get \\$${base}\\)\\(i64\\.const 24\\)\\)`
      : `\\(i64\\.extend_i32_u\\(i32\\.add\\(local\\.get \\$${base}\\)\\(i32\\.const 24\\)\\)\\)`;
    const ptr = `(?:\\(local\\.tee \\$\\w+${add}\\)|${add})`;
    const tail = new RegExp(`^${zero}\\(i64\\.store(?: align=\\d+)?\\(i32\\.wrap_i64${ptr}\\)(?=\\()`);
    const pos = match.index + match[0].length;
    const hit = tail.exec(text.slice(pos, pos + 256));
    if (!hit) continue;
    const start = pos + hit[0].length;
    values.push(text.slice(start, afterExpression(text, start)));
  }
  return values;
}

// An allocation: the size, a constant or a local, then the constant tag and more.
const taggedCall = /\(call \$\d+\((?:i32\.const \d+|local\.\w+ \$\w+)\)\(i32\.const (\d+)\)(?=\()/g;

// The table slots of the closures that a function makes. It stores the code in the
// first word of a new closure, or uses the address of one in the data segments.
function closureSlots(text, shared) {
  const slots = new Set();
  for (const [, address] of text.matchAll(/\(i(?:32|64)\.const (\d+)\)/g)) {
    if (shared.has(Number(address))) slots.add(shared.get(Number(address)));
  }
  for (const value of inlineStackClosures(text)) {
    const slot = /^\(i64\.const (\d+)\)$/.exec(value)?.[1];
    if (slot !== undefined) slots.add(Number(slot));
  }
  for (const store of text.matchAll(/\(i64\.store(?=\()/g)) {
    const pos = afterExpression(text, store.index + store[0].length);
    const slot = /^\(i64\.const (\d+)\)\)/.exec(text.slice(pos, pos + 40))?.[1];
    if (slot === undefined) continue;
    const address = text.slice(store.index, pos);
    if ([...address.matchAll(taggedCall)].some(m => closureTag(m[1]))) slots.add(Number(slot));
  }
  return slots;
}

function dataSegments(wat) {
  const segments = [];
  const escapes = { t: 9, n: 10, r: 13 };
  for (const [, offset, text] of wat.matchAll(/\(data \$\d+ \(i32\.const (\d+)\) "([^"\\]*(?:\\[^][^"\\]*)*)"\)/g)) {
    // Binaryen omits zeros at the end of a segment.
    const bytes = Buffer.from(text.replace(/\\([0-9a-f]{2}|[^])/g, (_, c) =>
      String.fromCharCode(c.length === 2 ? parseInt(c, 16) : escapes[c] ?? c.charCodeAt(0))) + "\0".repeat(8), "latin1");
    segments.push({ start: Number(offset), bytes });
  }
  return segments;
}

// A closure that captures nothing is in the data segments: a count of 1, the tag,
// an empty word and the table slot. Code holds only the address of its slot word.
export function staticClosures(wat) {
  const closures = new Map();
  for (const { start, bytes } of dataSegments(wat)) {
    for (let pos = -start & 7; pos + 24 <= bytes.length; pos += 8) {
      if (bytes.readUInt32LE(pos) !== 1 || !closureTag(bytes.readUInt32LE(pos + 4)) || bytes.readBigUInt64LE(pos + 8)) continue;
      // A slot is a 32-bit table index in a 64-bit word.
      if (bytes.readUInt32LE(pos + 20)) continue;
      closures.set(start + pos + 16, bytes.readUInt32LE(pos + 16));
    }
  }
  return closures;
}

// The tiny functions whose table slot is no constant in the code and no word in the
// data. The app works out such a slot as it starts, so no other rule can find them.
function unreferenced(wat, table, sizes, maxBytes) {
  const seen = new Set();
  for (const [, value] of wat.matchAll(/\(i(?:32|64)\.const (\d+)\)/g)) seen.add(Number(value));
  for (const { start, bytes } of dataSegments(wat)) {
    for (let pos = -start & 3; pos + 4 <= bytes.length; pos += 4) seen.add(bytes.readUInt32LE(pos));
  }
  return table.filter((id, slot) => id !== undefined && sizes[id] <= maxBytes && !seen.has(slot));
}

function parameters(body) {
  const block = /^\(func \$\d+ \(type \$\d+\)((?:\(param \$\w+ (?:i32|i64|f32|f64)\))+)/.exec(body)?.[1] ?? "";
  return [...block.matchAll(/\(param \$(\w+) (i32|i64|f32|f64)\)/g)].map(m => ({ name: m[1], type: m[2] }));
}

// A caller can hand a function to a short helper that keeps it in a closure,
// as the closure's own code or as a captured value (an equality function), or
// passes it on to such a helper. Find the i64 parameters that end up there.
// A shared binding helper is about 6000 characters long.
const maxForwarder = 8000;
function capturedParams(bodies, headers) {
  const captured = new Map();
  const calls = [];
  function add(id, params, value) {
    const name = /^\(local\.get \$(\w+)\)$/.exec(value ?? "")?.[1];
    const pos = params.findIndex(p => p.name === name && p.type === "i64");
    if (pos < 0 || captured.get(id)?.has(pos)) return false;
    if (!captured.has(id)) captured.set(id, new Set());
    captured.get(id).add(pos);
    return true;
  }
  for (const [id, body] of bodies.entries()) {
    if (body.length > maxForwarder) continue;
    const params = parameters(body);
    if (!params.some(p => p.type === "i64")) continue;
    for (const call of body.matchAll(/\(call \$(\d+)\b/g)) {
      calls.push({ id, params, target: Number(call[1]), args: callArgs(body, call.index + call[0].length) });
    }
    for (const value of inlineStackClosures(body)) add(id, params, value);
    const makes = headerSlots(body, headers).length ||
      [...body.matchAll(/\(i32\.const (\d+)\)\(i64\.const /g)].some(m => closureTag(m[1]));
    if (!makes) continue;
    for (const store of body.matchAll(/\(i64\.store(?: offset=\d+)?(?=\()/g)) {
      add(id, params, callArgs(body, store.index + store[0].length)[1]);
    }
  }
  for (let grown = true; grown;) {
    grown = false;
    for (const { id, params, target, args } of calls) {
      for (const pos of captured.get(target) ?? []) {
        if (add(id, params, args[pos])) grown = true;
      }
    }
  }
  return captured;
}

// Start with measured functions, short table leaves and short host bridges.
// A bridge can make just one direct call, to an import. Keep walking direct
// calls and tagged closure references until every target within the size limit
// on those edges is also hot. A larger target ends that path.
export function smallBranches(wat, measured, sizes) {
  return branchScan(wat, sizes)(measured);
}

// Read the module once. The scan runs again when the calibration adds functions.
export function branchScan(wat, sizes) {
  const maxBodyBytes = 1536;
  // Most functions make closures. To follow all those of every hot function would
  // add 3.6 MB to the app. Take the small ones from a function that a visit ran,
  // and only the tiny ones from a function that this scan added.
  const maxRanClosureBytes = 512;
  const maxAddedClosureBytes = 128;
  // A table entry this short costs less than a second download.
  const maxEntryBytes = 64;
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
  const headers = new Set();
  for (const header of wat.matchAll(/\(func \$(\d+) \(type /g)) {
    const id = Number(header[1]);
    assert.equal(id, bodies.length, "Unexpected Binaryen function order");
    const body = wat.slice(header.index, afterExpression(wat, header.index));
    bodies.push(body);
    if (body.includes(stackClosure)) constructors.add(id);
    if (body.length < 500 && body.includes(headerParams) && body.includes(headerWord)) headers.add(id);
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
    const params = parameters(body);
    if (!params.length) continue;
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
  const captured = capturedParams(bodies, headers);
  const shared = staticClosures(wat);
  const made = new Map();
  const lost = unreferenced(wat, table, sizes, maxEntryBytes);
  return measured => {
    const hot = new Set(measured);
    const keepSlot = value => {
      const slot = /^\(i64\.const (\d+)\)$/.exec(value ?? "")?.[1];
      const target = slot === undefined ? undefined : table[Number(slot)];
      if (target !== undefined && sizes[target] <= maxBodyBytes) hot.add(target);
    };
    for (const id of table) {
      if (id === undefined || sizes[id] > maxEntryBytes) continue;
      const calls = bodies[id].match(/\((?:return_)?call(?:_indirect|_ref)?\b(?: \$fimport\$\d+\b)?/g);
      if (!calls || calls.length === 1 && calls[0].startsWith("(call $fimport$")) hot.add(id);
    }
    // Set iteration visits each new member once, including cycles.
    for (const id of hot) {
      const text = bodies[id];
      if (!made.has(id)) made.set(id, closureSlots(text, shared));
      const maxClosureBytes = measured.has(id) ? maxRanClosureBytes : maxAddedClosureBytes;
      for (const slot of made.get(id)) {
        const target = table[slot];
        if (target !== undefined && sizes[target] <= maxClosureBytes) hot.add(target);
      }
      for (const call of text.matchAll(/\(call \$(\d+)\b/g)) {
        const target = Number(call[1]);
        assert(target < sizes.length, "Unknown call target");
        if (sizes[target] <= maxBodyBytes) hot.add(target);
        if (constructors.has(target)) {
          const closure = table[stackSlot(text, call.index + call[0].length)];
          if (sizes[closure] <= maxBodyBytes) hot.add(closure);
        }
        const forwarded = wrappers.get(target);
        const kept = captured.get(target);
        if (!forwarded && !kept) continue;
        const args = callArgs(text, call.index + call[0].length);
        for (const pos of kept ?? []) keepSlot(args[pos]);
        if (forwarded) {
          for (const { tagPos, slotPos } of forwarded) {
            const tag = tagPos === undefined ? undefined : /^\(i32\.const (\d+)\)$/.exec(args[tagPos] ?? "")?.[1];
            if (tagPos === undefined || tag !== undefined && closureTag(tag)) keepSlot(args[slotPos]);
          }
        }
      }
      for (const value of headerSlots(text, headers)) keepSlot(value);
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
    // Such a function is of use only with all its callees. Never add one for it.
    for (const id of lost) {
      if ([...bodies[id].matchAll(/\((?:return_)?call \$(\d+)\b/g)].every(m => hot.has(Number(m[1])))) hot.add(id);
    }
    return [...hot].filter(id => !measured.has(id)).sort((a, b) => a - b);
  };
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
  const files = visitFiles(dir, "." + name + ".prof").map(v => v.file);
  const base = join(dir, name);
  const merged = base + ".prof";
  execFileSync(split, ["--merge-profiles", ...files, "-o", merged], { stdio: "inherit" });
  const profile = readFileSync(merged);
  const coverage = summarize(files.map(path => readFileSync(path)), profile, sizes.length);
  const wat = execFileSync(opt, [base + ".wasm", "--all-features", "-q", "--print-minified"],
    { encoding: "latin1", maxBuffer: 256 * 1024 * 1024 });
  const measured = hits(profile, sizes.length);
  const scan = branchScan(wat, sizes);
  const keep = scan(measured);
  const list = base + ".static.keep";
  writeKeep(list, keep);
  const { hot, cold } = mappedSplit(base, base + ".trial", list, "--symbolmap");
  const module = new WebAssembly.Module(readFileSync(cold));
  const imports = WebAssembly.Module.imports(module).filter(i => i.kind === "function").length;
  const ids = coldIds(readFileSync(cold + ".symbols", "utf8"), imports, new Set([...measured, ...keep]), sizes.length);
  const instrumented = base + ".trial.instrumented.wasm";
  execFileSync(split, [cold, ...flags, "--instrument", "-o", instrumented], { stdio: "inherit" });
  return { coverage, keep, ids, measured, scan, inputs: takeTrial(name, hot, cold, instrumented) };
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
  for (const { visit, file } of visitFiles(dir, "." + name + ".cold.prof")) {
    profiles[visit] = existsSync(file) ? readFileSync(file) : null;
  }
  const { counts, extra } = calibratedIds(trial.ids, profiles);
  // A function that only the calibration ran has small branches of its own.
  const keep = [...trial.scan(new Set([...trial.measured, ...extra])), ...extra].sort((a, b) => a - b);
  const list = join(dir, name + ".keep");
  writeKeep(list, keep);
  const key = name === "core" ? "STILLFAIL_WEB_CORE" : "STILLFAIL_WEB_APP";
  run(dir, name, [], { ...process.env, [key + "_PROFILE"]: join(dir, name + ".prof"), [key + "_KEEP"]: keep.length ? list : "" });
  return { ...trial.coverage, static: trial.keep.length, cold: counts, calibrated: extra.length,
    extra: keep.length, extraBodyBytes: keep.reduce((sum, id) => sum + sizes[id], 0) };
}
