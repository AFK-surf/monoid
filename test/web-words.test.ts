// The words of the web's app, a file a language: what web-words.mjs makes of the app's tables, and the page's side that
// fetches them (pion/app/web/words.mjs), over a made-up network and storage.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hasBrotliCopy } from "../cloud/src/web-assets.ts";
// @ts-expect-error: plain JavaScript
import { WEB_LANGS, webWords } from "../pion/app/scripts/web-words.mjs";
// @ts-expect-error: plain JavaScript
import { createWords, firstLang, langOfTag, LANGS, WORDS_KEPT } from "../pion/app/web/words.mjs";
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
