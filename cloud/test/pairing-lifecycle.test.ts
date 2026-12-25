import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function setUp(h: Harness) {
  const tokens = await h.login("alice");
  const alice = h.as(tokens);
  const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  return { alice, tokens, ws };
}

const post = (h: Harness, path: string, value: unknown) =>
  h.fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

async function machine(h: Harness, slot: string) {
  const response = await h.fetch(`/v1/pair/connect?slot=${slot}`, { headers: { upgrade: "websocket" } });
  const ws = response.webSocket;
  if (!ws) return { status: response.status };
  ws.accept();
  return { status: response.status, ws };
}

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

test("say returns { sent: false } instead of 500 when the machine WebSocket throws on send", async () => {
  const h = await harness();
  try {
    const { alice, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const m = await machine(h, made.slot);
    assert.equal(m.status, 101);

    const pairing = await h.object("PAIRINGS", made.slot);
    await pairing.failNextSend(1);

    const response = await alice("POST", path, { conn: 1, data: { t: "share" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sent: false });
  } finally {
    await h.close();
  }
});

test("abnormal disconnect firing webSocketError and webSocketClose records a single left event", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    const sock = await eventsSocket(h, tokens.access_token);
    const m = await machine(h, made.slot);
    assert.equal(m.status, 101);

    const pairing = await h.object("PAIRINGS", made.slot);
    await pairing.errorAndCloseSocket(1);
    await h.heard(sock.ws);

    const events = ((await (await alice("GET", path)).json()) as any).events as any[];
    assert.deepEqual(events, [{ n: 1, event: "left", conn: 1 }]);
    assert.deepEqual(
      sock.frames.map((f) => ({ n: f.n, event: f.event, conn: f.conn })),
      [{ n: 1, event: "left", conn: 1 }],
    );
  } finally {
    await h.close();
  }
});

test("early alarm rescheduling after end and slot reuse preserves the newer pairing alarm", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const made = (await (await alice("POST", `/v1/workspaces/${ws}/pairings`, {})).json()) as any;
    const path = `/v1/workspaces/${ws}/pairings/${made.slot}/${made.id}`;
    assert.equal((await post(h, "/v1/pair/arrived", { slot: made.slot, host: "studio", os: "macOS" })).status, 200);

    const pairing = await h.object("PAIRINGS", made.slot);
    await pairing.holdNextAlarm();
    const rescheduling = pairing.runAlarm();
    await pairing.alarmHeld();

    // End the first pairing and open a fresh one (shorter 15m TTL) on the same slot while alarm() awaits setAlarm.
    assert.equal((await alice("DELETE", path)).status, 200);
    const nextId = "c".repeat(32);
    const next = (await pairing.open(nextId, tokens.subject, ws, false)) as { expires_at: number } | null;
    assert.ok(next !== null);

    await pairing.letAlarm();
    await rescheduling;

    assert.equal(await pairing.getAlarm(), next.expires_at * 1000);
  } finally {
    await h.close();
  }
});

test("open finishing after arrived preserves the extended arrived expiry alarm", async () => {
  const h = await harness();
  try {
    const { alice, tokens, ws } = await setUp(h);
    const slot = "22";
    const id = "d".repeat(32);
    const pairing = await h.object("PAIRINGS", slot);

    await pairing.holdNextAlarm();
    const opening = pairing.open(id, tokens.subject, ws, false);
    await pairing.alarmHeld();

    // Machine reports arrival while open() is awaiting its initial 15m setAlarm.
    assert.equal((await post(h, "/v1/pair/arrived", { slot, host: "studio", os: "macOS" })).status, 200);

    await pairing.letAlarm();
    assert.ok((await opening) !== null);

    const view = (await (await alice("GET", `/v1/workspaces/${ws}/pairings/${slot}/${id}`)).json()) as { expires_at: number };
    assert.equal(await pairing.getAlarm(), view.expires_at * 1000);
  } finally {
    await h.close();
  }
});
