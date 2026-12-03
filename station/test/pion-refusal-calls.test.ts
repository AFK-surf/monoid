// Pion has no strict mode like Node's (STILLFAIL_STRICT_CODES, api/request.ts `error`): a Pion site that names a key
// the catalog lacks, or an argument its words do not take, sends no `errorCode` and no test fails. This reads every
// production Pion call that makes a refusal's or notice's code from a literal key (`refused`, `refused_in`,
// `json_refused`, `json_refused_in`, `refused_coded`, `notice_code`) and holds it to the catalog: the key in it, and
// a literal `args` list naming exactly the key's en placeholders (Pion `notice_code` orders them, so order is free).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { placeholdersOf } from "../src/ops/notice-code.ts";

const ROOT = new URL("../../pion/", import.meta.url).pathname;
const WORKSPACES = ["station-main/packages", "station/packages"];
const CALL = /\b(?:refused|refused_in|json_refused|json_refused_in|refused_coded|notice_code)\(/g;
/// A key given whole (`"station.drive." + name` is no literal key).
const LITERAL_KEY = /^"(station\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)"$/;
/// An args list as an object made in place (pion/station `notice_code(key, args : Json)`): its list.
const OBJ = /^(?:base_codec::)?json_obj\((\[[\s\S]*\])\)$/;

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) yield p;
  }
}

/// `text` with every `//` comment blanked (strings kept), so a comment's quotes and brackets never count.
function uncommented(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end - 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += ch;
  }
  return out;
}

/// Where the string literal starting at `at` ends (just past its closing quote).
function stringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== '"' && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/// The top-level items of the bracketed list or parenthesized call at `open` (its first character), and where it ends.
function items(text: string, open: number): { items: string[]; end: number } {
  const close = text[open] === "[" ? "]" : ")";
  const found: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      i = stringEnd(text, i) - 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        if (text.slice(start, i).trim() !== "") found.push(text.slice(start, i).trim());
        if (ch !== close) throw new Error(`unbalanced at ${i}`);
        return { items: found, end: i + 1 };
      }
    } else if (ch === "," && depth === 1) {
      found.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  throw new Error(`unclosed at ${open}`);
}

type Site = { at: string; key: string; given: string[] | null };

/// Each call with a literal key: the names its literal `args` list gives (none given: []), or null where they are
/// not literal (a variable, a list made elsewhere).
function sites(file: string): Site[] {
  const text = uncommented(readFileSync(file, "utf8"));
  const out: Site[] = [];
  for (const m of text.matchAll(CALL)) {
    const open = m.index! + m[0].length - 1;
    const call = items(text, open).items;
    const k = call.findIndex((a) => LITERAL_KEY.test(a));
    if (k < 0) continue;
    const key = LITERAL_KEY.exec(call[k]!)![1]!;
    const at = `${file.slice(ROOT.length)}:${text.slice(0, m.index).split("\n").length}`;
    const rest = call.slice(k + 1).map((a) => a.replace(/^args\s*=\s*/, "args="));
    const named = rest.find((a) => a.startsWith("args="));
    // (args by name, or the item right after the key when it is a list: `notice_code(key, [...])`, `json_obj([...])`)
    const after = rest[0]?.replace(OBJ, "$1");
    const list = named !== undefined ? named.slice(5).trim().replace(OBJ, "$1") : after?.startsWith("[") ? after : undefined;
    if (list === undefined) {
      out.push({ at, key, given: [] });
      continue;
    }
    if (!list.startsWith("[")) {
      out.push({ at, key, given: null });
      continue;
    }
    const pairs = items(list, 0).items;
    const names = pairs.map((p) => /^\(\s*"([A-Za-z0-9_]+)"\s*,/.exec(p)?.[1]);
    out.push({ at, key, given: names.every((n) => n !== undefined) ? (names as string[]) : null });
  }
  return out;
}

test("every Pion refusal or notice code made of a literal key names its catalog key and exactly the args its words take", () => {
  const all = WORKSPACES.flatMap((w) => [...sources(join(ROOT, w))].flatMap(sites));
  // (the scan finds the calls: hundreds of them, most with a literal args list or none)
  assert.ok(all.length >= 300, `only ${all.length} sites found`);
  const wrong: string[] = [];
  for (const s of all) {
    const want = placeholdersOf(s.key);
    if (want.length === 0 && !hasKey(s.key)) {
      wrong.push(`${s.at}: ${s.key} is in no catalog`);
      continue;
    }
    if (s.given === null) continue;
    const given = [...s.given].sort();
    if (given.join() !== [...want].sort().join()) wrong.push(`${s.at}: ${s.key} takes {${want}}, given {${s.given}}`);
  }
  assert.deepEqual(wrong, []);
});

const EN = {
  ...JSON.parse(readFileSync(new URL("../../client/i18n/catalog/en/station.json", import.meta.url), "utf8")),
  ...JSON.parse(readFileSync(new URL("../../client/i18n/catalog/en/station.refused.json", import.meta.url), "utf8")),
} as Record<string, unknown>;
const hasKey = (key: string) => EN[key] !== undefined;
