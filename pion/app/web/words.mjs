// The words of the web's app, fetched a language at a time (`words-<lang>.txt`, made by pion/app/scripts/web-words.mjs):
// the wasm carries none. The one it opens in is here before `main` runs (stillfail_web.mjs), so nothing is drawn without
// its words; another the person chooses is fetched as it is chosen (packages/sfbase/src/words_fetched.pion asks), the
// app saying what it said till it came.

export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

/// Where the language this browser's app said last is kept: the file its next start fetches beside the wasm.
export const WORDS_KEPT = "stillfail.words";

/// How long after each failed try of a language chosen the next begins (the last over and over).
const AGAIN_MS = [1000, 5000, 30_000, 60_000, 300_000];

/// The app's language for a browser's (BCP 47), as web/src/app/gpu.ts langFor and pion/ui's sf::language_of say it.
export function langOfTag(tag) {
  const l = String(tag ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (/^zh-(hant|tw|hk|mo)(-|$)/.test(l)) return "zh-TW";
  if (/^(zh|ja|ko)(-|$)/.test(l)) return l.slice(0, 2);
  return "en";
}

function storage(page) {
  try {
    return page.localStorage ?? null;
  } catch {
    return null;
  }
}

/// The language the app opens in: the one it said last here, else the browser's.
export function firstLang(page = globalThis) {
  let kept = null;
  try {
    kept = storage(page)?.getItem(WORDS_KEPT) ?? null;
  } catch {
    // (storage refused: the browser's)
  }
  return LANGS.includes(kept) ? kept : langOfTag(page.navigator?.language);
}

function keep(lang, page) {
  try {
    storage(page)?.setItem(WORDS_KEPT, lang);
  } catch {
    // (storage refused or full: the next start opens in the browser's language, then changes)
  }
}

/// A words file's text, or an error: a page the server gives for a file it does not have is none. Given up where nothing
/// of it came for `stallMs`, however long the whole takes.
async function read(url, { fetchImpl = globalThis.fetch, stallMs }) {
  const controller = new AbortController();
  let timer;
  const arm = () => {
    clearTimeout(timer);
    if (stallMs > 0) timer = setTimeout(() => controller.abort(new Error(`${url}: stalled after ${stallMs}ms`)), stallMs);
  };
  try {
    arm();
    const r = await fetchImpl(url, { signal: controller.signal });
    if (!r.ok) {
      void r.body?.cancel();
      throw Object.assign(new Error(`${url}: ${r.status}`), { status: r.status });
    }
    const decoder = new TextDecoder();
    let text = "";
    if (r.body) {
      const reader = r.body.getReader();
      for (;;) {
        arm();
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await r.text();
    }
    if (text.split("\u{1d}").length !== 4) throw new Error(`${url}: not a words file`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/// The page's side of the app's words. `url(lang)`: a file's address, `again(url, n)` its n-th try's; `boot(url, load)`
/// runs `load(address)` with the wasm's own tries; `post` tells the app (the host's "words" channel); `later(ms,
/// signal)` waits till trying again is worth it or `signal` says now, and `offline()` whether the browser says it is.
export function createWords({ url, boot, again, post, later, offline = () => false, first, page = globalThis, fetchImpl, stallMs = 20_000 }) {
  const lang = first ?? firstLang(page);
  const files = new Map();
  const had = new Set();
  // (the languages on their way, each with what has it tried again now: chosen again while it waits)
  const coming = new Map();
  let wanted = lang;
  const came = (l, text) => {
    files.set(l, text);
    had.add(l);
  };
  // (a language chosen: tried till it came or another was, the app told once that it is not here yet)
  const bring = async (l) => {
    let told = false;
    for (let n = 0; wanted === l; n++) {
      try {
        came(l, await read(again(url(l), n), { fetchImpl, stallMs }));
        post({ lang: l });
        if (wanted === l) keep(l, page);
        return;
      } catch {
        if (wanted !== l) return;
        if (!told && (n > 0 || offline())) {
          told = true;
          post({ failed: l });
        }
        const now = new AbortController();
        coming.set(l, () => {
          told = false;
          now.abort();
        });
        await later(AGAIN_MS[Math.min(n, AGAIN_MS.length - 1)], now.signal);
      }
    }
  };
  return {
    lang,
    /// The first language's file, `text` where the caller has it.
    async begin(text) {
      came(lang, text ?? (await boot(url(lang), (address) => read(address, { fetchImpl, stallMs }))));
    },
    /// `l`'s text, given once (the app keeps its own), "" where it is not here.
    take(l) {
      const text = files.get(l) ?? "";
      files.delete(l);
      return text;
    },
    /// The app says `l` from now on, or as soon as its words are here.
    want(l) {
      if (!LANGS.includes(l)) return;
      wanted = l;
      if (had.has(l)) {
        keep(l, page);
      } else if (coming.has(l)) {
        coming.get(l)();
      } else {
        coming.set(l, () => undefined);
        void bring(l).finally(() => coming.delete(l));
      }
    },
  };
}
