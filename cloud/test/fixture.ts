// Minimal helpers shared across cloud tests: station keys, enrollment, presence socket reads, and clock advances.
import assert from "node:assert/strict";
import { harness } from "./harness.ts";

export type Harness = Awaited<ReturnType<typeof harness>>;
export type Call = ReturnType<Harness["as"]>;
export type Answer = Awaited<ReturnType<Call>>;

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

/** A station's own key, and its signatures. */
export async function stationKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
export type StationKey = Awaited<ReturnType<typeof stationKey>>;

/** A station redeems an enrollment token (`join`: it joins, staying where it is). */
export async function enroll(h: Harness, station: StationKey, token: string, opts: { join?: boolean; rig?: boolean; caps?: string | string[] } = {}): Promise<{ status: number; body: any }> {
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch(opts.join ? "/v1/stations/join" : "/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, caps: opts.caps, version: "0.9.0", ...(opts.rig ? { rig: true } : {}) }),
  });
  return { status: response.status, body: await response.json() };
}

/** A station's presence socket (`caps` what it says it runs), and a read of the newest state frame it was told. */
export async function connect(h: Harness, key: StationKey, caps?: string) {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", { headers: {
    upgrade: "websocket", "x-stillfail-station": key.id, "x-stillfail-ts": String(ts),
    "x-stillfail-signature": await key.sign(`stillfail-station-connect-v1:${h.origin}:${key.id}:${ts}`),
    ...(caps ? { "x-stillfail-caps": caps } : {}),
  } });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data !== "pong") frames.push(JSON.parse(event.data as string));
  });
  ws.accept();
  return async () => {
    await h.settled();
    await h.heard(ws);
    const state = frames.filter((f) => f.type === "state").at(-1);
    assert.ok(state, "expected a state frame");
    return state;
  };
}

export const json = async (response: Answer | Promise<Answer>): Promise<any> => {
  const r = await response;
  assert.ok(r.status < 300, `${r.status} ${await r.clone().text()}`);
  return r.json();
};

/** The status and error code an answer refuses with. */
export async function refused(response: Answer | Promise<Answer>): Promise<[number, string]> {
  const r = await response;
  return [r.status, ((await r.json()) as { error: string }).error];
}

/** The test clock put forward by `seconds` (the Worker's and its objects'). */
export async function later(h: Harness, seconds: number): Promise<number> {
  const told = await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
  return ((await told.json()) as { now: number }).now;
}
