import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { usageRoutes } from "../src/api/routes/usage.ts";
import { json, Refused, type Request, type Answer } from "../src/api/request.ts";
import type { Tools } from "../src/api/admin.ts";
import { Store } from "../src/store/store.ts";
import { wall } from "../src/ops/fibers.ts";

function req(
  query: [string, string][],
  headers: Record<string, string> = {},
  viewerOverrides: Partial<Request["viewer"]> = {},
): Request {
  return {
    method: "GET",
    path: "/usage/recap",
    query,
    headers,
    body: Buffer.alloc(0),
    lang: "en",
    viewer: {
      sub: "u-lin",
      email: "lin@example.com",
      name: "Lin",
      role: "member",
      workspace: "ws1",
      device: "dev1",
      home: true,
      ...viewerOverrides,
    },
  };
}

test("GET /usage/recap validates year, clamps tz, isolates viewer ETags, and 304s with 0 reader calls", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-recap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ v: 1 }));
  const store = Store.open(path.join(dir, "station.db"));
  t.after(() => store.close());

  // Fix station wall clock so this test never crosses fileSig's 50ms mtime window (h: -> m:)
  // between the initial request and the immediate If-None-Match 304 revalidation.
  const now = wall.now();
  t.mock.method(wall, "now", () => now);

  let readCalls = 0;
  const seenArgs: Array<Record<string, unknown>> = [];
  const tools = {
    data: dir,
    store,
    names: new Map<string, string>(),
    read: async (_r: Request, op: string, args: Record<string, unknown>): Promise<Answer> => {
      assert.equal(op, "usageRecap");
      readCalls++;
      seenArgs.push(args);
      return json(200, JSON.stringify({ year: 2026, total: { cost: 12.5, calls: 10 }, days: [], models: [], chats: [] }));
    },
    host: { flushWorkload: async () => {} },
  } as unknown as Tools;

  const route = usageRoutes(tools, () => false).find((rt) => rt.pattern.test("/usage/recap"))!;
  assert.ok(route);

  // Invalid / missing year -> 400 Refused
  await assert.rejects(() => route.handle(req([]), []), (e: unknown) => e instanceof Refused && e.status === 400);
  await assert.rejects(() => route.handle(req([["year", "1999"]]), []), (e: unknown) => e instanceof Refused && e.status === 400);
  await assert.rejects(() => route.handle(req([["year", "2101"]]), []), (e: unknown) => e instanceof Refused && e.status === 400);

  // Valid request with out-of-range tz -> clamped to 1440
  const r1 = await route.handle(req([["year", "2026"], ["tz", "9999"]]), []);
  assert.equal(r1.status, 200);
  assert.equal(readCalls, 1);
  assert.equal(seenArgs.length, 1);
  assert.equal(seenArgs[0]?.tz, "1440");
  const etagLin = r1.headers?.etag;
  assert.ok(etagLin);

  // Same viewer + If-None-Match -> 304 with 0 reader calls
  const r2 = await route.handle(req([["year", "2026"], ["tz", "9999"]], { "if-none-match": etagLin }), []);
  assert.equal(r2.status, 304);
  assert.equal(readCalls, 1);

  // Different viewer with lin's ETag -> 200 (must not collide or 304)
  const r3 = await route.handle(
    req([["year", "2026"], ["tz", "9999"]], { "if-none-match": etagLin }, { sub: "u-pat", email: "pat@example.com" }),
    [],
  );
  assert.equal(r3.status, 200);
  assert.equal(readCalls, 2);
  assert.notEqual(r3.headers?.etag, etagLin);
});
