// station_task's drivemount (src/logins/colab-drive.ts) run through the station's real logins: the mount's command
// (colab-sandbox.mjs `drivemount-file`) is stood in by a Node script in a pseudo-terminal, as Logins runs it. A mount
// that finishes at once answers `mounted`; one that prints Google's consent page answers `auth_required` with its
// login (and its station, asked from another one), and its end is told to the agent that asked. The spec the command
// reads is a 0600 file named by what it asks, carrying the accounts' names and emails, never in the command line.
// Time is a TestClock.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { COLAB, colabPool } from "../src/agents/sandbox.ts";
import { DRIVE_SETTLE_MS, type DriveMountDeps, driveConsentTold, driveMount, driveMountAsked, driveMountThere, driveSpecName, drivePathOf } from "../src/logins/colab-drive.ts";
import { Logins, type Login } from "../src/logins/index.ts";
import { QUIET_MS } from "../src/logins/run.ts";
import { WINDOWS } from "../src/platform/index.ts";
import type { Json } from "../src/store/store.ts";
import { script, temp, upon } from "./accounts-fakes.ts";
import { settle, testClock } from "./hub-fakes.ts";

/// The mount's command stood in: `node` (here a script of its own) given colab-sandbox.mjs, `drivemount-file` and the
/// spec, as the station gives them. `consent`: it prints Google's page and waits for `go` beside the spec.
function standIn(dir: string, consent: boolean): string {
  const file = join(dir, consent ? "node-consent" : "node-mounted");
  const body = [
    `#!${process.execPath}`,
    `const { existsSync, readFileSync, writeFileSync } = require("node:fs");`,
    `const [colab, what, spec] = process.argv.slice(2);`,
    `writeFileSync(spec + ".argv", JSON.stringify([colab, what, spec]));`,
    `const o = JSON.parse(readFileSync(spec, "utf8"));`,
    consent
      ? `process.stdout.write("[colab] Google Drive authorization required for account lin@example.com (VM g4-1). Select lin@example.com in Google's account chooser.\\r\\nPlease visit:\\r\\n\\r\\nhttps://accounts.google.com/o/oauth2/consent?client=colab&x=1\\r\\n\\r\\n");
         const wait = setInterval(() => { if (existsSync(spec + ".go")) { clearInterval(wait); process.stdout.write("[colab] Mounted Google Drive at " + o.path + "\\r\\n"); process.exit(0); } }, 20);`
      : `process.stdout.write("[colab] Mounted Google Drive at " + o.path + " (vm=g4-1, account=" + (o.account ?? "?") + ")\\r\\n"); process.exit(0);`,
  ].join("\n");
  script(file, body);
  return file;
}

/// A stand-in that starts a VM first (says so, notes the VM in the pool's state as acquire does, then goes quiet),
/// prints Google's page only once `<spec>.url` is there, and ends once `<spec>.go` is.
function stagedStandIn(dir: string): string {
  const file = join(dir, "node-staged");
  script(file, [
    `#!${process.execPath}`,
    `const { existsSync, readFileSync, writeFileSync } = require("node:fs");`,
    `const { join } = require("node:path");`,
    `const spec = process.argv[4];`,
    `const o = JSON.parse(readFileSync(spec, "utf8"));`,
    `process.stdout.write("[colab] starting a G4 VM on account lin\\r\\n");`,
    `writeFileSync(join(o.pool, "state.json"), JSON.stringify({ vms: { "g4-1": { chat: o.chat, gpu: o.gpu, account: "lin", state: "ready" } }, chatAccounts: { [o.chat]: "lin" } }));`,
    `let asked = false;`,
    `const wait = setInterval(() => {`,
    `  if (!asked && existsSync(spec + ".url")) { asked = true; process.stdout.write("Please visit:\\r\\n\\r\\nhttps://accounts.google.com/o/oauth2/consent?client=colab&x=2\\r\\n\\r\\n"); }`,
    `  if (existsSync(spec + ".go")) { clearInterval(wait); process.exit(0); }`,
    `}, 20);`,
  ].join("\n"));
  return file;
}

