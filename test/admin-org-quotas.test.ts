// The operator's organization dialog (web/src/admin/org-quotas.ts): a new one starts at the team size, the sizes are
// found again from the four numbers, − and + step by more the larger a quota is and stay within what the cloud takes,
// and a save sends all four for a new organization and only what changed for an edited one.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_GUARDRAILS, guardrailsOf, DEFAULT_PRESET, PRESETS, QUOTA_MAX, presetOf, openSupportSession, type PopupWindow, saveInput, stepAt, stepped, valid, written } from "../web/src/admin/org-quotas.ts";

test("a new organization starts at the team size, and each size is found from its four numbers", () => {
  assert.deepEqual(PRESETS[DEFAULT_PRESET], { seats: 50, workspaces: 20, stations: 20, rigs: 20 });
  assert.deepEqual(PRESETS.medium, { seats: 200, workspaces: 80, stations: 80, rigs: 50 });
  assert.deepEqual(PRESETS.large, { seats: 1000, workspaces: 300, stations: 300, rigs: 200 });
  for (const name of ["team", "medium", "large"] as const) assert.equal(presetOf(written(PRESETS[name])), name);
  assert.equal(presetOf({ ...written(PRESETS.team), seats: "60" }), "custom");
  assert.equal(presetOf({ ...written(PRESETS.team), seats: "" }), "custom");
});

test("a quota is a whole number from 1 to what the cloud takes", () => {
  assert.equal(valid("seats", "100000"), 100000);
  assert.equal(valid("seats", "100001"), null);
  assert.equal(valid("rigs", "10000"), 10000);
  assert.equal(valid("rigs", "10001"), null);
  for (const bad of ["", "0", "-3", "1.5", "07", "abc"]) assert.equal(valid("seats", bad), null, bad);
  assert.equal(valid("seats", " 12 "), 12);
});

test("− and + step by more the larger it is, onto the step's multiples, within 1 and the most", () => {
  assert.deepEqual([1, 19, 20, 199, 200, 999, 1000].map(stepAt), [5, 5, 10, 10, 50, 50, 100]);
  assert.equal(stepped("seats", "12", true), 15);
  assert.equal(stepped("seats", "15", true), 20);
  assert.equal(stepped("seats", "20", true), 30);
  assert.equal(stepped("seats", "20", false), 15);
  assert.equal(stepped("seats", "200", false), 190);
  assert.equal(stepped("seats", "200", true), 250);
  assert.equal(stepped("seats", "1000", false), 950);
  assert.equal(stepped("seats", "1000", true), 1100);
  assert.equal(stepped("seats", "3", false), 1);
  assert.equal(stepped("seats", "1", false), 1);
  assert.equal(stepped("seats", "99990", true), QUOTA_MAX.seats);
  assert.equal(stepped("rigs", "10000", true), QUOTA_MAX.rigs);
  // (a field not a number yet steps from where a new organization starts)
  assert.equal(stepped("seats", "", true), 60);
});

test("a save sends all four for a new organization, only what changed for an edited one, nothing while wrong", () => {
  const values = written(PRESETS.team);
  assert.equal(saveInput(null, { name: "Acme", owner: "", active: true, values }), null);
  assert.equal(saveInput(null, { name: " ", owner: "o@example.test", active: true, values }), null);
  // (an owner the cloud would refuse, and a quota typed as no whole number, are never sent)
  for (const owner of ["owner", "o@", "@example.test", "o p@example.test", "o@ex@ample.test"]) assert.equal(saveInput(null, { name: "Acme", owner, active: true, values }), null);
  assert.equal(saveInput(null, { name: "Acme", owner: "o@example.test", active: true, values: { ...values, seats: "1.5" } }), null);
  assert.equal(valid("seats", "1.5"), null);
  assert.deepEqual(saveInput(null, { name: " Acme ", owner: " o@example.test ", active: true, values }),
    { name: "Acme", owner_email: "o@example.test", max_seats: 50, max_workspaces: 20, max_stations: 20, max_rigs: 20 });
  assert.equal(saveInput(null, { name: "Acme", owner: "o@example.test", active: true, values: { ...values, rigs: "0" } }), null);
  const org = { name: "Acme", status: "active" as const, max: { seats: 80, workspaces: 20, stations: 20, rigs: 20 } };
  assert.equal(saveInput(org, { name: "Acme", owner: "", active: true, values: written(org.max) }), null);
  assert.deepEqual(saveInput(org, { name: "Acme", owner: "", active: true, values: written(PRESETS.medium) }),
    { max_seats: 200, max_workspaces: 80, max_stations: 80, max_rigs: 50 });
  assert.deepEqual(saveInput(org, { name: "Acme", owner: "", active: false, values: written(org.max) }), { status: "suspended" });
});

