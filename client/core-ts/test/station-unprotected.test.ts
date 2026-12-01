// Unprotected stations in a safe-mode workspace: views surface `unprotected: true`, allow `protect: true` even when
// offline/blocked so owners on a signing device are never stranded without a Protect action, and map legacy
// `credential_refused` on unprotected offline stations to security-mode waiting state instead of generic offline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Choose } from "../src/choose.ts";
import { t } from "../src/i18n.ts";
import { safeModeBlockFor, type StationSafeGuard } from "../src/views/lock.ts";
import { borrowable, lends } from "../src/views/models.ts";
import { workspaceProfiles } from "../src/views/profiles.ts";
import type { ViewsEnv } from "../src/views/views.ts";
import { setup, ui } from "./views-rig.ts";

const WS = "ws";
const S_PROTECTED = "st1";
const S_UNPROTECTED = "st2";

type Diag = NonNullable<ReturnType<NonNullable<ViewsEnv["linkDiag"]>>>;

function makeRig(opts: { canProtect: boolean; diag?: Record<string, Diag> }) {
  const r = setup({
    all: true,
    env: () => ({
      guard: (scope) =>
        scope === WS
          ? {
              protects: (id) => id === S_PROTECTED,
              can: () => opts.canProtect,
            }
          : null,
      linkDiag: (station) => opts.diag?.[station] ?? null,
    }),
  });
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.11874" },
      { id: S_UNPROTECTED, name: "NewBox", online: false, last_seen: null, version: "0.1.11853" },
    ],
  });
  return r;
}

test("unprotected offline station with lock_station waiting exposes unprotected=true, protect=true for signing owner, and blocked problem", async () => {
  const r = makeRig({ canProtect: true });
  const addr = `${WS}/${S_UNPROTECTED}`;
  const waitingText = t("core-logic.mesh.lock_station.waiting");

  const list = ui();
  const page = ui();
  r.subscribe(1, { topic: "stations", scope: WS });
  r.subscribe(2, { topic: "station", scope: WS, station: addr });
  r.set({ topic: "link", station: addr }, { state: "offline", cause: "lock", message: waitingText });
  await r.readAll([[list, 1], [page, 2]]);

  const row = list.value.find((s: { id: string }) => s.id === S_UNPROTECTED);
  const protectedRow = list.value.find((s: { id: string }) => s.id === S_PROTECTED);
  assert.equal(protectedRow.unprotected, undefined);
  assert.equal(protectedRow.protect, undefined);

  assert.equal(row.unprotected, true);
  assert.equal(row.protect, true, "signing owner sees protect even when station is offline/blocked");
  assert.equal(row.summary, t("core-views.station.lock_short"));
  assert.equal(row.line, t("core-views.station.lock_short"));
  assert.equal(row.blocked, waitingText);
  assert.equal(row.problems[0]?.key, "blocked");

  assert.equal(page.value.unprotected, true);
  assert.equal(page.value.protect, true);
  assert.equal(page.value.blocked, waitingText);
  assert.equal(page.value.problems[0]?.key, "blocked");
});

test("unprotected offline station without signing capability sets unprotected=true and omits protect", async () => {
  const r = makeRig({ canProtect: false });
  const addr = `${WS}/${S_UNPROTECTED}`;

  const page = ui();
  r.subscribe(1, { topic: "station", scope: WS, station: addr });
  r.set({ topic: "link", station: addr }, { state: "offline", cause: "lock", message: t("core-logic.mesh.lock_station.waiting") });
  await r.read(page, 1);
  assert.equal(page.value.unprotected, true);
  assert.equal(page.value.protect, undefined);
});

test("legacy unprotected station failing with credential_refused + unknown credential key is classified as security-mode waiting instead of away", async () => {
  const addr = `${WS}/${S_UNPROTECTED}`;
  const r = makeRig({
    canProtect: true,
    diag: {
      [addr]: {
        lastErrorCode: "credential_refused",
        lastEnd: "unknown credential key",
      } as unknown as Diag,
    },
  });

  const list = ui();
  const page = ui();
  r.subscribe(1, { topic: "stations", scope: WS });
  r.subscribe(2, { topic: "station", scope: WS, station: addr });
  r.set({ topic: "link", station: addr }, { state: "offline", cause: "unreached", message: "unknown credential key" });
  await r.readAll([[list, 1], [page, 2]]);
  const row = list.value.find((s: { id: string }) => s.id === S_UNPROTECTED);
  assert.equal(row.line, t("core-views.station.lock_short"));
  assert.equal(page.value.unprotected, true);
  assert.equal(page.value.protect, true);
  assert.equal(page.value.summary, t("core-views.station.lock_short"));
  assert.equal(page.value.blocked, t("core-logic.mesh.lock_station.waiting"));
  assert.deepEqual(page.value.problems.map((p: { key: string }) => p.key), ["blocked"]);
});

