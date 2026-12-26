// Whether this browser can draw the app, and what to do where it cannot. Invar's web host draws with WebGL 2 alone
// (libs/ui/web/host.js setupGL): with a browser's graphics acceleration off, `getContext("webgl2")` is null, the host
// threw on it and the page stayed white after fetching megabytes of the app for nothing. So the page asks first
// (start.ts), on a canvas of its own, never the app's `#c`: the context a canvas first gives is the only one it ever
// gives, and the host asks `#c` for its own attributes (alpha, premultiplied, no antialias). Where there is none, the
// app is not fetched and the page says how to turn acceleration on in the browser it is in (gpu-page.ts).
// Its words, those of the load under the mark (boot.ts) and those of the handoff page (handoff-page.ts), are the catalog's web-boot part in each language: the
// app's words are not there yet, and the page loads no web/src/i18n.ts.
// Kept free of the DOM's globals so test/app-gpu.test.ts runs it in Node.
import { STILLFAIL } from "../../../client/i18n/brand.ts";
import type { HandoffTarget } from "./link-handoff.ts";
import zhBoot from "../../../client/i18n/catalog/zh/web-boot.json" with { type: "json" };
import zhTwBoot from "../../../client/i18n/catalog/zh-TW/web-boot.json" with { type: "json" };
import enBoot from "../../../client/i18n/catalog/en/web-boot.json" with { type: "json" };
import jaBoot from "../../../client/i18n/catalog/ja/web-boot.json" with { type: "json" };
import koBoot from "../../../client/i18n/catalog/ko/web-boot.json" with { type: "json" };

/** A canvas's one call the probe makes, and the extension that gives back what it took. */
interface Probed {
  getContext(kind: "webgl2"): { getExtension(name: string): { loseContext(): void } | null } | null;
}

/** Lightweight synchronous check that avoids creating and destroying a throwaway WebGL 2 context on the main thread
 *  during boot gating; if graphics acceleration is disabled at runtime, host.js emits `invar:fatal` with
 *  `backend: "none"` and core.ts shows the same GPU guide. */
export function hasWebgl2Api(scope: { WebGL2RenderingContext?: unknown } | null = typeof globalThis === "object" ? (globalThis as { WebGL2RenderingContext?: unknown }) : null): boolean {
  try {
    return typeof scope?.WebGL2RenderingContext === "function";
  } catch {
    return false;
  }
}

/** Whether a WebGL 2 context can be had, asked of a canvas `make` gives (a new one, never the app's): its context let go
 *  at once, so the probe holds none of the few a browser allows while the app runs. */
export function hasWebgl2(make: () => Probed): boolean {
  let gl: ReturnType<Probed["getContext"]> = null;
  try {
    gl = make().getContext("webgl2");
  } catch {
    return false;
  }
  if (!gl) return false;
  try {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    // (kept till the canvas is collected: the probe's answer stands)
  }
  return true;
}

/** Whether this browser exposes WebGPU without requesting an adapter upfront (host.js requests the adapter
 *  asynchronously only when WebGPU is enabled, falling back to WebGL 2 if unavailable). */
export function hasWebgpu(
  nav: { gpu?: { requestAdapter?: unknown } | null } | null = typeof navigator === "object"
    ? (navigator as { gpu?: { requestAdapter?: unknown } | null })
    : null,
): boolean {
  try {
    return typeof nav?.gpu?.requestAdapter === "function";
  } catch {
    return false;
  }
}

/** The query parameter Invar's web host (`web/host.js`) reads for an explicit backend, and the name it had before the
 *  rename, which current Invar no longer reads at all. */
export const WEB_BACKEND_KEY = "INVAR_WEB_BACKEND";
export const OLD_WEB_BACKEND_KEY = "MBUI_WEB_BACKEND";

/** `search` with a link from before the rename brought to the name Invar's host reads, or null where it gives no old
 *  name: the old name's value under the new one where the new one is not given at all (given, even empty, it decides),
 *  and the old one taken off. The entry (boot-gate.ts) puts this in the address before anything reads it, so the gate
 *  here and the host Invar loads later read the same parameter: still.fail keeps old links working, not Invar. */
export function backendSearchRenamed(search: string): string | null {
  if (!search) return null;
  try {
    const q = new URLSearchParams(search);
    if (!q.has(OLD_WEB_BACKEND_KEY)) return null;
    const old = q.get(OLD_WEB_BACKEND_KEY) ?? "";
    q.delete(OLD_WEB_BACKEND_KEY);
    if (!q.has(WEB_BACKEND_KEY)) q.set(WEB_BACKEND_KEY, old);
    const s = q.toString();
    return s ? `?${s}` : "";
  } catch {
    return null;
  }
}

