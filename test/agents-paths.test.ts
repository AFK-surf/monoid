// scripts/agents-paths.ts claudeIssues: every AGENTS.md has a CLAUDE.md beside it that says only @AGENTS.md, and
// every CLAUDE.md an AGENTS.md beside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS_MOST, claudeIssues, sizeIssue } from "../scripts/agents-paths.ts";

const of = (files: Record<string, string>) => claudeIssues(Object.keys(files), (f) => files[f]!);

test("a pair whose CLAUDE.md is @AGENTS.md and at most one line end passes", () => {
  assert.deepEqual(of({ "AGENTS.md": "# rules", "CLAUDE.md": "@AGENTS.md\n", "a/AGENTS.md": "x", "a/CLAUDE.md": "@AGENTS.md", "b/AGENTS.md": "x", "b/CLAUDE.md": "@AGENTS.md\r\n" }), []);
});

test("a CLAUDE.md with anything more is refused: a blank line, spaces, a second line end", () => {
  for (const more of ["@AGENTS.md\n\n", "  @AGENTS.md\n", "@AGENTS.md  \n", "\n@AGENTS.md\n", "@AGENTS.md\r\n\r\n", "@AGENTS.md\n\r\n"]) {
    assert.equal(of({ "a/AGENTS.md": "x", "a/CLAUDE.md": more }).length, 1, JSON.stringify(more));
  }
});

test("a CLAUDE.md with rules of its own is refused", () => {
  const issues = of({ "a/AGENTS.md": "x", "a/CLAUDE.md": "@AGENTS.md\n- also never do this\n" });
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /^a\/CLAUDE\.md: says more than @AGENTS\.md/);
  assert.equal(of({ "a/AGENTS.md": "x", "a/CLAUDE.md": "@../AGENTS.md" }).length, 1);
  assert.equal(of({ "a/AGENTS.md": "x", "a/CLAUDE.md": "" }).length, 1);
});

test("an AGENTS.md alone, or a CLAUDE.md alone, is refused", () => {
  assert.deepEqual(of({ "a/AGENTS.md": "x" }), ["a/AGENTS.md: no a/CLAUDE.md beside it saying @AGENTS.md"]);
  assert.deepEqual(of({ "CLAUDE.md": "@AGENTS.md" }), ["CLAUDE.md: no AGENTS.md beside it"]);
});

test("a file only named like one is not one", () => {
  assert.deepEqual(of({ "docs/NOT-AGENTS.md": "x", "docs/MYCLAUDE.md": "y" }), []);
});

test("OVER files may shrink freely without failing CI, while exceeding the ceiling still fails", () => {
  const over = { "legacy/AGENTS.md": 20_000 };
  assert.equal(sizeIssue("legacy/AGENTS.md", 20_000, over), null);
  assert.equal(sizeIssue("legacy/AGENTS.md", 18_000, over), null);
  assert.equal(sizeIssue("legacy/AGENTS.md", 10_000, over), null);
  assert.match(sizeIssue("legacy/AGENTS.md", 20_001, over) ?? "", /over its 20000/);
  assert.equal(sizeIssue("normal/AGENTS.md", AGENTS_MOST, over), null);
  assert.match(sizeIssue("normal/AGENTS.md", AGENTS_MOST + 1, over) ?? "", /over its 16384/);
});