test("ordinary credential_refused (expired/revoked) does not trigger legacyLockWait", async () => {
  const addr = `${WS}/${S_UNPROTECTED}`;
  for (const reason of ["credential expired", "credential revoked"]) {
    const r = makeRig({
      canProtect: true,
      diag: {
        [addr]: {
          lastErrorCode: "credential_refused",
          lastEnd: reason,
        } as unknown as Diag,
      },
    });
    const page = ui();
    r.subscribe(1, { topic: "station", scope: WS, station: addr });
    r.set({ topic: "link", station: addr }, { state: "offline", cause: "unreached", message: reason });
    await r.read(page, 1);
    assert.equal(page.value.unprotected, true);
    assert.equal(page.value.protect, true);
    assert.equal(page.value.blocked, undefined, `ordinary credential_refused (${reason}) must not be treated as lock waiting`);
  }
});

test("unprotected station that is simply offline/unreached keeps unprotected=true, protect=true, and blocked=undefined", async () => {
  const addr = `${WS}/${S_UNPROTECTED}`;
  const r = makeRig({ canProtect: true });
  const page = ui();
  r.subscribe(1, { topic: "station", scope: WS, station: addr });
  r.set({ topic: "link", station: addr }, { state: "offline", cause: "unreached", message: "timed out" });
  await r.read(page, 1);
  assert.equal(page.value.unprotected, true);
  assert.equal(page.value.protect, true);
  assert.equal(page.value.blocked, undefined);
  assert.equal(page.value.problems[0]?.key, "away");
});

test("explicit network/updating causes and stale diag never trigger legacyLockWait", async () => {
  const addr = `${WS}/${S_UNPROTECTED}`;
  for (const [cause, message] of [
    ["network", "unknown credential key"],
    ["updating", "unknown credential key"],
    ["unreached", "timed out"],
  ] as const) {
    const r = makeRig({
      canProtect: true,
      diag: {
        [addr]: {
          lastErrorCode: "credential_refused",
          lastEnd: "unknown credential key",
        } as unknown as Diag,
      },
    });
    const page = ui();
    r.subscribe(1, { topic: "station", scope: WS, station: addr });
    r.set({ topic: "link", station: addr }, { state: "offline", cause, message });
    await r.read(page, 1);
    assert.equal(page.value.unprotected, true);
    assert.equal(page.value.protect, true);
    assert.equal(page.value.blocked, undefined, `cause=${cause} message=${message} must not set blocked`);
  }
});

test("safeModeBlockFor converges unprotected, tooOld, canManage, and canProtect across roles and clears once protected", () => {
  assert.equal(safeModeBlockFor(null, S_UNPROTECTED), null);
  const guard = (opts: { protected?: boolean; can?: boolean; manages?: boolean; tooOld?: boolean }): StationSafeGuard => ({
    protects: (id) => opts.protected === true && id === S_UNPROTECTED,
    can: () => opts.can === true,
    manages: () => opts.manages === true,
    tooOld: () => opts.tooOld === true,
  });

  // Protected station -> null
  assert.equal(safeModeBlockFor(guard({ protected: true, can: true, manages: true }), S_UNPROTECTED), null);
  // Signing owner on up-to-date unprotected station
  assert.deepEqual(
    safeModeBlockFor(guard({ can: true, manages: true, tooOld: false }), S_UNPROTECTED),
    { reason: "unprotected", canManage: true, canProtect: true },
  );
  // Admin / non-signing owner on unprotected station
  assert.deepEqual(
    safeModeBlockFor(guard({ can: false, manages: true, tooOld: false }), S_UNPROTECTED),
    { reason: "unprotected", canManage: true },
  );
  // Plain member on unprotected station
  assert.deepEqual(
    safeModeBlockFor(guard({ can: false, manages: false, tooOld: false }), S_UNPROTECTED),
    { reason: "unprotected", canManage: false },
  );
  // Outdated unprotected station suppresses direct canProtect even for signing owner
  assert.deepEqual(
    safeModeBlockFor(guard({ can: true, manages: true, tooOld: true }), S_UNPROTECTED),
    { reason: "tooOld", canManage: true },
  );
  // Outdated unprotected station with remote update capability for manager vs member
  assert.deepEqual(
    safeModeBlockFor(guard({ can: true, manages: true, tooOld: true }), S_UNPROTECTED, null, null, true),
    { reason: "tooOld", canManage: true, canUpdate: true },
  );
  // Outdated unprotected station for member (never exposes canUpdate)
  assert.deepEqual(
    safeModeBlockFor(guard({ can: false, manages: false, tooOld: true }), S_UNPROTECTED, null, null, true),
    { reason: "tooOld", canManage: false },
  );
});

