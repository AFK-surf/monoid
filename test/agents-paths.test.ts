// scripts/agents-paths.ts claudeIssues: every AGENTS.md has a CLAUDE.md beside it that says only @AGENTS.md, and
// every CLAUDE.md an AGENTS.md beside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeIssues } from "../scripts/agents-paths.ts";

const of = (files: Record<string, string>) => claudeIssues(Object.keys(files), (f) => files[f]!);

test("a pair whose CLAUDE.md says @AGENTS.md passes, its whitespace aside", () => {
  assert.deepEqual(of({ "AGENTS.md": "# rules", "CLAUDE.md": "@AGENTS.md\n", "a/b/AGENTS.md": "x", "a/b/CLAUDE.md": "  @AGENTS.md  \n\n" }), []);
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
