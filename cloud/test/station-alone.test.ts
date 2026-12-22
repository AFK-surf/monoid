// The desktop app adds its own computer to its person's workspace by itself (stations.ts `#alone`), with their chats on
// it: only while nobody else is in it or let into it and it has no station, as asked and again as the token is used.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

const said = async (response: { status: number; json(): Promise<unknown> }) => (response.status === 200 ? 200 : [response.status, ((await response.json()) as any).error]);

test("a computer added by itself: refused once anyone was let in, or a station is there, before its token or after", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const station = async () => {
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const id = Buffer.from((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer).toString("hex");
      const enroll = async (token: string) => {
        const signature = Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`))).toString("hex");
        const answer = await h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station: id, signature }) });
        return answer.status === 200 ? [200, ((await answer.json()) as any).alone ?? false] : said(answer);
      };
      return { id, enroll };
    };
    const { code } = (await (await admin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    const w = ((await (await bob("POST", "/v1/workspaces", { name: "Bob", invite_code: code })).json()) as any).id as string;
    const ask = (body: Record<string, unknown>) => bob("POST", `/v1/workspaces/${w}/enrollments`, { name: "Mac", ...body });
    const token = async (body: Record<string, unknown>) => ((await (await ask(body)).json()) as any).token as string;
    const mac = await station();

    // Someone invited on another device between the token and its use: the computer stays out.
    const before = await token({ alone: true });
    const link = (await (await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })).json()) as any;
    assert.deepEqual(await mac.enroll(before), [409, "not_alone"]);
    assert.deepEqual(await said(await ask({ alone: true })), [409, "not_alone"]);
    assert.deepEqual(((await (await bob("GET", `/v1/workspaces/${w}`)).json()) as any).stations, []);

    // The invitation taken back: the same token is good again, and good once more where the computer is in already.
    assert.equal((await bob("DELETE", `/v1/workspaces/${w}/invitations/${link.id}`)).status, 200);
    const again = await token({ alone: true });
    assert.deepEqual(await mac.enroll(before), [200, true]);
    assert.deepEqual(await mac.enroll(again), [200, true]);

    // Not beside a station there; one a person adds by hand is never held to it.
    assert.deepEqual(await said(await ask({ alone: true })), [409, "not_alone"]);
    // Nobody is let in by one who was not shown the computer that came in by itself, by link or by email.
    const invite = async (body: Record<string, unknown>) => said(await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member", ...body }));
    const add = async (body: Record<string, unknown>) => said(await bob("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["carol@example.test"], ...body }));
    assert.deepEqual(await invite({ stations: [] }), [409, "stations_changed"]);
    assert.deepEqual(await add({ stations: ["another"] }), [409, "stations_changed"]);
    const view = ((await (await bob("GET", `/v1/workspaces/${w}`)).json()) as any);
    assert.deepEqual([view.members.length, view.added, view.invitations], [1, [], []]);
    assert.equal(await invite({ stations: [mac.id] }), 200);
    // Someone is let in already, so they were asked; that invitation taken back, they are again.
    assert.equal(await add({ stations: [] }), 200);
    assert.equal((await bob("DELETE", `/v1/workspaces/${w}/added/carol@example.test`)).status, 200);
    for (const i of ((await (await bob("GET", `/v1/workspaces/${w}`)).json()) as any).invitations) assert.equal((await bob("DELETE", `/v1/workspaces/${w}/invitations/${i.id}`)).status, 200);
    assert.deepEqual(await add({ stations: [] }), [409, "stations_changed"]);
    assert.deepEqual(await invite({ stations: [] }), [409, "stations_changed"]);
    assert.equal(await add({ stations: ["another", mac.id] }), 200);

    // Its person left it to another between the token and its use: one person's still, and not theirs.
    const { code: next } = (await (await admin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    const left = ((await (await bob("POST", "/v1/workspaces", { name: "Left", invite_code: next })).json()) as any).id as string;
    const late = ((await (await bob("POST", `/v1/workspaces/${left}/enrollments`, { name: "Mac", alone: true })).json()) as any).token as string;
    const dave = h.as(await h.login("dave"));
    const toDave = (await (await bob("POST", `/v1/workspaces/${left}/invitations`, { role: "owner", email: "dave@example.test" })).json()) as any;
    assert.equal((await dave("POST", "/v1/invitations/accept", { token: toDave.token })).status, 200);
    const me = ((await (await bob("GET", `/v1/workspaces/${left}`)).json()) as any).members.find((m: any) => m.email === "bob@example.test").sub as string;
    assert.equal((await bob("DELETE", `/v1/workspaces/${left}/members/${me}`)).status, 200);
    const second = await station();
    assert.deepEqual(await second.enroll(late), [409, "not_alone"]);
    const theirs = (await (await dave("GET", `/v1/workspaces/${left}`)).json()) as any;
    assert.deepEqual([theirs.members.length, theirs.invitations.length, theirs.stations], [1, 0, []]);

    // One its person took out never comes back by itself, by a token from before or a new asking; by their hand it does.
    const { code: third } = (await (await admin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    const out = ((await (await bob("POST", "/v1/workspaces", { name: "Out", invite_code: third })).json()) as any).id as string;
    const from = async (body: Record<string, unknown>) => bob("POST", `/v1/workspaces/${out}/enrollments`, { name: "Mac", ...body });
    const tokenOf = async (body: Record<string, unknown>) => ((await (await from(body)).json()) as any).token as string;
    const [one, two] = [await tokenOf({ alone: true }), await tokenOf({ alone: true })];
    const pc = await station();
    assert.deepEqual(await pc.enroll(one), [200, true]);
    assert.equal((await bob("DELETE", `/v1/workspaces/${out}/stations/${pc.id}`)).status, 200);
    assert.deepEqual(await pc.enroll(two), [409, "not_alone"]);
    assert.deepEqual(await said(await from({ alone: true, computer: pc.id })), [409, "not_alone"]);
    assert.deepEqual(await pc.enroll(await tokenOf({ alone: true })), [409, "not_alone"]);
    assert.deepEqual(((await (await bob("GET", `/v1/workspaces/${out}`)).json()) as any).stations, []);
    assert.deepEqual(await (await station()).enroll(await tokenOf({ alone: true })), [200, true], "another computer still comes");
    assert.deepEqual(await pc.enroll(await tokenOf({})), [200, false]);

    // One added by hand first stays so: its own late asking makes no token, and a token from before changes nothing.
    const { code: fourth } = (await (await admin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    const hand = ((await (await bob("POST", "/v1/workspaces", { name: "Hand", invite_code: fourth })).json()) as any).id as string;
    const at = async (body: Record<string, unknown>) => bob("POST", `/v1/workspaces/${hand}/enrollments`, { name: "Mac", ...body });
    const early = ((await (await at({ alone: true })).json()) as any).token as string;
    const box = await station();
    assert.deepEqual(await box.enroll(((await (await at({})).json()) as any).token), [200, false]);
    assert.deepEqual(await said(await at({ alone: true, computer: box.id })), [409, "not_alone"]);
    assert.deepEqual(await box.enroll(early), [409, "not_alone"]);
    assert.equal(await said(await bob("POST", `/v1/workspaces/${hand}/invitations`, { role: "member", stations: [] })), 200, "still by hand: not asked about");

    // One a person adds by hand is held to neither: nobody else need be out, nor its adding said.
    assert.deepEqual(await (await station()).enroll(await token({})), [200, false]);
    assert.equal(await invite({ stations: [mac.id] }), 200);
  } finally {
    await h.close();
  }
});
