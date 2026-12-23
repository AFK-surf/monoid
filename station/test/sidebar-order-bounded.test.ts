import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store/store.ts";

// Like modelStars this read is on the single writer, outside the reader pool's
// READ_OPS. Measure the actual statement here, including a miss in the same workspace.
test("sidebar order: one primary-key lookup as the station triples", () => {
  for (const size of [100, 300]) {
    const store = Store.open(":memory:");
    const db = store.db;
    try {
      for (let i = 0; i < size; i++) {
        store.putSidebarOrders("w", "u" + i, "{}");
        store.putSidebarOrders("w" + i, "u1", "{}");
      }
      const queries: string[] = [];
      const prepare = db.prepare.bind(db);
      const traced = new Proxy(db, {
        get(target, property) {
          if (property === "prepare") return (sql: string) => {
            queries.push(sql);
            return prepare(sql);
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      Object.defineProperty(store, "db", { value: traced, configurable: true });
      assert.equal(store.sidebarOrders("w", "u1"), "{}");
      assert.equal(store.sidebarOrders("w", "none"), null);
      assert.equal(queries.length, 1);
      const plan = prepare("EXPLAIN QUERY PLAN " + queries[0]).all("w", "u1");
      assert.equal(plan.length, 1);
      assert.match(String(plan[0]!.detail), /SEARCH sidebar_orders USING INDEX .*\(ws=\? AND sub=\?\)/);
    } finally {
      store.close();
    }
  }
});