/** Whether `search` explicitly opts into the WebGPU backend (`INVAR_WEB_BACKEND`, the one parameter Invar's host
 *  reads; an old link's name is brought to it first, `backendSearchRenamed`). */
export function wantsWebgpu(search: string): boolean {
  if (!search) return false;
  try {
    const raw = new URLSearchParams(search).get(WEB_BACKEND_KEY);
    return (raw ?? "").trim().toLowerCase() === "webgpu";
  } catch {
    return false;
  }
}

/** Whether this browser can draw the backend selected by `search`: short-circuits on WebGL 2 so `checkWebgpu` is
 *  never called when WebGL 2 is present, and only allows WebGPU alone when `search` explicitly requests WebGPU. */
export function hasSupportedGraphics(
  search: string,
  checkWebgl2: () => boolean,
  checkWebgpu?: () => boolean,
): boolean {
  try {
    if (checkWebgl2()) return true;
  } catch {
    // WebGL 2 probe threw: fall through to explicit WebGPU check if requested.
  }
  if (!wantsWebgpu(search)) return false;
  try {
    return checkWebgpu?.() === true;
  } catch {
    return false;
  }
}

/** Whether this browser can draw the app with either WebGL 2 or WebGPU. */
export function hasGraphics(
  make: () => Probed,
  nav?: { gpu?: { requestAdapter?: unknown } | null } | null,
): boolean {
  return hasWebgl2(make) || hasWebgpu(nav);
}

/** Whether this browser supports WebAssembly JSPI (required by the Pion Wasm core worker). */
export function hasWasmJspi(
  wasm: { Suspending?: unknown; promising?: unknown } | null = typeof WebAssembly === "object"
    ? (WebAssembly as { Suspending?: unknown; promising?: unknown })
    : null,
): boolean {
  try {
    return typeof wasm?.Suspending === "function" && typeof wasm?.promising === "function";
  } catch {
    return false;
  }
}

/** The browser as far as its steps differ: Chromium's ones by the scheme their settings pages are on. */
export type Browser =
  | { kind: "chromium"; name: string; scheme: "chrome" | "edge" | "brave" | "opera" }
  | { kind: "firefox" }
  | { kind: "safari" }
  | { kind: "other" };

/** Which browser `ua` is (`brave`: navigator.brave is there, Brave saying Chrome in its agent). A phone's Chromium has
 *  no system settings page: it is told the general steps. */
