// What the Node station (station/src) does and the Pion station (pion/station-host, on pion/station-main's and
// pion/station's packages) only looks like it does: a setting it keeps, shows and copies but never acts on, a function
// ported with its tests that nothing calls, a message or state nothing makes, words the Node station says that it never
// says, a hook, tool or runtime request of the Node station with no place in it. Each compiles, passes its own tests and reads as done to a grep.
//
//   node scripts/pion-station-gaps.ts             refuses a gap the list below does not name, and a line there that is
//                                                 no gap any more
//   node scripts/pion-station-gaps.ts --list      every gap of the tree, with where it is
//   node scripts/pion-station-gaps.ts --prune     takes the lines out of the list that are no gap any more
//   node scripts/pion-station-gaps.ts --root <d>  another checkout
//
// It reads what the Pion station's program reaches from its `main`, by names: a function counts as reached where its
// name in its package, or a method of its name on a type that is reached, is used by code that is reached. Two methods
// of one name are not told apart, so it can miss a gap; what it reports has no caller at all.
//
// The list, `scripts/pion-station-gaps.allow`: one gap a line in key order, `<gap> | <date> | <why it stands>`, each
// looked at. It only falls, but for a function the tests alone need (a clock they give, a count they read).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { lex, type Token } from "./lex.ts";

const ALLOW = "scripts/pion-station-gaps.allow";
/// The suites' ledger; its `hooks` says where the Pion station does what each of the Node station's session hooks does.
const LEDGER = "pion/station-host/e2e/blackbox-suites.json";
const CATALOG = "client/i18n/catalog/zh/station.json";
const TOPS = ["pion/station-host", "pion/station-main/packages", "pion/station/packages"];
/// General libraries, which other programs of the repository are built on too.
const LIBRARIES = new Set(["host_shim", "sql_db", "sqlite_ffi"]);
/// The most tokens of a function that only calls another with less to say.
const SHORT = 80;
/// Ways the program's `main` takes that are not the Pion station: the reader it runs for a Node station, and the turns
/// of the Node station's sessions, which the sessions app carries and this station never starts (its own are
/// host_sessions' actor's).
const NOT_THE_STATION = new Set(["host_main>reader_cli", "reader_sessions>sessions_actors"]);

export type Files = Map<string, string>;
export type Gap = { key: string; at: string };

// ---- The Pion sources, item by item ----

type Item = {
  pkg: string;
  /// `name`, or `Type::name`.
  name: string;
  kind: string;
  file: string;
  line: number;
  /// Names it uses: `a::b::c` as written, `.m` for a method called on a value.
  uses: Set<string>;
  /// The string literals in it.
  strings: Set<string>;
  /// Strings it asks an object for (`json_get(p, "x")`), and those it writes, by the line.
  asks: Map<string, number>;
  writes: Set<string>;
  imports: Map<string, string>;
  /// An enum's variants, with their lines; and the names it makes a value by, apart from the patterns that take one.
  variants: Map<string, number>;
  makes: Set<string>;
  /// How many tokens it is.
  size: number;
};

const HEADS = new Set(["fn", "let", "val", "struct", "enum", "trait", "impl", "type", "test"]);
const NO_CALL = new Set(["if", "match", "in", "return", "while", "for", "else"]);
/// A call that writes the field it names; and one that takes a word as it is, or compares it.
const WRITES = /(^|_)(set|put|remove|insert|push|add|delete|without)(_|$)/;
const WORDS = /^(json_str|jstr|s|Str|Some|Ok|Err|text|print|println|eprintln|panic|contains|starts_with|ends_with|index_of|split)$/;

const production = (path: string) =>
  path.endsWith(".pion") && path.includes("/src/") && !path.endsWith("_test.pion") && !/\/(tests|integration)\//.test(path) &&
  TOPS.some((top) => path.startsWith(top + "/"));

/// The code in a string's `\{…}`.
function interpolated(literal: string): string[] {
  const out: string[] = [];
  for (let at = literal.indexOf("\\{"); at >= 0; at = literal.indexOf("\\{", at + 1)) {
    let depth = 1;
    let end = at + 2;
    while (end < literal.length && depth > 0) {
      if (literal[end] === "{") depth++;
      else if (literal[end] === "}") depth--;
      end++;
    }
    out.push(literal.slice(at + 2, end - 1));
  }
  return out;
}

