// How a client shows a station's coded notice (client/i18n/notice-codes.json, keyed by the notice's station key; the
// code itself: client/i18n/notice-code.ts): each key a station key every language says with the same `{names}`, each of
// the words it is said with a client key every language says, with no `{name}` its notice does not give, and nothing else
// in it.
//   external: true, or the rule over its nested `why` that says so (the client core's, by name)
//   profileAction: what the notice's profile page is opened for (`auth`: sign in again; `refused`: set a proxy)
//   pageAction: what settings page or chat picker the notice opens (`account`, `chat`, `station`)
//   software: the runtime it updates or repairs
//   words: what happened, true for as long as the chat is read (core-views.notice.*); none, and nothing below: the
//   station's own words of the key
//   then: how its agent goes on by itself; note: what else there is to know or do, or `why`, its own nested reason
//   quotes: the words the station quotes after its own (`restAt`) are an agent's, shown apart
//   mark: what comes before its words (a relay's ↗)
// A key it does not name is said as it is (a failure one reportable).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
const I18N = new URL("../client/i18n/", import.meta.url);
type Words = Record<string, string | Record<string, string>>;
const part = (lang: string, file: string): Words => JSON.parse(readFileSync(new URL(`catalog/${lang}/${file}`, I18N), "utf8"));
const TABLE: Record<string, Record<string, unknown>> = JSON.parse(readFileSync(new URL("notice-codes.json", I18N), "utf8"));

const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const RULES = new Set(["startReason", "compactReason", "codexUpdateReason"]);
const MEMBERS = new Set(["external", "profileAction", "pageAction", "software", "words", "then", "note", "quotes", "mark", "openedChat"]);
const PAGE_ACTIONS = new Set(["account", "chat", "station"]);

/// The `{names}` a value takes, each once, sorted; undefined when it is not there.
function names(value: Words[string] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const texts = typeof value === "string" ? [value] : Object.values(value);
  return [...new Set(texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))].sort();
}

/// Where `key` of `file` is not said in every language with en's `{names}`; en's names.
function sameEverywhere(file: string, key: string, wrong: string[]): string[] {
  const en = names(part("en", file)[key]);
  if (en === undefined) {
    wrong.push(`${key}: not in en/${file}`);
    return [];
  }
  for (const lang of LANGS) {
    const here = names(part(lang, file)[key]);
    if (here === undefined) wrong.push(`${key}: not in ${lang}/${file}`);
    else if (here.join() !== en.join()) wrong.push(`${key} (${lang}): {${here}} vs en {${en}}`);
  }
  return en;
}

test("every key of the table is a station key every language says alike", () => {
  const wrong: string[] = [];
  for (const key of Object.keys(TABLE)) {
    if (!KEY.test(key)) wrong.push(`${key}: not a station key`);
    sameEverywhere("station.json", key, wrong);
  }
  assert.deepEqual(wrong, []);
  assert.ok(Object.keys(TABLE).length >= 60, String(Object.keys(TABLE).length));
});