export function browserOf(ua: string, brave = false): Browser {
  const phone = /Android|iPhone|iPad|iPod|Mobile/.test(ua);
  if (/Firefox\/|FxiOS\//.test(ua)) return { kind: "firefox" };
  if (!phone && /Edg\//.test(ua)) return { kind: "chromium", name: "Edge", scheme: "edge" };
  if (!phone && /OPR\//.test(ua)) return { kind: "chromium", name: "Opera", scheme: "opera" };
  if (!phone && /Chrome\//.test(ua)) return brave ? { kind: "chromium", name: "Brave", scheme: "brave" } : { kind: "chromium", name: "Chrome", scheme: "chrome" };
  if (/Safari\//.test(ua) && !/Chrome\/|CriOS\/|EdgiOS\/|OPiOS\/|OPR\/|EdgA\/|Edg\//.test(ua)) return { kind: "safari" };
  return { kind: "other" };
}

/** The languages the page speaks (the catalog's, client/i18n/catalog/<lang>). */
export type Lang = "zh" | "zh-TW" | "en" | "ja" | "ko";

const WORDS: Record<Lang, Record<string, string>> = { zh: zhBoot, "zh-TW": zhTwBoot, en: enBoot, ja: jaBoot, ko: koBoot };

/** The language a tag names (`zh-Hant`, `zh-HK`, `ja-JP`, `en-GB`), as web/ui's langOf reads it but for an empty one,
 *  which is English here as it always was. */
function langOfTag(tag: string): Lang {
  const l = tag.trim().toLowerCase().replaceAll("_", "-");
  if (/^zh-(hant|tw|hk|mo)(-|$)/.test(l)) return "zh-TW";
  if (/^zh(-|$)/.test(l)) return "zh";
  if (/^ja(-|$)/.test(l)) return "ja";
  if (/^ko(-|$)/.test(l)) return "ko";
  return "en";
}

/** The language the page speaks: the one the app was set to on this device where the web's pages kept it (src/prefs.ts'
 *  copy, `stillfail.prefs`), else the browser's. */
export function langFor(navigatorLanguage: string, kept: string | null): Lang {
  try {
    const prefs = kept ? (JSON.parse(kept) as { language?: unknown; lang?: unknown }) : null;
    const said = prefs?.language ?? prefs?.lang;
    // (`system`, or none: the browser's)
    if (typeof said === "string" && /^(zh|en|ja|ko)([-_]|$)/i.test(said.trim())) return langOfTag(said);
  } catch {
    // unreadable: the browser's
  }
  return langOfTag(navigatorLanguage);
}

/** Whether the page speaks Chinese, either script (langFor). */
export function chineseFor(navigatorLanguage: string, kept: string | null): boolean {
  const lang = langFor(navigatorLanguage, kept);
  return lang === "zh" || lang === "zh-TW";
}

/** Han and kana: no space between two of them (Hangul is spaced as words are). */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function firstCodePoint(s: string): string {
  const cp = s.codePointAt(0);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function lastCodePoint(s: string): string {
  if (s.length === 0) return "";
  const last = s.charCodeAt(s.length - 1);
  if (s.length >= 2 && last >= 0xdc00 && last <= 0xdfff) {
    const prev = s.charCodeAt(s.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) return s.slice(s.length - 2);
  }
  return s.slice(s.length - 1);
}

function ownString(map: Record<string, string> | undefined, key: string): string | undefined {
  if (!map || !Object.hasOwn(map, key)) return undefined;
  const v = map[key];
  return typeof v === "string" ? v : undefined;
}

/** The catalog's text for `key` in `lang` (English's where it has none), its `{names}` filled from `args`. The space the
 *  text puts between a name and CJK words goes where what is put in is CJK too: "Chrome 现在", "这个浏览器现在". */
export function bootText(lang: Lang, key: string, args: Record<string, string> = {}): string {
  const dict = Object.hasOwn(WORDS, lang) ? WORDS[lang] : undefined;
  const text = ownString(dict, key) ?? ownString(WORDS.en, key) ?? key;
  const parts: { kind: "lit" | "arg"; text: string }[] = [];
  let at = 0;
  for (const m of text.matchAll(/\{(\w+)\}/g)) {
    const start = m.index;
    if (start > at) parts.push({ kind: "lit", text: text.slice(at, start) });
    const value = ownString(args, m[1]!);
    if (value !== undefined) parts.push({ kind: "arg", text: value });
    else parts.push({ kind: "lit", text: m[0] });
    at = start + m[0].length;
  }
  if (at < text.length) parts.push({ kind: "lit", text: text.slice(at) });

  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.kind === "arg") {
      out += part.text;
      continue;
    }
    let chunk = part.text;
    const prev = i > 0 ? parts[i - 1]! : null;
    const next = i + 1 < parts.length ? parts[i + 1]! : null;
    if (chunk === " " && prev?.kind === "arg" && next?.kind === "arg") {
      if (UNSPACED.test(lastCodePoint(prev.text)) && UNSPACED.test(firstCodePoint(next.text))) {
        continue;
      }
    } else {
      if (prev?.kind === "arg" && chunk.startsWith(" ") && chunk.length > 1) {
        if (UNSPACED.test(lastCodePoint(prev.text)) && UNSPACED.test(firstCodePoint(chunk.slice(1)))) {
          chunk = chunk.slice(1);
        }
      }
      if (next?.kind === "arg" && chunk.endsWith(" ") && chunk.length > 1) {
        if (UNSPACED.test(lastCodePoint(chunk.slice(0, -1))) && UNSPACED.test(firstCodePoint(next.text))) {
          chunk = chunk.slice(0, -1);
        }
      }
    }
    out += chunk;
  }
  return out;
}

/** A part of a step's words: plain, or the name of a setting or a button (drawn stronger). */
export type Words = string | { b: string };

/** `text` in its parts, what the catalog puts in `[[…]]` drawn stronger: each language puts it where its words have it. */
export function splitBold(text: string): Words[] {
  const out: Words[] = [];
  let at = 0;
  for (const m of text.matchAll(/\[\[(.+?)\]\]/g)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ b: m[1]! });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** A step: its words, and an address to open (with a button that copies it) where it has one. */
export interface Step { words: Words[]; address?: string }
export interface Guide { title: string; lead: string; steps: Step[]; note: Words[]; retry: string; copy: string; copied: string; copyBy: string }

/** What the page says, for `b`, in `lang` (`true` Chinese, `false` English), naming `product` (the host's, brand.ts). */
export function guideFor(b: Browser, lang: Lang | boolean, product: string = STILLFAIL.name): Guide {
  const l: Lang = lang === true ? "zh" : lang === false ? "en" : lang;
  const say = (key: string, args?: Record<string, string>) => bootText(l, `web-boot.gpu.${key}`, args);
  const parts = (key: string, args?: Record<string, string>) => splitBold(say(key, args));
  const browser = b.kind === "chromium" ? b.name : b.kind === "firefox" ? "Firefox" : b.kind === "safari" ? "Safari" : say("thisBrowser");
  const base = {
    title: say("title"),
    lead: say("lead", { product, browser }),
    retry: say("retry"),
    copy: say("copy"),
    copied: say("copied"),
    copyBy: say("copyBy"),
  };
  if (b.kind === "chromium") {
    const setting = say(`setting.${b.scheme === "edge" || b.scheme === "opera" ? b.scheme : "default"}`);
    return {
      ...base,
      steps: [
        { words: parts("open"), address: `${b.scheme}://settings/system` },
        { words: parts("chromium.turnOn", { setting }) },
        { words: parts("chromium.relaunch") },
      ],
      note: parts("chromium.note", { address: `${b.scheme}://gpu` }),
    };
  }
  if (b.kind === "firefox") {
    return {
      ...base,
      steps: [
        { words: parts("open"), address: "about:preferences#general" },
        { words: parts("firefox.settings") },
        { words: parts("firefox.restart") },
      ],
      note: parts("firefox.note"),
    };
  }
  // (Safari, and a browser of no known steps: the same three, in their own words)
  return {
    ...base,
    steps: [{ words: parts(`${b.kind}.update`) }, { words: parts(`${b.kind}.settings`) }, { words: parts(`${b.kind}.restart`) }],
    note: parts(`${b.kind}.note`),
  };
}

/** What the page says when WebAssembly JSPI is unavailable, in `lang`, naming `product`. */
export function jspiGuideFor(b: Browser, lang: Lang | boolean, product: string = STILLFAIL.name): Guide {
  const l: Lang = lang === true ? "zh" : lang === false ? "en" : lang;
  const gpuSay = (key: string, args?: Record<string, string>) => bootText(l, `web-boot.gpu.${key}`, args);
  const say = (key: string, args?: Record<string, string>) => bootText(l, `web-boot.jspi.${key}`, args);
  const parts = (key: string, args?: Record<string, string>) => splitBold(say(key, args));
  const lead =
    b.kind === "other"
      ? say("leadOther", { product })
      : say("lead", { product, browser: b.kind === "chromium" ? b.name : b.kind === "firefox" ? "Firefox" : "Safari" });
  return {
    title: say("title"),
    lead,
    retry: gpuSay("retry"),
    copy: gpuSay("copy"),
    copied: gpuSay("copied"),
    copyBy: gpuSay("copyBy"),
    steps: [
      { words: parts("step.update") },
      { words: parts("step.relaunch") },
      { words: parts("step.desktop", { product }) },
    ],
    note: parts("note", { product }),
  };
}

/** How the handoff page stands (handoff-page.ts): the link handed to the desktop app, or offered there. */
export type HandoffState =
  /** `signedOut`: nobody is signed in here, known already (going on in the browser is signing in). */
  | { readonly kind: "opened"; readonly signedOut: boolean; readonly target?: HandoffTarget }
  | { readonly kind: "offer"; readonly target?: HandoffTarget };

/** The words of a state, in `lang`, naming `product`: what the page and its buttons say (test/web-boot-gate.test.ts
 *  holds every language to them). */
export function handoffWords(state: HandoffState, lang: Lang, product: string) {
  const say = (key: string) => bootText(lang, `web-boot.handoff.${key}`, { product });
  const target = state.target ?? "link";
  const suffix = target === "link" ? "" : `.${target}`;
  if (state.kind === "offer") {
    return { title: say(`offer.title${suffix}`), lead: say("offer.lead"), primary: say("open"), secondary: say("signIn"), quiet: null };
  }
  return {
    title: say(`opened.title${suffix}`),
    lead: say("opened.lead"),
    primary: say("openAgain"),
    secondary: say(state.signedOut ? "signIn" : "continue"),
    quiet: say("stay"),
  };
}

/** The words of a monoid.link chat's link (`/join`), in `lang`, naming `product`. */
export function joinWords(lang: Lang, product: string) {
  const say = (key: string) => bootText(lang, `web-boot.join.${key}`, { product });
  return { title: say("title"), lead: say("lead"), onComputer: say("onComputer"), open: say("open"), download: say("download"), copy: say("copy"), notCopied: say("notCopied"), copied: bootText(lang, "web-boot.gpu.copied") };
}