const textOf = (literal: string) => (literal.startsWith("#|") ? literal.slice(2) : literal.slice(1, -1));

function use(tokens: Token[], uses: Set<string>) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "lit" && t.text.includes("\\{")) for (const code of interpolated(t.text)) use(lex(code, "pion"), uses);
    if (t.kind !== "word" || /^\d/.test(t.text)) continue;
    let name = t.text;
    if (tokens[i - 1]?.text === "." && tokens[i - 2]?.text !== ".") name = "." + name;
    else while (tokens[i + 1]?.text === ":" && tokens[i + 2]?.text === ":" && tokens[i + 3]?.kind === "word") { name += "::" + tokens[i + 3]!.text; i += 3; }
    uses.add(name);
  }
}

/// Where a pattern stands: before an arm's `=>`, after `is`, between `let` and `=`.
function patterns(tokens: Token[]): Set<number> {
  const out = new Set<number>();
  const opens = (t: Token) => t.text === "(" || t.text === "[" || t.text === "{";
  const closes = (t: Token) => t.text === ")" || t.text === "]" || t.text === "}";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct" && (t.text === "=>" || (t.text === "=" && tokens[i + 1]?.text === ">" && tokens[i + 1]!.line === t.line))) {
      // (an arm begins a line, or after `;`, `,` or its match's brace; its guard, after `if`, is no pattern)
      let from = i;
      for (let depth = 0; from > 0; from--) {
        const p = tokens[from - 1]!;
        if (depth === 0 && p.line < tokens[from]!.line && p.text !== "|" && tokens[from]!.text !== "|") break;
        if (closes(p)) depth++;
        else if (opens(p)) { if (depth === 0) break; depth--; }
        else if (depth === 0 && (p.text === ";" || p.text === ",")) break;
      }
      for (let at = from; at < i && tokens[at]!.text !== "if"; at++) out.add(at);
    } else if (t.kind === "word" && t.text === "is") {
      for (let at = i + 1, depth = 0; at < tokens.length; at++) {
        const p = tokens[at]!;
        if (closes(p)) { if (depth === 0) break; depth--; }
        else if (opens(p) && (depth > 0 || p.text !== "{" || tokens[at - 1]?.text === ":")) depth++;
        else if (depth === 0 && p.kind !== "word" && p.text !== ":" && (p.text !== "|" || tokens[at + 1]?.text === "|" || tokens[at - 1]?.text === "|")) break;
        else if (depth === 0 && p.kind === "word" && at > i + 1 && tokens[at - 1]!.kind === "word") break;
        else if (depth === 0 && at > i + 1 && closes(tokens[at - 1]!) && p.text !== "|") break;
        out.add(at);
      }
    } else if (t.kind === "word" && t.text === "let") {
      for (let at = i + 1, depth = 0; at < tokens.length; at++) {
        const p = tokens[at]!;
        if (opens(p)) depth++; else if (closes(p)) { if (depth === 0) break; depth--; }
        else if (depth === 0 && (p.text === "=" || p.line > t.line)) break;
        out.add(at);
      }
    }
  }
  return out;
}

