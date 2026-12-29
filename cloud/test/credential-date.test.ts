// A member's credential is dated by the Directory in the call that decides it (directory.ts `credentialDevice`), never by
// the Worker that signs it after. A station checks one offline for the 30 days it lasts and refuses those issued up to the
// second they were taken back in. So a date taken later (a signature that is late, a Worker whose clock is ahead) let in
// someone already taken out for as long as it lasted, and one taken too early kept out someone who may come in.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeJwt } from "jose";
import { connect, enroll, json, later, stationKey, type Call, type Harness } from "./fixture.ts";
import { harness } from "./harness.ts";

const DEVICE = "ab".repeat(32);
type Given = { credential: string; issued_at: number; expires_at: number };
const ask = (who: Call, ws: string, device = DEVICE, path = "credential") => who("POST", `/v1/workspaces/${ws}/${path}`, { device, kind: "app" });

/** Whether a station told this state lets a credential in (pion/station-host/host_mesh/src/member.pion `credential_member`). */
function letsIn(state: any, { credential }: Given): boolean {
  const claims = decodeJwt(credential) as { ws: string; sub: string; sid: string; iat: number };
  const served = [state, ...state.workspaces].find((w: { workspace: string }) => w.workspace === claims.ws);
  return !served.revocations.some((r: { kind: string; id: string; at: number }) => claims.iat <= r.at && r.id === (r.kind === "sub" ? claims.sub : claims.sid));
}

/** alice's Acme with bob in it, and bob's own Home, one station in both. `station`: what it is told as it connects now. */
async function setUp(h: Harness) {
  const alice = h.as(await h.login("alice"));
  const tokens = await h.login("bob");
  const bob = h.as(tokens);
  const acme = (await json(alice("POST", "/v1/workspaces", { name: "Acme" }))).id as string;
  const home = (await json(bob("POST", "/v1/workspaces", { name: "Home" }))).id as string;
  const add = () => json(alice("POST", `/v1/workspaces/${acme}/members`, { emails: ["bob@example.test"] }));
  await add();
  const key = await stationKey();
  assert.equal((await enroll(h, key, (await json(alice("POST", `/v1/workspaces/${acme}/enrollments`, { name: "willow" }))).token)).status, 200);
  assert.equal((await enroll(h, key, (await json(bob("POST", `/v1/workspaces/${home}/enrollments`, { name: "willow" }))).token, { join: true })).status, 200);
  const member = `/v1/workspaces/${acme}/members/${tokens.subject}`;
  return {
    dir: await h.object("DIRECTORY", "primary"),
    alice, bob, acme, home, add,
    remove: () => json(alice("DELETE", member)),
    setRole: (role: string) => json(alice("PATCH", member, { role })),
    station: async () => (await connect(h, key))(),
  };
}

test("a credential under way as its person is taken out, given another role or signed out everywhere lets nobody in, however late it is signed", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { dir, acme, add, remove, setRole, station } = await setUp(h);
  for (const how of ["taken out", "given another role", "signed out everywhere"] as const) {
    for (const seconds of [0, 1, 60]) {
      const tokens = await h.login("bob");
      await dir.holdCredential();
      const asked = ask(h.as(tokens), acme);
      await dir.credentialHeld();
      if (how === "taken out") await remove();
      else if (how === "given another role") await setRole("admin");
      else await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${tokens.refresh_token}`, "content-type": "application/json" }, body: '{"all":true}' });
      await later(h, seconds);
      await dir.letCredential();
      assert.equal(letsIn(await station(), await json(asked)), false, `${how}, signed ${seconds} s after`);

      // Back, as they were: one asked for since is good.
      if (how === "taken out") await add();
      else if (how === "given another role") await setRole("member");
      await later(h, 1);
      assert.equal(letsIn(await station(), await json(ask(h.as(await h.login("bob")), acme))), true, `back after ${how}`);
    }
  }
});

test("the clock of the Worker that signs a credential dates none, ahead of the Directory's or behind it", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { dir, bob, acme, add, remove, setRole, station } = await setUp(h);
  for (const ahead of [2, -2]) {
    /** bob's credential, signed by a clock `ahead` seconds from the one it was decided by. */
    const signed = async (): Promise<Given> => {
      await dir.holdCredential();
      const asked = ask(bob, acme);
      await dir.credentialHeld();
      const decided = (await later(h, ahead)) - ahead;
      await dir.letCredential();
      const given = (await json(asked)) as Given;
      await later(h, -ahead);
      const { iat, exp } = decodeJwt(given.credential);
      assert.deepEqual([iat, exp, given.issued_at, given.expires_at], [decided, decided + 30 * 86400, decided, decided + 30 * 86400], `a clock ${ahead} s ahead`);
      return given;
    };
    // Good a second after the one it replaces was taken back, and gone in the second it is taken back in itself.
    await setRole("admin");
    await later(h, 1);
    const given = await signed();
    assert.equal(letsIn(await station(), given), true);
    await remove();
    assert.equal(letsIn(await station(), given), false);
    await add();
    await later(h, 1);
  }
});

test("in the very second someone's were taken back no credential is given, which stations would refuse; the next one is good", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { dir, alice, bob, acme, home, add, remove, setRole, station } = await setUp(h);
  const back = {
    "given another role": () => setRole("admin"),
    "taken out and let in again": async () => {
      await remove();
      await add();
    },
  };
  for (const [how, change] of Object.entries(back)) {
    assert.equal(letsIn(await station(), await json(ask(bob, acme))), true);
    await change();
    // (whichever way its path is written; the Directory asked once, and nothing kept of the ask)
    await dir.loseRead(0);
    const kept = await dir.pendingDevices();
    for (const path of ["credential", "credential/", "%63redential"]) {
      const answer = await ask(bob, acme, "cd".repeat(32), path);
      assert.deepEqual([answer.status, await answer.json(), answer.headers.get("retry-after")], [503, { error: "credential_cooldown" }, "1"], how);
    }
    assert.deepEqual([await dir.readAskedSince(), await dir.pendingDevices()], [3, kept]);
    // Nobody else's, nor theirs elsewhere.
    const state = await station();
    assert.deepEqual([letsIn(state, await json(ask(alice, acme))), letsIn(state, await json(ask(bob, home)))], [true, true], how);

    await later(h, 1);
    assert.equal(letsIn(await station(), await json(ask(bob, acme))), true, how);
  }
});

test("a credential whose Directory says no date, one from before as a deploy goes out, is dated as it is signed", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { dir, bob, acme, station } = await setUp(h);
  await dir.dateNoCredential();
  const now = await later(h, 1);
  const given = (await json(ask(bob, acme))) as Given;
  assert.deepEqual([given.issued_at, given.expires_at, decodeJwt(given.credential).iat], [now, now + 30 * 86400, now]);
  assert.equal(letsIn(await station(), given), true);
});
