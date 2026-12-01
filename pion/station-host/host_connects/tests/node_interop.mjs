// Real Node <-> Pion bidirectional contract interop test:
// 1. Verifies Pion-signed `msg.post` GroupEvent byte-for-byte with real `station/src/group/event.ts` (`eventOf`, `verified`, `eventId`).
// 2. Signs a `msg.post` GroupEvent in Node and sends Node Comma `fs.write` (`content_base64`, `append`) + `fs.read` (`content_base64`, `size`, `eof`)
//    requests matching `station/src/device/tools.ts:286,298,303`.
// 3. Verifies Pion rejects 1-byte tampered Ed25519 signature, missing `content_base64`, and wrong workspace.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { eventId, eventOf, signEvent, signingKey, deviceOfKey, verified } from "../../../../station/src/group/event.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const pionc = process.env.PIONC || execFileSync("sh", ["pion/station/scripts/ensure-pionc.sh", "--print-path"], { cwd: repoRoot, encoding: "utf8" }).trim();

function runPion(extraArgs) {
  return execFileSync(pionc, ["run", "pion/station-host/host_connects/tests", "--", ...extraArgs], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function parseKv(out) {
  return Object.fromEntries(
    out.trim().split("\n").map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }),
  );
}

// 1. Pion -> Node: verify Pion-signed `msg.post` GroupEvent with real Node station/src/group/event.ts
const emitOut = runPion(["--interop-emit"]);
const lines = parseKv(emitOut);
assert.equal(lines.GROUP_POST_URL, "/events", "Pion Group outbound URL must be /events");
const pionEvent = eventOf(JSON.parse(lines.GROUP_EVENT));
assert.ok(pionEvent !== null, "Node eventOf() must accept Pion GroupEvent");
assert.equal(pionEvent.kind, "msg.post", "Pion Group post kind must be msg.post");
assert.equal(verified(pionEvent), true, "Node verified() must pass Ed25519 signature of Pion GroupEvent");
assert.equal(eventId(pionEvent), lines.GROUP_EVENT_ID, "Node eventId() must match Pion group_event_id()");
console.log("PASS: node_verified_pion_group_msg_post");

// 2. Node -> Pion: Node-signed `msg.post` + Node Comma fs.write(content_base64 + append) / fs.read(content_base64/size/eof)
const seedHex = createHash("sha256").update("node-interop-seed").digest("hex");
const key = signingKey(seedHex);
const nodeEv = signEvent(key, {
  space: "s_abcdef0123456789abcdef01",
  author: "m_node",
  device: deviceOfKey(key),
  dseq: 3,
  hlc: [1796140001000, 2],
  prev: lines.GROUP_EVENT_ID,
  topic: "lobby",
  kind: "msg.post",
  body: { text: "hello from node" },
});
assert.equal(verified(nodeEv), true, "Node self-check");

const reqWrite1 = JSON.stringify({
  op: "fs.write",
  id: "w1",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", content_base64: Buffer.from("hello ").toString("base64") },
});
const reqWrite2 = JSON.stringify({
  op: "fs.write",
  id: "w2",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", content_base64: Buffer.from("world!").toString("base64"), append: true },
});
const reqRead = JSON.stringify({
  op: "fs.read",
  id: "r1",
  context: { workspace: "ws-interop" },
  args: { path: "README.md", offset: 0, length: 64 },
});
const reqMissingB64 = JSON.stringify({
  op: "fs.write",
  id: "w-bad",
  context: { workspace: "ws-interop" },
  args: { path: "README.md" },
});
const reqBadWs = JSON.stringify({
  op: "fs.read",
  id: "r-bad-ws",
  context: { workspace: "ws-wrong" },
  args: { path: "README.md" },
});

const verOut = runPion(["--interop-verify", JSON.stringify(nodeEv), reqWrite1, reqWrite2, reqRead, reqMissingB64, reqBadWs]);
const vLines = parseKv(verOut);
assert.equal(vLines.VERIFIED_GROUP_ID, eventId(nodeEv), "Pion must verify and compute identical eventId for Node-signed msg.post");

const respW1 = JSON.parse(vLines.COMMA_RESP_0);
const respW2 = JSON.parse(vLines.COMMA_RESP_1);
const respRead = JSON.parse(vLines.COMMA_RESP_2);
const respMissing = JSON.parse(vLines.COMMA_RESP_3);
const respBadWs = JSON.parse(vLines.COMMA_RESP_4);

assert.deepEqual(respW1, { ok: true, result: { size: 6 } });
assert.deepEqual(respW2, { ok: true, result: { size: 12 } });
assert.deepEqual(respRead, {
  ok: true,
  result: { content_base64: Buffer.from("hello world!").toString("base64"), size: 12, eof: true },
});
assert.equal(respMissing.ok, false);
assert.equal(respMissing.error?.code, "invalid_request");
assert.equal(respBadWs.ok, false);
assert.equal(respBadWs.error?.code, "forbidden");
console.log("PASS: pion_verified_node_group_and_comma_fs_tools");

// 3. Tamper 1 byte of Node Ed25519 signature -> Pion MUST reject!
const lastByte = parseInt(nodeEv.sig.slice(-2), 16) ^ 0x01;
const tamperedEv = { ...nodeEv, sig: nodeEv.sig.slice(0, -2) + lastByte.toString(16).padStart(2, "0") };
const badSigRes = spawnSync(pionc, ["run", "pion/station-host/host_connects/tests", "--", "--interop-verify", JSON.stringify(tamperedEv), reqRead], {
  cwd: repoRoot,
  encoding: "utf8",
});
assert.notEqual(badSigRes.status, 0, "Pion must reject 1-byte tampered Ed25519 signature");
assert.match(badSigRes.stderr, /ed25519 signature/i, "Error must report ed25519 signature failure");
console.log("PASS: pion_rejected_tampered_ed25519_sig");
