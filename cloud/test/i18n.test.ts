import assert from "node:assert/strict";
import test from "node:test";
import { PRODUCTS, STILLFAIL } from "../../client/i18n/brand.ts";
import { browserWords, langOf, requestLang, tr, trOf } from "../src/i18n.ts";

function req(url: string, acceptLanguage?: string): Request {
  const headers = acceptLanguage === undefined ? undefined : { "accept-language": acceptLanguage };
  return new Request(url, { headers });
}

test("requestLang honors Accept-Language q-values, skips q=0 and malformed tags, and trims ?lang=", () => {
  assert.equal(requestLang(req("https://app.example/", "en;q=0.5, ja;q=0.9")), "ja");
  assert.equal(requestLang(req("https://app.example/", "en;q=0, zh-TW;q=0.8")), "zh-TW");
  assert.equal(requestLang(req("https://app.example/", "en;q=0.000, ko-KR;q=0.5")), "ko");
  assert.equal(requestLang(req("https://app.example/", "*, ja;q=0.8")), "ja");
  assert.equal(requestLang(req("https://app.example/", ", ko-KR")), "ko");
  assert.equal(requestLang(req("https://app.example/", ";q=0.9, ja;q=0.7")), "ja");
  assert.equal(requestLang(req("https://app.example/", "en;q=invalid, ja;q=0.8")), "ja");
  assert.equal(requestLang(req("https://app.example/", "en;q=1.5, ko;q=0.6")), "ko");
  assert.equal(requestLang(req("https://app.example/", "en;q=0.8, ja;q=0.8")), "en");
  assert.equal(requestLang(req("https://app.example/?lang=%20", "ja")), "ja");
  assert.equal(requestLang(req("https://app.example/?lang=ko", "ja")), "ko");
  assert.equal(requestLang(req("https://app.example/")), "zh");
  assert.equal(requestLang(req("https://app.example/", "*")), "zh");
  assert.equal(requestLang(req("https://app.example/", "en;q=0")), "zh");
  assert.equal(requestLang(req("https://app.example/", "en-US,en;q=0.9")), "en");
});

test("langOf enforces BCP-47 subtag boundaries", () => {
  for (const tag of ["", "   ", "zh", "zh-CN", "zh_CN", "zh-Hans", "zh-Hans-TW", "zh-Hans-HK", "zh-hantx", "zh-twx"]) {
    assert.equal(langOf(tag), "zh", tag);
  }
  for (const tag of ["zh-TW", "zh_TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-TW", "zh-tw-x-private"]) {
    assert.equal(langOf(tag), "zh-TW", tag);
  }
  assert.equal(langOf("ja"), "ja");
  assert.equal(langOf("ja-JP"), "ja");
  assert.equal(langOf("ko"), "ko");
  assert.equal(langOf("ko-KR"), "ko");
  // Three-letter language subtags sharing a two-letter prefix must not match zh/ja/ko.
  for (const tag of ["zha", "zhx", "jam", "kok", "en-US", "fr-FR"]) {
    assert.equal(langOf(tag), "en", tag);
  }
});

test("trOf ignores Object.prototype keys in catalogs and args", () => {
  assert.equal(trOf(STILLFAIL, "en", "toString"), "toString");
  assert.equal(trOf(PRODUCTS[0]!.product, "en", "toString"), "toString");
  assert.equal(trOf(STILLFAIL, "zh", "constructor"), "constructor");
  assert.equal(trOf(STILLFAIL, "ja", "valueOf"), "valueOf");
  assert.equal(trOf(STILLFAIL, "ko", "__proto__"), "__proto__");
  assert.equal(trOf(STILLFAIL, "en", "hello {toString} {name}", { name: "world" }), "hello {toString} world");
  assert.equal(trOf(STILLFAIL, "en", "check {constructor}", {}), "check {constructor}");
});

test("browserWords enforces subtag boundaries and ignores Object.prototype keys in args", () => {
  const evalWords = (expr: string, language: string | undefined): string => {
    const fn = new Function("navigator", `return ${expr}`) as (nav: { language?: string }) => string;
    return fn({ language });
  };

  const hostExpr = browserWords("cloud.preview.host");
  assert.equal(evalWords(hostExpr, "zh-TW"), tr("zh-TW", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "zh_HK"), tr("zh-TW", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "zh-Hant-TW"), tr("zh-TW", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "zh-Hans-HK"), tr("zh", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "zh-CN"), tr("zh", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, ""), tr("zh", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "   "), tr("zh", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, undefined), tr("zh", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "ja-JP"), tr("ja", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "ko-KR"), tr("ko", "cloud.preview.host"));
  assert.equal(evalWords(hostExpr, "zh-twice"), tr("zh", "cloud.preview.host"));
  for (const nonMatch of ["zha", "jam", "kok", "en-US"]) {
    assert.equal(evalWords(hostExpr, nonMatch), tr("en", "cloud.preview.host"), nonMatch);
  }

  // Prototype property names in placeholder templates must not interpolate Object.prototype methods.
  const protoExpr = browserWords("hello {toString} {name}", { name: "'ok'" });
  assert.equal(evalWords(protoExpr, "en-US"), "hello {toString} ok");
});
