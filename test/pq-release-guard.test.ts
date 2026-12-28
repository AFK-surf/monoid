import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRepo, extractReleaseKeys } from "../scripts/pq-release-guard.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("pq-release-guard", () => {
  test("passes cleanly on the current repository", () => {
    const res = checkRepo(root);
    assert.deepEqual(res.violations, []);
    assert.equal(res.checked, 5);
  });

  test("extracts RELEASE_KEYS across TypeScript, Pion, and Rust syntax while ignoring comments", () => {
    const ts = `export const RELEASE_KEYS: readonly string[] = [\n  // "ignored"\n  "abc",\n  "ml-dsa-87:def",\n];`;
    assert.deepEqual(extractReleaseKeys(ts)?.keys, ["abc", "ml-dsa-87:def"]);
    const rs = `pub const RELEASE_KEYS: &[&str] = &[\n  // "ignored"\n  "abc",\n];`;
    assert.deepEqual(extractReleaseKeys(rs)?.keys, ["abc"]);
    const pion = `pub let RELEASE_KEYS : Array[String] = ["abc", "def"]`;
    assert.deepEqual(extractReleaseKeys(pion)?.keys, ["abc", "def"]);
  });
});
