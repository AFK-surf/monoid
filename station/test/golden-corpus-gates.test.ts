// The golden corpus of the 11 runtimes (golden-corpus/, which the Pion station's parsers are held to) held to its own
// rules: nothing of a real person or machine in it, a parser case for every runtime, and events compared as the corpus
// compares them.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALL_11_RUNTIMES, assertSanitized, loadCorpusJsonl, normalizeEvents, type GoldenCase } from "./golden-corpus/schema.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = join(TEST_DIR, "golden-corpus");
const SCALE_GATE_FILE = join(TEST_DIR, "..", "side", "pion-scale-gate.test.ts");
const THIS_TEST_FILE = fileURLToPath(import.meta.url);

function listJsonlFiles(): string[] {
  return readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => join(CORPUS_DIR, f));
}

function loadAllCases(): GoldenCase[] {
  const all: GoldenCase[] = [];
  for (const file of listJsonlFiles()) {
    all.push(...loadCorpusJsonl(file));
  }
  return all;
}

test("golden-corpus sanitization gate: zero real emails, tokens, or production IDs across corpus, test, and scale gate", () => {
  const corpusFiles = readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".jsonl") || f.endsWith(".md") || f.endsWith(".ts"))
    .map((f) => join(CORPUS_DIR, f));
  assert.ok(corpusFiles.length >= 10, `expected at least 10 corpus files, got ${corpusFiles.length}`);
  const targets = [...corpusFiles, THIS_TEST_FILE];
  if (existsSync(SCALE_GATE_FILE)) targets.push(SCALE_GATE_FILE);
  for (const filePath of targets) {
    const content = readFileSync(filePath, "utf8");
    assertSanitized(content, filePath);
  }
});

test("golden-corpus coverage gate: every one of the 11 runtimes has a dedicated parser case (no multi-runtime inflation)", () => {
  const cases = loadAllCases();
  const dedicated = new Set<string>();
  for (const c of cases) {
    if (c.runtime !== "multi") dedicated.add(c.runtime);
  }
  for (const rt of ALL_11_RUNTIMES) {
    assert.ok(dedicated.has(rt), `missing dedicated golden corpus case with runtime === ${rt}`);
  }
  assert.ok(dedicated.has("dirsync"), "missing dedicated golden corpus case for dirsync");
  assert.ok(cases.some((c) => c.kind === "steer-unread"), "missing steer-unread golden case");
});

test("golden-corpus normalization gate: coalesces adjacent deltas and zeroes volatile timestamps while preserving causal order", () => {
  const raw = [
    { type: "turnStarted", turn: 17 },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "hel" } },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "lo" } },
    { type: "kept", line: { kind: "tool", startedAt: 1795969008051 } },
    { type: "turnEnded", turn: 17, outcome: { kind: "completed" } },
  ];
  assert.deepEqual(normalizeEvents(raw), [
    { type: "turnStarted" },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "hello" } },
    { type: "kept", line: { kind: "tool", startedAt: 0 } },
    { type: "turnEnded", outcome: { kind: "completed" } },
  ]);
});
