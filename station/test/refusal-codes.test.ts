// What a refused request is answered with: its words in `error` and their code in `errorCode` (plan §8.2). A refusal a
// person causes says the code's words in the requester's language; a protocol's keeps its English as the cause beside a
// generic code by status (§8.4); a `Said`'s code passes through.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { type Request, Refused, codedError, error, genericError, genericRefusal, input, refuse, refusedAnswer, thrownAnswer } from "../src/api/request.ts";
import { Said, langOf, tr } from "../src/ops/i18n.ts";
import { type NoticeArg, type NoticeCode, code, errorCodeOf, genericCode, relayedCode, render, wordsIn } from "../src/ops/notice-code.ts";
import { whyCode } from "../src/vault/crypto.ts";
import { Refused as PeerRefused } from "../src/mesh/bus.ts";
import { Store } from "../src/store/store.ts";
import { codeProblems } from "./notice-code-check.ts";

const member = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const viewer = { ...member, role: "viewer" };
const readers: any = { names: new Map(), read: async () => "{}" };

const said = (a: { status: number; body: unknown }) => [a.status, JSON.parse(String(a.body))] as const;

function rig() {
  const store = Store.open(":memory:", null);
  const chat = store.openThread("ember", "CHAT", "1.1", null, "a@x");
  // (a part's route that refuses by throwing: answered by the admin API itself)
  const parts: any = {
    mayView: () => false,
    cardChoiceOf: () => undefined,
    allRoutes: () => [{ method: "POST", pattern: /^\/thrown$/, handle: async (r: Request) => {
      input(r);
      throw refuse(r.lang, 409, "station.refused.readOnly");
    } }],
  };
  const admin = new Admin(readers, { store, parts });
  const ask = async (who: typeof member, method: string, path: string, body: string, lang: Request["lang"] = "en") =>
    said(await admin.handle({ method, path, query: [], headers: {}, body: Buffer.from(body), viewer: who, lang }));
  return { chat, ask };
}

test("a refusal a person causes is said in their language beside its code", async () => {
  const { ask } = rig();
  for (const lang of ["en", "zh", "ja"] as const) {
    const [status, body] = await ask(viewer, "POST", "/sessions", "{}", lang);
    assert.equal(status, 403);
    assert.deepEqual(body, { error: tr(lang, "station.refused.readOnly"), errorCode: { key: "station.refused.readOnly" } });
    assert.deepEqual(codeProblems(body.errorCode), []);
  }
});

