// What a station leaves to the client to say (station/src/read: it gives no words of its own any more), said here in
// this device's language: a chat's name by what names it and a last message that only quotes (chat-row.ts `worded`),
// the local page's admin as an author, a refusal given by the key of its words, a call's result in its script's output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { worded } from "../src/chat-row.ts";
import { authorNameOf } from "../src/entries.ts";
import { presentHistory } from "../src/history.ts";
import { setCurrent, t } from "../src/i18n.ts";
import { outboxHeld } from "../src/looks.ts";
import { errorSaid, noRoute, refusedWith } from "../src/notice-code.ts";
import { httpError } from "../src/station/requests.ts";
import { rootGone } from "../src/views/vault.ts";

const words = { untitled: "New chat", directMessage: "Direct message", quotedOnly: "Quoted a message", admin: "Admin" };

test("a station's row in the client's words: named by what names it, a quote-only last message and the local admin said", () => {
  const row = {
    id: "k", title: "", named: { thread: { surface: "ember", channel: "CHAT", title: null, autoTitle: null }, firstText: null, channelName: null },
    last: { seq: 1, authorKind: "person", author: "local", authorName: null, text: "", quotedOnly: true },
  };
  assert.deepEqual(worded(row, words), { id: "k", title: "New chat", last: { seq: 1, authorKind: "person", author: "local", authorName: "Admin", text: "Quoted a message" } });
  // A Slack direct message with nothing said, a thread named by its first line, a given name.
  const dm = { title: "", named: { thread: { surface: "slack:T", channel: "D1", title: null, autoTitle: null }, firstText: null, channelName: null } };
  assert.equal(worded(dm, words).title, "Direct message");
  const first = { title: "", named: { thread: { surface: "slack:T", channel: "C1", title: null, autoTitle: null }, firstText: "<@U1> deploy  it\nmore", channelName: null } };
  assert.equal(worded(first, words).title, "deploy it");
  assert.equal(worded({ title: "", named: { thread: { surface: "ember", title: " Plan ", autoTitle: null } } }, words).title, "Plan");
  // A row a station from before worded itself: as it is.
  const before = { id: "k", title: "新对话", last: { author: "x", authorKind: "person", authorName: "Ann", text: "hi" } };
  assert.deepEqual(worded(before, words), before);
});

test("the local page's admin is named here; anyone a station names, as it names them", () => {
  setCurrent("en");
  assert.equal(authorNameOf("person", "local", null), t("station.author.admin"));
  assert.equal(authorNameOf("person", "local", "Named"), "Named");
  assert.equal(authorNameOf("agent", "local", null), null);
  assert.equal(authorNameOf("person", "ann@x", null), null);
  assert.equal(authorNameOf("person", "slack:comma:Comma", "slack:comma:Comma"), "Comma");
  assert.equal(authorNameOf("person", "slack:comma:Default workspace", "slack:comma:Default workspace"), "Default workspace");
  assert.equal(authorNameOf("person", "slack:team:U1", "Una"), "Una");
  assert.equal(authorNameOf("person", "slack:team:", "slack:team:"), "slack:team:");
  assert.equal(authorNameOf("person", "slack:only", "slack:only"), "slack:only");
});

test("a refusal by the key of its words is said in this device's language; any other as the station said it", () => {
  setCurrent("zh");
  assert.equal(httpError(403, { error: "station.files.outside" }).message, t("station.files.outside"));
  assert.notEqual(t("station.files.outside"), "station.files.outside");
  assert.equal(httpError(400, { error: "after must be an integer" }).message, "after must be an integer");
  setCurrent("en");
  assert.equal(httpError(404, { error: "station.files.notFound" }).message, "No such file");
});

test("a call's result in its script's output is said in this device's words", () => {
  setCurrent("en");
  const h = presentHistory({ timeline: [
    { kind: "tool_call", text: "{}", tool: "shell", callId: "e1#0" },
    { kind: "tool_result", text: "", ok: true, callId: "e1#0", inScript: true },
  ] }, { threads: [], members: [], slack: [], stations: new Map() } as never);
  assert.ok(JSON.stringify(h).includes(t("station.transcript.inScriptOutput")));
});

test("a refusal's code is said in this device's language, with the station's text kept as its cause", () => {
  const errorCode = { key: "station.refused.noRoute", args: { method: "GET", path: "/x" } };
  setCurrent("zh");
  const zh = httpError(404, { error: "no route GET /x", errorCode, code: "vault_refused" });
  assert.equal(zh.message, t("station.refused.noRoute", { method: "GET", path: "/x" }));
  assert.ok(zh.message.includes("GET /x") && /[一-鿿]/u.test(zh.message));
  assert.deepEqual([zh.code, zh.status, zh.coded, zh.cause], ["vault_refused", 404, errorCode, "no route GET /x"]);
  // (what the call replies with has the words alone: the code stays in memory)
  assert.deepEqual(zh.toJSON(), { code: "vault_refused", message: zh.message, status: 404 });
  setCurrent("en");
  assert.equal(httpError(404, { error: "no route GET /x", errorCode }).message, "This station doesn't know this request (GET /x); update it");
  assert.equal(httpError(503, { errorCode: { key: "station.refused.busy", args: { status: 503 } } }).message, "This station is busy; try again shortly (503)");
  // A telemetry cause is not a reason to date the words a person reads (core `stamped`): a refusal below 500 is not.
  const refused = httpError(409, { error: "x", errorCode: { key: "station.refused.conflict", args: { status: 409 } } });
  refused.stamped(0, 0);
  assert.equal(refused.at, undefined);
});

