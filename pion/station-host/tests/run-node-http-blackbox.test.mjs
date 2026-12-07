import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildBlackboxChildEnv, verifyBlackboxManifestResults } from "./run-node-http-blackbox.mjs";

function withTempManifest(obj, fn) {
  const dir = mkdtempSync(join(tmpdir(), "bb-manifest-test-"));
  const mf = join(dir, "blackbox-suites.json");
  try {
    writeFileSync(mf, typeof obj === "string" ? obj : JSON.stringify(obj), "utf8");
    return fn(mf);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("verifyBlackboxManifestResults rejects cited test_name that never executed even when another test in the same suite passed", () => {
  const suite = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        {
          ts_file: "station/test/demo.test.ts",
          suite_file: suite,
          test_names: ["bb: never executed branch"],
          status: "ported_new",
        },
      ],
    },
    (manifestPath) => {
      const res = verifyBlackboxManifestResults(
        [
          {
            suite,
            ok: true,
            passed: ["bb: other passing case"],
            failed: [],
            skipped: 0,
          },
        ],
        { manifestPath, checkAll: false },
      );
      assert.equal(res.ok, false);
      assert.equal(res.checkedSuites, 1);
      assert.equal(res.checkedTests, 1);
      assert.ok(
        res.errors.some((e) => e.includes("bb: never executed branch") && e.includes(suite)),
        `expected missing executed test error, got: ${JSON.stringify(res.errors)}`,
      );
    },
  );
});

test("verifyBlackboxManifestResults passes when all cited test_names and suite_name ran and passed", () => {
  const suite = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        {
          ts_file: "station/test/a.test.ts",
          suite_file: suite,
          test_names: ["bb: case one", "bb: case two"],
          status: "ported_new",
        },
        {
          ts_file: "station/test/b.test.ts",
          suite_file: suite,
          suite_name: "bb: case three",
          status: "partial",
          missing_assertions: ["edge"],
        },
      ],
    },
    (manifestPath) => {
      const res = verifyBlackboxManifestResults(
        [
          {
            suite,
            ok: true,
            passed: ["bb: case one", "bb: case two", "bb: case three"],
            failed: [],
            skipped: 0,
          },
        ],
        { manifestPath, checkAll: true },
      );
      assert.equal(res.ok, true);
      assert.equal(res.checkedSuites, 1);
      assert.equal(res.checkedTests, 3);
      assert.deepEqual(res.errors, []);
    },
  );
});

test("verifyBlackboxManifestResults skips unrun suites on shard/filter runs (checkAll=false) and rejects them on full runs (checkAll=true)", () => {
  const ranSuite = "pion/station-host/tests/e2e/blackbox-http-ran.test.ts";
  const otherSuite = "pion/station-host/tests/e2e/blackbox-http-other.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        { ts_file: "station/test/a.test.ts", suite_file: ranSuite, test_names: ["bb: ran"], status: "ported_new" },
        { ts_file: "station/test/b.test.ts", suite_file: otherSuite, test_names: ["bb: other"], status: "ported_new" },
      ],
    },
    (manifestPath) => {
      const results = [{ suite: ranSuite, ok: true, passed: ["bb: ran"], failed: [], skipped: 0 }];
      const sharded = verifyBlackboxManifestResults(results, { manifestPath, checkAll: false });
      assert.equal(sharded.ok, true);
      assert.equal(sharded.checkedSuites, 1);

      const full = verifyBlackboxManifestResults(results, { manifestPath, checkAll: true });
      assert.equal(full.ok, false);
      assert.ok(full.errors.some((e) => e.includes(otherSuite) && e.includes("not executed in full blackbox run")));
    },
  );
});

test("verifyBlackboxManifestResults handles empty manifest and rejects invalid JSON", () => {
  withTempManifest({ schema_version: 1, suites: [] }, (manifestPath) => {
    const res = verifyBlackboxManifestResults([], { manifestPath, checkAll: true });
    assert.equal(res.ok, true);
    assert.equal(res.checkedSuites, 0);
    assert.equal(res.checkedTests, 0);
  });
  withTempManifest("{not-valid-json", (manifestPath) => {
    const res = verifyBlackboxManifestResults([], { manifestPath, checkAll: true });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("invalid JSON")));
  });
});

test("buildBlackboxChildEnv defaults STILLFAIL_PION_READER to stationBin unless explicitly set", () => {
  const withoutExplicit = buildBlackboxChildEnv(
    { PATH: "/usr/bin" },
    { stationBin: "/tmp/station", meshNative: "/tmp/mesh.node", runnerBin: "/tmp/runner" },
  );
  assert.equal(withoutExplicit.STILLFAIL_MB_STATION_BIN, "/tmp/station");
  assert.equal(withoutExplicit.STILLFAIL_MESH_NATIVE, "/tmp/mesh.node");
  assert.equal(withoutExplicit.STILLFAIL_RUNNER, "/tmp/runner");
  assert.equal(withoutExplicit.STILLFAIL_PION_READER, "/tmp/station");

  const withBlank = buildBlackboxChildEnv(
    { PATH: "/usr/bin", STILLFAIL_PION_READER: "   " },
    { stationBin: "/tmp/station", meshNative: "/tmp/mesh.node", runnerBin: "/tmp/runner" },
  );
  assert.equal(withBlank.STILLFAIL_PION_READER, "/tmp/station");

  const withExplicit = buildBlackboxChildEnv(
    { PATH: "/usr/bin", STILLFAIL_PION_READER: " /custom/stillfail-pion " },
    { stationBin: "/tmp/station", meshNative: "/tmp/mesh.node", runnerBin: "/tmp/runner" },
  );
  assert.equal(withExplicit.STILLFAIL_PION_READER, "/custom/stillfail-pion");
});
