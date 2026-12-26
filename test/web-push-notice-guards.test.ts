import assert from "node:assert/strict";
import test from "node:test";
import { langOf, pushBody, pushWordsComplete, type PushWords } from "../web/src/push-notice.ts";

const WRAPPERS: PushWords = {
  "cloud.notice.block": "Needs you: {text}",
  "cloud.notice.failed": "Failed: {text}",
  "cloud.notice.plain.link": "link",
  "cloud.notice.plain.image": "image",
  "cloud.notice.plain.file": "file",
};

test("pushBody handles plural entries with undefined one and returns null on malformed catalog values", () => {
  const wordsWithUndefinedOne: PushWords = {
    ...WRAPPERS,
    "station.test.items": { one: undefined, other: "{n} items" },
  };
  assert.equal(
    pushBody("block", JSON.stringify({ key: "station.test.items", args: { n: 2 } }), wordsWithUndefinedOne, "en", "https://app.still.fail"),
    "Needs you: 2 items",
  );

  for (const bad of [null, 42, ["x"], { one: "1 item" }, { one: 123, other: "{n} items" }]) {
    const words = { ...WRAPPERS, "station.test.bad": bad } as unknown as PushWords;
    assert.equal(
      pushBody("block", JSON.stringify({ key: "station.test.bad" }), words, "en", "https://app.still.fail"),
      null,
    );
  }
});

test("pushWordsComplete and pushBody ignore inherited prototype properties", () => {
  const inheritedWrappers = Object.create(WRAPPERS) as PushWords;
  assert.equal(pushWordsComplete(inheritedWrappers), false);

  const inheritedEntry = Object.assign(Object.create({ "station.test.inherited": "secret" }), WRAPPERS) as PushWords;
  assert.equal(
    pushBody("block", JSON.stringify({ key: "station.test.inherited" }), inheritedEntry, "en", "https://app.still.fail"),
    null,
  );
});

test("pushBody returns null instead of leaking literal station.list.separator when separator is missing", () => {
  const withoutSep: PushWords = {
    ...WRAPPERS,
    "station.test.names": "Waiting on {who}",
  };
  const code = JSON.stringify({ key: "station.test.names", args: { who: { list: ["Alice", "Bob"] } } });
  assert.equal(pushBody("block", code, withoutSep, "en", "https://app.still.fail"), null);

  const withSep: PushWords = {
    ...withoutSep,
    "station.list.separator": ", ",
  };
  assert.equal(pushBody("block", code, withSep, "en", "https://app.still.fail"), "Needs you: Waiting on Alice, Bob");
});

test("langOf enforces subtag boundaries for zh, zh-Hans, and zh-Hant", () => {
  assert.equal(langOf("zhx"), "en");
  assert.equal(langOf("zh-hantx"), "zh");
  assert.equal(langOf("zh-Hans-TW"), "zh");
  assert.equal(langOf("zh-Hant-HK"), "zh-TW");
  assert.equal(langOf("zh"), "zh");
});