test("a protocol's refusal keeps its English beside the generic code of its status", async () => {
  const { chat, ask } = rig();
  // (a route that answers its own refusals)
  assert.deepEqual(await ask(member, "PUT", `/threads/${chat.id}/read`, "{"), [400, { error: "invalid JSON", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
  // (a route that lets them through: the admin API answers them)
  assert.deepEqual(await ask(member, "POST", "/thrown", "{"), [400, { error: "invalid JSON", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
  assert.deepEqual(await ask(member, "POST", "/thrown", "{}"), [409, { error: tr("en", "station.refused.readOnly"), errorCode: { key: "station.refused.readOnly" } }]);
});

test("the bytes Pion answers too (pion/station-main station_api refusal_code_test.pion)", () => {
  assert.equal(String(genericError(400, "invalid JSON").body), '{"error":"invalid JSON","errorCode":{"key":"station.refused.badRequest","args":{"status":400}}}');
  assert.equal(String(codedError("en", 403, "station.refused.readOnly").body), `{"error":"Read-only members can't change this station; ask a workspace admin","errorCode":{"key":"station.refused.readOnly"}}`);
});

test("the generic code of each status", () => {
  const keys: [number, string][] = [
    [400, "badRequest"], [422, "badRequest"], [401, "forbidden"], [403, "forbidden"], [404, "notFound"], [410, "notFound"],
    [409, "conflict"], [412, "conflict"], [413, "tooLarge"], [408, "busy"], [429, "busy"], [503, "busy"],
    [501, "notImplemented"], [500, "failed"], [502, "failed"], [418, "badRequest"],
  ];
  for (const [status, name] of keys) {
    const c = genericCode(status);
    assert.equal(c.key, `station.refused.${name}`, String(status));
    assert.deepEqual(codeProblems(c), [], String(status));
  }
  assert.deepEqual(genericCode(413), { key: "station.refused.tooLarge" });
  assert.deepEqual(genericCode(404, { method: "GET", path: "/nope" }), { key: "station.refused.noRoute", args: { method: "GET", path: "/nope" } });
  assert.deepEqual(genericCode(400, { method: "GET", path: "/nope" }), { key: "station.refused.badRequest", args: { status: 400 } });
});

test("answers made of a refusal carry its code, and only a valid one", () => {
  assert.deepEqual(said(codedError("ko", 403, "station.refused.readOnly")), [403, { error: tr("ko", "station.refused.readOnly"), errorCode: { key: "station.refused.readOnly" } }]);
  assert.deepEqual(said(genericError(503, "read cancelled")), [503, { error: "read cancelled", errorCode: { key: "station.refused.busy", args: { status: 503 } } }]);
  // (one a client would not take: stopped on in tests, dropped in a release with its words still sent)
  assert.throws(() => error(400, "x", { key: "station.refused.nope" }), /a client would not take/);
  assert.throws(() => error(400, "x", { key: "station.refused.badRequest" }), /a client would not take/);
  const strict = process.env.STILLFAIL_STRICT_CODES;
  delete process.env.STILLFAIL_STRICT_CODES;
  try {
    assert.deepEqual(said(error(400, "x", { key: "station.refused.nope" })), [400, { error: "x" }]);
    assert.deepEqual(said(error(400, "x", { key: "station.refused.badRequest" })), [400, { error: "x" }]);
  } finally {
    process.env.STILLFAIL_STRICT_CODES = strict;
  }
  const r = genericRefusal(409, "busy elsewhere", { noCache: true });
  assert.equal(refusedAnswer(r).noCache, true);
  assert.deepEqual(said(refusedAnswer(r)), [409, { error: "busy elsewhere", errorCode: { key: "station.refused.conflict", args: { status: 409 } } }]);
  // (a refusal made before codes: its words alone, as before)
  assert.deepEqual(said(refusedAnswer(new Refused(400, "old words"))), [400, { error: "old words" }]);
  assert.equal(refuse("zh", 403, "station.refused.readOnly").message, tr("zh", "station.refused.readOnly"));
});

test("a thrown Said or peer refusal passes its code through", () => {
  const c = code("station.refused.readOnly");
  assert.deepEqual(said(thrownAnswer(new Said(c, "en"), 409)), [409, { error: tr("en", "station.refused.readOnly"), errorCode: c }]);
  assert.deepEqual(said(thrownAnswer(new PeerRefused("there", c, true), 409)), [409, { error: "there", errorCode: c }]);
  assert.equal(new PeerRefused("there", c, true).code, c);
  // (a plain error is its cause beside the generic code of its status: a catch-all keeps a code a thrown error has)
  assert.deepEqual(said(thrownAnswer(new Error("boom"))), [500, { error: "boom", errorCode: genericCode(500) }]);
  assert.equal(errorCodeOf(Object.assign(new Error("x"), { errorCode: { key: "station.refused.nope" } })), undefined);
});

/// The bodies Node and Pion both answer for one refusal, with its args given out of the order of the key's words (each
/// side orders them itself), in several languages: station/test/refusal-bodies.json, which Pion's
/// station_main refusal_bodies_test.pion reads too.
test("a refusal's body is the same bytes Pion answers, whatever order its args are given in", () => {
  const { cases } = JSON.parse(readFileSync(new URL("./refusal-bodies.json", import.meta.url), "utf8")) as {
    cases: { key: string; args: [string, NoticeArg][]; lang: string; status: number; body: string }[];
  };
  assert.ok(cases.length >= 10);
  for (const c of cases) {
    const answer = codedError(langOf(c.lang), c.status, c.key, Object.fromEntries(c.args));
    assert.equal(answer.status, c.status);
    assert.equal(answer.body.toString(), c.body, `${c.key} in ${c.lang}`);
  }
});

/// Another station's refusal relayed: its code within words naming that station, or, where that would be deeper than a
/// client takes (or the name too long), the code bare; the same bytes as Pion's station_ops `notice_relayed`
/// (refusal_bodies_test.pion reads the same cases).
test("a relayed refusal names the other station, and a code too deep to nest is passed on bare", () => {
  const { relayed } = JSON.parse(readFileSync(new URL("./refusal-bodies.json", import.meta.url), "utf8")) as {
    relayed: { station: string; why: NoticeCode; code: string }[];
  };
  assert.ok(relayed.length >= 4);
  for (const c of relayed) assert.equal(JSON.stringify(relayedCode(c.station, c.why)), c.code, c.station.slice(0, 20));
});

/// A core from before codes matches the station's English for some refusals (client/core-ts at 63871a891d:
/// views/vault.ts `requestGone` and `.includes("is not in the lock")`, views/projects.ts `isTasksRefusal`): each keeps
/// that English as `error` in every language, its code beside it for a new core (ops/notice-code.ts `OLD_CORE_ENGLISH`).
test("the refusals an older core matches by their English keep it in every language", () => {
  const requestGone = (m: string) => /^no such .*request\b/i.test(m) || /^the request is (?:granted|denied|expired|withdrawn)\b/i.test(m);
  const tasks = /rig|tasks/i;
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as const) {
    const said = (a: ReturnType<typeof codedError>) => JSON.parse(a.body.toString()) as { error: string; errorCode: NoticeCode };
    const member = said(codedError(lang, 400, "station.refused.vault.memberNotInLock", { member: "ann@example.com" }));
    assert.ok(member.error.includes("is not in the lock"), `${lang}: ${member.error}`);
    assert.deepEqual(member.errorCode, { key: "station.refused.vault.memberNotInLock", args: { member: "ann@example.com" } });
    for (const key of ["gone", "granted", "denied", "expired", "withdrawn"]) {
      const c = code(`station.refused.request.${key}`);
      assert.ok(requestGone(said(codedError(lang, 409, c.key)).error), `${lang} ${key}`);
      // (as a vault decision's route says a `Why`, and as a refusal thrown with the requester's language)
      assert.ok(requestGone(wordsIn({ text: render(c), code: c }, lang)), `${lang} ${key} wordsIn`);
      assert.ok(requestGone(refuse(lang, 409, c.key).message), `${lang} ${key} refuse`);
    }
    const rig = said(codedError(lang, 403, "station.refused.rig.tasksOnly"));
    assert.ok(tasks.test(rig.error), `${lang}: ${rig.error}`);
    // (views/xshare.ts `another chat of this agent`, views/vault.ts replace recovery's root gone)
    for (const [key, english] of [
      ["station.refused.xshare.otherShared", "another chat of this agent"],
      ["station.refused.vault.keyDeviceGone", "not an app device in the lock"],
      ["station.refused.vault.signerGone", "signed by one of its owner's devices in the lock"],
    ]) {
      const kept = said(codedError(lang, 409, key));
      assert.ok(kept.error.includes(english), `${lang} ${key}: ${kept.error}`);
      assert.deepEqual(kept.errorCode, { key });
    }
    // (any other key is said in the requester's language)
    assert.equal(said(codedError(lang, 403, "station.refused.readOnly")).error, tr(lang, "station.refused.readOnly"));
  }
  // (the vault's validator: the rules' own words, coded by whyCode, kept as they are)
  assert.deepEqual(whyCode("member eve is not in the lock"), { key: "station.refused.vault.memberNotInLock", args: { member: "eve" } });
  assert.deepEqual(whyCode("the box certificate's device is not an app device in the lock"), { key: "station.refused.vault.keyDeviceGone" });
  assert.deepEqual(whyCode("a vault is signed by one of its owner's devices in the lock"), { key: "station.refused.vault.signerGone" });
});
