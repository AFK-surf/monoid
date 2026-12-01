// Real Node <-> Pion bidirectional contract interop test:
// 1. Verifies Pion-signed GroupEvent byte-for-byte with real `station/src/group/event.ts` (`eventOf`, `verified`, `eventId`).
// 2. Signs a GroupEvent in Node and sends a Node CommaToolRequest (`{op, id, context, args}`) to Pion,
//    verifying Pion computes the identical `eventId` and returns Node-compatible `{ok: true, result}` / `{ok: false, error}`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

// 1. Pion -> Node: verify Pion-signed GroupEvent with real Node station/src/group/event.ts
const emitOut = runPion(["--interop-emit"]);
const lines = Object.fromEntries(
  emitOut.trim().split("\n").map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }),
);
assert.equal(lines.GROUP_POST_URL, "/events", "Pion Group outbound URL must be /events");
const pionEvent = eventOf(JSON.parse(lines.GROUP_EVENT));
assert.ok(pionEvent !== null, "Node eventOf() must accept Pion GroupEvent");
assert.equal(verified(pionEvent), true, "Node verified() must pass Ed25519 signature of Pion GroupEvent");
assert.equal(eventId(pionEvent), lines.GROUP_EVENT_ID, "Node eventId() must match Pion group_event_id()");
console.log("PASS: node_verified_pion_group_event");

// 2. Node -> Pion: Node-signed GroupEvent + Node CommaToolRequest ({op, id, context, args})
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
  kind: "post",
  body: { text: "hello from node" },
});
assert.equal(verified(nodeEv), true, "Node self-check");

const okCommaReq = JSON.stringify({
  op: "fs.read",
  id: "req-node-1",
  context: { workspace: "ws-interop", agent: "astra" },
  args: { path: "README.md" },
});
const verOut = runPion(["--interop-verify", JSON.stringify(nodeEv), okCommaReq]);
const vLines = Object.fromEntries(
  verOut.trim().split("\n").map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }),
);
assert.equal(vLines.VERIFIED_GROUP_ID, eventId(nodeEv), "Pion must compute identical eventId for Node-signed GroupEvent");
const commaOkResp = JSON.parse(vLines.COMMA_RESP);
assert.deepEqual(commaOkResp, { ok: true, result: { content: "pion-read:README.md" } }, "Pion Comma response must match Node {ok: true, result}");
console.log("PASS: pion_verified_node_group_and_comma_ok");

// 3. Node -> Pion wrong workspace refusal ({ok: false, error: {code: "forbidden", ...}})
const badWsReq = JSON.stringify({
  op: "fs.read",
  id: "req-node-2",
  context: { workspace: "ws-wrong" },
  args: { path: "README.md" },
});
const badOut = runPion(["--interop-verify", JSON.stringify(nodeEv), badWsReq]);
const bLines = Object.fromEntries(
  badOut.trim().split("\n").map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }),
);
const commaBadResp = JSON.parse(bLines.COMMA_RESP);
assert.equal(commaBadResp.ok, false);
assert.equal(commaBadResp.error?.code, "forbidden");
console.log("PASS: pion_rejected_wrong_workspace_comma_tool");