function itemsOf(path: string, text: string): Item[] {
  const pkg = path.slice(0, path.lastIndexOf("/src/")).split("/").at(-1)!;
  const tokens = lex(text, "pion");
  const imports = new Map<string, string>();
  const items: Item[] = [];
  let item: Item | null = null;
  let from = 0;
  const close = (end: number) => { 
    if (!item) return;
    const body = tokens.slice(from, end);
    item.size = body.length;
    use(body, item.uses);
    if (item.kind === "enum") {
      let depth = 0;
      body.forEach((t, i) => {
        if (/^[({[]$/.test(t.text)) depth++;
        else if (/^[)}\]]$/.test(t.text)) depth--;
        else if (depth === 1 && t.kind === "word" && /^[A-Z]/.test(t.text) && (/^[{,;]$/.test(body[i - 1]!.text) || t.line > body[i - 1]!.line)) item!.variants.set(t.text, t.line);
      });
      return;
    }
    const taken = patterns(body);
    body.forEach((t, i) => {
      if (t.kind === "lit" && t.text.includes("\\{")) for (const code of interpolated(t.text)) for (const w of lex(code, "pion")) if (/^[A-Z]/.test(w.text)) item!.makes.add(w.text);
      if (t.kind === "word" && /^[A-Z]/.test(t.text) && !taken.has(i)) item!.makes.add(t.text);
    });
  };
  const calls: string[] = [];
  let line = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const first = t.line !== line;
    line = t.line;
    if (first && calls.length === 0 && t.kind === "word" && /^(pub|extern|import|fn|let|val|struct|enum|trait|impl|type|test)$/.test(t.text)) {
      close(i);
      item = null;
      if (t.text === "import") {
        const name = textOf(tokens[i + 1]!.text);
        imports.set(tokens[i + 2]?.text === "as" && tokens[i + 2]!.line === t.line ? tokens[i + 3]!.text : name, name);
        continue;
      }
      while (i < tokens.length && !HEADS.has(tokens[i]!.text)) i++;
      const kind = tokens[i]?.text ?? "";
      if (tokens[i + 1]?.text === "mut") i++;
      // `fn[T] name`: its type parameters first.
      if (tokens[i + 1]?.text === "[") while (i + 1 < tokens.length && tokens[i]!.text !== "]") i++;
      let name = kind === "impl" || kind === "test" ? "" : tokens[i + 1]?.text ?? "";
      if (name !== "") i++;
      while (tokens[i + 1]?.text === ":" && tokens[i + 2]?.text === ":") { name += "::" + tokens[i + 3]!.text; i += 3; }
      from = i + 1;
      line = tokens[i]?.line ?? line;
      if (kind === "test") continue;
      item = { pkg, name, kind, file: path, line: t.line, uses: new Set(), strings: new Set(), asks: new Map(), writes: new Set(), imports, variants: new Map(), makes: new Set(), size: 0 };
      items.push(item);
      continue;
    }
    if (t.kind === "punct") {
      if (t.text === "(" || t.text === "[" || t.text === "{") calls.push(t.text === "(" ? "(" + (tokens[i - 1]?.kind === "word" ? tokens[i - 1]!.text : "") : t.text);
      else if (t.text === ")" || t.text === "]" || t.text === "}") calls.pop();
    } else if (t.kind === "lit" && item && (t.text.startsWith('"') || t.text.startsWith("#|"))) {
      const said = textOf(t.text);
      item.strings.add(said);
      const call = calls.at(-1);
      if (call === undefined || !call.startsWith("(")) continue;
      const callee = call.slice(1);
      if (callee === "" ? tokens[i + 1]?.text === "," : WRITES.test(callee)) item.writes.add(said);
      else if (callee !== "" && !NO_CALL.has(callee) && !(WORDS.test(callee) && tokens[i - 1]?.text === "(")) item.asks.set(said, t.line);
    }
  }
  close(tokens.length);
  return items;
}

/// What an item uses, found once: the items it names (with their package), the types it names, the methods it calls.
type Links = { to: { pkg: string; items: Item[]; type: string | null }[]; methods: Item[][]; own: string | null };