test("creation omits default guardrails, edits send only changes including false, and old forms preserve them", () => {
  const form = { name: "Studio", owner: "alice@example.test", active: true, values: written(PRESETS.team) };
  const original = saveInput(null, form);
  assert.deepEqual(guardrailsOf(), DEFAULT_GUARDRAILS);
  assert.deepEqual(saveInput(null, { ...form, guardrails: guardrailsOf(null) }), original);
  const guardrails = guardrailsOf({ allow_byod_station: true, guests_policy: "allow" });
  assert.deepEqual(saveInput(null, { ...form, guardrails }), { ...original, allow_byod_station: true, guests_policy: "allow" });
  const org = { ...guardrails, name: form.name, status: "active" as const, max: PRESETS.team };
  assert.equal(saveInput(org, form), null);
  assert.equal(saveInput(org, { ...form, guardrails }), null);
  assert.deepEqual(saveInput(org, { ...form, guardrails: { ...guardrails, allow_byod_station: false, xshare_policy: "by_workspace" } }),
    { allow_byod_station: false, xshare_policy: "by_workspace" });
});

test("only creation can grant platform access, and only for the selected duration", () => {
  const form = { name: "Acme Labs", owner: "lin@example.com", active: true, values: written(PRESETS.team) };
  const org = { name: "Acme", status: "active" as const, max: PRESETS.team, platform_access_until: 123 };
  for (const platformAccessDays of [0, 7, 30] as const) {
    const input = { ...form, platformAccessDays };
    const create = saveInput(null, input)!;
    assert.equal("platform_access_until" in create, false);
    assert.equal("platform_access_days" in create, platformAccessDays > 0);
    if (platformAccessDays) assert.equal(create.platform_access_days, platformAccessDays);
    assert.deepEqual(saveInput(org, input), { name: form.name });
    assert.equal(saveInput(org, { ...input, name: org.name }), null);
  }
});

const session = { url: "https://org.example.com/", code: "a+/=", org: "Acme & Labs" };
const blocked = () => new Error("popupBlocked");

function popup(events: string[]): PopupWindow & { closed: boolean } {
  return {
    closed: false,
    opener: {},
    location: { replace(url: string) { events.push(url); } },
    close() { events.push("close"); },
  };
}

test("a blocked tab never requests a support code", async () => {
  let starts = 0;
  const error = blocked();
  await assert.rejects(openSupportSession(() => null, async () => { starts++; return session; }, () => error),
    (e) => e === error);
  assert.equal(starts, 0);
});

test("the click opens a blank tab before requesting a code and detaches its opener before navigation", async () => {
  const events: string[] = [];
  const w = popup(events);
  w.location.replace = (url) => { assert.equal(w.opener, null); events.push(url); };
  const done = openSupportSession((...args) => {
    assert.deepEqual(args, ["about:blank", "_blank"]);
    events.push("open");
    return w;
  }, async () => { events.push("start"); return session; }, blocked);
  assert.deepEqual(events, ["open", "start"]);
  await done;
  assert.deepEqual(events, ["open", "start", "https://org.example.com/#support_code=a%2B%2F%3D&org=Acme%20%26%20Labs"]);
});

test("a failed support request closes the tab and preserves the original error", async () => {
  const events: string[] = [];
  const error = new Error("platform_access_disabled");
  await assert.rejects(openSupportSession(() => popup(events), async () => { throw error; }, blocked), (e) => e === error);
  assert.deepEqual(events, ["close"]);
});

test("closing the tab during the request cancels navigation", async () => {
  const events: string[] = [];
  const w = popup(events);
  let resolve!: (value: typeof session) => void;
  const pending = new Promise<typeof session>((done) => { resolve = done; });
  const done = openSupportSession(() => w, () => pending, blocked);
  w.closed = true;
  resolve(session);
  await done;
  assert.deepEqual(events, []);
});
