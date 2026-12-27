// The words of the web's app, a file a language: what web-words.mjs makes of the app's tables, and the page's side that
// fetches them (pion/app/web/words.mjs), over a made-up network and storage.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hasBrotliCopy } from "../cloud/src/web-assets.ts";
// @ts-expect-error: plain JavaScript
import { WEB_LANGS, webWords, coreWords } from "../pion/app/scripts/web-words.mjs";
// @ts-expect-error: plain JavaScript
import { createWords, firstLang, langOfTag, LANGS, WORDS_KEPT } from "../pion/app/web/words.mjs";
import { clientCoreKeys, clientCoreSources, loadCatalog, noticeCodes, stationCodeKeys } from "../scripts/gen-pion-i18n.mjs";
import { coreWordLang, coreWordRows, CoreWordsError, loadCoreWords, prefetchCoreWords } from "../web/src/core/pion-words.ts";
import { langFor } from "../web/src/app/gpu.ts";

const root = join(import.meta.dirname, "..");
const file = (l: string) => `k\u{1e}\u{1d}${l}\u{1e}\u{1d}k\u{1e}\u{1d}${l}\u{1e}`;
const turns = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

function page(language: string, kept?: string) {
  const store = new Map(kept === undefined ? [] : [[WORDS_KEPT, kept]]);
  return { navigator: { language }, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }, store };
}

/** The page's words over a network that answers `answers` in turn (its last over and over), its waits ended by hand. */
function made(at: ReturnType<typeof page>, answers: (() => Response)[], offline = () => false) {
  const asked: string[] = [];
  const told: Record<string, string>[] = [];
  const waits: { ms: number; go: () => void }[] = [];
  const words = createWords({
    url: (l: string) => `/words-${l}.txt`,
    boot: (url: string, load: (address: string) => Promise<string>) => load(url),
    again: (url: string, n: number) => (n > 0 ? `${url}?r=${n}` : url),
    post: (said: Record<string, string>) => told.push(said),
    later: (ms: number, signal: AbortSignal) => new Promise<void>((go) => {
      waits.push({ ms, go });
      signal.addEventListener("abort", () => go());
    }),
    offline,
    page: at,
    fetchImpl: async (url: string) => {
      asked.push(url);
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    },
  });
  return { words, asked, told, waits };
}
const gives = (l: string) => () => new Response(file(l));
const drops = () => { throw new TypeError("dropped"); };

test("the cloud keeps a Brotli copy of the HTML preview file", () => {
  assert.ok(hasBrotliCopy("/mbui/preview-viz.txt"));
  assert.ok(!hasBrotliCopy("/mbui/preview-other.txt"));
});

test("each language's file says the catalog's words beside the keys, and is one the cloud keeps a Brotli copy of", () => {
  const files = webWords(join(root, "pion/app"));
  assert.deepEqual([...files.keys()], WEB_LANGS.map(([, l]: string[]) => `words-${l}.txt`));
  assert.deepEqual(WEB_LANGS.map(([, l]: string[]) => l).sort(), [...LANGS].sort());
  for (const [name, text] of files) {
    assert.ok(hasBrotliCopy(`/mbui/${name}`), name);
    const parts = text.split("\u{1d}").map((p: string) => p.split("\u{1e}"));
    assert.equal(parts.length, 4, name);
    assert.equal(parts[0]!.length, parts[1]!.length, name);
    assert.equal(parts[2]!.length, parts[3]!.length, name);
    const lang = name.slice("words-".length, -".txt".length);
    const said = (JSON.parse(readFileSync(join(root, "client/i18n/catalog", lang, "common.json"), "utf8")) as Record<string, string>)["common.language"];
    const at = [0, 2].map((i) => [i, parts[i]!.indexOf("common.language")] as const).find(([, j]) => j >= 0)!;
    assert.equal(parts[at[0] + 1]![at[1]], said, name);
  }
});

