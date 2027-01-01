// Open-source self-hosted plan bounds (src/directory/types.ts PLANS).
import assert from "node:assert/strict";
import test from "node:test";
import { PLANS } from "../src/directory/types.ts";

test("each plan holds at least the one before it in every bound: free ≤ standard ≤ beta ≤ admin", () => {
  const order = [PLANS.free, PLANS.standard, PLANS.beta, PLANS.admin];
  for (const bound of ["workspaces", "members", "stations", "rigs"] as const) {
    for (let i = 1; i < order.length; i++) assert.ok(order[i - 1]![bound] <= order[i]![bound], `${bound}: ${order.map((p) => p[bound]).join(" ≤ ")}`);
  }
});
