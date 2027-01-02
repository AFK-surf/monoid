import assert from "node:assert/strict";
import test from "node:test";
import { extendCatalog, tr } from "../src/i18n.ts";

test("extendCatalog adds a downstream cloud's words in each language, falling back as the catalog's own, and adding them again changes nothing", () => {
  const key = "test.extendCatalog.greeting";
  assert.equal(tr("zh", key), key);
  const words = {
    zh: { [key]: "你好，{name}", "test.extendCatalog.items": { other: "{n} 项" } },
    en: { [key]: "Hello, {name}", "test.extendCatalog.items": { one: "{n} item", other: "{n} items" } },
  };
  extendCatalog(words);
  extendCatalog(words);
  assert.equal(tr("zh", key, { name: "Lin" }), "你好，Lin");
  assert.equal(tr("en", key, { name: "Lin" }), "Hello, Lin");
  // Japanese and Korean fall back to English, Traditional Chinese to Chinese, as for the catalog's own words.
  assert.equal(tr("ja", key, { name: "Lin" }), "Hello, Lin");
  assert.equal(tr("zh-TW", key, { name: "Lin" }), "你好，Lin");
  assert.equal(tr("en", "test.extendCatalog.items", { n: 1 }), "1 item");
  assert.equal(tr("en", "test.extendCatalog.items", { n: 2 }), "2 items");
  // A key named again takes the newer words; the catalog's own keys stay as they were unless named.
  const before = tr("en", "cloud.mail.code.subject");
  extendCatalog({ en: { [key]: "Hi, {name}" } });
  assert.equal(tr("en", key, { name: "Lin" }), "Hi, Lin");
  assert.equal(tr("zh", key, { name: "Lin" }), "你好，Lin");
  assert.equal(tr("en", "cloud.mail.code.subject"), before);
});