/// What is reached from the program's `main` and from `also`, leaving out the package edges in `not`.
function reacher(items: Item[]): (also?: ReadonlySet<Item>, not?: ReadonlySet<string>) => Set<Item> {
  const named = new Map<string, Item[]>();
  const methods = new Map<string, Item[]>();
  const add = <K,>(map: Map<K, Item[]>, key: K, item: Item) => { const had = map.get(key); if (had) had.push(item); else map.set(key, [item]); };
  const packages = new Set(items.map((i) => i.pkg));
  const owner = (item: Item) => (/^[A-Z]/.test(item.name) ? `${item.pkg}::${item.name.split("::")[0]}` : null);
  for (const item of items) {
    add(named, `${item.pkg}::${item.name}`, item);
    if (item.name.includes("::")) add(methods, item.name.split("::").at(-1)!, item);
  }
  const links = new Map<Item, Links>();
  for (const item of items) {
    const found: Links = { to: [], methods: [], own: owner(item) };
    for (const used of item.uses) {
      if (used.startsWith(".")) { const hit = methods.get(used.slice(1)); if (hit) found.methods.push(hit); continue; }
      const parts = used.split("::");
      let pkg = item.pkg;
      const imported = parts.length > 1 ? item.imports.get(parts[0]!) ?? (packages.has(parts[0]!) ? parts[0] : undefined) : undefined;
      if (imported !== undefined) { pkg = imported; parts.shift(); }
      let hit: Item[] | undefined;
      for (let n = parts.length; n > 0 && !hit; n--) hit = named.get(`${pkg}::${parts.slice(0, n).join("::")}`);
      const type = /^[A-Z]/.test(parts[0]!) ? `${pkg}::${parts[0]}` : null;
      if (hit || type) found.to.push({ pkg, items: hit ?? [], type });
    }
    links.set(item, found);
  }
  return (also = new Set(), not = new Set()) => {
    const seen = new Set<Item>();
    const queue: Item[] = [];
    const reach = (item: Item) => { if (!seen.has(item)) { seen.add(item); queue.push(item); } };
    const types = new Set<string>();
    const called = new Set<Item[]>();
    /// Methods called by name whose type is not reached yet.
    const waiting = new Map<string, Item[]>();
    const type = (key: string) => { if (types.has(key)) return; types.add(key); for (const item of waiting.get(key) ?? []) reach(item); waiting.delete(key); };
    for (const item of items) if ((item.pkg === "host_main" && item.name === "main") || item.kind === "impl" || also.has(item)) reach(item);
    while (queue.length > 0) {
      const item = queue.pop()!;
      const { to, methods: calls, own } = links.get(item)!;
      if (own) type(own);
      for (const call of calls) {
        if (called.has(call)) continue;
        called.add(call);
        for (const m of call) { const of = links.get(m)!.own; if (of === null || types.has(of)) reach(m); else add(waiting, of, m); }
      }
      for (const link of to) {
        if (not.has(`${item.pkg}>${link.pkg}`)) continue;
        for (const hit of link.items) reach(hit);
        if (link.type) type(link.type);
      }
    }
    return seen;
  };
}

// ---- What the Node station does ----

const bare = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/.*$/gm, "$1");
const lineAt = (text: string, at: number) => { let n = 1; for (let i = text.indexOf("\n"); i >= 0 && i < at; i = text.indexOf("\n", i + 1)) n++; return n; };