test("stations and station views expose unified safeModeBlock with tooOld detection and clear it once protected", async () => {
  let isProtected = false;
  let isTooOld = true;
  let canManage = true;
  let canProtect = true;
  const r = setup({
    all: true,
    env: () => ({
      guard: (scope) =>
        scope === WS
          ? {
              protects: (id) => id === S_PROTECTED || (isProtected && id === S_UNPROTECTED),
              can: () => canProtect,
              manages: () => canManage,
              tooOld: (id, _v, linkOld) => id === S_UNPROTECTED && (isTooOld || linkOld === "station"),
            }
          : null,
    }),
  });
  const addr = `${WS}/${S_UNPROTECTED}`;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1000, version: "0.1.8900" },
    ],
  });
  r.set({ topic: "link", station: addr }, { state: "online" });

  const list = ui();
  const page = ui();
  r.subscribe(1, { topic: "stations", scope: WS });
  r.subscribe(2, { topic: "station", scope: WS, station: addr });
  await r.readAll([[list, 1], [page, 2]]);

  // Too old unprotected station
  const oldRow = list.value.find((s: { id: string }) => s.id === S_UNPROTECTED);
  const protectedRow = list.value.find((s: { id: string }) => s.id === S_PROTECTED);
  assert.equal(protectedRow.safeModeBlock, undefined);
  assert.deepEqual(oldRow.safeModeBlock, { reason: "tooOld", canManage: true });
  assert.deepEqual(page.value.safeModeBlock, { reason: "tooOld", canManage: true });

  // After station updates (still unprotected) -> reason flips to "unprotected" and canProtect appears
  isTooOld = false;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1001, version: "0.1.12353" },
    ],
  });
  await r.readAll([[list, 1], [page, 2]]);
  assert.deepEqual(page.value.safeModeBlock, { reason: "unprotected", canManage: true, canProtect: true });

  // Member role -> canManage=false
  canManage = false;
  canProtect = false;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "member",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1002, version: "0.1.12353" },
    ],
  });
  await r.read(page, 2);
  assert.deepEqual(page.value.safeModeBlock, { reason: "unprotected", canManage: false });

  // Once protected -> safeModeBlock disappears completely
  isProtected = true;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1003, version: "0.1.12353" },
    ],
  });
  await r.readAll([[list, 1], [page, 2]]);
  const nowRow = list.value.find((s: { id: string }) => s.id === S_UNPROTECTED);
  assert.equal(nowRow.unprotected, undefined);
  assert.equal(nowRow.safeModeBlock, undefined);
  assert.equal(page.value.safeModeBlock, undefined);
});