function machine() {
  const home = temp("colab-drive");
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const env = { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "en_US.UTF-8" };
  const time = testClock();
  const data = join(home, "data");
  const logins = new Logins({ data, env: () => env, clock: time.clock, lang: () => "en" });
  const auth = (id: string) => {
    const f = join(home, "homes", id, "colab-auth.json");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ token: "secret-token", email: `${id}@example.com` }));
    return f;
  };
  const accounts = [
    { id: "lin", authFile: auth("lin"), name: "Lin", email: "lin@example.com" },
    { id: "ann", authFile: auth("ann"), name: "Render", email: "ann@example.com" },
  ];
  const deps = (node: string): DriveMountDeps => ({
    data,
    logins,
    node,
    colabSandbox: (ws, name) => (ws === "w1" && name.toLowerCase() === "colab-g4" ? { sandbox: { name: "colab-g4", gpu: "G4" }, accounts } : null),
    link: (id) => `https://app.example/w/w1/s/st/login/${id}`,
  });
  const by = { by: { email: "zz@example.com", name: "Z" }, workspace: "w1" };
  const ended = (id: string) => upon((wake) => logins.changes(wake), () => { const l = logins.get(id); return l && l.endedAt !== undefined ? l : undefined; }, `${id} ended`);
  return { home, bin, data, time, logins, deps, by, ended, accounts };
}

test("a mount that finishes at once answers mounted, its spec a 0600 file named by what it asks, its command naming only that file", { skip: WINDOWS ? "a POSIX stand-in" : false }, async () => {
  const m = machine();
  try {
    const node = standIn(m.bin, false);
    const answer = await driveMount(m.deps(node), { workspace: "w1", chat: "s1", sandbox: "COLAB-G4", account: "ANN@example.com", path: null, starter: { ...m.by, chat: "s1" } });
    assert.deepEqual(answer, { status: "mounted", account: "ann", email: "ann@example.com", name: "Render", path: "/content/drive", message: "Google Drive is mounted at /content/drive on this chat's colab-g4 VM: tasks there see it (STILLFAIL_COLAB_DRIVE_MOUNT)." });
    const spec = join(colabPool(m.data), "mount-specs", driveSpecName("s1", "colab-g4", "/content/drive", "ann"));
    assert.equal(statSync(spec).mode & 0o777, 0o600);
    const o = JSON.parse(readFileSync(spec, "utf8"));
    assert.deepEqual(o, { pool: colabPool(m.data), gpu: "G4", chat: "s1", accounts: m.accounts, account: "ann", path: "/content/drive" });
    // The command the login ran: Node, the worker, the spec's file; nothing else of the mount, no credential.
    assert.deepEqual(JSON.parse(readFileSync(`${spec}.argv`, "utf8")), [COLAB, "drivemount-file", spec]);
    const login = m.logins.history().find((l) => l.command.includes(spec))!;
    assert.equal(login.command.join(" ").includes("secret-token"), false);
    assert.equal(login.state, "done");
  } finally {
    await m.logins.close();
  }
});

test("a mount that needs consent answers its login and the account to consent as; asked again meanwhile it is the same login; its end is told to its agent", { skip: WINDOWS ? "a POSIX stand-in" : false }, async () => {
  const m = machine();
  const endedFor: [string, Login][] = [];
  m.logins.onEnded((login, starter) => void endedFor.push([starter.chat ?? "", login]));
  try {
    const node = standIn(m.bin, true);
    const asking = driveMount(m.deps(node), { workspace: "w1", chat: "s1", sandbox: "colab-g4", account: "lin", path: "/content/drive/", starter: { ...m.by, chat: "s1" } });
    const shown = await upon((wake) => m.logins.changes(wake), () => m.logins.logins().find((l) => l.step === "open"), "its page");
    assert.equal(shown.url, "https://accounts.google.com/o/oauth2/consent?client=colab&x=1");
    await settle(5);
    await m.time.adjust(QUIET_MS);
    const answer = await asking;
    assert.deepEqual(answer, {
      status: "auth_required",
      login: shown.id,
      link: `https://app.example/w/w1/s/st/login/${shown.id}`,
      account: "lin",
      email: "lin@example.com",
      name: "Lin",
      path: "/content/drive",
      next: `Post a chat_post card {type: "login", login: "${shown.id}", assignee}, tell the person to consent as lin@example.com (pick that account in Google's chooser), and end need_human. You are told when the mount ends.`,
    });
    // Asked again while it waits: the same login, not a second mount.
    const again = driveMount(m.deps(node), { workspace: "w1", chat: "s1", sandbox: "colab-g4", account: "lin", path: "/content/drive", starter: { ...m.by, chat: "s1" } });
    await settle(5);
    await m.time.adjust(DRIVE_SETTLE_MS);
    assert.equal((await again).login, shown.id);
    assert.equal(m.logins.logins().filter((l) => l.endedAt === undefined).length, 1);
    // The person consented: the mount ends, its agent told.
    writeFileSync(`${join(colabPool(m.data), "mount-specs", driveSpecName("s1", "colab-g4", "/content/drive", "lin"))}.go`, "");
    const done = await m.ended(shown.id);
    assert.equal(done.state, "done");
    assert.deepEqual(endedFor.map(([chat, l]) => [chat, l.id, l.state]), [["s1", shown.id, "done"]]);
  } finally {
    await m.logins.close();
  }
});

