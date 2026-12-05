import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contextView, routes } from "../src/api/routes/context.ts";
import type { Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { contextDefaultOf, contextOfRun } from "../src/sessions/context-cap.ts";

test("the cold-cache threshold is editable by managers, validated, and saved independently of the switch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "context-settings-"));
  const oldConfig = process.env.STILLFAIL_CONFIG;
  process.env.STILLFAIL_CONFIG = join(dir, "config.json");
  try {
    const config = new ConfigFile(dir);
    const route = routes({ config })[0]!;
    const request = (role: string, body: unknown): Request => ({
      method: "PUT", path: "/context/settings", query: [], headers: {}, lang: "zh",
      body: Buffer.from(JSON.stringify(body)),
      viewer: { sub: "a", email: "a@x", name: "A", role, workspace: "w", device: "d" },
    });
    assert.deepEqual(contextView(config.raw()), { afreshWhenCold: false, afreshAbove: 1, contextDefault: 0 });
    assert.equal((await route.handle(request("member", { afreshAbove: 2 }), [])).status, 403);
    for (const bad of [-1, "2", null]) assert.equal((await route.handle(request("admin", { afreshAbove: bad }), [])).status, 400);
    assert.equal((await route.handle(request("admin", {}), [])).status, 400);
    assert.equal((await route.handle(request("admin", { afreshWhenCold: true }), [])).status, 200);
    assert.equal((await route.handle(request("admin", { afreshAbove: 2.5 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: true, afreshAbove: 2.5, contextDefault: 0 });
    assert.equal((await route.handle(request("admin", { afreshWhenCold: false }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 2.5, contextDefault: 0 });
    assert.equal((await route.handle(request("admin", { afreshAbove: 0 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 0, contextDefault: 0 });
    assert.equal((await route.handle(request("admin", { afreshAbove: 1 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 1, contextDefault: 0 });
  } finally {
    if (oldConfig === undefined) delete process.env.STILLFAIL_CONFIG;
    else process.env.STILLFAIL_CONFIG = oldConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the station's default most context is set by managers, kept apart from the cold-cache settings, and cleared by null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "context-default-"));
  const oldConfig = process.env.STILLFAIL_CONFIG;
  process.env.STILLFAIL_CONFIG = join(dir, "config.json");
  try {
    const config = new ConfigFile(dir);
    const route = routes({ config })[0]!;
    const request = (role: string, body: unknown): Request => ({
      method: "PUT", path: "/context/settings", query: [], headers: {}, lang: "en",
      body: Buffer.from(JSON.stringify(body)),
      viewer: { sub: "a", email: "a@x", name: "A", role, workspace: "w", device: "d" },
    });
    assert.equal((await route.handle(request("member", { contextDefault: 400_000 }), [])).status, 403);
    for (const bad of [99_999, 400_000.5, "400000", -1, 20_000_000]) assert.equal((await route.handle(request("owner", { contextDefault: bad }), [])).status, 400);
    assert.equal(contextDefaultOf(new ConfigFile(dir).raw()), null);
    assert.equal((await route.handle(request("owner", { afreshWhenCold: true }), [])).status, 200);
    const set = await route.handle(request("owner", { contextDefault: 400_000 }), []);
    assert.equal(set.status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: true, afreshAbove: 1, contextDefault: 400_000 });
    assert.equal(new ConfigFile(dir).raw().contextDefault, 400_000);
    assert.equal((await route.handle(request("admin", { contextDefault: null }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: true, afreshAbove: 1, contextDefault: 0 });
    assert.equal("contextDefault" in new ConfigFile(dir).raw(), false);
  } finally {
    if (oldConfig === undefined) delete process.env.STILLFAIL_CONFIG;
    else process.env.STILLFAIL_CONFIG = oldConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a chat's own most context goes before its station's default, on the runtimes that take one alone", () => {
  assert.equal(contextOfRun("agy", null, 400_000), 400_000);
  assert.equal(contextOfRun("claude", undefined, 300_000), 300_000);
  assert.equal(contextOfRun("codex", 1_000_000, 300_000), 1_000_000);
  assert.equal(contextOfRun("agy", 200_000, null), 200_000);
  assert.equal(contextOfRun("claude", null, null), undefined);
  assert.equal(contextOfRun("cursor", 200_000, 400_000), undefined);
  assert.equal(contextDefaultOf({ contextDefault: 50_000 }), null);
  assert.equal(contextDefaultOf({ contextDefault: 400_000 }), 400_000);
  assert.equal(contextDefaultOf(null), null);
});
