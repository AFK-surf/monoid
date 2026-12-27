// A station in a workspace of its own and its owner's device asking it over the mesh, as an app does: the routes the
// station's own local door does not serve (accounts' checks and sign-ins). Used by the blackbox-http suites.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { given, launch, plane, readJson, type stationDir } from "./fault-replica-retire-harness.ts";

/// Every runtime, as a core that knows them all says: one not named is kept from its answers.
const RUNTIMES = "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot,kiro,fx";

/// Starts `a`'s station and opens its owner's door; `ask` answers `{ status, text, json }`, in `lang`.
export async function launchOwned(a: ReturnType<typeof stationDir>, env: Record<string, string>, lang: string) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const station = await launch(a.data, a.app, { STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...env });
  const stop = async () => { await ep.close(); await station.stop(); };
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "lin@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, route: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, route, { "content-type": "application/json", "stillfail-lang": lang, "stillfail-runtimes": RUNTIMES, ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    return { ask, err: station.err, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
