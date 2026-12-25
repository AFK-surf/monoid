// A station added by a code of six characters (src/pairing.ts): the mailbox its two ends talk through. What they say to
// prove the code to each other is theirs (pion/rules/packages/pair); here only who may open it, who hears what, and when
// it is over.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function setUp(h: Harness) {
  const tokens = await h.login("alice");
  const alice = h.as(tokens);
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  assert.equal((await alice("POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
  return { alice, bob, tokens, ws };
}

const post = (h: Harness, path: string, value: unknown) => h.fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

/** The machine's socket, and what it heard. */
async function machine(h: Harness, slot: string) {
  const response = await h.fetch(`/v1/pair/connect?slot=${slot}`, { headers: { upgrade: "websocket" } });
  const ws = response.webSocket;
  if (!ws) return { status: response.status };
  const heard: string[] = [];
  let next: (() => void) | null = null;
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e: any) => resolve(e.code)));
  ws.addEventListener("message", (e: any) => {
    heard.push(String(e.data));
    next?.();
  });
  ws.accept();
  const message = async () => {
    if (heard.length === 0) await new Promise<void>((resolve) => (next = resolve));
    return JSON.parse(heard.shift()!);
  };
  return { status: response.status, ws, message, closed };
}

test("a code's two ends talk through its slot: the app hears the machine and answers it", async () => {
  const h = await harness();
  try {
    const { alice, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, { lang: "en" })).json()) as any;
    assert.match(made.slot, /^[2-9A-HJ-NP-Z]{2}$/);
    assert.match(made.installDocker, /^docker run -d --restart unless-stopped -h docker -v \S+:\/home\/stillfail -e STILLFAIL_ORIGIN=https:\/\/relay\.example -e STILLFAIL_LANG=en \S+ \{code\}$/);
    assert.deepEqual([made.install, made.installWindows], [
      "curl https://short.example/i/en | sh -s {code}",
      "$c='{code}'; irm https://short.example/ps/en | iex",
    ]);
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const events = async () => ((await (await alice("GET", path)).json()) as any).events as any[];

    assert.equal((await post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" })).status, 200);
    const m = await machine(h, made.slot);
    assert.equal(m.status, 101);
    m.ws!.send(JSON.stringify({ t: "start", share: "aa" }));
    while ((await events()).length < 2) await h.settled();
    assert.deepEqual(await events(), [
      { n: 1, event: "arrived", host: "studio", os: "macOS" },
      { n: 2, event: "said", conn: 1, data: { t: "start", share: "aa" } },
    ]);
    assert.deepEqual(await (await alice("POST", path, { conn: 1, data: { t: "share" } })).json(), { sent: true });
    assert.deepEqual(await (await alice("POST", path, { conn: 7, data: {} })).json(), { sent: false });

    // Over once the app says so: the machine is let go, the slot answers nobody.
    assert.equal((await alice("DELETE", path)).status, 200);
    assert.equal(await m.closed, 4410);
    assert.equal((await alice("GET", path)).status, 404);
    assert.equal((await machine(h, made.slot)).status, 404);
    assert.equal((await post(h, "/v1/pair/arrived", { slot: made.slot })).status, 404);
  } finally {
    await h.close();
  }
});

test("only who may add a station opens a code, and only they hear of it", async () => {
  const h = await harness();
  try {
    const { alice, bob, ws } = await setUp(h);
    const pairings = `/v1/workspaces/${ws}/pairings`;
    assert.equal((await bob("POST", pairings, {})).status, 403);
    // (a member adds one that only runs tasks, theirs)
    const rig = (await (await bob("POST", pairings, { rig: true })).json()) as any;
    assert.equal((await alice("GET", `${pairings}/${rig.slot}/${rig.id}`)).status, 404);
    assert.equal((await alice("DELETE", `${pairings}/${rig.slot}/${rig.id}`)).status, 404);
    assert.equal((await bob("GET", `${pairings}/${rig.slot}/${"0".repeat(32)}`)).status, 404);
    assert.equal((await bob("GET", `${pairings}/${rig.slot}/${rig.id}`)).status, 200);
    assert.equal((await alice("GET", `${pairings}/xx/${rig.id}`)).status, 404);
    assert.equal((await post(h, "/v1/pair/arrived", { slot: "10" })).status, 400);
    assert.equal((await h.fetch(`/v1/pair/connect?slot=${rig.slot}`)).status, 426);
  } finally {
    await h.close();
  }
});