test("each core file and the built-in literals cover all selected keys and plural forms", () => {
  const catalog = loadCatalog();
  const expected = new Set([...clientCoreKeys(catalog, clientCoreSources()), ...stationCodeKeys(catalog, noticeCodes(catalog))]);
  const src = readFileSync(join(root, "pion/client-core/packages/i18n/src/catalog_gen_0.pion"), "utf8");
  const literals = new Set([...src.matchAll(/^    "([^"]+)" => return Some\(LangEntries/gm)].map(m => m[1]!));
  for (const key of ["core-misc.device.web", "station.notice.cleared", "core-views.notice.overageUnlimited",
    "core-logic.accounts.signed_out", "core-misc.call.auth_confirm_pending", "core-misc.wake.gone",
    "core-views.present.trouble.codex_blocked"]) {
    assert.ok(literals.has(key), key);
  }
  const files: Map<string, string> = coreWords(join(root, "pion/app"));
  assert.deepEqual([...files.keys()], WEB_LANGS.map(([, lang]: string[]) => `core-words-${lang}.txt`));
  for (const [name, text] of files) {
    const lang = name.slice("core-words-".length, -4);
    assert.ok(hasBrotliCopy("/mbui/" + name));
    const bytes = coreWordRows(new TextEncoder().encode(text), lang);
    const rows = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\x1e").slice(1);
    const keys = new Set<string>();
    for (const row of rows) {
      const [key, field] = row.split("\x1f");
      assert.ok(key && !keys.has(key), name);
      assert.ok(!literals.has(key), `${name} repeats the built-in key ${key}`);
      keys.add(key);
      const v = catalog.merged[lang]![key]!;
      const packed = typeof v === "string" ? v : (v.one === undefined ? "\x1c" : v.one + "\x1d") + v.other;
      assert.equal(field, packed, `${lang} ${key}`);
    }
    assert.deepEqual(new Set([...keys, ...literals]), expected, name);
  }
});

test("the worker pins each catalog to its build, retries a stale response and rejects a missing hash", async () => {
  const core = "https://example.test/mbui/core.wasm?b=build&h=wasm";
  const body = "zh-TW 1\n\x1ekey\x1fword\x1f";
  const hash = createHash("sha256").update(body).digest("hex");
  const hashes = { "core-words-zh-TW.txt": hash };
  const url = `https://example.test/mbui/core-words-zh-TW.txt?b=build&h=${hash}`;
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = async input => {
    asked.push(String(input));
    return new Response(asked.length === 1 ? body.replace("word", "old") : body);
  };
  const bytes = await loadCoreWords(core, "zh-TW", { hashes, fetch, retry: { delays: [0, 0] } });
  assert.equal(new TextDecoder().decode(bytes), body.split("\n")[1]);
  await assert.rejects(loadCoreWords(core, "en", { hashes, fetch }), /Missing hash/);
  await assert.rejects(loadCoreWords(core, "../ja", { hashes, fetch }), /Unknown core catalog/);
  assert.deepEqual(asked, [url, url + "&r=1"]);
  await assert.rejects(loadCoreWords(core, "zh-TW", {
    hashes, fetch: async () => new Response(body + "!"), retry: { delays: [0] },
  }), /Wrong hash/);
  for (const bad of ["<html>", "ja 0\n", body.replace("zh-TW", "en"), body.slice(0, -1), body + "extra", body.replace("1", "2")]) {
    assert.throws(() => coreWordRows(new TextEncoder().encode(bad), "zh-TW"), /Invalid core catalog/);
  }
});

test("the browser's language is read as the page's own words read it, a kept one first", () => {
  for (const tag of ["zh", "zh-CN", "zh-Hans-TW", "zh-Hant", "zh_TW", "zh-HK", "zh-MO", "en-GB", "ja-JP", "ko", "fr", "kok", ""]) {
    assert.equal(langOfTag(tag), langFor(tag, null), tag);
  }
  assert.equal(firstLang(page("fr")), "en");
  assert.equal(firstLang(page("fr", "ko")), "ko");
  assert.equal(firstLang(page("ja", "xx")), "ja");
  assert.equal(firstLang({ navigator: { language: "ja" }, get localStorage(): never { throw new Error("denied"); } }), "ja");
});

test("the first language is fetched alone and given once; a server's page for a file it lacks fails the boot", async () => {
  const at = page("ja");
  const { words, asked } = made(at, [gives("ja")]);
  await words.begin();
  assert.deepEqual(asked, ["/words-ja.txt"]);
  assert.equal(words.take("ja"), file("ja"));
  assert.equal(words.take("ja"), "");
  await assert.rejects(made(at, [() => new Response("<!doctype html>")]).words.begin(), /not a words file/);
  await assert.rejects(made(at, [() => new Response("", { status: 503 })]).words.begin(), /503/);
});

test("a language chosen is fetched once and kept for the next start only when it came", async () => {
  const at = page("en");
  const { words, asked, told, waits } = made(at, [gives("en"), drops, drops, gives("ko")]);
  await words.begin();
  words.want("ko");
  await turns();
  // (one drop is tried again unsaid; the second is told, once)
  assert.deepEqual(told, []);
  assert.equal(at.store.get(WORDS_KEPT), undefined);
  waits.at(-1)!.go();
  await turns();
  assert.deepEqual(told, [{ failed: "ko" }]);
  waits.at(-1)!.go();
  await turns();
  assert.deepEqual(told, [{ failed: "ko" }, { lang: "ko" }]);
  assert.deepEqual(asked, ["/words-en.txt", "/words-ko.txt", "/words-ko.txt?r=1", "/words-ko.txt?r=2"]);
  assert.equal(at.store.get(WORDS_KEPT), "ko");
  words.want("en");
  await turns();
  assert.equal(at.store.get(WORDS_KEPT), "en");
  assert.equal(asked.length, 4);
});

test("offline is told at once; choosing the language again tries at once; another chosen meanwhile ends the tries", async () => {
  const at = page("en");
  const { words, asked, told, waits } = made(at, [gives("en"), drops], () => true);
  await words.begin();
  words.want("ja");
  await turns();
  assert.deepEqual(told, [{ failed: "ja" }]);
  words.want("en");
  words.want("ja");
  await turns();
  assert.equal(asked.length, 3);
  assert.deepEqual(told, [{ failed: "ja" }, { failed: "ja" }]);
  words.want("en");
  for (const w of waits) w.go();
  await turns();
  assert.equal(asked.length, 3);
  assert.equal(at.store.get(WORDS_KEPT), "en");
});

test("coreWordLang matches langFor and from_locale_lang, and skips empty locales", () => {
  for (const tag of ["zh", "zh-CN", "zh-Hans-TW", "zh-Hant", "zh_TW", "zh-HK", "zh-MO", "en-GB", "ja-JP", "ko", "fr", "kok"]) {
    assert.equal(coreWordLang(tag), langFor(tag, null), tag);
  }
  assert.equal(coreWordLang("  ZH_tw  "), "zh-TW");
  assert.equal(coreWordLang("zh-Hant-HK"), "zh-TW");
  assert.equal(coreWordLang(""), "");
  assert.equal(coreWordLang("   "), "");
});

test("prefetchCoreWords fetches in parallel for non-empty locale, serves once, and skips empty locale", async () => {
  const core = "https://example.test/mbui/core.wasm?b=build&h=wasm";
  const bodyZh = "zh 1\n\x1ekey\x1fzh\x1f";
  const bodyEn = "en 1\n\x1ekey\x1fen\x1f";
  const hashes = {
    "core-words-zh.txt": createHash("sha256").update(bodyZh).digest("hex"),
    "core-words-en.txt": createHash("sha256").update(bodyEn).digest("hex"),
  };

  // 1. Non-empty locale starts fetch before consumer call, hits once, and drops the retained entry after consumption.
  const asked1: string[] = [];
  const take1 = prefetchCoreWords(core, "zh-CN", {
    hashes,
    fetch: async input => {
      asked1.push(String(input));
      return new Response(bodyZh);
    },
    retry: { delays: [0] },
  });
  assert.equal(asked1.length, 1);
  assert.match(asked1[0]!, /core-words-zh\.txt/);
  const rows1 = await take1("zh");
  assert.equal(new TextDecoder().decode(rows1), bodyZh.split("\n")[1]);
  assert.equal(asked1.length, 1);
  // Second call is not served from a retained map entry.
  await take1("zh");
  assert.equal(asked1.length, 2);

  // 2. Empty or undefined locale does not prefetch (0 fetches before consumer call).
  const asked2: string[] = [];
  const takeEmpty = prefetchCoreWords(core, "", {
    hashes,
    fetch: async input => { asked2.push(String(input)); return new Response(bodyEn); },
    retry: { delays: [0] },
  });
  const takeUndef = prefetchCoreWords(core, undefined, {
    hashes,
    fetch: async input => { asked2.push(String(input)); return new Response(bodyEn); },
    retry: { delays: [0] },
  });
  assert.equal(asked2.length, 0);
  assert.equal(new TextDecoder().decode(await takeEmpty("en")), bodyEn.split("\n")[1]);
  assert.equal(new TextDecoder().decode(await takeUndef("en")), bodyEn.split("\n")[1]);
  assert.equal(asked2.length, 2);
});

test("prefetchCoreWords handles mismatched language, pre-consumer failure retry, and in-flight failure", async () => {
  const core = "https://example.test/mbui/core.wasm?b=build&h=wasm";
  const bodyZh = "zh 1\n\x1ekey\x1fzh\x1f";
  const bodyEn = "en 1\n\x1ekey\x1fen\x1f";
  const hashes = {
    "core-words-zh.txt": createHash("sha256").update(bodyZh).digest("hex"),
    "core-words-en.txt": createHash("sha256").update(bodyEn).digest("hex"),
  };

  // 3. Mismatched language: prefetch zh fails without unhandledRejection, requesting en succeeds.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const asked3: string[] = [];
    const take3 = prefetchCoreWords(core, "zh-CN", {
      hashes,
      fetch: async input => {
        const url = String(input);
        asked3.push(url);
        if (url.includes("core-words-zh.txt")) throw new TypeError("network down");
        return new Response(bodyEn);
      },
      retry: { delays: [0] },
    });
    await turns();
    const rowsEn = await take3("en");
    assert.equal(new TextDecoder().decode(rowsEn), bodyEn.split("\n")[1]);
    await turns();
    assert.deepEqual(unhandled, []);
    assert.ok(asked3.some(u => u.includes("core-words-zh.txt")));
    assert.ok(asked3.some(u => u.includes("core-words-en.txt")));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // 4. Prefetch fails before consumer call -> evicted so consumer retries (recovers, or throws CoreWordsError).
  let attempt4 = 0;
  const take4Recover = prefetchCoreWords(core, "zh-CN", {
    hashes,
    fetch: async () => {
      attempt4++;
      if (attempt4 === 1) throw new TypeError("transient");
      return new Response(bodyZh);
    },
    retry: { delays: [0] },
  });
  await turns();
  assert.equal(attempt4, 1);
  const rows4 = await take4Recover("zh");
  assert.equal(new TextDecoder().decode(rows4), bodyZh.split("\n")[1]);
  assert.equal(attempt4, 2);

  const take4Fail = prefetchCoreWords(core, "zh-CN", {
    hashes,
    fetch: async () => { throw new TypeError("still down"); },
    retry: { delays: [0] },
  });
  await turns();
  await assert.rejects(take4Fail("zh"), CoreWordsError);

  // 5. Prefetch is still in-flight when consumer awaits it, then fails -> propagates CoreWordsError as-is.
  let rejectInFlight!: (err: unknown) => void;
  const take5 = prefetchCoreWords(core, "zh-CN", {
    hashes,
    fetch: () => new Promise<Response>((_, reject) => { rejectInFlight = reject; }),
    retry: { delays: [0] },
  });
  const pending5 = take5("zh");
  rejectInFlight(new TypeError("in-flight drop"));
  await assert.rejects(pending5, CoreWordsError);
});
