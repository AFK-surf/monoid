// A station's refusal with its code (`errorCode`, station/requests.ts `httpError`): said in this device's language, the
// station's own text kept as the cause; the readers' fallbacks for a station from before codes and for a code that is
// not valid; the outbox keeping the code to say it again in the language of the moment.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "../src/error.ts";
import { holdLanguage, setCurrent, t, tr, type Lang } from "../src/i18n.ts";
import { codeWords, errorSaid, keptCode, noRoute, validCode } from "../src/notice-code.ts";
import { httpError } from "../src/station/requests.ts";
import { fromBeforeRoute } from "../src/views/presets.ts";
import { verdict as farviewVerdict } from "../src/farview.ts";
import { verdict as screenVerdict } from "../src/screens.ts";
import { verdict as terminalVerdict } from "../src/terminals.ts";
import { outboxHeld } from "../src/looks.ts";
import { INVALID_CODES, SCENARIOS } from "./refusal-fixtures.ts";
import type { Topic } from "../src/protocol.ts";
import { link, prefs, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const LANGS: Lang[] = ["zh", "zh-TW", "en", "ja", "ko"];

/// NEVER EDIT: `httpError` as origin/main a2f2f2bd51 had it (client/core-ts/src/station/requests.ts:76-82), the
/// reader of every released core; a station with codes must still read through it.
function oldHttpError(status: number, data: unknown): CoreError {
  const get = (o: unknown, k: string): unknown => (o !== null && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined);
  const e = get(data, "error");
  const code = get(data, "code");
  const said = typeof e === "string" ? (/^station\.[a-zA-Z]+\.[a-zA-Z.]+$/.test(e) ? t(e) : e) : t("station.core.requestFailed", { status });
  return new CoreError(typeof code === "string" && /^[a-z][a-z0-9_]*$/.test(code) ? code : `http_${status}`, said, status);
}

const bodyOf = (s: string): J => JSON.parse(s);

test("R1: a station with codes, a new core: the code said in this device's language, the station's text the cause", () => {
  for (const s of SCENARIOS) {
    for (const lang of LANGS) {
      setCurrent(lang);
      const data = bodyOf(s.body);
      const e = httpError(s.status, data);
      assert.equal(e.code, `http_${s.status}`, s.name);
      assert.equal(e.status, s.status);
      if (s.key === null) {
        assert.equal(e.coded, undefined, s.name);
        assert.equal(e.message, data.error);
        continue;
      }
      assert.deepEqual(e.coded, data.errorCode, s.name);
      if (s.key === "station.refused.noRoute") {
        // R5: apps match `no route ` in the message; the code beside it
        assert.equal(e.message, data.error);
        assert.equal(noRoute(e), true);
        continue;
      }
      assert.equal(e.message, tr(lang, s.key, s.args), `${s.name} ${lang}`);
      assert.equal(e.cause, data.error, s.name);
      assert.equal(e.message, codeWords(data.errorCode, lang));
    }
  }
  setCurrent("zh");
});

test("R2: a station from before codes, a new core: what main said", () => {
  for (const s of SCENARIOS) {
    setCurrent("en");
    const data = bodyOf(s.before);
    const e = httpError(s.status, data);
    assert.equal(e.coded, undefined, s.name);
    assert.equal(e.message, data.error === "station.files.notFound" ? t("station.files.notFound") : data.error, s.name);
  }
  assert.equal(httpError(404, bodyOf('{"error":"station.files.notFound"}')).message, "No such file");
  assert.equal(noRoute(httpError(404, bodyOf('{"error":"no route GET /nope"}'))), true);
  assert.equal(noRoute(httpError(404, bodyOf('{"error":"unknown session x"}'))), false);
});

test("R3: a station with codes, an old core: the same message as before, but the vanished file", () => {
  setCurrent("en");
  for (const s of SCENARIOS) {
    const now = oldHttpError(s.status, bodyOf(s.body));
    const was = oldHttpError(s.status, bodyOf(s.before));
    if (/^S(2|2b|3) /.test(s.name)) assert.equal(now.message, t("station.files.notFound"), s.name);
    else assert.equal(now.message, was.message, s.name);
  }
  // (what main said, spelled out: S1 has the same text before and now, so it must be `No such file` and not a generic one)
  const one = SCENARIOS.find((s) => s.name.startsWith("S1 "))!;
  assert.equal(oldHttpError(one.status, bodyOf(one.body)).message, "No such file");
  assert.notEqual(oldHttpError(one.status, bodyOf(one.body)).message, t("station.core.requestFailed", { status: one.status }));
  // a Pion station's own bytes read the same
  assert.ok(SCENARIOS.some((s) => / pion$/.test(s.name)));
});

test("R5: a code that is not valid is not used: the station's text, no code", () => {
  setCurrent("en");
  for (const c of INVALID_CODES) {
    const data = bodyOf(c.body);
    assert.equal(validCode(data.errorCode), false, c.name);
    const e = httpError(400, data);
    assert.equal(e.message, "x", c.name);
    assert.equal(e.coded, undefined, c.name);
    assert.equal(e.cause, undefined, c.name);
  }
  // (no `error` either: the generic words, as before)
  assert.equal(httpError(400, { errorCode: { key: "foo.bar" } }).message, t("station.core.requestFailed", { status: 400 }));
});

test("R6: a code in a code is said first, up to 4 deep, in each language", () => {
  const inner = (n: number): J => (n === 0 ? { key: "station.refused.readOnly" } : { key: "station.notice.failedWhy", args: { why: inner(n - 1) } });
  for (const [lang, words] of [["en", "This turn failed: This turn failed: This turn failed: Read-only members can't change this station; ask a workspace admin"], ["ja", null]] as const) {
    setCurrent(lang);
    const code = inner(3);
    const e = httpError(400, { error: "x", errorCode: code });
    assert.deepEqual(e.coded, code);
    const flat = tr(lang, "station.notice.failedWhy", { why: tr(lang, "station.notice.failedWhy", { why: tr(lang, "station.notice.failedWhy", { why: tr(lang, "station.refused.readOnly") }) }) });
    assert.equal(e.message, flat);
    if (words !== null) assert.equal(e.message, words);
  }
  // 5 deep is not a code
  assert.equal(httpError(400, { error: "x", errorCode: inner(4) }).coded, undefined);
  setCurrent("zh");
});

test("a coded 4xx with the station's text is not time-stamped; a 5xx still is", () => {
  setCurrent("en");
  const at = Date.UTC(2026, 10, 2, 6, 46, 33);
  const refused = httpError(400, { error: "x", errorCode: { key: "station.refused.readOnly" } });
  const before = refused.message;
  refused.stamped(at, 480);
  assert.equal(refused.message, before);
  assert.equal(refused.at, undefined);
  const broke = httpError(500, { error: "x", errorCode: { key: "station.refused.failed", args: { status: 500 } } });
  broke.stamped(at, 480);
  assert.notEqual(broke.at, undefined);
  // (a text-only refusal with a string cause is as it was: not stamped either way here, a 4xx has no cause)
  const plain = httpError(400, { error: "x" });
  plain.stamped(at, 480);
  assert.equal(plain.at, undefined);
  setCurrent("zh");
});

test("every site that matches `no route ` takes the code first, the text second", () => {
  const code = { key: "station.refused.noRoute", args: { method: "GET", path: "/nope" } };
  const withCode = httpError(404, { errorCode: code }); // (no text: the code alone)
  const withText = httpError(404, { error: "no route GET /nope" });
  const gone = httpError(404, { error: "unknown session k", errorCode: { key: "station.refused.chat.gone" } });
  for (const e of [withCode, withText]) {
    assert.equal(noRoute(e), true);
    assert.equal(fromBeforeRoute(e), true);
    assert.equal(farviewVerdict(e)?.phase, "outdated");
    assert.equal(terminalVerdict(e)?.phase, "outdated");
    assert.equal(screenVerdict(e, false)?.phase, "outdated");
  }
  assert.equal(noRoute(gone), false);
  assert.equal(fromBeforeRoute(gone), false);
  assert.equal(farviewVerdict(gone)?.phase, "gone");
  assert.equal(terminalVerdict(gone)?.phase, "gone");
  assert.equal(screenVerdict(gone, false)?.phase, "gone");
});

test("errorSaid says a kept code in the language now, and strips it; a text only, or an invalid code, is as it was", () => {
  const code = { key: "station.refused.profile.noneForRuntime", args: { runtime: "Claude Code" } };
  setCurrent("ja");
  const shown = errorSaid({ id: "a", error: "no claude profile configured", errorCode: code });
  assert.equal(shown.error, tr("ja", code.key, code.args));
  assert.equal("errorCode" in shown, false);
  const plain = { id: "b", error: "連絡できません" };
  assert.equal(errorSaid(plain), plain);
  assert.deepEqual(errorSaid({ id: "c", error: "x", errorCode: { key: "station.refused.nope" } }), { id: "c", error: "x" });
  assert.equal(outboxHeld([{ state: "failed", unreached: true, error: "x", errorCode: code, id: "d" }])[0]!.errorCode, undefined);
  // a no-route failure keeps its `no route ` text: no code said, none kept
  const none = { key: "station.refused.noRoute", args: { method: "GET", path: "/nope" } };
  assert.equal(codeWords(none), null);
  assert.deepEqual(errorSaid({ id: "e", error: "no route GET /nope", errorCode: none }), { id: "e", error: "no route GET /nope" });
  assert.equal(keptCode(httpError(404, { error: "no route GET /nope", errorCode: none })), undefined);
  assert.deepEqual(keptCode(httpError(400, { error: "x", errorCode: code })), code);
  assert.equal(keptCode(httpError(400, { error: "x" })), undefined);
  // a count's words chosen by it: one archived chat said as one, two as many
  const held = (n: number) => httpError(409, { error: `${n} archived conversation(s) are kept only in the cloud archive`, errorCode: { key: "station.refused.copies.archiveHeld", args: { n } } });
  assert.equal(codeWords(keptCode(held(1)), "en"), "1 archived chat is kept only in this S3/R2 target's cloud archive, so it cannot be removed or changed; unarchive it first (it comes back to this station), or keep the target as it is");
  assert.equal(codeWords(keptCode(held(2)), "en"), "2 archived chats are kept only in this S3/R2 target's cloud archive, so it cannot be removed or changed; unarchive them first (they come back to this station), or keep the target as it is");
  assert.equal(codeWords(keptCode(held(1)), "zh"), "1 个已归档对话只保存在这个 S3/R2 目标的云端归档里，不能删除或改动它；请先取消归档这些对话（会自动取回本机），或保持这个目标不变");
  setCurrent("zh");
});

const NO_PROFILE = SCENARIOS.find((s) => s.name.startsWith("S13"))!;

test("outbox: a refused message keeps the code; the drawn outbox says it in the language now; a resend or a text failure clears it", async () => {
  setCurrent("zh");
  const x = setup();
  const failure = httpError(NO_PROFILE.status, bodyOf(NO_PROFILE.body));
  const code = failure.coded as { key: string; args: Record<string, string | number> };
  assert.ok(code);
  const local = x.views.local;
  // a sent message
  const id = x.views.outboxAdd("ws/a", 7, { text: "你好", attachments: [], quotes: [] });
  local.outboxState("ws/a", 7, id, failure.message, true, false, failure.coded);
  assert.deepEqual(local.outbox("ws/a", 7)[0].errorCode, code);
  local.outboxState("ws/a", 7, id, null);
  assert.equal(local.outbox("ws/a", 7)[0].errorCode, undefined, "sent again");
  local.outboxState("ws/a", 7, id, failure.message, true, false, failure.coded);
  local.outboxState("ws/a", 7, id, "连不上");
  assert.equal(local.outbox("ws/a", 7)[0].errorCode, undefined, "a later failure with no code");
  // a pending chat
  const key = local.pendingNew("ws/st", { runtime: "claude" });
  local.pendingQueue(key, { text: "修一下", attachments: [], quotes: [] });
  local.pendingFailed(key, failure.message, false, failure.coded);
  assert.deepEqual(local.pending(key)?.failedCode, code);
  assert.deepEqual(local.pending(key)?.queue[0].errorCode, code);
  local.pendingTry(key);
  assert.equal(local.pending(key)?.failedCode, undefined);
  assert.equal(local.pending(key)?.queue[0].errorCode, undefined);
  local.pendingFailed(key, "连不上");
  assert.equal(local.pending(key)?.failedCode, undefined);
  assert.equal(local.pending(key)?.queue[0].errorCode, undefined);
  // a first message
  local.firstQueue("ws/a", "k", { text: "修一下", attachments: [], quotes: [] });
  local.firstFailed("ws/a", "k", failure.message, failure.coded);
  assert.deepEqual(local.firstOutbox("ws/a", "k")[0].errorCode, code);
  local.firstTry("ws/a", "k");
  assert.equal(local.firstOutbox("ws/a", "k")[0].errorCode, undefined);
  local.firstFailed("ws/a", "k", "连不上");
  assert.equal(local.firstOutbox("ws/a", "k")[0].errorCode, undefined);
  // drawn: a pending chat's page in zh, then ja
  local.pendingFailed(key, failure.message, false, failure.coded);
  const u = ui();
  x.subscribe(1, { topic: "chat", station: "ws/st", thread: null, session: key } as Topic);
  x.set(workspace(), { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
  x.set(link("ws/st"), { state: "online" });
  await x.read(u, 1);
  assert.equal(u.value.outbox[0].error, tr("zh", code.key, code.args));
  assert.equal(u.value.failed, tr("zh", code.key, code.args));
  assert.equal("errorCode" in u.value.outbox[0], false);
  setCurrent("ja");
  x.set(prefs(), { lang: "ja" });
  await x.read(u, 1);
  assert.equal(u.value.outbox[0].error, tr("ja", code.key, code.args));
  assert.equal(u.value.failed, tr("ja", code.key, code.args));
  assert.equal("errorCode" in u.value.outbox[0], false);
  setCurrent("zh");
});
