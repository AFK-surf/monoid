#!/usr/bin/env node
// Holds `packages/views/src/math_font_gen.pion` (MathJax's TeX font, @mathjax/mathjax-tex-font 4.1.3, each variant's
// glyphs as the core lays formulas out: a code point's outline id and its height, depth and width in thousandths of an
// em) to the outlines the UIs draw (`pion/ui/packages/sf_assets_data/src/math_glyphs.pion`, the same font's): every id
// it names, and every part of a glyph made of others, must be one of theirs, or `sf`'s `math_inline` draws the formula
// as its source. The table was written by the TypeScript core's (git show fc6fef1bae:client/core-ts/src/math-font.ts)
// and is the source now: it changes only with the font, both files together. Each variant's glyphs go as strings of
// `cp,id,h,d,w` by `;`, 64 a row (read once, `math_drawing.pion` `md_font`), so the formatter leaves the file as written.
//   node pion/client-core/scripts/gen-math-font.mjs --check
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const glyphs = join(root, "pion/ui/packages/sf_assets_data/src/math_glyphs.pion");
const target = join(here, "..", "packages/views/src/math_font_gen.pion");
const PER_ROW = 64;

const faults = [];
const fail = (what) => faults.push(what);

// The UIs' outlines: math_glyphs.pion's gzipped table (u32 count, the ids sorted, then their offsets).
const packed = [...readFileSync(glyphs, "utf8").matchAll(/sb\.write_string\("([A-Za-z0-9+/=]*)"\)/g)].map((x) => x[1]).join("");
const table = gunzipSync(Buffer.from(packed, "base64"));
const count = table.readUInt32LE(0);
const held = new Set();
for (let i = 0; i < count; i++) held.add(table.readUInt32LE(4 + 4 * i));
if (held.size !== count || count === 0) throw new Error("math_glyphs.pion: no outline table");

const text = readFileSync(target, "utf8");
const variantsAt = /^let MD_VARIANTS : String = "([^"]*)"$/m.exec(text);
const glyphsAt = /^let MD_GLYPHS : Int = (\d+)$/m.exec(text);
const headAt = /never edit\. (\d+) glyphs, every id one of\n\/\/ pion\/ui\/packages\/sf_assets_data\/src\/math_glyphs\.pion's outlines, and (\d+) made of others\./.exec(text);
if (variantsAt === null || glyphsAt === null || headAt === null) throw new Error("math_font_gen.pion: no MD_VARIANTS, MD_GLYPHS or head");
const variants = variantsAt[1].split(",");

const isId = (id) => /^[0-9a-f]{1,8}$/.test(id) && held.has(parseInt(id, 16));
const isInt = (x) => /^-?\d+$/.test(x);
const rows = new Map();
for (const m of text.matchAll(/^ {4}\((\d+), (\d+)\) => "([^"]*)"$/gm)) rows.set(`${m[1]},${m[2]}`, m[3]);
let glyphCount = 0;
let composites = 0;
let seen = 0;
variants.forEach((variant, v) => {
  let last = -1;
  for (let k = 0; rows.has(`${v},${k}`); k++) {
    seen++;
    const entries = rows.get(`${v},${k}`).split(";");
    const lastRow = !rows.has(`${v},${k + 1}`);
    if (entries.length > PER_ROW || (!lastRow && entries.length !== PER_ROW)) fail(`${variant} row ${k}: ${entries.length} glyphs, not ${PER_ROW} a row`);
    for (const entry of entries) {
      const [cp, id, ...size] = entry.split(",");
      const where = `${variant} ${cp}`;
      if (!isInt(cp) || Number(cp) <= last) fail(`${where}: code points go up`);
      last = Number(cp);
      if (size.length !== 3 || !size.every(isInt)) fail(`${where}: height, depth and width in thousandths`);
      if (id.startsWith("=")) {
        composites++;
        for (const part of id.slice(1).split("+")) {
          const [pid, advance] = part.split(":");
          if (!isId(pid) || !isInt(advance ?? "")) fail(`${where}: part ${part} is no outline of math_glyphs.pion`);
        }
      } else if (id !== "") {
        glyphCount++;
        if (!isId(id)) fail(`${where}: id ${id} is no outline of math_glyphs.pion`);
      }
    }
  }
  if (!rows.has(`${v},0`)) fail(`${variant}: no glyphs`);
});
if (seen !== rows.size) fail(`${rows.size - seen} rows of no variant`);
if (Number(glyphsAt[1]) !== glyphCount || Number(headAt[1]) !== glyphCount) fail(`MD_GLYPHS and the head say ${glyphsAt[1]} and ${headAt[1]} glyphs, the rows ${glyphCount}`);
if (Number(headAt[2]) !== composites) fail(`the head says ${headAt[2]} made of others, the rows ${composites}`);

if (!process.argv.includes("--check")) console.error("(math_font_gen.pion is the source now: checking it, nothing written)");
if (faults.length > 0) {
  console.error(`math_font_gen.pion does not hold to math_glyphs.pion's outlines:\n  ${faults.slice(0, 20).join("\n  ")}`);
  process.exit(1);
}
console.log(`math_font_gen.pion holds (${glyphCount} glyphs and ${composites} made of others, all of math_glyphs.pion)`);
