import test from "node:test";
import assert from "node:assert/strict";
import { bindingKey, undoRisk, invalidated, rights, route, shared, type Station } from "../web/src/org/model.ts";
const org = { id: "org_A", name: "Acme", status: "active", role: "admin" } as const;
test("routes use a readable organization, including on a direct visit", () => {
  const next = { ...org, id: "org_B" };
  assert.deepEqual(route("/org_B/stations", [org, next]), { org: next, section: "stations" });
  assert.equal(route("/", [{ ...org, role: "member" }]).org, undefined);
  assert.deepEqual(route("/other/unknown", [org]), { org, section: "overview" });
});
test("only active managers write, and only owners change policy", () => {
  assert.deepEqual(rights(org), { edit: true, owner: false });
  assert.equal(rights({ ...org, role: "owner" }).owner, true);
  assert.equal(rights({ ...org, role: "auditor" }).edit, false);
  assert.equal(rights({ ...org, status: "suspended" }).edit, false);
});
test("org pushes select just the visible lists", () => {
  const event = { type: "org", id: org.id, lists: ["stations", "members", "audit"] };
  assert.deepEqual(invalidated("overview", org.id, event), ["stations", "audit"]);
  assert.deepEqual(invalidated("stations", org.id, event), ["stations"]);
  assert.deepEqual(invalidated("members", "org_B", event), []);
});
test("shared machine confirmation counts external workspaces without exposing their names", () => {
  const s: Station = { org_capable: true, id: "s", name: "Machine", org_enrolled_at: null, org_enrolled_by: null, last_seen: null, version: null, isolated: false, bindings: [] };
  const a = { workspace: "a", workspace_name: "One", access: "full" } as const;
  const b = { ...a, workspace: "b" };
  assert.equal(undoRisk({ ...s, isolated: true, bindings: [a] }), false);
  assert.equal(undoRisk({ ...s, isolated: true, bindings: [a,b] }), true);
  assert.equal(shared(s, 1), false);
  assert.equal(shared(s, 2), true);
  assert.equal(shared({ ...s, isolated: true }, 2), false);
  assert.equal(shared({ ...s, multi_workspace_warning: { isolated: false, shared_count: 2, workspaces: [{ id: "a", name: "One", access: "full" }, { name: "", access: "full" }] } }, 1), true);
});

test("binding changes ignore workspace and capability order", () => {
  const a = { workspace: "a", workspace_name: "One", access: "oneway" } as const;
  const b = { ...a, workspace: "b", access: "full" } as const;
  const key = bindingKey([b, { ...a, caps: ["forward", "tasks"] }]);
  assert.equal(key, bindingKey([{ ...a, caps: ["tasks", "forward"] }, b]));
  assert.notEqual(key, bindingKey([{ ...a, caps: ["tasks"] }, b]));
});

test("the org build includes every console word and no core, app or operator pages", async (t) => {
  const { build } = await import("vite");
  const { mkdtempSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const out = mkdtempSync(join(tmpdir(), "cloud-org-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const modules = new Set<string>();
  await build({
    configFile: join(import.meta.dirname, "../web/vite.config.ts"), mode: "cloud-org", logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
    plugins: [{
      name: "org-inputs",
      generateBundle() {
        for (const id of this.getModuleIds()) modules.add(id.replaceAll("\\", "/"));
      },
    }],
  });
  assert.ok([...modules].some((id) => id.endsWith("/web/src/org/main.tsx")));
  assert.deepEqual([...modules].filter((id) => /\/(?:web\/src\/(?:core|mbui|admin\/(?:app|store)\.)|iroh-pkg|sqlite-wasm|@sqlite\.org)|\.wasm$/.test(id)), []);
  assert.ok(!readdirSync(out).includes("mbui"));
  const assets = readdirSync(join(out, "assets"));
  const keys = Object.keys(JSON.parse(readFileSync(join(import.meta.dirname, "../client/i18n/catalog/en/org.json"), "utf8"))).sort();
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    const file = assets.find((name) => new RegExp(`^${lang}-[\\w-]{8}\\.js$`).test(name));
    assert.ok(file);
    const words = readFileSync(join(out, "assets", file), "utf8");
    assert.deepEqual(words.match(/org\.ui\.[a-zA-Z_.]+/g)?.sort(), keys);
    assert.doesNotMatch(words, /web-pages\.admin\.|station\.refused\.|web-main\.chat\./);
    const catalog = JSON.parse(readFileSync(join(import.meta.dirname, "../client/i18n/catalog", lang, "org.json"), "utf8"));
    assert.ok(catalog["org.ui.hub_default"]);
    assert.deepEqual(Object.keys(catalog).sort(), keys);
  }
});
