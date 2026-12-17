// What the enterprise org tests share (orgs, org-offboard, org-stations, org-audit): an org made by the operator,
// its people signed in, and stations that hold their own keys.
import assert from "node:assert/strict";
import { harness } from "./harness.ts";

export type Harness = Awaited<ReturnType<typeof harness>>;
export type Call = ReturnType<Harness["as"]>;
/** An answer as the harness gives it (miniflare's). */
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

export const json = async (response: Answer | Promise<Answer>): Promise<any> => (await response).json();

/** The status and error code an answer refuses with. */
export async function refused(response: Answer | Promise<Answer>): Promise<[number, string]> {
  const r = await response;
  return [r.status, ((await r.json()) as { error: string }).error];
}

/**
 * An org made by the operator (alice, ADMIN_EMAIL), its first owner `olga`; and its people: `adam` an admin, `aud` an
 * auditor, `mia` a member, `gus` of no org. Each signed in, their subs by name.
 */
export async function orgSetUp(h: Harness, max: { max_seats?: number; max_workspaces?: number; max_stations?: number; max_rigs?: number } = {}) {
  const operator = h.as(await h.login("alice"), "admin");
  const people = ["olga", "adam", "aud", "mia", "gus"] as const;
  const calls = {} as Record<(typeof people)[number], Call>;
  for (const p of people) calls[p] = h.as(await h.login(p));
  const made = await operator("POST", "/v1/admin/orgs", { name: "Acme Corp", owner_email: "olga@example.test", max_seats: 20, max_workspaces: 10, max_stations: 10, max_rigs: 10, ...max });
  assert.equal(made.status, 200, await made.clone().text());
  const org = ((await made.json()) as { id: string }).id;
  const added = await calls.olga("POST", `/v1/orgs/${org}/members`, { emails: ["adam@example.test"], role: "admin" });
  assert.equal(added.status, 200, await added.clone().text());
  assert.equal((await calls.olga("POST", `/v1/orgs/${org}/members`, { emails: ["aud@example.test"], role: "auditor" })).status, 200);
  assert.equal((await calls.olga("POST", `/v1/orgs/${org}/members`, { emails: ["mia@example.test"], role: "member" })).status, 200);
  const members = (await json(calls.olga("GET", `/v1/orgs/${org}/members`))).members as { sub: string; email: string }[];
  const sub = Object.fromEntries(people.map((p) => [p, members.find((m) => m.email === `${p}@example.test`)?.sub ?? ""])) as Record<(typeof people)[number], string>;
  sub.gus = ((await json(calls.gus("GET", "/v1/me"))).user.sub) as string;
  return { operator, org, sub, ...calls };
}

/** A workspace made in the org by `as`, its id. */
export async function orgWorkspace(call: Call, org: string, name: string, more: Record<string, unknown> = {}): Promise<string> {
  const made = await call("POST", `/v1/orgs/${org}/workspaces`, { name, ...more });
  assert.equal(made.status, 200, await made.clone().text());
  return ((await made.json()) as { id: string }).id;
}

/** The Directory's rows of a query of the test's own. */
export async function rows(h: Harness, query: string, ...args: unknown[]): Promise<Record<string, unknown>[]> {
  return (await h.object("DIRECTORY", "primary")).sqlRows(query, ...args);
}