test("newChat and pick views expose safeModeBlock for unprotected station, stop cross-boundary borrowing, and clear once protected", async () => {
  let isProtected = false;
  let isTooOld = true;
  let canManage = true;
  const guardFn = (scope: string): StationSafeGuard | null =>
    scope === WS
      ? {
          protects: (id) => id === S_PROTECTED || (isProtected && id === S_UNPROTECTED),
          can: () => canManage && !isTooOld,
          manages: () => canManage,
          tooOld: (id) => id === S_UNPROTECTED && isTooOld,
        }
      : null;
  const r = setup({
    all: true,
    env: () => ({ guard: guardFn }),
  });
  const choose = new Choose({
    store: r.store,
    data: r.data,
    now: () => 10_000,
    agent: () => null,
    guard: guardFn,
  });
  r.router.owners.push(choose);

  const addrProt = `${WS}/${S_PROTECTED}`;
  const addrUnprot = `${WS}/${S_UNPROTECTED}`;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1000, version: "0.1.8900" },
    ],
  });
  r.set({ topic: "link", station: addrProt }, { state: "online" });
  r.set({ topic: "link", station: addrUnprot }, { state: "online" });
  const makeOverview = (profiles: unknown[]) => ({
    viewer: { via: "local" },
    connects: [],
    profiles,
    processes: [],
    counts: { sessions: 0, running: 0, warm: 0 },
    mesh: null,
    slackUsers: [],
    slackTeams: [],
    slackApps: [],
    disk: null,
    logins: [],
    sharing: true,
  });
  r.set({ topic: "overview", station: addrProt }, makeOverview([{
    id: "agy-host",
    name: "Gemini Host",
    enabled: true,
    runtime: "agy",
    runtimes: ["agy"],
    models: ["gemini-4-neon"],
    access: { kind: "subscription", key: "" },
    home: "/tmp/agy-host",
    homeExists: true,
    env: [],
    usedBy: [],
    loginCommand: "",
    share: { id: "sh-agy", role: "host", host: S_PROTECTED },
  }]));
  r.set({ topic: "overview", station: addrUnprot }, makeOverview([{
    id: "codex-local",
    name: "Local Codex",
    enabled: true,
    runtime: "codex",
    runtimes: ["codex"],
    models: ["gpt-6-astra"],
    access: { kind: "subscription", key: "" },
    home: "/tmp/codex-local",
    homeExists: true,
    env: [],
    usedBy: [],
    loginCommand: "",
  }]));

  // Pick the unprotected station on newChat
  choose.pickNew(WS, { station: S_UNPROTECTED });

  const nc = ui();
  const pk = ui();
  const pkProt = ui();
  r.subscribe(1, { topic: "newChat", scope: WS });
  r.subscribe(2, { topic: "pick", station: addrUnprot, of: "new" });
  r.subscribe(3, { topic: "pick", station: addrProt, of: "new" });
  await r.readAll([[nc, 1], [pk, 2], [pkProt, 3]]);

  // Unprotected outdated station exposes safeModeBlock with reason="tooOld" and does NOT offer protected host's Gemini as borrowable
  assert.deepEqual(nc.value.safeModeBlock, { reason: "tooOld", canManage: true });
  assert.deepEqual(pk.value.safeModeBlock, { reason: "tooOld", canManage: true });
  assert.equal(pk.value.otherStations, undefined, "protected host's Gemini must not be offered as borrowable on unprotected station");
  assert.equal(pkProt.value.safeModeBlock, undefined, "protected station has no safeModeBlock");
  assert.equal(pkProt.value.otherStations, undefined, "unprotected station's Codex must not be offered as borrowable on protected station");

  // Station updates (still unprotected) -> reason becomes "unprotected"
  isTooOld = false;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1001, version: "0.1.12353" },
    ],
  });
  await r.readAll([[nc, 1], [pk, 2]]);
  assert.deepEqual(nc.value.safeModeBlock, { reason: "unprotected", canManage: true, canProtect: true });
  assert.deepEqual(pk.value.safeModeBlock, { reason: "unprotected", canManage: true, canProtect: true });

  // Station becomes protected -> safeModeBlock clears and cross-station borrowing resumes
  isProtected = true;
  r.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Team",
    role: "owner",
    stations: [
      { id: S_PROTECTED, name: "Willow", online: true, last_seen: 1000, version: "0.1.12353" },
      { id: S_UNPROTECTED, name: "OldBox", online: true, last_seen: 1002, version: "0.1.12353" },
    ],
  });
  await r.readAll([[nc, 1], [pk, 2], [pkProt, 3]]);
  assert.equal(nc.value.safeModeBlock, undefined);
  assert.equal(pk.value.safeModeBlock, undefined);
  assert.equal(pk.value.otherStations, false, "once protected, other protected station's models become borrowable again");
});