test("a mount asked from another station runs here for that station's chat (its tasks' VM), answered with this station named on its card, its end told there", { skip: WINDOWS ? "a POSIX stand-in" : false }, async () => {
  const m = machine();
  const toldThere: { station: string; session: string }[] = [];
  m.logins.onEnded((_login, starter) => void (starter.peer && toldThere.push(starter.peer)));
  try {
    const node = standIn(m.bin, true);
    const peerA = "a".repeat(64);
    // What station A sends (driveMountThere), answered here (driveMountAsked) as the mesh carries it.
    const asking = driveMountThere(
      (hostId, request) => {
        assert.equal(hostId, "b".repeat(64));
        assert.equal(request.method, "colab.drivemount");
        return driveMountAsked(m.deps(node), peerA, JSON.parse(JSON.stringify(request)), "w1");
      },
      "b".repeat(64),
      "station-b",
      { workspace: "w1", session: "s9", sandbox: "colab-g4", account: null, path: null, starter: { by: { email: "zz@example.com", name: "Z" }, workspace: "w1", chat: "s9", chatTitle: "GPU" } },
    );
    const shown = await upon((wake) => m.logins.changes(wake), () => m.logins.logins().find((l) => l.step === "open"), "its page");
    await settle(5);
    await m.time.adjust(QUIET_MS);
    const answer: Json = await asking;
    assert.equal(answer.status, "auth_required");
    assert.equal(answer.login, shown.id);
    assert.equal(answer.station, "b".repeat(64));
    assert.equal(answer.stationName, "station-b");
    assert.match(answer.next, new RegExp(`\\{type: "login", login: "${shown.id}", station: "${"b".repeat(64)}", assignee\\}`));
    // The VM is that station's chat's, as its tasks here name it.
    const spec = join(colabPool(m.data), "mount-specs", driveSpecName(`${peerA}:s9`, "colab-g4", "/content/drive", ""));
    assert.equal(JSON.parse(readFileSync(spec, "utf8")).chat, `${peerA}:s9`);
    assert.deepEqual(m.logins.starterOf(shown.id)?.peer, { station: peerA, session: "s9" });
    writeFileSync(`${spec}.go`, "");
    await m.ended(shown.id);
    assert.deepEqual(toldThere, [{ station: peerA, session: "s9" }]);
  } finally {
    await m.logins.close();
  }
});

test("a mount is refused before any login for an unknown sandbox, an account no profile is, or a path Drive cannot take", async () => {
  const m = machine();
  try {
    const d = m.deps("/nonexistent/node");
    const o = { workspace: "w1", chat: "s1", sandbox: "colab-g4", account: null, path: null, starter: { ...m.by, chat: "s1" } };
    await assert.rejects(() => driveMount(d, { ...o, sandbox: "colab-l4" }), /no Google Colab sandbox colab-l4/);
    await assert.rejects(() => driveMount(d, { ...o, account: "bob" }), /no Google Colab account bob.*lin \(lin@example\.com\), ann \(ann@example\.com\)/);
    await assert.rejects(() => driveMount(d, { ...o, path: "/content/../root" }), /not one Drive can be mounted at/);
    assert.equal(drivePathOf("/mnt/x/"), "/mnt/x");
    assert.deepEqual(m.logins.logins(), []);
  } finally {
    await m.logins.close();
  }
});

