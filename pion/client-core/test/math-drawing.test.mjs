// A formula's drawing (`views`' `math_drawing.pion`, through `core_gate`'s `math.drawing`) end to end: every glyph an
// outline the UIs hold (`pion/ui/packages/sf_assets_data/src/math_glyphs.gz`, the table `sf`'s `math_inline` reads:
// one it lacks draws the whole formula as its source), each outline (`client/math/font.json`, the same outlines) drawn
// upright and inside the drawing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { buildCoreGate } from "./scale-rpc-support.mjs";
import path from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FORMULAS = [
  ["x^2 + y^2 = z^2", false],
  ["x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", true],
  ["\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}", true],
  ["\\sum_{i=1}^n i = \\frac{n(n+1)}{2}", true],
  ["\\sum_{i=1}^n i", false],
  ["\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}", true],
  ["\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}", false],
  ["\\alpha + \\beta \\in \\mathbb{R}, \\Gamma, \\mathbf{v}", false],
  ["\\text{最大值} = \\max_{x} f(x)", false],
  ["\\left( \\frac{\\frac{a}{b}}{\\frac{c}{d}} \\right) \\left[ x \\right] \\left\\{ y \\right\\}", true],
  ["\\sqrt[3]{x+1} + \\sqrt{\\frac{a}{b}}", true],
  ["\\hat{x} \\vec{v} \\overline{AB} \\bar{y}", false],
  ["\\lim_{n \\to \\infty} \\left(1 + \\frac{1}{n}\\right)^n = e", true],
  ["\\left( \\begin{matrix} a \\\\ b \\\\ c \\\\ d \\\\ e \\end{matrix} \\right)", true],
  ["\\left\\| \\begin{matrix} a \\\\ b \\\\ c \\\\ d \\\\ e \\end{matrix} \\right|", true],
  ["\\mathcal{L}, \\mathfrak{g}, \\mathtt{code}, \\mathsf{S}", false],
  ["f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}", true],
  ["\\nabla \\cdot \\vec{E} = \\frac{\\rho}{\\varepsilon_0}", true],
  ["e^{i\\pi} + 1 = 0", false],
  ["\\binom{n}{k} = \\frac{n!}{k!(n-k)!}", true],
  ["a \\leq b \\geq c \\neq d \\approx e \\to \\infty", false],
  ["\\prod_{p} \\frac{1}{1-p^{-s}}", true],
  ["E = mc^2", false],
  ["a \\neq b \\notin C \\not\\subset D, f'' = g'''", false],
  ["\\boldsymbol{y} = \\boldsymbol{X}\\boldsymbol{\\beta} + \\boldsymbol{\\gamma}", false],
  ["\\text{Score}(u, i) = \\widehat{\\text{CTR}}^\\alpha \\times \\left( w_t \\cdot f(\\widehat{T}) + w_l \\widehat{p}_{\\text{like}} + w_c \\widehat{p}_{\\text{collect}} + \\dots \\right)", true],
  ["\\widehat{p}_{\\text{like}}, \\widetilde{xyz}, \\widecheck{A}, \\dots", false],
  ["\\overrightarrow{AB} + \\overleftrightarrow{x} + \\underrightarrow{AB} + \\text{a\\textemdash b \\c{C} \\textcircled{a} \\={o}}", false],
  ["x_\\not", false],
  ["\\sqrt\\not", false],
];

// The UIs' outline table: a u32 count, the ids sorted, then their offsets (`sf`'s `assets.pion` `math_outline`).
function uiOutlineIds() {
  const glyphs = path.join(repoRoot, "pion/ui/packages/sf_assets_data/src/math_glyphs.gz");
  const table = gunzipSync(fs.readFileSync(glyphs));
  const ids = new Set();
  for (let i = 0, n = table.readUInt32LE(0); i < n; i++) ids.add(table.readUInt32LE(4 + 4 * i));
  return ids;
}

// An outline's extent in font units (y up): its absolute path's points.
function extentOf(d) {
  const nums = (d.match(/-?\d*\.?\d+/g) ?? []).map(Number);
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (let i = 0; i + 1 < nums.length; i += 2) {
    box.x0 = Math.min(box.x0, nums[i]); box.x1 = Math.max(box.x1, nums[i]);
    box.y0 = Math.min(box.y0, nums[i + 1]); box.y1 = Math.max(box.y1, nums[i + 1]);
  }
  return box;
}

let drawings;
before(() => {
  const input = FORMULAS.map(([source, display]) => JSON.stringify({ op: "math.drawing", args: { source, display } })).join("\n") + "\n";
  drawings = execFileSync(buildCoreGate(), ["math-drawing"], { input }).toString().trim().split("\n").map((line) => JSON.parse(line).ok);
  assert.equal(drawings.length, FORMULAS.length);
});

test("every formula is drawn, each glyph an outline the UIs hold, upright and inside its drawing", () => {
  const held = uiOutlineIds();
  const outlines = JSON.parse(fs.readFileSync(path.join(repoRoot, "client/math/font.json"), "utf8")).glyphs;
  const slack = 150; // an italic letter's overhang, in thousandths of an em
  FORMULAS.forEach(([source], i) => {
    const d = drawings[i];
    assert.ok(d && d.font === "tex-4.1.3", `${source}: not drawn`);
    assert.ok(d.width > 0 && d.height > 0 && d.baseline >= 0 && d.baseline <= d.height, `${source}: size`);
    assert.ok(d.draw.length > 0 || d.text.length > 0, `${source}: nothing drawn`);
    for (const [id, sx, sy, x, y] of d.draw) {
      assert.ok(held.has(parseInt(id, 16)), `${source}: glyph ${id} is no outline of math_glyphs.gz`);
      assert.ok(outlines[id], `${source}: glyph ${id} is not in client/math/font.json`);
      assert.ok(sx > 0 && sy < 0, `${source}: ${id} not upright (${sx}, ${sy})`);
      const e = extentOf(outlines[id]);
      const left = x + e.x0 * sx, right = x + e.x1 * sx, top = y + e.y1 * sy, bottom = y + e.y0 * sy;
      assert.ok(left >= -slack && right <= d.width + slack && top >= -slack && bottom <= d.height + slack,
        `${source}: ${id} drawn outside (${left}, ${top})–(${right}, ${bottom}) of ${d.width}×${d.height}`);
    }
    for (const [x, y, w, h] of d.rects) {
      assert.ok(w > 0 && h > 0 && x >= -0.5 && y >= -0.5 && x + w <= d.width + 0.5 && y + h <= d.height + 0.5, `${source}: rect`);
    }
    for (const [words, sx, sy] of d.text) assert.ok(words && sx > 0 && sx === sy, `${source}: text`);
  });
});