test("what the table says of a key is only what a client knows", () => {
  const wrong: string[] = [];
  for (const [key, entry] of Object.entries(TABLE)) {
    for (const m of Object.keys(entry)) if (!MEMBERS.has(m)) wrong.push(`${key}: ${m}?`);
    const { external, profileAction, pageAction, software, words, then, note, quotes, mark, openedChat } = entry;
    if (openedChat !== undefined && openedChat !== true) wrong.push(`${key}: openedChat ${JSON.stringify(openedChat)}`);
    if (quotes !== undefined && quotes !== true) wrong.push(`${key}: quotes ${JSON.stringify(quotes)}`);
    if (external !== undefined && external !== true && !(typeof external === "string" && RULES.has(external))) wrong.push(`${key}: external ${JSON.stringify(external)}`);
    if (profileAction !== undefined && profileAction !== "auth" && profileAction !== "refused") wrong.push(`${key}: profileAction ${JSON.stringify(profileAction)}`);
    if (profileAction !== undefined && external !== true) wrong.push(`${key}: a profile's failure is not still.fail's`);
    if (pageAction !== undefined && !(typeof pageAction === "string" && PAGE_ACTIONS.has(pageAction))) wrong.push(`${key}: pageAction ${JSON.stringify(pageAction)}`);
    if (profileAction !== undefined && pageAction !== undefined) wrong.push(`${key}: has both profileAction and pageAction`);
    if (software !== undefined) {
      const s = software as Record<string, unknown>;
      if (s.runtime !== "codex" || typeof s.preferRepair !== "boolean" || Object.keys(s).length !== 2) wrong.push(`${key}: software ${JSON.stringify(software)}`);
    }
    if (mark !== undefined && mark !== "↗ ") wrong.push(`${key}: mark ${JSON.stringify(mark)}`);
    if (words === undefined && [then, note, quotes].some((m) => m !== undefined)) wrong.push(`${key}: more to say, and no words of its own`);
    const given = names(part("en", "station.json")[key]) ?? [];
    if (note === "why" && !given.includes("why")) wrong.push(`${key}: its reason, which the notice does not give`);
    for (const said of [words, then, note === "why" ? undefined : note]) {
      if (said === undefined) continue;
      if (typeof said !== "string" || !said.startsWith("core-views.notice.")) {
        wrong.push(`${key}: words ${JSON.stringify(said)}`);
        continue;
      }
      for (const n of sameEverywhere("core-views.json", said, wrong)) if (!given.includes(n)) wrong.push(`${key}: ${said} takes {${n}}, which the notice does not give`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("notices that tell the user to open settings or configure something declare a structured action", () => {
  const rules: Array<{ name: string; pattern: RegExp; ok: (entry: Record<string, unknown>) => boolean }> = [
    {
      name: "proxy",
      pattern: /设置代理|设好代理|换一个网络出口|switch to another network|setting a proxy/i,
      ok: (e) => e.profileAction === "refused",
    },
    {
      name: "sign-in",
      pattern: /重新登录|after signing in|sign in again/i,
      ok: (e) => e.profileAction === "auth",
    },
    {
      name: "account settings",
      pattern: /账号设置|account's settings|account settings/i,
      ok: (e) => e.pageAction === "account",
    },
    {
      name: "chat settings",
      pattern: /换个模型|换一个模型|换个运行时|加个账号|自动分配|取消固定|对话设置|switch models|pick another model|add an account|set its account to auto|switch the runtime|chat settings/i,
      ok: (e) => e.pageAction === "chat" || e.software !== undefined,
    },
    {
      name: "station settings",
      pattern: /检查工作站|工作站状态|工作站设置|check the station|station settings/i,
      ok: (e) => e.pageAction === "station",
    },
    {
      name: "software settings",
      pattern: /软件设置|software settings/i,
      ok: (e) => e.software !== undefined || e.pageAction === "station",
    },
  ];
  const wrong: string[] = [];
  for (const [key, entry] of Object.entries(TABLE)) {
    const wordKeys = [entry.words, entry.note === "why" ? undefined : entry.note].filter((x): x is string => typeof x === "string");
    if (wordKeys.length === 0) continue;
    for (const lang of ["zh", "en"] as const) {
      const cat = part(lang, "core-views.json");
      const text = wordKeys
        .map((k) => cat[k])
        .filter((v): v is string => typeof v === "string")
        .join("\n");
      for (const rule of rules) {
        if (rule.pattern.test(text) && !rule.ok(entry)) {
          wrong.push(`${key} (${lang}): mentions ${rule.name} without matching action (${JSON.stringify(text)})`);
        }
      }
    }
  }
  assert.deepEqual(wrong, []);
});

// A push said on a device (pion/client-core views `push_notice_body`) shows the code's words plain with the client core's
// words for a link, an image and a file, where the cloud shows its own text plain with `cloud.notice.plain.*`: one
// notification must read the same either way, so each language says them alike.
test("the client core's plain words for a link, an image and a file are the cloud's", () => {
  const wrong: string[] = [];
  for (const lang of LANGS) {
    for (const word of ["link", "image", "file"]) {
      const core = part(lang, "core-views.json")[`core-views.plain.${word}`];
      const cloud = part(lang, "cloud.json")[`cloud.notice.plain.${word}`];
      if (core === undefined || core !== cloud) wrong.push(`${lang} ${word}: ${JSON.stringify(core)} vs cloud ${JSON.stringify(cloud)}`);
    }
  }
  assert.deepEqual(wrong, []);
});
