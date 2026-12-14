// The share card's looks' files on still.fail's site (web/public/share-looks/<drawing>/: their pictures, the face their
// words are in) as the core fetches them (client/core-ts/src/share-looks.ts: each file's size and hash, a file had
// whole and checked by them before it is kept). Run after a drawing's files are put there or made again
// (scripts/fonts.py --share makes its faces):
//
//   node scripts/share-looks.ts               client/core-ts/src/share-looks.ts written again from the files
//   node scripts/share-looks.ts --check       fails where it does not say the files as they are
//   node scripts/share-looks.ts --self-test   what share_looks_want's check must refuse
//
// Both write and check also hold the Pion core's table of them (pion/client-core/packages/present/src/fonts_files.pion
// `share_looks_want`) to the files: every file there and nothing else, each its size and hash.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SITE = join(ROOT, "web/public/share-looks");
const OUT = join(ROOT, "client/core-ts/src/share-looks.ts");
const PION = "pion/client-core/packages/present/src/fonts_files.pion";

/// Each file of the site's looks (`<drawing>/<name>`), its size and hash.
export function files(): Map<string, { bytes: number; sha256: string }> {
  const out = new Map<string, { bytes: number; sha256: string }>();
  for (const drawing of readdirSync(SITE).filter((d) => /^[0-9]+$/.test(d)).sort((a, b) => Number(a) - Number(b))) {
    for (const name of readdirSync(join(SITE, drawing)).sort()) {
      const bytes = readFileSync(join(SITE, drawing, name));
      out.set(`${drawing}/${name}`, { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
  }
  return out;
}

/// What `share_looks_want` in `text` (fonts_files.pion) gets wrong of `want` (the files): one line each.
export function pionWrong(text: string, want: Map<string, { bytes: number; sha256: string }>): string[] {
  const start = text.indexOf("pub fn share_looks_want(");
  if (start < 0) return [`${PION}: no share_looks_want`];
  const end = text.indexOf("\n}\n", start);
  const body = text.slice(start, end < 0 ? text.length : end);
  const errors: string[] = [];
  const said = new Map<string, { bytes: number; sha256: string }>();
  // (every arm of its `match file { … }` is a file's or the last `_ => None`: one of another form, a guard or a
  // computed answer, is refused, never passed over)
  const open = body.search(/\bmatch file \{\s*$/m);
  if (open < 0) return [`${PION}: share_looks_want is no \`match file { … }\``];
  const arms = body.slice(body.indexOf("{", open) + 1).split("\n");
  let closed = false;
  let none = false;
  for (const line of arms) {
    const t = line.trim();
    if (t === "" || t.startsWith("//")) continue;
    if (t === "}") {
      closed = true;
      break;
    }
    if (none) {
      errors.push(`${PION}: share_looks_want has an arm after \`_ => None\`: ${t}`);
      continue;
    }
    if (t === "_ => None") {
      none = true;
      continue;
    }
    const m = /^"([^"]+)" => Some\(\((\d+)L, "([0-9a-f]{64})"\)\)$/.exec(t);
    if (m === null) {
      errors.push(`${PION}: share_looks_want has an arm of no file's form: ${t}`);
      continue;
    }
    if (said.has(m[1]!)) errors.push(`${PION}: share_looks_want names ${m[1]} twice`);
    said.set(m[1]!, { bytes: Number(m[2]), sha256: m[3]! });
  }
  if (!closed) errors.push(`${PION}: share_looks_want's \`match file\` is not closed`);
  if (!none) errors.push(`${PION}: share_looks_want does not end with \`_ => None\``);
  for (const [file, w] of want) {
    const s = said.get(file);
    if (s === undefined) errors.push(`${PION}: share_looks_want leaves out ${file}`);
    else if (s.bytes !== w.bytes || s.sha256 !== w.sha256) errors.push(`${PION}: share_looks_want says ${file} is ${s.bytes} bytes ${s.sha256}, it is ${w.bytes} bytes ${w.sha256}`);
  }
  for (const file of said.keys()) if (!want.has(file)) errors.push(`${PION}: share_looks_want names ${file}, no file of web/public/share-looks/`);
  return errors;
}

export function made(): string {
  const lines: string[] = [];
  for (const [file, { bytes, sha256 }] of files()) lines.push(`  "${file}": { bytes: ${bytes}, sha256: "${sha256}" },`);
  return `// Made by scripts/share-looks.ts from web/public/share-looks/: do not edit.
// The share card's looks' files on still.fail's site (\`<drawing>/<name>\`), each its size and hash: the core has one
// whole and as said before it keeps it (font-files.ts \`share\`).
export const SHARE_LOOKS_FILES: Record<string, { bytes: number; sha256: string }> = {
${lines.join("\n")}
};
`;
}

/// `pionWrong` held to what it must refuse: a guard, a computed answer, an arm after `_ => None`, none of it.
export function selfTest(): string[] {
  const h = "a".repeat(64);
  const want = new Map([["x.webp", { bytes: 1, sha256: h }]]);
  const fn = (arms: string) => `pub fn share_looks_want(file : String) -> Option[(Int64, String)] {\n  match file {\n${arms}\n  }\n}\n`;
  const good = `    "x.webp" => Some((1L, "${h}"))`;
  const cases: [string, string, number][] = [
    ["the files as they are", `${good}\n    // a note\n\n    _ => None`, 0],
    ["a guard", `${good}\n    y if y == "z" => Some((2L, "${h}"))\n    _ => None`, 1],
    ["a computed answer", `${good}\n    "z.webp" => Some(made())\n    _ => None`, 1],
    ["an arm after the last", `${good}\n    _ => None\n    "z.webp" => Some((1L, "${h}"))`, 1],
    ["no last arm", good, 1],
    ["another size", `    "x.webp" => Some((2L, "${h}"))\n    _ => None`, 1],
  ];
  const failed: string[] = [];
  for (const [what, arms, n] of cases) {
    const got = pionWrong(fn(arms), want);
    if (got.length !== n) failed.push(`share-looks self-test: ${what}: ${got.length} errors, not ${n} (${got.join("; ")})`);
  }
  return failed;
}

if (import.meta.main && process.argv.includes("--self-test")) {
  const failed = selfTest();
  if (failed.length > 0) {
    console.error(failed.join("\n"));
    process.exit(1);
  }
  console.log("share-looks self-test: ok");
} else if (import.meta.main) {
  const pion = pionWrong(readFileSync(join(ROOT, PION), "utf8"), files());
  if (pion.length > 0) {
    console.error(`${pion.join("\n")}\nwrite share_looks_want of the files as they are`);
    process.exit(1);
  }
  const text = made();
  // (the TypeScript core's table, where that core is still checked out)
  if (!existsSync(dirname(OUT))) process.exit(0);
  if (process.argv.includes("--check")) {
    if (readFileSync(OUT, "utf8") !== text) {
      console.error("client/core-ts/src/share-looks.ts does not say web/public/share-looks/ as it is: node scripts/share-looks.ts");
      process.exit(1);
    }
  } else {
    writeFileSync(OUT, text);
  }
}
