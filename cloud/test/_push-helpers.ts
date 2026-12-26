// Shared helpers for cloud/test/push.test.ts and cloud/test/live-activity.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { harness, type OutboundRequest } from "./harness.ts";

export type Harness = Awaited<ReturnType<typeof harness>>;
export const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

export async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
export type Station = Awaited<ReturnType<typeof key>>;

export async function enrollStation(h: Harness, owner: Awaited<ReturnType<Harness["login"]>>, id: string, name: string) {
  const enrollment = (await (await h.as(owner)("POST", `/v1/workspaces/${id}/enrollments`, { name })).json()) as any;
  const station = await key();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: enrollment.token, station: station.id, signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`) }),
  });
  assert.equal(response.status, 200);
  return station;
}

/** Alice's workspace with a station in it, and Bob a member of it. */
export async function workspace(h: Harness) {
  const aliceTokens = await h.login("alice");
  const bobTokens = await h.login("bob");
  const alice = h.as(aliceTokens);
  const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  assert.equal((await alice("POST", `/v1/workspaces/${id}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
  const station = await enrollStation(h, aliceTokens, id, "willow");
  return { id, station, aliceTokens, bobTokens };
}

/** Sends notices as the station, signed (with another tag or prefix, or over another body, when a test says). */
export async function notify(h: Harness, station: Station, notices: unknown[], sign: { tag?: string; body?: string } = {}) {
  const body = JSON.stringify({ notices });
  const ts = h.now();
  const digest = createHash("sha256").update(sign.body ?? body).digest("hex");
  const headers = { "content-type": "application/json", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`${sign.tag ?? "stillfail-station-notify-v1"}:${h.origin}:${station.id}:${ts}:${digest}`) };
  return h.fetch("/v1/stations/notify", { method: "POST", headers, body });
}

/** Sends a whole notify body as the station, signed (`dismiss` beside `notices`). */
export async function notifyWhole(h: Harness, station: Station, value: Record<string, unknown>) {
  const body = JSON.stringify(value);
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const headers = { "content-type": "application/json", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-notify-v1:${h.origin}:${station.id}:${ts}:${digest}`) };
  return h.fetch("/v1/stations/notify", { method: "POST", headers, body });
}

export const notice = (to: string[], extra: Record<string, unknown> = {}) => ({ to, kind: "done", session: "chat:c-1/x y", thread: 7, title: "部署挂了", by: "Claude", text: "修好了", at: 1790000000000, ...extra });

/** Push services as the tests see them: what each endpoint got; an endpoint listed in `gone` answers 410. */
export function pushServices() {
  const got: OutboundRequest[] = [];
  const gone = new Set<string>();
  const answer = (request: OutboundRequest) => {
    got.push(request);
    return { status: gone.has(request.url) ? 410 : 201 };
  };
  return { got, gone, answer, to: (endpoint: string) => got.filter((r) => r.url === endpoint) };
}

export const register = (h: Harness, tokens: { access_token: string }, method: "POST" | "DELETE", value: unknown) =>
  h.fetch("/v1/push", { method, headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify(value) });
