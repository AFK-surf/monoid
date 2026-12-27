import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

function ruleBody(src: string, selectorPattern: RegExp, file: string): string {
  const m = selectorPattern.exec(src);
  assert.ok(m, `${file}: missing rule matching ${selectorPattern}`);
  const start = src.indexOf("{", m.index);
  assert.ok(start >= 0, `${file}: missing '{' for ${selectorPattern}`);
  let depth = 1;
  let i = start + 1;
  while (i < src.length && depth > 0) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") depth--;
    i++;
  }
  return src.slice(start + 1, i - 1);
}

function pointerCursorLines(src: string): string[] {
  return src
    .split("\n")
    .filter((line) => /cursor\s*:\s*["']?pointer\b/.test(line))
    .map((line) => line.trim());
}

test("web/src/Sidebar.css.ts navRow keeps default cursor", () => {
  const src = read("web/src/Sidebar.css.ts");
  const body = ruleBody(src, /export const navRow = style\(/, "web/src/Sidebar.css.ts");
  assert.match(body, /cursor:\s*"default"/);
  assert.doesNotMatch(body, /cursor:\s*"pointer"/);
  assert.deepEqual(pointerCursorLines(src), []);
});

test("cloud/src/page.ts STYLE and IDENTITY_STYLE button rules keep default cursor", () => {
  const src = read("cloud/src/page.ts");
  const matches = [...src.matchAll(/"button,a\.button\{([^"]+)"/g)];
  assert.equal(matches.length, 2, "expected STYLE and IDENTITY_STYLE button,a.button rules");
  for (const m of matches) {
    const body = m[1] ?? "";
    assert.ok(body.length > 0);
    assert.match(body, /cursor:default/);
    assert.doesNotMatch(body, /cursor:pointer/);
  }
  assert.deepEqual(pointerCursorLines(src), []);
});

test("website/css/00-base.css button keeps default cursor", () => {
  const src = read("website/css/00-base.css");
  const body = ruleBody(src, /^button\s*\{/m, "website/css/00-base.css");
  assert.match(body, /cursor:\s*default\s*;/);
  assert.doesNotMatch(body, /cursor:\s*pointer\s*;/);
  assert.deepEqual(pointerCursorLines(src), []);
});

test("website/css/10-page.css interactive controls keep default cursor", () => {
  const src = read("website/css/10-page.css");
  for (const pat of [/^\.btn\s*\{/m, /^\.nav-list a\s*\{/m, /^\.dl a\s*\{/m, /^\.language-option\s*\{/m, /^\.theme label\s*\{/m]) {
    const body = ruleBody(src, pat, "website/css/10-page.css");
    assert.match(body, /cursor:\s*default\s*;/, `10-page.css ${pat}`);
    assert.doesNotMatch(body, /cursor:\s*pointer\s*;/, `10-page.css ${pat}`);
  }
  assert.match(ruleBody(src, /^\.qa summary\s*\{/m, "website/css/10-page.css"), /cursor:\s*pointer\s*;/);
  assert.match(ruleBody(src, /^\.nav-more summary\s*\{/m, "website/css/10-page.css"), /cursor:\s*pointer\s*;/);
  // Allowlist every cursor: pointer occurrence so :hover overrides cannot slip in.
  const ptrLines = pointerCursorLines(src);
  assert.equal(ptrLines.length, 2, `unexpected cursor: pointer lines in 10-page.css: ${ptrLines.join(" | ")}`);
  assert.ok(ptrLines.some((l) => /^\.qa summary\s*\{/.test(l)));
  assert.ok(ptrLines.some((l) => /^\.nav-more summary\s*\{/.test(l)));
});

test("website/stillfail/styles.css interactive controls keep default cursor", () => {
  const src = read("website/stillfail/styles.css");
  for (const pat of [
    /^\.menu-row\s*\{/m,
    /^\.theme-choice\s*\{/m,
    /^\.button\s*\{/m,
    /^\.ask-close\s*\{/m,
    /^\.tab\s*\{/m,
    /^\.terminal-tab\s*\{/m,
    /^\.terminal-copy\s*\{/m,
  ]) {
    const body = ruleBody(src, pat, "website/stillfail/styles.css");
    assert.match(body, /cursor:\s*default\s*;/, `stillfail/styles.css ${pat}`);
    assert.doesNotMatch(body, /cursor:\s*pointer\s*;/, `stillfail/styles.css ${pat}`);
  }
  assert.match(ruleBody(src, /^\.nav-link\s*\{/m, "website/stillfail/styles.css"), /cursor:\s*pointer\s*;/);
  assert.match(ruleBody(src, /^\.nav-inner button\.nav-link\s*\{/m, "website/stillfail/styles.css"), /cursor:\s*pointer\s*;/);
  // Allowlist every cursor: pointer occurrence so :hover overrides cannot slip in.
  const allMatches = [...src.matchAll(/cursor\s*:\s*["']?pointer\b/g)];
  assert.equal(allMatches.length, 2, `unexpected cursor: pointer count in stillfail/styles.css: ${allMatches.length}`);
  const owners = allMatches.map((m) => {
    const before = src.slice(0, m.index ?? 0);
    const open = before.lastIndexOf("{");
    const lineStart = before.lastIndexOf("\n", open - 1) + 1;
    return before.slice(lineStart, open).trim();
  });
  assert.deepEqual(owners, [".nav-link", ".nav-inner button.nav-link"]);
});