test("a mount that first starts a VM and goes quiet is waited for past that quiet, until Google asks: answered auth_required with the account its VM is of", { skip: WINDOWS ? "a POSIX stand-in" : false }, async () => {
  const m = machine();
  try {
    const node = stagedStandIn(m.bin);
    const asking = driveMount(m.deps(node), { workspace: "w1", chat: "s1", sandbox: "colab-g4", account: null, path: null, starter: { ...m.by, chat: "s1" } });
    let answered = false;
    void asking.then(() => (answered = true));
    const login = await upon((wake) => m.logins.changes(wake), () => m.logins.logins().find((l) => l.endedAt === undefined), "its login");
    await upon((wake) => m.logins.follow(login.id, wake), () => { let rows: string[] = []; m.logins.follow(login.id, (sc) => (rows = sc.rows))(); return rows.join("\n").includes("starting a G4 VM"); }, "starting");
    await settle(5);
    await m.time.adjust(QUIET_MS * 4);
    await settle(5);
    assert.equal(answered, false, "not answered at the first quiet");
    const spec = join(colabPool(m.data), "mount-specs", driveSpecName("s1", "colab-g4", "/content/drive", ""));
    writeFileSync(`${spec}.url`, "");
    const answer: Json = await asking;
    assert.equal(answer.status, "auth_required");
    assert.equal(answer.login, login.id);
    assert.equal(answer.account, "lin");
    assert.equal(answer.email, "lin@example.com");
    writeFileSync(`${spec}.go`, "");
    await m.ended(login.id);
  } finally {
    await m.logins.close();
  }
});

test("a mount slower than the call's wait answers mounting; once it asks for consent its agent is told, once", { skip: WINDOWS ? "a POSIX stand-in" : false }, async () => {
  const m = machine();
  const told: [string, string][] = [];
  const stop = driveConsentTold(m.logins, (login, starter) => void told.push([starter.chat ?? "", login.id]));
  try {
    const node = stagedStandIn(m.bin);
    const asking = driveMount({ ...m.deps(node), settleMs: 1_000 }, { workspace: "w1", chat: "s1", sandbox: "colab-g4", account: "lin", path: null, starter: { ...m.by, chat: "s1" } });
    const login = await upon((wake) => m.logins.changes(wake), () => m.logins.logins().find((l) => l.endedAt === undefined), "its login");
    await upon((wake) => m.logins.follow(login.id, wake), () => { let rows: string[] = []; m.logins.follow(login.id, (sc) => (rows = sc.rows))(); return rows.join("\n").includes("starting a G4 VM"); }, "starting");
    await settle(5);
    await m.time.adjust(1_000);
    const answer: Json = await asking;
    assert.equal(answer.status, "mounting");
    assert.match(answer.next, /end waiting; you will be told as soon as Google asks for consent/);
    assert.deepEqual(told, []);
    const spec = join(colabPool(m.data), "mount-specs", driveSpecName("s1", "colab-g4", "/content/drive", "lin"));
    writeFileSync(`${spec}.url`, "");
    await upon((wake) => m.logins.changes(wake), () => m.logins.get(login.id)?.state === "browser", "its page");
    await settle(5);
    await m.time.adjust(QUIET_MS);
    await settle(5);
    assert.deepEqual(told, [["s1", login.id]]);
    writeFileSync(`${spec}.go`, "");
    await m.ended(login.id);
    assert.deepEqual(told, [["s1", login.id]], "told once");
  } finally {
    stop();
    await m.logins.close();
  }
});

test("a mount a call still waits on as it asks for consent is told by that call, not again", { skip: WINDOWS ? "a POSIX stand-in" : false }, async () => {
  const m = machine();
  const told: string[] = [];
  const stop = driveConsentTold(m.logins, (login) => void told.push(login.id));
  try {
    const node = standIn(m.bin, true);
    const asking = driveMount(m.deps(node), { workspace: "w1", chat: "s1", sandbox: "colab-g4", account: "lin", path: null, starter: { ...m.by, chat: "s1" } });
    const answer: Json = await asking;
    assert.equal(answer.status, "auth_required");
    await settle(5);
    await m.time.adjust(QUIET_MS);
    assert.deepEqual(told, []);
    writeFileSync(`${join(colabPool(m.data), "mount-specs", driveSpecName("s1", "colab-g4", "/content/drive", "lin"))}.go`, "");
    await m.ended(answer.login);
    assert.deepEqual(told, []);
  } finally {
    stop();
    await m.logins.close();
  }
});