test("borrowable and lends respect safe-mode protection boundary", () => {
  const protOv = {
    sharing: true,
    profiles: [{ id: "p1", name: "Gemini", enabled: true, runtime: "agy", runtimes: ["agy"], models: ["gemini-4-neon"], access: { kind: "subscription" } }],
  };
  const unprotOv = { sharing: true, profiles: [] };
  const stations = [
    { station: `${WS}/${S_PROTECTED}`, id: S_PROTECTED, name: "Willow", online: true, joined: false, unprotected: false, overview: protOv },
    { station: `${WS}/${S_UNPROTECTED}`, id: S_UNPROTECTED, name: "OldBox", online: true, joined: false, unprotected: true, overview: unprotOv },
  ];
  assert.deepEqual(borrowable(stations, `${WS}/${S_UNPROTECTED}`, [], null, 10_000), []);
  assert.equal(lends(stations, `${WS}/${S_UNPROTECTED}`, (s) => (s.endsWith(S_PROTECTED) ? protOv : unprotOv)), false);
  // Once protected, borrowing and lending work
  stations[1]!.unprotected = false;
  assert.equal(borrowable(stations, `${WS}/${S_UNPROTECTED}`, [], null, 10_000).length, 1);
  assert.equal(lends(stations, `${WS}/${S_UNPROTECTED}`, (s) => (s.endsWith(S_PROTECTED) ? protOv : unprotOv)), true);
});

test("workspaceProfiles marks unprotected target stations in ShareStation and ProfilePlace instead of waiting to sync", () => {
  const hostProfile = {
    id: "agy-1",
    name: "Gemini",
    email: "dev@example.com",
    runtime: "agy",
    runtimes: ["agy"],
    enabled: true,
    access: { kind: "subscription" },
    checkTone: "green",
    checkText: "可用",
    share: { id: "sh-1", role: "host", host: S_PROTECTED, allow: null },
  };
  const listed = workspaceProfiles([
    {
      station: `${WS}/${S_PROTECTED}`,
      id: S_PROTECTED,
      name: "Willow",
      online: true,
      overview: { sharing: true, profiles: [hostProfile] },
    },
    {
      station: `${WS}/${S_UNPROTECTED}`,
      id: S_UNPROTECTED,
      name: "OldBox",
      online: true,
      unprotected: true,
      tooOld: true,
      overview: { sharing: true, profiles: [] },
    },
    {
      station: `${WS}/st3`,
      id: "st3",
      name: "NewBox",
      online: true,
      unprotected: true,
      overview: { sharing: true, profiles: [] },
    },
  ]);

  assert.equal(listed.items.length, 1);
  const item = listed.items[0];

  const oldShare = item.stations.find((s: { id: string }) => s.id === S_UNPROTECTED);
  const newShare = item.stations.find((s: { id: string }) => s.id === "st3");
  const protShare = item.stations.find((s: { id: string }) => s.id === S_PROTECTED);
  assert.equal(protShare.unprotected, undefined);
  assert.equal(oldShare.unprotected, true);
  assert.equal(oldShare.tooOld, true);
  assert.equal(newShare.unprotected, true);
  assert.equal(newShare.tooOld, undefined);

  const oldPlace = item.places.find((p: { stationId: string }) => p.stationId === S_UNPROTECTED);
  const newPlace = item.places.find((p: { stationId: string }) => p.stationId === "st3");
  assert.deepEqual(oldPlace.state, { text: t("core-views.profiles.unprotectedTooOld"), tone: "amber" });
  assert.deepEqual(newPlace.state, { text: t("core-views.profiles.unprotected"), tone: "amber" });

  // When host is unprotected and target is protected, place explains host is unprotected
  const hostUnprotListed = workspaceProfiles([
    {
      station: `${WS}/${S_UNPROTECTED}`,
      id: S_UNPROTECTED,
      name: "OldBox",
      online: true,
      unprotected: true,
      overview: {
        sharing: true,
        profiles: [{ ...hostProfile, share: { id: "sh-2", role: "host", host: S_UNPROTECTED, allow: null } }],
      },
    },
    {
      station: `${WS}/${S_PROTECTED}`,
      id: S_PROTECTED,
      name: "Willow",
      online: true,
      overview: { sharing: true, profiles: [] },
    },
  ]);
  const protPlace = hostUnprotListed.items[0].places.find((p: { stationId: string }) => p.stationId === S_PROTECTED);
  assert.deepEqual(protPlace.state, { text: t("core-views.profiles.hostUnprotected", { station: "OldBox" }), tone: "amber" });
});
