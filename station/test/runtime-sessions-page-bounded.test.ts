// lifecycle.ts `packLeftSegments` reads every session's runtime sessions a page at a time (store.ts
// `runtimeSessionsPage`): by the table's primary key, never more than a page, going on from where it stopped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNTIME_SESSIONS_PAGE, Store } from "../src/store/store.ts";

test("every session's runtime sessions are read a bounded page at a time, by their key", () => {
  const store = Store.open(":memory:");
  try {
    for (let s = 0; s < 30; s++) {
      const key = `s${String(s).padStart(2, "0")}`;
      store.insertSession({ key, connect: "c", runtime: "claude", profile: "p", workspace: `/w/${key}`, token: `t${s}`, createdAt: 1, lastActiveAt: 1 });
      for (let i = 0; i < 5; i++) store.ranIn(key, `${key}-r${i}`, "p");
      store.setRuntimeSessionId(key, `${key}-r4`);
    }
    const seen: string[] = [];
    let after: { key: string; id: string } | null = null;
    for (;;) {
      const page = store.runtimeSessionsPage(after, 16);
      assert.ok(page.length <= 16);
      if (page.length === 0) break;
      for (const r of page) {
        seen.push(`${r.key}/${r.id}`);
        assert.equal(r.current, `${r.key}-r4`);
        assert.equal(r.archivedAt, null);
      }
      after = { key: page.at(-1)!.key, id: page.at(-1)!.id };
    }
    assert.equal(seen.length, 150);
    assert.equal(new Set(seen).size, 150, "each read once");
    const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${RUNTIME_SESSIONS_PAGE}`).all("", "", 16) as { detail: string }[]).map((r) => r.detail).join("\n");
    assert.doesNotMatch(plan, /SCAN r\b(?! USING)/, plan);
    assert.doesNotMatch(plan, /TEMP B-TREE/, plan);
  } finally {
    store.close();
  }
});
