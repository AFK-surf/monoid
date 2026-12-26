// The refusal codes' own rules (not a route's; the catalog's: refusal-catalog.test.ts): what an answer
// builder does with a code, and the two catch-alls (`thrownAnswer`, `thrownRefusal`), which pass on a code an error
// carries and make none (a person-caused refusal never gets a "update the app" hint from a generic one).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Refused, error, genericRefusal, refusedAnswer, thrownAnswer, thrownRefusal } from "../src/api/request.ts";
import { Said } from "../src/ops/i18n.ts";
import { CodedRefusal, code, errorCodeOf, genericCode, validCode } from "../src/ops/notice-code.ts";
import { INVALID_CODES } from "./refusal-fixtures.ts";

const said = (a: { status: number; body: unknown }) => [a.status, JSON.parse(String(a.body))] as const;

test("T4: a code a client would not take is a thrown bug under STILLFAIL_STRICT_CODES, and dropped without it", () => {
  const was = process.env.STILLFAIL_STRICT_CODES;
  try {
    process.env.STILLFAIL_STRICT_CODES = "1";
    assert.throws(() => error(400, "x", { key: "station.refused.nope" }), /a client would not take/);
    // (a key whose words name `status`, given none)
    assert.throws(() => error(400, "x", { key: "station.refused.badRequest" }), /a client would not take/);
    delete process.env.STILLFAIL_STRICT_CODES;
    assert.deepEqual(said(error(400, "x", { key: "station.refused.nope" })), [400, { error: "x" }]);
    assert.deepEqual(said(error(400, "x", { key: "station.refused.badRequest" })), [400, { error: "x" }]);
  } finally {
    if (was === undefined) delete process.env.STILLFAIL_STRICT_CODES;
    else process.env.STILLFAIL_STRICT_CODES = was;
  }
  assert.deepEqual(said(error(400, "x", code("station.refused.badRequest", { status: 400 }))), [400, { error: "x", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
});

test("T5 (R2): thrownAnswer and thrownRefusal pass on the code an error carries and make none", () => {
  // no code: text alone, the status given
  assert.equal(String(thrownAnswer(new Error("x"), 500).body), '{"error":"x"}');
  assert.deepEqual(said(thrownAnswer(new Error("x"), 409)), [409, { error: "x" }]);
  // (a thrown non-Error has no message: `{}` as before codes, never `String(e)`)
  assert.equal(String(thrownAnswer("plain").body), "{}");
  assert.equal(String(thrownAnswer({}, 400).body), "{}");
  // a Said: its words, its code
  const runtime = new Said(code("station.runtime.disabled", { runtime: "Claude Code" }), "ja");
  assert.deepEqual(said(thrownAnswer(runtime, 400)), [400, { error: runtime.message, errorCode: { key: "station.runtime.disabled", args: { runtime: "Claude Code" } } }]);
  // a Said made of no code (a program from before codes): text alone
  assert.deepEqual(said(thrownAnswer(new Said(null, "en", "words"), 400)), [400, { error: "words" }]);
  // a CodedRefusal: its text, its code; one whose code a client would not take: text alone
  assert.deepEqual(said(thrownAnswer(new CodedRefusal("gone", { errorCode: code("station.refused.chat.gone") }), 400)), [400, { error: "gone", errorCode: { key: "station.refused.chat.gone" } }]);
  assert.equal(errorCodeOf(new CodedRefusal("gone", { errorCode: { key: "station.refused.nope" } })), undefined);
  assert.deepEqual(said(thrownAnswer(new CodedRefusal("gone", { errorCode: { key: "station.refused.nope" } }), 400)), [400, { error: "gone" }]);
  // a Refused keeps its own status and code, whatever status is asked
  const refused = genericRefusal(413, "request too large");
  assert.deepEqual(said(thrownAnswer(refused, 500)), [413, { error: "request too large", errorCode: { key: "station.refused.tooLarge" } }]);
  assert.deepEqual(said(refusedAnswer(new Refused(404, "no"))), [404, { error: "no" }]);

  // thrownRefusal: a Refused as it is; any other under the status given, its code kept
  assert.equal(thrownRefusal(refused, 400), refused);
  const plain = thrownRefusal(new Error("boom"), 400);
  assert.deepEqual([plain.status, plain.message, plain.errorCode], [400, "boom", undefined]);
  const coded = thrownRefusal(runtime, 400);
  assert.deepEqual([coded.status, coded.message, coded.errorCode], [400, runtime.message, { key: "station.runtime.disabled", args: { runtime: "Claude Code" } }]);
  assert.deepEqual(said(refusedAnswer(coded)), [400, { error: runtime.message, errorCode: { key: "station.runtime.disabled", args: { runtime: "Claude Code" } } }]);
});

test("a generic 401, 403, 501 or status under 400 has no code (no site makes one), and the other statuses keep theirs", () => {
  assert.equal(genericCode(401), undefined);
  assert.equal(genericCode(403), undefined);
  assert.equal(genericCode(501), undefined);
  assert.equal(genericCode(200), undefined);
  assert.equal(genericCode(500)?.key, "station.refused.failed");
});

test("T5: Node's validCode refuses every code of the cores' INVALID_CODES table, and takes a valid one", () => {
  assert.ok(INVALID_CODES.length >= 14);
  for (const c of INVALID_CODES) assert.equal(validCode((JSON.parse(c.body) as { errorCode?: unknown }).errorCode), false, c.name);
  assert.equal(validCode({ key: "station.refused.badRequest", args: { status: 400 } }), true);
  assert.equal(validCode({ key: "station.refused.readOnly" }), true);
});