test("a code not valid whole is not used: the refusal is the station's text, as before codes", () => {
  setCurrent("en");
  for (const errorCode of [
    { key: "station.refused.nowhere" },
    { key: "core-views.refused.stationNotConnected" },
    { key: "station.refused.busy" },
    { key: "station.refused.busy", args: { status: 503, more: 1 } },
    { key: "station.refused.tooLarge", failed: false },
    "station.refused.tooLarge",
    null,
  ]) {
    const e = httpError(500, { error: "the station's words", errorCode });
    assert.equal(e.message, "the station's words");
    assert.equal(e.coded, undefined);
  }
  assert.equal(httpError(500, { errorCode: { key: "station.refused.nowhere" } }).message, t("station.core.requestFailed", { status: 500 }));
});

test("a station's no-route and refusals are known by their key, and by their text where a station from before codes said it", () => {
  setCurrent("en");
  const keyed = httpError(404, { error: "x", errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: "/presets/kept" } } });
  assert.ok(noRoute(keyed));
  assert.ok(noRoute(httpError(404, { error: "no route GET /presets/kept" })));
  assert.ok(!noRoute(httpError(404, { error: "no such chat" })));
  assert.ok(!noRoute(httpError(404, { error: "no route GET /x", errorCode: { key: "station.refused.notFound", args: { status: 404 } } })));
  const gone = httpError(409, { error: "x", code: "vault_refused", errorCode: { key: "station.refused.request.gone" } });
  assert.ok(refusedWith(gone, "station.refused.request.denied", "station.refused.request.gone"));
  assert.ok(!refusedWith(gone, "station.refused.request.denied"));
  assert.ok(!refusedWith(httpError(409, { error: "the request is granted" }), "station.refused.request.granted"));
  const member = httpError(400, { error: "x", code: "vault_invalid", errorCode: { key: "station.refused.vault.memberNotInLock", args: { member: "carol" } } });
  assert.ok(refusedWith(member, "station.refused.vault.memberNotInLock"));
  assert.ok(member.message.includes("carol"));
  assert.ok(refusedWith(httpError(403, { errorCode: { key: "station.refused.rig.tasksOnly" } }), "station.refused.rig.tasksOnly"));
});

test("a replaced vault's root not in the station's lock is known by its key, and by its English from a station before codes", () => {
  setCurrent("zh");
  for (const [key, english] of [
    ["station.refused.vault.keyDeviceGone", "the box certificate's device is not an app device in the lock"],
    ["station.refused.vault.signerGone", "a vault is signed by one of its owner's devices in the lock"],
  ]) {
    // (a coded station keeps the English in `error` for older cores; this core says the key, the English its cause)
    const coded = httpError(400, { error: english, errorCode: { key }, code: "vault_invalid" });
    assert.ok(!coded.message.includes(english));
    assert.ok(rootGone(coded));
    assert.ok(rootGone(httpError(400, { error: english, code: "vault_invalid" })));
    assert.ok(!rootGone(httpError(400, { error: english, errorCode: { key }, code: "vault_conflict" })));
  }
  assert.ok(!rootGone(httpError(400, { error: "the vault's signature is invalid", errorCode: { key: "station.refused.badRequest", args: { status: 400 } }, code: "vault_invalid" })));
});

test("a failed message keeps its refusal's code and says it in the language read in then, its words where it has none", () => {
  const errorCode = { key: "station.refused.request.expired" };
  const kept = { id: "m1", state: "failed", error: "the request is expired", errorCode, final: true };
  setCurrent("en");
  assert.deepEqual(errorSaid(kept), { id: "m1", state: "failed", error: t("station.refused.request.expired"), final: true });
  setCurrent("zh");
  const zh = errorSaid(kept);
  assert.equal(zh.error, t("station.refused.request.expired"));
  assert.ok(/[一-鿿]/u.test(zh.error as string));
  assert.ok(!("errorCode" in zh));
  // one kept before codes, and one whose code is not valid: as written
  const before = { id: "m2", state: "failed", error: "Not found" };
  assert.equal(errorSaid(before), before);
  assert.deepEqual(errorSaid({ ...before, errorCode: { key: "station.refused.nowhere" } }), before);
  // a message sent again leaves its failure out whole
  assert.deepEqual(outboxHeld([{ ...kept, unreached: true, final: undefined }]).map((m) => "errorCode" in m || "error" in m), [false]);
});
