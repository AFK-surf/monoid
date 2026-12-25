// Two real `stillfail-station-host` binaries of one organization, A (`ws_a`) controlling B (`ws_b`), a control plane of
// the test's that grants and takes the control back, and their MCP doors. They meet over loopback addresses the control
// plane tells, or, given a relay, over it alone from the first dial.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, stationDir } from "./fault-replica-retire-harness.ts";

const BEGIN_MARK = "[BEGIN EXTERNAL WORKSPACE DATA";
const END_MARK = "[END EXTERNAL WORKSPACE DATA]";

export function mcpCall(port: number, token: string, id: number, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(out));
          } catch {
            reject(new Error(`non-JSON MCP reply (${res.statusCode}): ${out}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

export function toolText(res: any): string {
  assert.equal(res?.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(res)}`);
  assert.notEqual(res?.result?.isError, true, `unexpected tool error: ${JSON.stringify(res)}`);
  const text = res?.result?.content?.map((c: any) => c?.text ?? "").join("\n") ?? "";
  return String(text);
}

export function assertWrapped(text: string, label: string): string {
  assert.ok(text.includes(BEGIN_MARK), `${label}: missing begin external-data marker in: ${text}`);
  assert.ok(text.endsWith(END_MARK), `${label}: missing end external-data marker in: ${text}`);
  return text.split("\n").slice(2, -1).join("\n");
}

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const profile = {
  id: "p",
  name: "p",
  runtime: "claude",
  home: "homes/p",
  access: { kind: "anthropic-api", key: "sk-ant-fixture-key" },
  models: ["claude-opus-5-5"],
};

export async function oneWayStations({ relay = "", granted = true } = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [profile], connects: [] });
  const b = stationDir({ language: "en", profiles: [profile], connects: [] });

  let edgeActive = granted;
  let bIps: string[] = [];
  let aIps: string[] = [];

  const orgOf = (ws: string) => ({
    id: "org_acme",
    name: "Acme",
    managed: true,
    mode: "agent",
    allow_external_xshare: false,
    workspaces: [ws],
  });

  const placeOf = (st: string) => {
    if (st === a.id) {
      return {
        workspace: "ws_a",
        workspace_name: "Alpha",
        name: "alpha-1",
        org: orgOf("ws_a"),
        peers: [{ id: a.id, name: "alpha-1", ips: aIps }],
        controlled_workspaces: edgeActive
          ? [{ workspace: "ws_b", workspace_name: "Beta", peers: [{ id: b.id, name: "beta-1", version: "1.0.0", ips: bIps }] }]
          : [],
        inbound_controllers: [],
        grant_keys: grantKeys,
      };
    }
    return {
      workspace: "ws_b",
      workspace_name: "Beta",
      name: "beta-1",
      org: orgOf("ws_b"),
      peers: [{ id: b.id, name: "beta-1", ips: bIps }],
      controlled_workspaces: [],
      inbound_controllers: edgeActive
        ? [{ id: a.id, name: "alpha-1", workspace: "ws_a", workspace_name: "Alpha" }]
        : [],
      grant_keys: grantKeys,
    };
  };

  const relays = relay === "" ? [] : [relay];
  const p = await plane((st) => ({ relay_url: relay, relay_urls: relays, ...placeOf(st) }));
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(
      join(s.data, "mesh", "cloud.json"),
      JSON.stringify({ origin: p.origin, station: s.id, relay_url: relay, relay_urls: relays, revocations: [], ...placeOf(s.id) }),
    );
  }

  const env = (name: string) => ({
    PATH: binOf(`${name}-reply`),
    FAKE_OUT: fresh(`out-${name}`),
    FAKE_STATION: name,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const [sa, sb] = [await launch(a.data, a.app, env("alpha")), await launch(b.data, b.app, env("beta"))];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const owner = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const [pa, pb] = [await given("A's mesh port", () => sa.meshPort(), detail), await given("B's mesh port", () => sb.meshPort(), detail)];
  // (with a relay no address is told, as the cloud tells a controller none: the first dial is the relay's)
  if (relay === "") {
    aIps = [`127.0.0.1:${pa}`];
    bIps = [`127.0.0.1:${pb}`];
    p.push();
  }

  for (const [s, label] of [[a, "A"], [b, "B"]] as const) {
    await given(`${label} online at fake cloud`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
  }
  const edges = () => [
    (readJson(join(a.data, "mesh", "cloud.json"))?.controlled_workspaces ?? []) as { peers: { ips?: string[] }[] }[],
    (readJson(join(b.data, "mesh", "cloud.json"))?.inbound_controllers ?? []) as { id: string }[],
  ] as const;
  /// Grants or takes back A's control of B, as the console does, and waits until both stations keep it.
  const grant = async (on: boolean) => {
    edgeActive = on;
    p.push();
    await given(on ? "A sees B in controlled_workspaces" : "A cleared controlled_workspaces",
      () => { const [controlled] = edges(); return on ? controlled.length === 1 && (controlled[0]!.peers[0]?.ips ?? []).length === bIps.length : controlled.length === 0; }, detail);
    await given(on ? "B sees A in inbound_controllers" : "B cleared inbound_controllers",
      () => { const [, inbound] = edges(); return on ? inbound[0]?.id === a.id : inbound.length === 0; }, detail);
  };
  if (granted) await grant(true);

  const ownerA = (await openAdminConn(owner, a.id, `127.0.0.1:${pa}`, signMemberJwt("ws_a", owner.id()))).conn;
  const ownerB = (await openAdminConn(owner, b.id, `127.0.0.1:${pb}`, signMemberJwt("ws_b", owner.id()))).conn;

  const sessionOf = async (conn: Connection, data: string, title: string) => {
    const made = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, json({ runtime: "claude", profile: "p", title }));
    assert.equal(made.status, 200, made.body);
    const key = JSON.parse(made.body).key as string;
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    db.close();
    const port = await given("mcp port", () => readJson(join(data, "run", "mcp.json"))?.port ?? readJson(join(data, "run", "ports.json"))?.mcp ?? null, detail);
    return { key, token, port: port as number };
  };

  /// The room of a chat here: where its agent's files are.
  const roomOf = (data: string, key: string) => {
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const row = db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(key) as { workspace: string };
    db.close();
    return row.workspace;
  };
  return { a, b, pa, pb, detail, addon, owner, ownerA, ownerB, sessionOf, roomOf, grant, aIps, bIps };
}
