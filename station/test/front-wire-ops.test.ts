// front-wire-golden.json, the mesh front's wire that pion/station's front_wire is held to byte for byte: every op in it
// once, in its canonical form.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

type GoldenValid = { name: string; id: number; op: string; wire: string };
type GoldenCompat = { name: string; op: string; wire: string };
type GoldenRejected = { name: string; wire: string; error: string };
type GoldenFixture = {
  version: number;
  valid: GoldenValid[];
  compat: GoldenCompat[];
  rejected: GoldenRejected[];
};

const goldenPath = fileURLToPath(new URL("./front-wire-golden.json", import.meta.url));
const golden: GoldenFixture = JSON.parse(readFileSync(goldenPath, "utf8"));

test("front-wire-golden.json covers all 32 ops and forbids close+conn", () => {
  assert.equal(golden.version, 1);
  assert.equal(golden.valid.length, 32, "golden fixture must cover all 32 front ops");
  const ops = new Set(golden.valid.map((v) => v.op));
  assert.equal(ops.size, 32, "all 32 ops must be distinct");

  for (const entry of golden.valid) {
    const parsed = JSON.parse(entry.wire) as Record<string, unknown>;
    assert.equal(parsed.id, entry.id, `${entry.name}: id mismatch`);
    assert.equal(parsed.op, entry.op, `${entry.name}: op mismatch`);
    assert.equal(JSON.stringify(parsed), entry.wire, `${entry.name}: wire must be canonical compact JSON`);
    if (entry.op === "close") {
      assert.equal("conn" in parsed, false, "valid close frame must never carry conn");
    }
    if (entry.op === "conn.close") {
      assert.ok(parsed.conn !== undefined && parsed.conn !== null, "valid conn.close frame must carry conn");
    }
  }

  assert.ok(golden.compat.length >= 4);
  assert.ok(golden.rejected.some((r) => r.name === "close_with_conn"));
  assert.ok(golden.rejected.some((r) => r.name === "conn_close_missing_conn"));
  assert.ok(golden.rejected.some((r) => r.name === "unknown_op"));
});
