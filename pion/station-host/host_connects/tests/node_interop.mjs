// What the Node station signed and kept, read by Pion, and what Pion signs, read by Node's rules:
// 1. A `msg.post` and a `msg.edit` (with `body.target`) Pion signed verify with node:crypto over the event's canonical text,
//    whose SHA-256 is its id.
// 2. A `msg.post` the Node station signed verifies in Pion, under the same event id.
// 3. Pion refuses one whose signature was changed by a bit.
// 4. WeChat `<data>/weixin-state.json`: Pion reads the file as Node's `WeixinState` wrote it and takes a poll in, then
//    reads what Node wrote after that, other scopes and fields left as they came (`weixin_state.pion`).
// The Node station's event and files were recorded from it, never written by hand.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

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

/// A string of it: the control characters JSON.stringify writes as `\b` and `\f` are `\u0008` and `\u000c`.
const canonicalString = (s) => JSON.stringify(s).replace(/\\(.)/g, (said, c) => (c === "b" ? "\\u0008" : c === "f" ? "\\u000c" : said));

/// Canonical JSON (AFK-surf/group core/src/im/canon.mbt): no space, an object's keys the shorter first, then by code unit.
function canonical(j) {
  if (Array.isArray(j)) return `[${j.map(canonical).join(",")}]`;
  if (typeof j === "string") return canonicalString(j);
  if (j === null || typeof j !== "object") return JSON.stringify(j);
  const keys = Object.keys(j).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${canonicalString(k)}:${canonical(j[k])}`).join(",")}}`;
}

/// What an event's device signs, and what its id is the SHA-256 of: all of it but the signature.
function signedText({ v, space, author, device, dseq, hlc, prev, topic, kind, enc, body }) {
  return canonical({ v, space, author, device, dseq, hlc, prev, topic, kind, enc, body });
}

const eventId = (e) => createHash("sha256").update(signedText(e)).digest("hex");

/// Whether the event is signed by the device it names (its Ed25519 public key).
function verified(e) {
  const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(e.device, "hex")]), format: "der", type: "spki" });
  return verify(null, Buffer.from(signedText(e), "utf8"), key, Buffer.from(e.sig, "hex"));
}

/// An event Pion made, with every field of the wire (`im/2`) as the Node station takes it.
function eventOf(json) {
  const e = JSON.parse(json);
  assert.deepEqual(Object.keys(e).sort(), ["author", "body", "device", "dseq", "enc", "hlc", "kind", "prev", "sig", "space", "topic", "v"]);
  assert.deepEqual([e.v, e.enc], [2, 0]);
  assert.ok(Number.isInteger(e.dseq) && e.dseq >= 1, "dseq is a whole number from 1");
  assert.ok(e.hlc.length === 2 && e.hlc.every((n) => Number.isSafeInteger(n) && n >= 0), "hlc is two whole numbers from 0");
  for (const k of ["space", "author", "device", "prev", "topic", "kind", "sig"]) assert.equal(typeof e[k], "string", k);
  assert.match(e.device, /^[0-9a-f]{64}$/);
  assert.match(e.sig, /^[0-9a-f]{128}$/);
  return e;
}

// 1. Pion -> Node: verify BOTH `msg.post` AND `msg.edit` (with `body.target`)
const emitOut = runPion(["--interop-emit"]);
const lines = parseKv(emitOut);
const pionPost = eventOf(lines.GROUP_EVENT);
assert.equal(pionPost.kind, "msg.post", "Pion Group post kind must be msg.post");
assert.equal(verified(pionPost), true, "node:crypto must pass the Ed25519 signature of Pion msg.post");
assert.equal(eventId(pionPost), lines.GROUP_EVENT_ID, "the canonical text's SHA-256 must match Pion group_event_id()");

const pionEdit = eventOf(lines.GROUP_EDIT_EVENT);
assert.equal(pionEdit.kind, "msg.edit", "Pion Group edit kind must be msg.edit");
assert.equal(pionEdit.prev, eventId(pionPost), "Pion edit prev must chain from post eventId");
assert.equal(pionEdit.body.target, eventId(pionPost), "Pion msg.edit body.target must equal post eventId");
assert.equal(verified(pionEdit), true, "node:crypto must pass the Ed25519 signature of Pion msg.edit");
assert.equal(eventId(pionEdit), lines.GROUP_EDIT_ID, "the canonical text's SHA-256 must match Pion edit eventId");
console.log("PASS: node_verified_pion_msg_post_and_edit");

// 2. Node -> Pion: a `msg.post` the Node station signed, and the id it gave it
const nodeEv = {
  space: "s_abcdef0123456789abcdef01",
  author: "m_node",
  device: "1b3f90250af637ec4ab6b1dbad2c8c1762c4cc245277abec3bbcd59a455b5afb",
  dseq: 3,
  hlc: [1796140001000, 2],
  prev: "0ed4035f38b861240329afd78c32d12810204350eaeef186c2d3b97e6f0a132a",
  topic: "lobby",
  kind: "msg.post",
  body: {"text": "hello from node"},
  v: 2,
  enc: 0,
  sig: "b9dbcc4263aac9076c95a89a23589d7949a2eaf64ae7b2112ad094148b7e698b3732c355ee9117d920c4237dddced676889949cd56be1fae1695a1fa159ca20d",
};
const nodeEvId = "f5e5cab26bf7e0dd64c6de2131ceb58c6fb1c26c4ae0187a78013ea5152c25f2";

