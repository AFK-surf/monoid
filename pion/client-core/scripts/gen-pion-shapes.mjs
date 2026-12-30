// Writes pion/client-core/packages/present/src/shapes_gen.pion: the shapes of `shared/shapes/schema.ts` that
// the Pion core puts its values through (`present`'s `shape_conform.pion`, 1:1 with `client/core-ts/src/conform.ts`), each
// as schema.ts declares it, and only those reached from `ROOTS` and the topic output schema. Run after a shape changes
// (`node pion/client-core/scripts/gen-pion-shapes.mjs`; `--check` says whether the file is current).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const OUT = "pion/client-core/packages/present/src/shapes_gen.pion";
const check = process.argv.includes("--check");
const { SHAPES, TOPIC_SHAPES } = await import(path.join(root, "shared/shapes/schema.ts"));

/// The shapes the Pion core sends through `conform`, and every shape they reach.
const ROOTS = ["Overview", "DraftView", "ComposerView", "LinkPreview", "FilePeek", "StationView", "ChatAgent", "HostRow", "AgentCardView", "HistoryView", "Live", "Session", "SessionDetail", "OpenedChat", "VaultsView", "VaultItemsView", "VaultUsesView", "VaultKeyAsk", "RigsView", "DevicesView", "MachineLoginsView", "MachineLoginShown", "MachineLoginScreen", "ChangelogView", "AppRelease", "Buddy", "ChatLettersView", "ChatFeedbackView", "ChatThingsView", "ChatOutlineView", "ChatSubchatsView", "ImageNear", "StationNet", "JobLogView", "ScreenCard", "TerminalCard", "ProfilesOverviewView", "ModelCacheView", "MessagePeek", "MoveView", "WorkspaceProfile", "ConnectCandidates", "StationRecordsView", "ChatViewsView", "JoinableView", "ChatItem"];

const reached = new Map();
const reach = (ty) => {
  if (typeof ty !== "string") {
    if ("opt" in ty) reach(ty.opt);
    else if ("vec" in ty) reach(ty.vec);
    else if ("map" in ty) reach(ty.map);
    else for (const t of ty.tuple) reach(t);
    return;
  }
  const shape = SHAPES[ty];
  if (shape === undefined || reached.has(ty)) return;
  reached.set(ty, shape);
  if (shape.kind === "struct") for (const f of shape.fields) reach(f.ty);
  else if (shape.kind === "tagged") for (const v of Object.values(shape.variants)) reach(v);
};
reach("Overview");
const overviewNames = [...reached.keys()].sort();
for (const r of ROOTS) reach(r);
for (const ty of Object.values(TOPIC_SHAPES)) reach(ty);
reach("UsagePricesView");
reach("HubModelCandidates");

