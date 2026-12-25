// Kiro's sign-in in a terminal against `stillfail-station-pion` (station/test/accounts-login.test.ts): its command's
// menu answered with the way asked for, that way kept for the next sign-in, the sign-in there set aside and put back,
// and what the command says of another way. `kiro-cli` is accounts-fakes.ts `fakeKiro`, signed in once its fifo is
// written.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fakeKiro } from "../../../../station/test/support/accounts-fakes.ts";
import { launchOwned } from "./owner-door.ts";
import { stationDir, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const URLS = {
  google: "https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=Google",
  github: "https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=GitHub",
  builder: "https://view.awsapps.com/start/#/device?user_code=ABCD-EFGH",
};
const words = JSON.parse(readFileSync(new URL("../../../../client/i18n/catalog/en/station.json", import.meta.url), "utf8")) as Record<string, string>;
const wrongMethod = (asked: string, took: string) => words["station.login.kiroWrongMethod"]!.replace("{asked}", asked).replace("{took}", took);

/// A station whose `kiro-cli` is `stand`'s, changed between sign-ins; `approve` lets the one waiting sign in.
async function kiroStation(config: object = {}, seed: (data: string) => void = () => {}) {
  const a = stationDir({ language: "en", ...config });
  seed(a.data);
  const path = binOf("a-reply");
  const dir = fresh("approval");
  const approval = join(dir, "approved");
  execFileSync("mkfifo", [approval]);
  const stand = (o: Parameters<typeof fakeKiro>[1] = {}) => {
    // (the station's PATH has no Node: the stand-in names the one running this test)
    writeFileSync(join(path, "kiro-cli"), fakeKiro(approval, o).replace("#!/usr/bin/env node", `#!${process.execPath}`));
    chmodSync(join(path, "kiro-cli"), 0o755);
  };
  stand();
  const station = await launchOwned(a, { PATH: path, FAKE_OUT: fresh("out"), FAKE_STATION: "a" }, "en");
  const { ask } = station;
  const fileOf = (home: string) => {
    const at = join(a.data, "homes", home, "kiro", "data", "kiro-cli");
    return { names: () => readdirSync(at).sort(), db: () => readFileSync(join(at, "data.sqlite3"), "utf8"), at };
  };
  return {
    data: a.data, station, ask, stand, fileOf,
    approve: () => writeFile(approval, "approved\n"),
    /// The sign-in under way for a new account, or for `profile`.
    pending: async (id: string) => {
      const o = (await ask("GET", "/overview")).json;
      return (o.logins ?? []).find((l: any) => l.id === id)?.job ?? (o.profiles ?? []).find((p: any) => p.id === id)?.login ?? null;
    },
    profiles: () => (readJson(join(a.data, "config.json"))?.profiles ?? []) as any[],
  };
}

test("blackbox HTTP: a Kiro sign-in answers its command's menu with the way asked for, relays that way's link and code, and signs in again the same way", { skip, timeout: 60000 }, async () => {
  const s = await kiroStation();
  try {
    const waiting = (id: string) => given(`${id} needs_approval`, async () => { const j = await s.pending(id); return j?.state === "needs_approval" ? j : null; }, s.station.err);
    let made: any;
    // (a core from before the choice names the runtime alone: AWS Builder ID)
    for (const [access, url, took, email, method] of [
      [undefined, URLS.builder, "Builder ID", "ana@example.com", "builder-id"],
      ["kiro-builder-id", URLS.builder, "Builder ID", "bo@example.com", "builder-id"],
      ["kiro-github", URLS.github, "GitHub", "cy@example.com", "github"],
      ["kiro-google", URLS.google, "Google", "di@example.com", "google"],
    ] as const) {
      s.stand({ email });
      const begun = await s.ask("POST", "/logins", { runtime: "kiro", ...(access === undefined ? {} : { access }) });
      assert.equal(begun.status, 200, begun.text);
      const job = await waiting(begun.json.id);
      assert.deepEqual([job.url, job.userCode], [url, "ABCD-EFGH"], String(access));
      const before = s.profiles().map((p) => p.id);
      await s.approve();
      made = await given(`${email} made`, () => s.profiles().find((p) => !before.includes(p.id) && p.name === email), s.station.err);
      assert.deepEqual([made.runtime, made.access.kind], ["kiro", "subscription"]);
      const home = made.home.replace(/^homes\//, "");
      assert.equal(s.fileOf(home).db(), `signed in with ${took}`);
      // Checked with it too: whose account it is stands beside the way it signs in.
      assert.equal((await s.ask("POST", `/profiles/${made.id}/check`, {})).status, 200);
      assert.deepEqual(readJson(join(s.data, made.home, "kiro", "account.json")), { method, email });
    }
    // Google's again without being told, over the sign-in there; given up, that one is back.
    assert.equal((await s.ask("POST", `/profiles/${made.id}/login`, {})).status, 200);
    assert.equal((await waiting(made.id)).url, URLS.google);
    const files = s.fileOf(made.home.replace(/^homes\//, ""));
    assert.deepEqual(files.names(), ["data.sqlite3.before-sign-in"]);
    assert.equal((await s.ask("DELETE", `/profiles/${made.id}/login`)).status, 200);
    await given("put back", () => files.names().join() === "data.sqlite3", s.station.err);
    assert.equal(files.db(), "signed in with Google");
  } finally {
    await s.station.stop();
  }
});

test("blackbox HTTP: a Kiro sign-in there is set aside while another is under way, put back when that is given up or its station ended under it, and gone once it is done", { skip, timeout: 60000 }, async () => {
  const profile = (id: string) => ({ id, name: id, runtime: "kiro", access: { kind: "subscription" }, home: `homes/${id}` });
  const put = (data: string, id: string, files: Record<string, string>) => {
    const at = join(data, "homes", id, "kiro", "data", "kiro-cli");
    mkdirSync(at, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(at, name), text);
    writeFileSync(join(data, "homes", id, "kiro", "account.json"), JSON.stringify({ method: "google" }));
  };
  const s = await kiroStation({ profiles: [profile("k"), profile("left"), profile("off")] }, (data) => {
    put(data, "k", { "data.sqlite3": "signed in with Google" });
    // Left set aside by a station that ended, a half-made database in its place.
    put(data, "left", { "data.sqlite3.before-sign-in": "signed in with Google", "data.sqlite3": "" });
    put(data, "off", { "data.sqlite3.before-sign-in": "signed in with Google", "data.sqlite3": "" });
  });
  try {
    s.stand({ email: "lin@example.com" });
    const waiting = (id: string) => given(`${id} needs_approval`, async () => { const j = await s.pending(id); return j?.state === "needs_approval" ? j : null; }, s.station.err);
    const check = async (id: string) => {
      const r = await s.ask("POST", `/profiles/${id}/check`, {});
      assert.equal(r.status, 200, r.text);
      return r.json.check ?? r.json;
    };
    // A check puts back what was left before it asks who is signed in.
    assert.equal((await check("left")).state, "ok");
    const left = s.fileOf("left");
    assert.deepEqual([left.names(), left.db()], [["data.sqlite3"], "signed in with Google"]);

    // Under way: set aside, and no check puts it back over what the sign-in writes.
    const files = s.fileOf("k");
    assert.equal((await s.ask("POST", "/profiles/k/login", {})).status, 200);
    await waiting("k");
    assert.deepEqual(files.names(), ["data.sqlite3.before-sign-in"]);
    writeFileSync(join(files.at, "data.sqlite3"), "in progress with Google");
    await check("k");
    assert.deepEqual([files.names(), files.db()], [["data.sqlite3", "data.sqlite3.before-sign-in"], "in progress with Google"]);
    // Given up: what was there is back.
    assert.equal((await s.ask("DELETE", "/profiles/k/login")).status, 200);
    await given("put back", () => files.names().join() === "data.sqlite3", s.station.err);
    assert.equal(files.db(), "signed in with Google");
    // Done: the new one in its place, the one set aside gone.
    writeFileSync(join(files.at, "data.sqlite3"), "signed in before with Google");
    assert.equal((await s.ask("POST", "/profiles/k/login", {})).status, 200);
    await waiting("k");
    await s.approve();
    await given("done", async () => (await s.pending("k"))?.state === "done", s.station.err);
    assert.equal((await check("k")).state, "ok");
    assert.deepEqual([files.names(), files.db()], [["data.sqlite3"], "signed in with Google"]);

    // One left by a station that ended, signed in again before anything else touched it, then given up.
    const off = s.fileOf("off");
    assert.equal((await s.ask("POST", "/profiles/off/login", {})).status, 200);
    await waiting("off");
    assert.equal((await s.ask("DELETE", "/profiles/off/login")).status, 200);
    await given("the first put back", () => off.names().join() === "data.sqlite3", s.station.err);
    assert.equal(off.db(), "signed in with Google");
  } finally {
    await s.station.stop();
  }
});

test("blackbox HTTP: a Kiro sign-in that would sign in another way than asked for fails saying so, its link never shown", { skip, timeout: 60000 }, async () => {
  const s = await kiroStation();
  try {
    for (const [o, access, said] of [
      [{ takes: "Builder ID" }, "kiro-google", wrongMethod("Google", "AWS Builder ID")],
      [{ takes: "Your Organization" }, "kiro-github", wrongMethod("GitHub", "?")],
      // It asks nothing and goes to AWS Builder ID, as with no terminal.
      [{ menu: false }, "kiro-google", wrongMethod("Google", "AWS Builder ID")],
    ] as const) {
      s.stand(o);
      const begun = await s.ask("POST", "/logins", { runtime: "kiro", access });
      assert.equal(begun.status, 200, begun.text);
      const job = await given("failed", async () => { const j = await s.pending(begun.json.id); return j?.state === "failed" ? j : null; }, s.station.err);
      assert.deepEqual([job.error, job.url ?? null], [said, null]);
      assert.equal((await s.ask("DELETE", `/logins/${begun.json.id}`)).status, 200);
    }
    assert.deepEqual(s.profiles(), [], "no account made");
    assert.equal(existsSync(join(s.data, "homes")) ? readdirSync(join(s.data, "homes")).filter((n) => n.startsWith("login-")).length : 0, 0, "no home left");
  } finally {
    await s.station.stop();
  }
});