const vLines = parseKv(runPion(["--interop-verify", JSON.stringify(nodeEv)]));
assert.equal(vLines.VERIFIED_GROUP_ID, nodeEvId, "Pion must verify and compute identical eventId for Node-signed msg.post");
console.log("PASS: pion_verified_node_group_event");

// 3. Tamper 1 byte of Node Ed25519 signature -> Pion MUST reject!
const lastByte = parseInt(nodeEv.sig.slice(-2), 16) ^ 0x01;
const tamperedEv = { ...nodeEv, sig: nodeEv.sig.slice(0, -2) + lastByte.toString(16).padStart(2, "0") };
const badSigRes = spawnSync(pionc, ["run", "pion/station-host/host_connects/tests", "--", "--interop-verify", JSON.stringify(tamperedEv)], {
  cwd: repoRoot,
  encoding: "utf8",
});
assert.notEqual(badSigRes.status, 0, "Pion must reject 1-byte tampered Ed25519 signature");
assert.match(badSigRes.stderr, /ed25519 signature/i, "Error must report ed25519 signature failure");
console.log("PASS: pion_rejected_tampered_ed25519_sig");

// 4. WeChat state both ways through one <data>/weixin-state.json.
const wxData = mkdtempSync(join(tmpdir(), "weixin-state-interop-"));
try {
  const wxConnect = {
    id: "wx-interop",
    kind: "weixin",
    workspace: "ws-interop",
    weixin: { token: "tok-interop", botId: "bot@im.bot", userId: "owner@im.wechat", registration: "reg-1" },
  };
  // The binding's key and the file as the Node station wrote them.
  const wxFile = join(wxData, "weixin-state.json");
  const wxScope = "ws-interop|bot@im.bot|reg-1";
  const before = {
    "other|b|x": {"cursor": "other-cursor", "contextTokens": {}, "threads": {}, "seenIds": ["other-1"]},
    "ws-interop|bot@im.bot|reg-1": {"cursor": "node-cursor", "contextTokens": {"owner@im.wechat": "node-ctx"}, "threads": {"owner@im.wechat": "node-thread"}, "seenIds": ["m1"]},
  };
  writeFileSync(wxFile, JSON.stringify(before), { mode: 0o600 });

  const body = JSON.stringify({
    ret: 0,
    get_updates_buf: "pion-cursor",
    msgs: [
      { message_id: "m1", from_user_id: "owner@im.wechat", message_type: 1, item_list: [{ type: 1, text_item: { text: "seen" } }] },
      { message_id: "m2", from_user_id: "owner@im.wechat", message_type: 1, context_token: "pion-ctx", item_list: [{ type: 1, text_item: { text: "new" } }] },
    ],
  });
  const wx = parseKv(runPion(["--weixin-state", wxData, JSON.stringify(wxConnect), body]));
  assert.equal(wx.KEY, wxScope, "Pion weixin_state_key must equal Node weixinStateKey");
  assert.equal(wx.CURSOR, "node-cursor", "Pion must read Node's cursor");
  assert.equal(wx.CONTEXT, "node-ctx", "Pion must read Node's contextTokens");
  assert.equal(wx.THREAD, "node-thread", "Pion must read Node's threads");
  assert.equal(wx.SEEN, "m1", "Pion must read Node's seenIds");
  assert.equal(wx.DELIVERED, "node-thread", "Pion must deliver once, Node's seen id skipped, into Node's thread");

  const after = JSON.parse(readFileSync(wxFile, "utf8"));
  assert.deepEqual(after[wxScope], { cursor: "pion-cursor", contextTokens: { "owner@im.wechat": "pion-ctx" }, threads: { "owner@im.wechat": "node-thread" }, seenIds: ["m1", "m2"] });
  assert.deepEqual(after["other|b|x"], before["other|b|x"], "Pion must keep other scopes as they came");
  assert.deepEqual(Object.keys(after[wxScope]), ["cursor", "contextTokens", "threads", "seenIds"]);
  // The Node station took that file up and marked one more message seen: the file as it wrote it then.
  const nodeWrote = {
    "other|b|x": {"cursor": "other-cursor", "contextTokens": {}, "threads": {}, "seenIds": ["other-1"]},
    "ws-interop|bot@im.bot|reg-1": {"cursor": "pion-cursor", "contextTokens": {"owner@im.wechat": "pion-ctx"}, "threads": {"owner@im.wechat": "node-thread"}, "seenIds": ["m1", "m2", "m3"]},
  };
  writeFileSync(wxFile, JSON.stringify(nodeWrote), { mode: 0o600 });
  const wx2 = parseKv(runPion(["--weixin-state", wxData, JSON.stringify(wxConnect), JSON.stringify({ ret: 0, get_updates_buf: "", msgs: [] })]));
  assert.equal(wx2.CURSOR, "pion-cursor");
  assert.equal(wx2.SEEN, "m1,m2,m3", "Pion must read what Node wrote after it");
  console.log("PASS: weixin_state_node_pion_both_ways");
} finally {
  rmSync(wxData, { recursive: true, force: true });
}
