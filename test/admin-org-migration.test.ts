import assert from "node:assert/strict";
import test from "node:test";
import { buildAdoptPayload, canConfirmAdopt, importableGuestEmails, parseEmails, pastedWorkspaceId, shortStationId, unclaimedStationsOf } from "../web/src/admin/org-migration.ts";

test("emails keep their first occurrence, with either set of punctuation and no empty guest addresses", () => {
  assert.deepEqual(parseEmails(" A@x.io;B@x.io, a@x.io\nc@x.io，d@x.io；E@x.io\tf@x.io "), ["a@x.io", "b@x.io", "c@x.io", "d@x.io", "e@x.io", "f@x.io"]);
  assert.deepEqual(parseEmails(" ,; "), []);
  assert.deepEqual(importableGuestEmails(["", " B@x.io ", " ", "a@x.io", "b@x.io"].map((email) => ({ email }))), ["b@x.io", "a@x.io"]);
});

test("a move requires a preview and an active organization that can accept any guests left", () => {
  const active = { status: "active" } as const;
  const guests = { guests: [{}] };
  const empty = { guests: [] };
  const clear = { blockedByByod: false, blockedBySharedStations: false };
  assert.equal(canConfirmAdopt(null, empty).ok, false);
  assert.deepEqual(canConfirmAdopt({ status: "suspended" }, empty), { ...clear, ok: false, blockedBySuspended: true, blockedByGuestPolicy: false });
  assert.deepEqual(canConfirmAdopt(active, null), { ...clear, ok: false, blockedBySuspended: false, blockedByGuestPolicy: false });
  assert.deepEqual(canConfirmAdopt(active, guests), { ...clear, ok: false, blockedBySuspended: false, blockedByGuestPolicy: true });
  for (const guests_policy of ["deny", "by_workspace", "allow"] as const) {
    assert.equal(canConfirmAdopt({ ...active, guests_policy }, empty).ok, true);
    assert.equal(canConfirmAdopt({ ...active, guests_policy }, guests).ok, guests_policy !== "deny");
  }
});

test("the move always sends the UI choice, and claims only available stations when requested", () => {
  for (const preserveUiConfig of [true, false]) for (const claimStations of [true, false]) for (const hasUnclaimedStations of [true, false]) {
    assert.deepEqual(buildAdoptPayload(" ws ", { preserveUiConfig, claimStations, hasUnclaimedStations }), {
      workspace: "ws", preserve_ui_config: preserveUiConfig, ...(claimStations && hasUnclaimedStations ? { claim_stations: true } : {}),
    });
  }
});

test("only unmanaged stations are offered, with a compact ID when unnamed", () => {
  const station = { id: "0123456789abcdef", name: "" };
  assert.equal(shortStationId(station.id), station.id);
  assert.equal(shortStationId(station.id + "g"), "01234567…defg");
  assert.deepEqual(unclaimedStationsOf([station, { id: "other", name: "Managed", managed: "org" as const }]), [station]);
});

test("pasted workspace IDs use the uppercase Crockford alphabet", () => {
  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  assert.equal(pastedWorkspaceId(" " + id.toLowerCase() + " "), id);
  assert.equal(pastedWorkspaceId(id), id);
  for (const suffix of ["", "I", "l", "o", "U", "00"]) assert.equal(pastedWorkspaceId(id.slice(0, -1) + suffix), null);
});

test("BYOD and shared stations independently block a move until the cloud clears both", () => {
  const counts = { provision_keys: 1, rigs: 0, unclaimable_stations: 0, managed_stations: 0 };
  const shared = [{ id: "node", name: "" }];
  for (const allow_byod_station of [false, true]) {
    const org = { status: "active" as const, allow_byod_station };
    for (const byod_required of [null, counts]) for (const shared_stations of [[], shared]) {
      const allowed = canConfirmAdopt(org, { guests: [], byod_required, shared_stations });
      assert.equal(allowed.blockedByByod, !!byod_required);
      assert.equal(allowed.blockedBySharedStations, shared_stations.length > 0);
      assert.equal(allowed.ok, !byod_required && !shared_stations.length);
    }
    assert.equal(canConfirmAdopt(org, { guests: [{}], byod_required: null, shared_stations: [] }).ok, false);
  }
});

test("the admin ships the BYOD refusal in each language within 390 KB on first load", async (t) => {
  const { build } = await import("vite");
  const { LANGS, catalog } = await import("../web/admin-build.ts");
  const key = "web-pages.admin.orgs.error.org_byod_required";
  const scripts = new Map<string, { code: string; imports: string[] }>();
  const entries: string[] = [];
  await build({
    configFile: new URL("../web/vite.config.ts", import.meta.url).pathname,
    mode: "cloud-admin", logLevel: "error", build: { write: false },
    plugins: [{
      name: "adoption-first-load",
      generateBundle(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type !== "chunk") continue;
          scripts.set(file.fileName, file);
          if (file.isEntry) entries.push(file.fileName);
        }
      },
    }],
  });
  assert.ok(entries.length);
  const seen = new Set<string>();
  function size(name: string): number {
    if (seen.has(name)) return 0;
    seen.add(name);
    const chunk = scripts.get(name)!;
    return Buffer.byteLength(chunk.code) + chunk.imports.reduce((n, path) => n + size(path), 0);
  }
  const first = entries.reduce((n, name) => n + size(name), 0);
  for (const lang of LANGS) {
    const message = catalog(lang)[key];
    assert.ok(typeof message === "string" && message.trim(), lang);
    const words = [...scripts.keys()].filter((name) => new RegExp(`^assets/${lang}-[\\w-]{8}\\.js$`).test(name));
    assert.equal(words.length, 1, lang);
    const code = scripts.get(words[0]!)!.code;
    assert.ok(code.includes(key) && code.includes(message), lang);
    const bytes = first + Buffer.byteLength(code);
    t.diagnostic(`${lang}: ${bytes} bytes, ${(bytes / 1024).toFixed(2)} KB`);
    assert.ok(bytes <= 390 * 1024, lang);
  }
});
