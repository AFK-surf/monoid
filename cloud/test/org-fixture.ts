// What the enterprise org tests share (org-iam, org-oracle, org-security, org-pools, org-queries, org-audit): an org
// made by the operator, its people signed in with their control roles, and stations that hold their own keys.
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

/**
 * An org made by the operator (alice, ADMIN_EMAIL), its first owner `olga`; and its people: `adam` an org-wide admin,
 * `aud` an auditor, `mia` and `max` members, `gus` of no org. Each signed in, their subs by name.
 */
export async function orgSetUp(h: Harness, max: { platform_access_days?: number; max_seats?: number; max_workspaces?: number; max_stations?: number; max_rigs?: number } = {}) {
  const operator = h.as(await h.login("alice"), "admin");
  const people = ["olga", "adam", "aud", "mia", "max", "gus"] as const;
  const calls = {} as Record<(typeof people)[number], Call>;
  const sub = {} as Record<(typeof people)[number], string>;
  const tokens = await Promise.all(people.map((p) => h.login(p)));
  people.forEach((p, i) => {
    calls[p] = h.as(tokens[i]!);
    sub[p] = tokens[i]!.subject;
  });
  const made = await operator("POST", "/v1/admin/orgs", { name: "Acme Corp", owner_email: "olga@example.test", max_seats: 50, max_workspaces: 30, max_stations: 40, max_rigs: 10, ...max });
  assert.equal(made.status, 200, await made.clone().text());
  const org = ((await made.json()) as { id: string }).id;
  await json(calls.olga("POST", `/v1/orgs/${org}/members`, { emails: ["adam@example.test", "aud@example.test", "mia@example.test", "max@example.test"] }));
  await json(calls.olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.adam, role: "admin", scope_type: "org" }));
  await json(calls.olga("POST", `/v1/orgs/${org}/grants`, { principal_type: "user", principal_id: sub.aud, role: "auditor" }));
  // (each one's sign-in too, so a test opens their events without signing in again)
  const signedIn = Object.fromEntries(people.map((p, i) => [p, tokens[i]!])) as Record<(typeof people)[number], (typeof tokens)[number]>;
  return { operator, org, sub, signedIn, ...calls };
}

/** A team made in the org by `call` (under `parent`), its id. */
export async function team(call: Call, org: string, name: string, parent?: string): Promise<string> {
  return (await json(call("POST", `/v1/orgs/${org}/teams`, { name, ...(parent ? { parent_id: parent } : {}) }))).id;
}

/** A workspace made in the org by `call`, its id. */
export async function orgWorkspace(call: Call, org: string, name: string, more: Record<string, unknown> = {}): Promise<string> {
  return (await json(call("POST", `/v1/orgs/${org}/workspaces`, { name, ...more }))).id;
}

/** The Directory's rows of a query of the test's own. */
export async function rows(h: Harness, query: string, ...args: unknown[]): Promise<Record<string, unknown>[]> {
  return (await h.object("DIRECTORY", "primary")).sqlRows(query, ...args);
}

/** A workspace's members by its rules (`source = 'iam'`), as `sub:role`, sorted. */
export async function iamOf(h: Harness, ws: string): Promise<string[]> {
  return (await rows(h, "SELECT sub, role FROM members WHERE workspace = ? AND source = 'iam' ORDER BY sub", ws)).map((r) => `${r.sub}:${r.role}`);
}

/** Decode audit CSV records, including quoted commas, line breaks and doubled quotes. */
export function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
