// scratch, never merged: a member's terminal in the station that the real installer put here, over its restarts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAddon } from "../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./e2e/member-door.ts";
const [mode, data, exe, native, at, keep] = process.argv.slice(2);
const sleep = (ms) => new Promise((go) => setTimeout(go, ms));
const id = execFileSync(exe, ["id", "--data", data], { encoding: "utf8" }).trim();
const kept = mode === "keys" ? { secret: randomBytes(32).toString("hex") } : JSON.parse(readFileSync(keep, "utf8"));
const device = await loadAddon([native]).bind({ secretKey: Buffer.from(kept.secret, "hex"), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
if (mode === "keys") {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:1", station: id, workspace: "w1", workspace_name: "Home", name: "installed", relay_url: "", relay_urls: [], grant_keys: grantKeys, peers: [{ id, name: "installed", ips: [] }], revocations: [] }));
  writeFileSync(keep, JSON.stringify({ ...kept, jwt: signMemberJwt("w1", device.id(), "owner") }));
  process.exit(0);
}
let door;
for (let i = 0; !door; i++) try { const d = await Promise.race([openAdminConn(device, id, at, kept.jwt), sleep(8000).then(() => { throw new Error("no answer in 8 s"); })]); assert.ok(d.helloReply.ok, JSON.stringify(d.helloReply)); door = d; }
catch (e) { if (i > 10) throw e; await sleep(2000); }
const list = async () => JSON.parse((await adminRaw(door.conn, "GET", "/terminals", {})).body.toString("utf8")).terminals;
const stream = await door.conn.openBi();
await writeLine(stream, { method: "POST", path: `/admin/api/terminals/${kept.term ?? "new"}/view`, headers: {}, terminal: { cols: 120, rows: 30, taken: true } });
const reader = new LineReader(stream);
const head = await Promise.race([reader.line(), sleep(40000).then(() => ({ status: "none in 40 s" }))]);
if (head.status !== 200) { console.log(`TERMINAL DID NOT OPEN: ${head.status} ${typeof head.status === "number" ? (await reader.rest()).toString("utf8") : ""}`); process.exit(3); }
const mark = randomBytes(3).toString("hex");
const line = Buffer.from(`'ter' + "minal-$PID-" + '${mark}'\r`), frame = Buffer.alloc(5); frame[0] = 16; frame.writeUInt32BE(line.length, 1);
await stream.write(Buffer.concat([frame, line]));
let seen = "", got; const till = Date.now() + 60000;
while (!(got = seen.match(new RegExp(`terminal-(\\d+)-${mark}`)))) { const c = await Promise.race([reader.chunk(), sleep(till - Date.now()).then(() => null)]); if (!c) { console.log("TERMINAL SAID NOTHING:", JSON.stringify(seen.slice(-400))); process.exit(4); } seen += c.toString("utf8"); }
if (mode === "open") { const all = await list(); assert.equal(all.length, 1); writeFileSync(keep, JSON.stringify({ ...kept, term: all[0].id })); }
console.log(`SHELL ${got[1]}`);
process.exit(0);