test("a slot takes eight connections, and an address only so many tries a minute", async () => {
  const h = await harness();
  try {
    const { alice, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    for (let i = 0; i < 8; i++) assert.equal((await machine(h, made.slot)).status, 101, `connection ${i}`);
    const over = await h.fetch(`/v1/pair/connect?slot=${made.slot}`, { headers: { upgrade: "websocket" } });
    assert.deepEqual([over.status, await over.json()], [429, { error: "pairing_tries" }]);
    await machine(h, made.slot);
    assert.deepEqual(await (await post(h, "/v1/pair/arrived", { slot: made.slot })).json(), { error: "rate_limited" });
  } finally {
    await h.close();
  }
});

test("the addresses a person types serve the installers that ask for a code, on the short host and on the cloud's own", async () => {
  const h = await harness();
  try {
    for (const at of ["https://short.example", h.origin]) {
      const unix = await (await h.mf.dispatchFetch(`${at}/i`)).text();
      assert.match(unix, /^pairing="yes"$/m);
      assert.match(unix, new RegExp(`^origin="${h.origin}"$`, "m"));
      assert.match(await (await h.mf.dispatchFetch(`${at}/i/en`)).text(), /Enter the 6-character code/);
      assert.match(await (await h.mf.dispatchFetch(`${at}/ps/ja`)).text(), /\$asks = 'yes' -or/);
    }
    assert.match(await (await h.fetch("/install.sh")).text(), /^pairing=""$/m);
  } finally {
    await h.close();
  }
});

/** Opens the signed-in account's `/v1/events` socket and records `station_pairing` frames. */
async function eventsSocket(h: Harness, accessToken: string) {
  const response = await h.fetch("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${accessToken}` },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (e: any) => {
    if (e.data === "pong") return;
    const msg = JSON.parse(String(e.data));
    if (msg.type === "station_pairing") frames.push(msg);
  });
  ws.accept();
  return { ws, frames };
}

test("arrived persists before setAlarm so a concurrent connect and CPace message are not clobbered", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const events = async () => ((await (await alice("GET", path)).json()) as any).events as any[];
    const sock = await eventsSocket(h, tokens.access_token);
    const pairing = await h.object("PAIRINGS", made.slot);

    await pairing.holdNextAlarm();
    const arriving = post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" });
    await pairing.alarmHeld();

    // While arrived() awaits setAlarm, the machine connects and sends its first CPace message.
    const m = await machine(h, made.slot);
    assert.equal(m.status, 101);
    m.ws!.send(JSON.stringify({ t: "start", share: "aa" }));
    while (!(await events()).some((e) => e.event === "said")) await h.settled();

    await pairing.letAlarm();
    assert.equal((await arriving).status, 200);
    await h.heard(sock.ws);

    assert.deepEqual(await events(), [
      { n: 1, event: "arrived", host: "studio", os: "macOS" },
      { n: 2, event: "said", conn: 1, data: { t: "start", share: "aa" } },
    ]);
    assert.deepEqual(
      sock.frames.map((f) => ({ n: f.n, event: f.event })).sort((a, b) => a.n - b.n),
      [
        { n: 1, event: "arrived" },
        { n: 2, event: "said" },
      ],
    );
    // Connection count was preserved: only 7 more connections fit before 429 pairing_tries.
    for (let i = 0; i < 7; i++) assert.equal((await machine(h, made.slot)).status, 101, `connection ${i + 2}`);
    assert.equal((await machine(h, made.slot)).status, 429);
  } finally {
    await h.close();
  }
});

test("arrived awaiting setAlarm does not resurrect an ended pairing or emit a ghost event", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const sock = await eventsSocket(h, tokens.access_token);
    const pairing = await h.object("PAIRINGS", made.slot);

    await pairing.holdNextAlarm();
    const arriving = post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" });
    await pairing.alarmHeld();

    assert.equal((await alice("DELETE", path)).status, 200);

    await pairing.letAlarm();
    assert.equal((await arriving).status, 200);
    await h.heard(sock.ws);

    assert.equal((await alice("GET", path)).status, 404);
    assert.equal((await machine(h, made.slot)).status, 404);
    assert.deepEqual(sock.frames, []);
  } finally {
    await h.close();
  }
});

test("concurrent arrived retries record and deliver exactly one arrived event", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const sock = await eventsSocket(h, tokens.access_token);
    const pairing = await h.object("PAIRINGS", made.slot);

    await pairing.holdNextAlarm();
    const first = post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" });
    await pairing.alarmHeld();

    // Retry while the first arrived() is still awaiting setAlarm.
    const second = await post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" });
    assert.equal(second.status, 200);

    await pairing.letAlarm();
    assert.equal((await first).status, 200);
    await h.heard(sock.ws);

    assert.deepEqual(((await (await alice("GET", path)).json()) as any).events, [
      { n: 1, event: "arrived", host: "studio", os: "macOS" },
    ]);
    assert.deepEqual(
      sock.frames.map((f) => ({ n: f.n, event: f.event, host: f.host, os: f.os })),
      [{ n: 1, event: "arrived", host: "studio", os: "macOS" }],
    );
  } finally {
    await h.close();
  }
});

test("arrived finishing after end and slot reuse preserves the newer pairing and its earlier alarm", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const pairing = await h.object("PAIRINGS", made.slot);

    await pairing.holdNextAlarm();
    const arriving = post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" });
    await pairing.alarmHeld();

    // End the first pairing and open a fresh one on the same slot while the first arrived() awaits setAlarm.
    assert.equal((await alice("DELETE", path)).status, 200);
    const nextId = "b".repeat(32);
    const next = (await pairing.open(nextId, tokens.subject, ws, false)) as { expires_at: number } | null;
    assert.ok(next !== null);

    await pairing.letAlarm();
    assert.equal((await arriving).status, 200);

    const nextView = await alice("GET", `/v1/workspaces/${ws}/pairings/${made.slot}/${nextId}`);
    assert.equal(nextView.status, 200);
    assert.deepEqual(((await nextView.json()) as any).events, []);
    assert.equal(await pairing.getAlarm(), next.expires_at * 1000);
  } finally {
    await h.close();
  }
});
