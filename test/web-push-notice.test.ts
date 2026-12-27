// The service worker's end of a push said in its reader's language (web/src/push-notice.ts), held to what the client core
// says (client/i18n/push-notice-vectors.json: pion/client-core's push_notice_vectors_test.pion runs the same vectors) and
// to what still.fail cloud says of the text it sends beside the code (cloud/src/noticeText.ts), from the real catalog the
// build serves at /push-words/<lang>.json (web/push-words.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { noticeBody } from "../cloud/src/noticeText.ts";
import { langOf, pushBody, pushWordsComplete, type PushWords } from "../web/src/push-notice.ts";
import { LANGS } from "../web/admin-build.ts";
import { pushWords, pushWordsLang } from "../web/push-words.ts";

type Vector = { name: string; kind: string; code: string; lang: string; origin: string; want: string | null };
const { vectors } = JSON.parse(readFileSync(new URL("../client/i18n/push-notice-vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] };
const words = Object.fromEntries(LANGS.map((l) => [l, pushWords(l) as PushWords])) as Record<(typeof LANGS)[number], PushWords>;

test("every vector the client core holds says what it says here, from the words the build serves", () => {
  assert.ok(vectors.length >= 70);
  const wrong: string[] = [];
  for (const v of vectors) {
    const got = pushBody(v.kind, v.code, words[langOf(v.lang)], langOf(v.lang), v.origin);
    if (got !== v.want) wrong.push(`${v.name}: got ${JSON.stringify(got)}, want ${JSON.stringify(v.want)}`);
  }
  assert.deepEqual(wrong, []);
});

test("what a code says is shown as the cloud shows the same words as its text: the wrapper, plain words and the line", () => {
  const texts = [
    "upstream 500",
    "see [the docs](https://x.example/a) and ![pic](https://x.example/a.png) at https://y.example/z?q=1, `npm i` and **bold**",
    "账".repeat(200),
    "🙂".repeat(200),
    "a".repeat(111) + "🇯🇵!",
    "a".repeat(111) + "กำ!",
    "a".repeat(111) + "ກຳ!",
    "a".repeat(110) + "🇯🇵!!",
    "a".repeat(111) + "e\u0301!",
    "first paragraph\n\nsecond paragraph with more",
    "a   b\t\tc\n  d",
    "ab ".repeat(100),
    "",
  ];
  const wrong: string[] = [];
  for (const lang of LANGS) {
    const w = words[lang];
    const template = w["station.notice.failedWhy"] as string;
    for (const text of texts) {
      // (the words as the code says them: the template with its one value put in)
      const said = template.replace("{why}", text);
      const code = JSON.stringify({ key: "station.notice.failedWhy", args: { why: text } });
      const cases: [string, string][] = [["block", said], ["failed", said.split("\n\n")[0]!.trim()]];
      for (const [kind, cloudSaid] of cases) {
        const got = pushBody(kind, code, w, lang, "https://app.still.fail");
        const cloud = noticeBody(kind, cloudSaid, undefined, lang);
        const want = cloud === "" ? null : cloud;
        if (got !== want) wrong.push(`${lang} ${kind} ${JSON.stringify(text.slice(0, 12))}: ${JSON.stringify(got)} vs cloud ${JSON.stringify(want)}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("the words the build serves for a language: the station's and the cloud's notice words, each in that language, and never another's file", () => {
  for (const lang of LANGS) {
    const w = words[lang];
    assert.ok(Object.keys(w).filter((k) => k.startsWith("station.")).length >= 1400, lang);
    for (const key of ["cloud.notice.block", "cloud.notice.failed", "cloud.notice.plain.link", "cloud.notice.plain.image", "cloud.notice.plain.file"]) {
      assert.equal(typeof w[key], "string", `${lang} ${key}`);
    }
    assert.equal(Object.keys(w).some((k) => !k.startsWith("station.") && !k.startsWith("cloud.notice.")), false, `${lang}: nothing else`);
  }
  assert.notEqual(words.en["cloud.notice.block"], words.zh["cloud.notice.block"]);
  assert.equal(pushWordsLang("/push-words/zh-TW.json"), "zh-TW");
  for (const path of ["/push-words/fr.json", "/push-words/../en.json", "/push-words/en.json.map", "/push-words/"]) assert.equal(pushWordsLang(path), undefined, path);
});

test("the language is read as the cloud reads it", () => {
  const cases: Record<string, string> = { "": "zh", "zh-Hans-CN": "zh", "zh-CN": "zh", "zh-Hant": "zh-TW", "zh-HK": "zh-TW", zh_TW: "zh-TW", ja: "ja", "ja-JP": "ja", ko: "ko", "ko-KR": "ko", "en-US": "en", fr: "en", jp: "en" };
  for (const [locale, lang] of Object.entries(cases)) assert.equal(langOf(locale), lang, locale);
});

test("words lacking a wrapper word never say a notice, so no key is shown as text", () => {
  const code = JSON.stringify({ key: "station.notice.failedWhy", args: { why: "x" } });
  const full = words.en;
  assert.equal(pushWordsComplete(full), true);
  assert.notEqual(pushBody("failed", code, full, "en", "https://app.still.fail"), null);
  for (const key of ["cloud.notice.block", "cloud.notice.failed", "cloud.notice.plain.link", "cloud.notice.plain.image", "cloud.notice.plain.file"]) {
    const { [key]: _, ...cut } = full as Record<string, unknown>;
    assert.equal(pushWordsComplete(cut), false, key);
    assert.equal(pushBody("failed", code, cut as PushWords, "en", "https://app.still.fail"), null, key);
    assert.equal(pushBody("failed", code, { ...cut, [key]: "" } as PushWords, "en", "https://app.still.fail"), null, `${key} empty`);
  }
  for (const bad of [null, [], "words", 3, undefined]) assert.equal(pushWordsComplete(bad), false);
});
