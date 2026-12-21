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
  assert.equal(canConfirmAdopt(null, empty).ok, false);
  assert.deepEqual(canConfirmAdopt({ status: "suspended" }, empty), { ok: false, blockedBySuspended: true, blockedByGuestPolicy: false });
  assert.deepEqual(canConfirmAdopt(active, null), { ok: false, blockedBySuspended: false, blockedByGuestPolicy: false });
  assert.deepEqual(canConfirmAdopt(active, guests), { ok: false, blockedBySuspended: false, blockedByGuestPolicy: true });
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