/// Every field of config.json that the Node station reads, with where: the station's, a profile's, a connect's, a
/// binding's, a lent copy's.
function settings(node: Files): Map<string, string> {
  const out = new Map<string, string>();
  const read = (path: string, pattern: RegExp, from = 0, to = Infinity) => {
    const text = bare(node.get(path) ?? "");
    for (const m of text.matchAll(pattern)) if (m.index >= from && m.index < to && !out.has(m[1]!)) out.set(m[1]!, `${path}:${lineAt(text, m.index)}`);
  };
  const config = "station/src/sessions/config.ts";
  const text = bare(node.get(config) ?? "");
  read(config, /\b(?:raw|p|c|bind|t|auto|poolLocal|p\.share)\??\.([a-zA-Z]+)\b(?!\()/g, text.indexOf("function connectBindOf"), text.indexOf("export const allModelsDisabled"));
  read("station/src/accounts/check.ts", /\b(?:raw|p|c|p\.access|c\.bind|raw\.(?:backup|drive|tools))\??\.([a-zA-Z]+)\b(?!\()/g);
  for (const path of node.keys()) {
    if (!path.startsWith("station/src/")) continue;
    read(path, /(?:\braw\(\)|\bconfig\.raw(?:\(\))?)\??\.([a-zA-Z]+)\b(?!\()/g);
    read(path, /\b(?:p|profile|raw|had|prev|next|existing|copy|made)\??\.share\??\.([a-zA-Z]+)\b(?!\()/g);
  }
  return out;
}

/// The runtimes whose driver is a file, or files, of their name in host_sessions.
const RUNTIME_FILE = /\/host_sessions\/src\/(claude|codex|mar|acp|cursor|agy|kiro|vibe|dsh|pi|copilot)(?:_[a-z_]+)?\.pion$/;

/// What the Node station's drivers write to a runtime, by the name the runtime reads it by.
function requests(node: Files): Map<string, string> {
  const out = new Map<string, string>();
  for (const [path, source] of node) {
    if (!/^station\/src\/agents\/[^/]+\.ts$/.test(path)) continue;
    const text = bare(source);
    for (const m of text.matchAll(/\b(?:method|subtype|op)\s*:\s*"([^"\\]+)"|\.(?:request|notify|call|ask)(?:<[^>()]*>)?\(\s*"([^"\\]+)"/g)) {
      const name = m[1] ?? m[2]!;
      if (!out.has(name)) out.set(name, `${path}:${lineAt(text, m.index)}`);
    }
  }
  return out;
}

function tools(node: Files): Map<string, string> {
  const out = new Map<string, string>();
  for (const [path, source] of node) {
    if (!path.startsWith("station/src/")) continue;
    const text = bare(source);
    for (const m of text.matchAll(/\bname: "([a-z]+(?:_[a-z]+)+|computer|screen|browser|permissions|relays|login)",\s*(?:title|description|inputSchema|annotations)/g)) if (!out.has(m[1]!)) out.set(m[1]!, `${path}:${lineAt(text, m.index)}`);
  }
  return out;
}

/// The hooks a session of the Node station has into the rest of it (sessions/actor.ts `SessionDeps`).
function hooks(node: Files): Map<string, string> {
  const path = "station/src/sessions/actor.ts";
  const text = bare(node.get(path) ?? "");
  const from = text.indexOf("export type SessionDeps = {");
  const to = text.indexOf("\n};", from);
  const out = new Map<string, string>();
  for (const m of text.matchAll(/^ {2}([a-zA-Z]+)\??[(:]/gm)) if (from >= 0 && m.index > from && m.index < to) out.set(m[1]!, `${path}:${lineAt(text, m.index)}`);
  return out;
}

/// The keys of the words the Node station says, in its own sources or its sessions'.
function words(files: Files, nodeItems: Iterable<Item>): Map<string, string> {
  const keys = new Set<string>();
  const flat = (at: string, value: unknown) => { if (typeof value === "string") keys.add(at); else for (const [k, v] of Object.entries(value ?? {})) flat(at === "" ? k : `${at}.${k}`, v); };
  flat("", JSON.parse(files.get(CATALOG) ?? "{}"));
  const out = new Map<string, string>();
  for (const [path, source] of files) {
    if (!path.startsWith("station/src/")) continue;
    const text = bare(source);
    for (const m of text.matchAll(/["'`](station(?:\.[\w-]+)+)["'`]/g)) if (keys.has(m[1]!) && !out.has(m[1]!)) out.set(m[1]!, `${path}:${lineAt(text, m.index)}`);
  }
  for (const item of nodeItems) for (const said of item.strings) if (keys.has(said) && !out.has(said)) out.set(said, `${item.file}:${item.line}`);
  return out;
}

// ---- The gaps ----

export function findGaps(files: Files): Gap[] {
  const gaps: Gap[] = [];
  const items: Item[] = [];
  for (const [path, text] of files) if (production(path)) items.push(...itemsOf(path, text));
  const reached = reacher(items);
  const program = reached();
  const station = reached(new Set(), NOT_THE_STATION);
  const generated = (item: Item) => /_gen\.pion$|\/i18n_catalog\.pion$/.test(item.file);

  // A function or constant nothing calls. Only the first of a chain is said: what it alone calls goes with it.
  const dead = items.filter((i) => !program.has(i) && (i.kind === "fn" || i.kind === "let") && !generated(i) && !LIBRARIES.has(i.pkg));
  const usedBy = new Set<string>();
  for (const item of dead) for (const used of item.uses) {
    const parts = used.replace(/^\./, "").split("::");
    const last = parts.at(-1)!;
    if (last !== item.name.split("::").at(-1)) usedBy.add(last);
  }
  const tops = new Set(dead.filter((i) => !usedBy.has(i.name.split("::").at(-1)!)));
  const covered = reached(tops);
  // (`x`, a line that calls `x_with`, which the station does call, is a shorter way for a test and no gap; a type no
  // one makes is one gap, not one for each method)
  const live = new Map<string, string[]>();
  const alive = new Set<string>();
  for (const item of program) {
    const names = live.get(item.pkg);
    if (names) names.push(item.name); else live.set(item.pkg, [item.name]);
    alive.add(`${item.pkg}::${item.name.split("::")[0]}`);
  }
  const shorter = (item: Item) => item.size <= SHORT && [...item.uses].some((u) => u.replace(/^\./, "").split("::").at(-1)!.startsWith(`${item.name.split("::").at(-1)}_`)) && live.get(item.pkg)?.some((n) => n.startsWith(`${item.name}_`));
  for (const item of dead) {
    if ((!tops.has(item) && covered.has(item)) || shorter(item)) continue;
    const type = item.name.includes("::") ? `${item.pkg}::${item.name.split("::")[0]}` : null;
    gaps.push({ key: `uncalled ${type !== null && !alive.has(type) ? type : `${item.pkg}::${item.name}`}`, at: `${item.file}:${item.line}` });
  }

  // A message or state of an enum that no code makes: what takes it is as dead as a function nothing calls. (Known by the
  // variant's own name, so one of a name that is made elsewhere is missed; one an uncalled function makes goes with it.)
  const made = new Set<string>();
  for (const item of items) for (const name of item.makes) made.add(name);
  for (const item of program) if (item.kind === "enum" && !generated(item) && !LIBRARIES.has(item.pkg) && !item.pkg.endsWith("_proto"))
    for (const [name, line] of item.variants) if (!made.has(name)) gaps.push({ key: `unmade ${item.pkg}::${item.name}::${name}`, at: `${item.file}:${line}` });

  // What the station itself can say, ask for and write.
  const said = new Set<string>();
  const starts: string[] = [];
  const readers = new Map<string, Item[]>();
  for (const item of station) {
    if (/\/i18n_catalog\.pion$/.test(item.file)) continue;
    for (const s of item.strings) { said.add(s); if (/^station\.[\w.]*\.$/.test(s)) starts.push(s); }
    // (a function that asks for a field and writes it only carries it; config_check.pion only refuses a wrong one)
    if (!item.file.endsWith("/config_check.pion")) for (const s of item.asks.keys()) if (!item.writes.has(s)) { const had = readers.get(s); if (had) had.push(item); else readers.set(s, [item]); }
  }

  for (const [name, at] of settings(files)) {
    const by = readers.get(name) ?? [];
    if (by.length === 0) { gaps.push({ key: `setting ${name}`, at }); continue; }
    const runtimes = new Set(by.map((i) => RUNTIME_FILE.exec(i.file)?.[1]));
    if (runtimes.size === 1 && !runtimes.has(undefined)) gaps.push({ key: `setting ${name} only-${[...runtimes][0]}`, at });
  }
  const nodeSessions = items.filter((i) => i.pkg === "sessions_actors" && !station.has(i));
  for (const [key, at] of words(files, nodeSessions)) if (!said.has(key) && !starts.some((s) => key.startsWith(s))) gaps.push({ key: `words ${key}`, at });
  for (const [name, at] of requests(files)) if (!said.has(name)) gaps.push({ key: `request ${name}`, at });
  for (const [name, at] of tools(files)) if (!said.has(name)) gaps.push({ key: `tool ${name}`, at });

  const ledger = JSON.parse(files.get(LEDGER) ?? "{}") as { hooks?: Record<string, string>; suites?: { ts_file: string; status: string; missing_assertions?: string[] }[] };
  const places = new Set([...station].map((i) => `${i.pkg}::${i.name}`));
  const given = hooks(files);
  for (const name of Object.keys(ledger.hooks ?? {})) if (!given.has(name)) gaps.push({ key: `hook ${name}`, at: `${LEDGER} (the Node station has no such hook)` });
  for (const [name, at] of given) {
    const place = ledger.hooks?.[name];
    if (place === undefined || !places.has(place)) gaps.push({ key: `hook ${name}`, at: place === undefined ? at : `${at} (${LEDGER} names ${place}, which the station does not reach)` });
  }
  // (the number is of what the ledger says is missing: a suite cannot come to miss more unsaid)
  for (const suite of ledger.suites ?? []) if (suite.status !== "ported_new") gaps.push({ key: `suite ${suite.ts_file} ${suite.missing_assertions?.length ?? 0}`, at: LEDGER });
  const seen = new Set<string>();
  return gaps.filter((g) => !seen.has(g.key) && seen.add(g.key)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const READ = [...TOPS, "station/src", LEDGER, CATALOG];

export function readTree(root: string): Files {
  const paths = execFileSync("git", ["ls-files", "-z", "--", ...READ], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
  const files: Files = new Map();
  for (const path of paths) if (production(path) || (path.startsWith("station/src/") && path.endsWith(".ts")) || path === LEDGER || path === CATALOG) files.set(path, readFileSync(join(root, path), "utf8"));
  return files;
}

// ---- The list ----

const linesOf = (text: string) => text.split("\n").map((line, i) => ({ line, at: i + 1 })).filter(({ line }) => line.trim() !== "" && !line.startsWith("#"));
/// Reasons that say a gap is left for later, not why it may stand: lines with them stood unread or stayed once mended.
const NO_REASON = /\bnot followed yet\b|\bbeing closed\b/;
const keyIn = (line: string) => line.split(" | ")[0]!;

/// What is wrong: a gap the list does not name, a line that is no gap any more, one that says no date or reason, one out of order.
export function problems(gaps: Gap[], allowed: string): string[] {
  const out: string[] = [];
  const found = new Map(gaps.map((g) => [g.key, g]));
  const named = new Set<string>();
  let before = "";
  for (const { line, at } of linesOf(allowed)) {
    const key = keyIn(line);
    if (!/^[a-z]+ [^|]+ \| \d{4}-\d\d-\d\d \| \S.{9,}$/.test(line)) out.push(`${ALLOW}:${at}: a line is \`<gap> | <date> | <why it stands>\`: ${line}`);
    else if (NO_REASON.test(line)) out.push(`${ALLOW}:${at}: no reason: mend the gap, or name the file and function that does it another way: ${line}`);
    else if (named.has(key)) out.push(`${ALLOW}:${at}: named twice: ${key}`);
    else if (!found.has(key)) out.push(`${ALLOW}:${at}: no gap any more, take the line out (--prune does): ${key}`);
    if (line <= before) out.push(`${ALLOW}:${at}: out of order: ${key}`);
    before = line;
    named.add(key);
  }
  for (const gap of gaps) if (!named.has(gap.key)) out.push(`${gap.at}: ${gap.key}: ${WHY[gap.key.split(" ")[0]!]}`);
  return out;
}

const WHY: Record<string, string> = {
  uncalled: "the Pion station's program never calls it. Call it where the Node station does what it is for, or delete it",
  unmade: "nothing in the Pion station's program makes this, so what it does with one never happens. Make it where the Node station does what it is for, or delete it",
  setting: "the Node station acts on this setting and the Pion station does not (or for one runtime alone): reading it to save, show or copy it is no effect",
  words: "the Node station says this and the Pion station never does",
  request: "the Node station asks this of a runtime and the Pion station never does",
  tool: "the Node station has this tool and the Pion station does not",
  hook: `say in ${LEDGER}'s \`hooks\` which function the Pion station does it in`,
  suite: "the ledger says these assertions are missing from the Pion station's suite",
};

const without = (text: string, found: ReadonlySet<string>) =>
  text.split("\n").filter((line) => line.trim() === "" || line.startsWith("#") || found.has(keyIn(line))).join("\n");

function main(args: string[]): number {
  const at = args.indexOf("--root");
  const root = at >= 0 ? resolve(args[at + 1]!) : resolve(import.meta.dirname, "..");
  const gaps = findGaps(readTree(root));
  if (args.includes("--list")) {
    for (const gap of gaps) console.log(`${gap.key}\t${gap.at}`);
    return 0;
  }
  const allowed = readFileSync(join(root, ALLOW), "utf8");
  if (args.includes("--prune")) {
    const found = new Set(gaps.map((g) => g.key));
    writeFileSync(join(root, ALLOW), without(allowed, found));
    return 0;
  }
  const wrong = problems(gaps, allowed);
  for (const line of wrong) console.error(line);
  if (wrong.length === 0) return 0;
  console.error(`\n${wrong.length} to put right. A gap that has to stand for now goes in ${ALLOW} with the date and why.`);
  return 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
