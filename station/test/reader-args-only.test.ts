// The reads the station's pool gives no names, processes or client keys (pool.ts `ARGS_ONLY`) take nothing but their
// args in the reader.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ARGS_ONLY } from "../src/read/pool.ts";

test("Pion reads that get empty context maps never use the full ask", () => {
  const source = readFileSync(new URL("../../pion/station/packages/reader_data/src/lib.pion", import.meta.url), "utf8");
  function check(code: string) {
    for (const name of ["answer_in_result", "answer_in"]) {
      // Top-level arms start at four spaces. Include each arm's nested matches up to the next arm.
      const method = code.split(`fn Reader::${name}(`)[1]?.split(/^}/m)[0];
      const body = method?.split(/^  match op \{/m)[1];
      assert.ok(body, `missing Reader::${name} match op`);
      const seen = new Set<string>();
      for (const [, op, arm] of body.matchAll(/^    "(\w+)" =>([\s\S]*?)(?=^    (?:"\w+"|_) =>|^  })/gm)) {
        if (!ARGS_ONLY.has(op)) continue;
        seen.add(op);
        assert.doesNotMatch(arm, /\bask\b/, `${name} ${op} needs the full ask`);
      }
      // The lossless read also has an arm in the outer dispatch.
      for (const op of name === "answer_in" ? ARGS_ONLY : ["internalProfileHours"]) {
        assert.ok(seen.has(op), `missing ${name} arm for ${op}`);
      }
    }
  }
  check(source);
  for (const call of ["profile_hours_json", "profile_hours"]) {
    const changed = source.replace(`${call}(db, args)`, `${call}(db, ask)`);
    assert.throws(() => check(changed), /internalProfileHours needs the full ask/);
  }
});