/// A word a value may carry (a field's name, a word, a tag or a variant of schema.ts), written as a string literal of its own:
/// one constant in the binary each, never made again or counted as it is put in a value.
const lit = (s) => {
  if (s.length === 0 || /[\\"\n\r{}]/.test(s)) throw new Error(`a name the generator does not quote: ${JSON.stringify(s)}`);
  return `"${s}"`;
};
/// A shape's id, as `shape_conform.pion` `sh_name_id` finds it: the FNV-1a hash of its name's bytes, its low 31 bits.
/// Each is of its name alone, so a shape added or taken out changes no other's line.
const shapeId = (name) => {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(name, "utf8")) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h & 0x7fffffff;
};
/// A primitive's kind, as `shape_conform.pion` `sh_kind_of` says it, written as one character (`0`-`9`, `a`, `b`).
const KINDS = { Value: 0, String: 1, bool: 2, f64: 3, f32: 3, i64: 4, i32: 5, u64: 6, u32: 7, u16: 8, u8: 9, usize: 10 };
const kind = (name) => (KINDS[name] ?? 11).toString(16);
// A type: its kind, `@` and the shape it names, `?` an option, `*` a list, `%` a map, `(…,…)` a tuple of its parts.
const ty = (t) => {
  if (typeof t === "string") {
    if (SHAPES[t] === undefined) return kind(t);
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(t)) throw new Error(`a shape name the generator does not write: ${t}`);
    return `@${t}`;
  }
  if ("opt" in t) return `?${ty(t.opt)}`;
  if ("vec" in t) return `*${ty(t.vec)}`;
  if ("map" in t) return `%${ty(t.map)}`;
  return `(${t.tuple.map(ty).join(",")})`;
};
// A shape's line: what it is (`shape_table.pion` reads it back), then the words it holds, each a literal of its own.
// What it is, after its name and a space:
//   `S<all default 0/1>`, then ` <flags>:<type>` each field (flags: 1 its default stands in, 2 a none is left out); its
//   words are the fields' names;
//   `W<flags> <count>` (flags: 1 open, 2 a default comes first); its words are the default and the words;
//   `T`, then ` :<type>` each variant; its words are the tag, the content and the variants.
const line = (n, s) => {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(n)) throw new Error(`a shape name the generator does not write: ${n}`);
  if (s.kind === "struct") {
    const seen = new Set();
    for (const f of s.fields) {
      // (`shape_conform.pion` finds a struct's field by its name alone)
      if (seen.has(f.name)) throw new Error(`a struct with two fields of one name: ${f.name}`);
      seen.add(f.name);
    }
    const fields = s.fields.map((f) => ` ${(f.default ? 1 : 0) + (f.skipNone ? 2 : 0)}:${ty(f.ty)}`).join("");
    return [`${n} S${s.default ? 1 : 0}${fields}`, ...s.fields.map((f) => f.name)];
  }
  if (s.kind === "enum") {
    const flags = (s.open === true ? 1 : 0) + (s.default === null ? 0 : 2);
    return [`${n} W${flags} ${s.values.length}`, ...(s.default === null ? [] : [s.default]), ...s.values];
  }
  const variants = Object.entries(s.variants);
  return [`${n} T${variants.map(([, t]) => ` :${ty(t)}`).join("")}`, s.tag, s.content, ...variants.map(([w]) => w)];
};

const fitKey = createHash("sha256").update(JSON.stringify(overviewNames.map((n) => line(n, reached.get(n))))).digest("hex");
const names = [...reached.keys()].sort();
const ids = new Map();
for (const n of names) {
  const id = shapeId(n);
  if (ids.has(id)) throw new Error(`two shapes of one id ${id}: ${ids.get(id)}, ${n}`);
  ids.set(id, n);
}
const text = [
  "// Code generated by `node pion/client-core/scripts/gen-pion-shapes.mjs`. DO NOT EDIT.",
  `// Source: \`shared/shapes/schema.ts\`, the topic output schema and the roots in the generator.`,
  "",
  // (no line that sums the others, as a count does: two changes that each add a shape merge into what is written here)
  "/// Every shape, a line each in name order (`shape_table.pion` reads them once, as the package's constants are made).",
  "let SH_TABLE : ImmArray[String] = [",
  ...names.map((n) => `  ${line(n, reached.get(n)).map(lit).join(", ")},`),
  "]",
  "",
].join("\n");

const fit = "// Code generated by `node pion/client-core/scripts/gen-pion-shapes.mjs`. DO NOT EDIT.\n" +
  `pub let OVERVIEW_FIT_KEY : String = "pion/1/${fitKey}"\n`;
for (const [file, content] of [[OUT, text], ["pion/client-core/packages/store/src/overview_fit_key_gen.pion", fit]]) {
  const out = path.join(root, file);
  if (check) {
    if (!fs.existsSync(out) || fs.readFileSync(out, "utf8") !== content) {
      console.error(`${file} is not current: run node pion/client-core/scripts/gen-pion-shapes.mjs`);
      process.exitCode = 1;
    }
  } else {
    fs.writeFileSync(out, content);
    console.log(file);
  }
}
