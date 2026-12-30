// Run the service worker's notices (web/public/sw.js) over pages of its origin. A foreground page must answer to
// suppress a push. A click picks an app page by URL so even a frozen tab can take it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const SW = readFileSync(new URL("../web/public/sw.js", import.meta.url), "utf8");

type Answer = Record<string, unknown> | null;
interface Page {
  visibilityState: string;
  focused: boolean;
  url: string;
  posted: unknown[];
  focuses: number;
  answers: (m: Record<string, unknown>) => Answer;
  closeOnAnswer?: boolean;
  closeBeforeGet?: boolean;
  focusFailure?: "closed" | "denied";
  closed?: boolean;
}

function page(url: string, visible: boolean, focused: boolean, answers: Page["answers"] = () => null): Page {
  return { url, visibilityState: visible ? "visible" : "hidden", focused, posted: [], focuses: 0, answers };
}
const app = (visible = true, focused = false) => page("https://app.example/w/a/chats", visible, focused, (m) => (m.stillfailShowing ? { showing: visible } : null));
const signIn = (visible = true, focused = false) => page("https://app.example/login", visible, focused);

/** What the worker may reach beyond its pages: the network (`fetch`), Cache Storage (`caches`), browser identity and push manager. */
interface Outside {
  fetch?: (url: string, init?: Record<string, unknown>) => Promise<Response>;
  caches?: { open(name: string): Promise<{ put(url: string, res: Response): Promise<void>; match(url: string): Promise<Response | undefined> }>; keys(): Promise<string[]> };
  language?: string;
  userAgent?: string;
  pushManager?: {
    getSubscription?: () => Promise<{ endpoint: string; options?: { applicationServerKey?: ArrayBuffer | Uint8Array | null }; toJSON?: () => unknown } | null>;
    subscribe?: (options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer | Uint8Array }) => Promise<{ endpoint?: string; toJSON: () => unknown }>;
  };
}

function worker(pages: Page[], hold = false, outside: Outside = {}) {
  const timers: (() => void)[] = [];
  const handlers = new Map<string, (e: unknown) => void>();
  const shown: unknown[] = [];
  const opened: string[] = [];
  let windowInteraction = false;
  const consumeWindowInteraction = () => {
    if (!windowInteraction) throw new DOMException("No window interaction left", "InvalidAccessError");
    windowInteraction = false;
  };
  // (a port's answer comes at once; one that never answers is given up at its deadline, next turn here)
  class MessageChannel {
    port1: { onmessage: ((e: { data: unknown }) => void) | null } = { onmessage: null };
    port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }) };
  }
  const clientOf = (p: Page, id: string) => {
    const postMessage = (m: Record<string, unknown>, ports?: { postMessage(d: unknown): void }[]) => {
      p.posted.push(m);
      const a = p.answers(m);
      if (a && ports?.[0]) {
        ports[0].postMessage(a);
        if (p.closeOnAnswer) p.closed = true;
      }
    };
    return {
      id, get visibilityState() { return p.visibilityState; }, get focused() { return p.focused; }, url: p.url,
      focus: async () => {
        if (p.focusFailure === "denied") throw new DOMException("Cannot focus the tab", "InvalidAccessError");
        consumeWindowInteraction();
        if (p.focusFailure === "closed") p.closed = true;
        if (p.closed) throw new DOMException("The tab closed", "NotFoundError");
        p.focuses++;
        return { postMessage };
      },
      postMessage,
    };
  };
  const clients = new Map(pages.map((p, i) => [String(i), p]));
  const self = {
    addEventListener: (name: string, f: (e: unknown) => void) => handlers.set(name, f),
    clients: {
      matchAll: async () => Array.from(clients).filter(([, p]) => !p.closed).map(([id, p]) => clientOf(p, id)),
      get: async (id: string) => {
        const p = clients.get(id);
        if (p?.closeBeforeGet) p.closed = true;
        return p && !p.closed ? clientOf(p, id) : undefined;
      },
      openWindow: async (u: string) => {
        consumeWindowInteraction();
        opened.push(u);
      },
      claim: async () => undefined,
    },
    registration: {
      showNotification: async (title: string, o: unknown) => { shown.push({ title, o }); },
      ...(outside.pushManager ? { pushManager: outside.pushManager } : {}),
    },
    skipWaiting: () => undefined,
    location: { origin: "https://app.example" },
  };
  vm.runInNewContext(SW, {
    self, MessageChannel, setTimeout: (f: () => void) => (hold ? timers.push(f) : setImmediate(f)), clearTimeout: () => undefined, URL, Response, ReadableStream, TextDecoder, atob, Uint8Array,
    fetch: outside.fetch, caches: outside.caches, navigator: { language: outside.language ?? "en-US", userAgent: outside.userAgent ?? "" }, AbortSignal: { timeout: () => undefined },
  });
  const run = (name: string, e: Record<string, unknown>) => {
    let waited: Promise<unknown> = Promise.resolve();
    handlers.get(name)!({ ...e, waitUntil: (p: Promise<unknown>) => { waited = p; } });
    return waited;
  };
  return {
    shown, opened, timers,
    push: (more: Record<string, unknown> = {}) => run("push", { data: { json: () => ({ type: "notice", title: "Lin", body: "hi", tag: "t", url: "/w/a/chats/c1", ...more }) } }),
    subscriptionChange: (more: Record<string, unknown> = {}) => run("pushsubscriptionchange", more),
    click: () => {
      windowInteraction = true;
      return run("notificationclick", { notification: { close: () => undefined, data: { url: "/w/a/chats/c1" } } });
    },
  };
}

test("only the sign-in page looked at: the notice is shown", async () => {
  const w = worker([signIn()]);
  await w.push();
  assert.equal(w.shown.length, 1);
});

test("the app looked at shows it itself: not shown; the app behind: shown", async () => {
  let w = worker([signIn(), app(true)]);
  await w.push();
  assert.equal(w.shown.length, 0);
  w = worker([app(false)]);
  await w.push();
  assert.equal(w.shown.length, 1);
});

test("a notice clicked with only the sign-in page focused opens its chat in a window of its own", async () => {
  const login = signIn(true, true);
  const w = worker([login]);
  await w.click();
  assert.deepEqual(w.opened, ["/w/a/chats/c1"]);
  assert.equal(login.focuses, 0);
});

test("a notice clicked focuses the app page directly without messaging the sign-in page", async () => {
  const login = signIn(true, true);
  const a = app(false, false);
  const w = worker([login, a]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.equal(a.focuses, 1);
  assert.equal(login.focuses, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted)), [{ stillfailNavigate: "/w/a/chats/c1" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(login.posted)), [], "the sign-in page is never asked or told to open the chat");
});

test("a notice clicked focuses a frozen background mobile PWA tab immediately without waiting for MessageChannel", async () => {
  const frozenPwa = page("https://app.example/w/a/chats", false, false, () => null);
  const w = worker([frozenPwa], true);
  await w.click();
  assert.equal(w.timers.length, 0, "no noticeAsk timeout runs before focus()");
  assert.deepEqual(w.opened, [], "existing PWA window is focused instead of cold-rebooting via openWindow");
  assert.equal(frozenPwa.focuses, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(frozenPwa.posted)), [{ stillfailNavigate: "/w/a/chats/c1" }]);
});

test("a notice clicked skips all standalone non-app pages and opens a window when no app tab exists", async () => {
  const standalone = [
    page("https://app.example/login", true, true),
    page("https://app.example/auth/callback?code=1", false, false),
    page("https://app.example/connect/station", false, false),
    page("https://app.example/connect/comma", false, false),
    page("https://app.example/slack/installed", false, false),
    page("https://app.example/l4es/connected", false, false),
    page("https://app.example/vault/oauth", false, false),
    page("https://app.example/admin/users", false, false),
    page("https://app.example/w/a/s/b/services/preview", false, false),
  ];
  const w = worker(standalone, true);
  await w.click();
  assert.equal(w.timers.length, 0);
  assert.deepEqual(w.opened, ["/w/a/chats/c1"]);
  for (const p of standalone) {
    assert.equal(p.focuses, 0, p.url);
    assert.deepEqual(p.posted, [], p.url);
  }
});

test("a notice skips the monoid.link landing page but can wake the app at a bare /join", async () => {
  const landing = page("https://app.example/join?web=1#made-up-key", true, true);
  const background = page("https://app.example/join", false, false);
  const w = worker([landing, background], true);
  await w.click();
  assert.equal(landing.focuses, 0);
  assert.deepEqual(landing.posted, []);
  assert.equal(background.focuses, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(background.posted)), [{ stillfailNavigate: "/w/a/chats/c1" }]);
  assert.deepEqual(w.opened, []);
});

for (const path of ["/v1/auth/done", "/v1/auth/device/complete", "/v1/auth/device/example", "/v1/auth/google/callback", "/web.html"]) {
  test(`a notice skips ${path} and focuses the background app`, async () => {
    const standalone = page(`https://app.example${path}`, true, true);
    const background = app(false);
    const w = worker([standalone, background]);
    await w.click();
    assert.equal(standalone.focuses, 0);
    assert.deepEqual(standalone.posted, []);
    assert.equal(background.focuses, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(background.posted)), [{ stillfailNavigate: "/w/a/chats/c1" }]);
    assert.deepEqual(w.opened, []);
  });
}

test("a notice skips every static HTML page under web/public and opens a new app window", async () => {
  const files = readdirSync(new URL("../web/public/", import.meta.url), { encoding: "utf8", recursive: true })
    .filter((name) => name.endsWith(".html"));
  assert.ok(files.length > 0);
  const pages = files.flatMap((file) => {
    const path = new URL(file, "https://app.example/").href.slice(0, -".html".length);
    return [path + ".html", path, path + "/"].map((url) => page(url, false, false));
  });
  const w = worker(pages);
  await w.click();
  for (const p of pages) {
    assert.equal(p.focuses, 0, p.url);
    assert.deepEqual(p.posted, [], p.url);
  }
  assert.deepEqual(w.opened, ["/w/a/chats/c1"]);
});

test("a notice clicked prefers focused over visible over hidden app tabs", async () => {
  const hidden = app(false, false);
  const visible = app(true, false);
  const focused = app(true, true);
  let w = worker([hidden, visible, focused]);
  await w.click();
  assert.equal(focused.focuses, 1);
  assert.equal(visible.focuses, 0);
  assert.equal(hidden.focuses, 0);

  const hidden2 = app(false, false);
  const visible2 = app(true, false);
  w = worker([hidden2, visible2]);
  await w.click();
  assert.equal(visible2.focuses, 1);
  assert.equal(hidden2.focuses, 0);
});

test("a notice opens a new tab if the app tab closes before focus", async () => {
  const closing = app(true, true);
  closing.closeBeforeGet = true;
  const w = worker([closing]);
  await w.click();
  assert.deepEqual(w.opened, ["/w/a/chats/c1"]);
  assert.equal(closing.focuses, 0);
  assert.equal(closing.posted.length, 0);
});

test("a notice uses the next app tab if the focused app tab closes before focus", async () => {
  const closing = app(true, true);
  closing.closeBeforeGet = true;
  const other = app(false);
  const w = worker([other, closing]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.equal(closing.focuses, 0);
  assert.equal(other.focuses, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(other.posted.at(-1))), { stillfailNavigate: "/w/a/chats/c1" });
});

test("a notice still reaches another tab if the first closes during focus", async () => {
  const closing = app(true, true);
  closing.focusFailure = "closed";
  const other = app(false);
  const w = worker([closing, other]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.equal(other.focuses, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(other.posted.at(-1))), { stillfailNavigate: "/w/a/chats/c1" });
});

test("a notice still reaches a live app tab when the browser refuses focus", async () => {
  const a = app();
  a.focusFailure = "denied";
  const w = worker([a]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted.at(-1))), { stillfailNavigate: "/w/a/chats/c1" });
});

test("push asks multiple visible pages concurrently without waiting on them one by one", async () => {
  const logins = [signIn(true, true), signIn(true, false), signIn(true, false)];
  const a = app(true, false);
  const w = worker([...logins, a], true);
  const pushed = w.push();
  await new Promise((done) => setImmediate(done));
  for (const p of [...logins, a]) assert.deepEqual(JSON.parse(JSON.stringify(p.posted))[0], { stillfailShowing: 1 });
  assert.equal(w.timers.length, 4);
  for (const t of w.timers) t();
  await pushed;
  assert.equal(w.shown.length, 0);
});

test("desktop Chrome, Android Chrome, and Firefox keep foreground push suppression intact", async () => {
  const nonWebKitAgents = [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  ];
  for (const userAgent of nonWebKitAgents) {
    let fetches = 0;
    const w = worker([app(true, true)], false, {
      userAgent,
      pushManager: { getSubscription: async () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/abc" }) },
      caches: storage().caches,
      fetch: async () => { fetches++; return json(WORDS.en); },
    });
    await w.push({ kind: "block", noticeCode: CODE, lang: "en" });
    assert.equal(w.shown.length, 0, userAgent);
    assert.equal(fetches, 0, userAgent);
  }
});

test("Apple WebKit and Safari PWAs always show notifications even when the app tab is visible", async () => {
  const webkitAgents = [
    // iOS Home Screen standalone PWA (omits Safari/ token)
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
    // iOS Safari
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    // macOS / iPadOS Safari
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  ];
  for (const userAgent of webkitAgents) {
    const a = app(true, true);
    const w = worker([a], false, { userAgent });
    await w.push();
    assert.equal(w.shown.length, 1, userAgent);
    assert.equal(a.posted.length, 0, `no foreground suppression probe needed on WebKit: ${userAgent}`);
  }
});

test("Apple Push Service endpoints force visible notifications even without a WebKit user agent", async () => {
  const a = app(true, true);
  const w = worker([a], false, {
    userAgent: "",
    pushManager: { getSubscription: async () => ({ endpoint: "https://web.push.apple.com/Q12345" }) },
  });
  await w.push();
  assert.equal(w.shown.length, 1);
});

test("pushsubscriptionchange forwards event.newSubscription without re-subscribing", async () => {
  let subscribeCalls = 0;
  const a = app(true, true);
  const w = worker([a], false, {
    pushManager: {
      subscribe: async () => { subscribeCalls++; return { toJSON: () => ({ endpoint: "https://push.example/unused" }) }; },
    },
  });
  await w.subscriptionChange({
    newSubscription: { toJSON: () => ({ endpoint: "https://web.push.apple.com/new", keys: { p256dh: "k" } }) },
  });
  assert.equal(subscribeCalls, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted)), [{
    stillfailPushChanged: 1,
    token: JSON.stringify({ endpoint: "https://web.push.apple.com/new", keys: { p256dh: "k" } }),
  }]);
});

test("pushsubscriptionchange re-subscribes with oldSubscription applicationServerKey and notifies clients", async () => {
  const oldKey = new Uint8Array([1, 2, 3, 4]);
  const subscribedWith: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer | Uint8Array }[] = [];
  let fetches = 0;
  const a = app(false, false);
  const w = worker([a], false, {
    fetch: async () => { fetches++; return json({ vapid: "AQID" }); },
    pushManager: {
      subscribe: async (opts) => {
        subscribedWith.push(opts);
        return { toJSON: () => ({ endpoint: "https://web.push.apple.com/rotated" }) };
      },
    },
  });
  await w.subscriptionChange({ oldSubscription: { options: { applicationServerKey: oldKey } } });
  assert.equal(fetches, 0);
  assert.equal(subscribedWith.length, 1);
  assert.equal(subscribedWith[0]!.userVisibleOnly, true);
  assert.equal(subscribedWith[0]!.applicationServerKey, oldKey);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted)), [{
    stillfailPushChanged: 1,
    token: JSON.stringify({ endpoint: "https://web.push.apple.com/rotated" }),
  }]);
});

test("pushsubscriptionchange falls back to /v1/push/key when oldSubscription has no key", async () => {
  const asked: string[] = [];
  const subscribedWith: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }[] = [];
  const a = app(false, false);
  const w = worker([a], false, {
    fetch: async (url) => { asked.push(url); return json({ vapid: "AQID" }); },
    pushManager: {
      subscribe: async (opts) => {
        subscribedWith.push(opts as { userVisibleOnly: boolean; applicationServerKey: Uint8Array });
        return { toJSON: () => ({ endpoint: "https://web.push.apple.com/fetched" }) };
      },
    },
  });
  await w.subscriptionChange({});
  assert.deepEqual(asked, ["/v1/push/key"]);
  assert.equal(subscribedWith.length, 1);
  assert.equal(subscribedWith[0]!.userVisibleOnly, true);
  assert.deepEqual(Array.from(subscribedWith[0]!.applicationServerKey), [1, 2, 3]);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted)), [{
    stillfailPushChanged: 1,
    token: JSON.stringify({ endpoint: "https://web.push.apple.com/fetched" }),
  }]);
});

test("pushsubscriptionchange notifies clients to re-sync when re-subscription fails offline", async () => {
  const a = app(false, false);
  const w = worker([a], false, {
    fetch: async () => { throw new TypeError("offline"); },
    pushManager: {
      subscribe: async () => { throw new Error("AbortError"); },
    },
  });
  await w.subscriptionChange({});
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted)), [{ stillfailPushChanged: 1 }]);
});

// A station's own notice says its words in the reader's language (web/src/push-notice.ts): the code the cloud forwarded
// (cloud/src/push.ts `withCode`), said from the catalog the build serves at /push-words/<lang>.json.
const CODE = JSON.stringify({ key: "station.notice.loginWithin", args: { text: "Please log in to Claude", minutes: 5 } });
const WORDS = {
  ja: { "station.notice.loginWithin": "{text}（{minutes} 分以内にサインインしてください）", "cloud.notice.block": "対応が必要 · {text}", "cloud.notice.failed": "エラー · {text}", "cloud.notice.plain.link": "[リンク]", "cloud.notice.plain.image": "[画像]", "cloud.notice.plain.file": "[ファイル]" },
  en: { "station.notice.loginWithin": "{text} (log in within {minutes} min)", "cloud.notice.block": "Needs you · {text}", "cloud.notice.failed": "Failed · {text}", "cloud.notice.plain.link": "[link]", "cloud.notice.plain.image": "[image]", "cloud.notice.plain.file": "[file]" },
};
const JA_SAID = "対応が必要 · Please log in to Claude（5 分以内にサインインしてください）";
const EN_SAID = "Needs you · Please log in to Claude (log in within 5 min)";
const json = (words: unknown, type = "application/json") => new Response(JSON.stringify(words), { headers: { "content-type": type } });

/** A Cache Storage that remembers what was put, by cache name then URL. */
function storage() {
  const kept = new Map<string, Map<string, Response>>();
  return {
    kept,
    caches: {
      open: async (name: string) => {
        const cache = kept.get(name) ?? new Map<string, Response>();
        kept.set(name, cache);
        return { put: async (url: string, res: Response) => void cache.set(url, res), match: async (url: string) => cache.get(url)?.clone() };
      },
      keys: async () => [...kept.keys()],
    },
  };
}
const bodyOf = (w: { shown: unknown[] }) => (w.shown[0] as { o: { body: string } }).o.body;

test("a block notice with a code is said in the language the cloud gave, from the words fetched with no cache and kept", async () => {
  const store = storage();
  const asked: { url: string; init: Record<string, unknown> | undefined }[] = [];
  const w = worker([app(false)], false, { caches: store.caches, fetch: async (url, init) => { asked.push({ url, init }); return json(WORDS.ja); } });
  await w.push({ kind: "block", noticeCode: CODE, lang: "ja" });
  assert.equal(bodyOf(w), JA_SAID);
  assert.deepEqual(asked.map((a) => a.url), ["/push-words/ja.json"]);
  assert.equal(asked[0]!.init?.cache, "no-cache");
  assert.ok(store.kept.get("stillfail-push-words-v1")?.has("/push-words/ja.json"), "kept for when offline");
  assert.ok([...store.kept.keys()].every((k) => !k.startsWith("stillfail-assets-")), "a cache the assets' clean-up leaves alone");
});

test("offline, the words kept before are used; with none kept, the cloud's own text is shown", async () => {
  const store = storage();
  await (await store.caches.open("stillfail-push-words-v1")).put("/push-words/en.json", json(WORDS.en));
  const offline = async () => { throw new TypeError("offline"); };
  let w = worker([app(false)], false, { caches: store.caches, fetch: offline });
  await w.push({ kind: "block", noticeCode: CODE, lang: "en" });
  assert.equal(bodyOf(w), EN_SAID);
  w = worker([app(false)], false, { caches: storage().caches, fetch: offline });
  await w.push({ kind: "block", noticeCode: CODE, lang: "en" });
  assert.equal(bodyOf(w), "hi");
});

test("a 404, the app's page, bad JSON, words that are not an object or lack the cloud's wrapper words never say a notice: the cloud's text is shown, nothing kept", async () => {
  for (const answer of [
    () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } }),
    () => new Response("<title>app</title>", { headers: { "content-type": "text/html" } }),
    () => new Response("{not json", { headers: { "content-type": "application/json" } }),
    () => json([1, 2]),
    () => json("words"),
    // (a catalog cut short: no wrapper words, or one empty, would show the key itself)
    () => json({ "station.notice.loginWithin": WORDS.en["station.notice.loginWithin"] }),
    () => json({ ...WORDS.en, "cloud.notice.failed": " " }),
    () => json({ ...WORDS.en, "cloud.notice.plain.link": 3 }),
  ]) {
    const store = storage();
    const w = worker([app(false)], false, { caches: store.caches, fetch: async () => answer() });
    await w.push({ kind: "failed", noticeCode: CODE, lang: "en" });
    assert.equal(bodyOf(w), "hi");
    assert.equal([...store.kept.values()].reduce((n, c) => n + c.size, 0), 0, "nothing kept");
  }
});

test("a code the catalog does not know, or a bad one, is not said: the cloud's text is shown", async () => {
  for (const code of [JSON.stringify({ key: "station.notice.noSuchKey" }), "not json", JSON.stringify({ key: "station.notice.loginWithin" })]) {
    const w = worker([app(false)], false, { caches: storage().caches, fetch: async () => json(WORDS.en) });
    await w.push({ kind: "block", noticeCode: code, lang: "en" });
    assert.equal(bodyOf(w), "hi", code);
  }
});

test("a notice that is no block or failed fetches nothing, even with a code", async () => {
  let fetches = 0;
  const w = worker([app(false)], false, { caches: storage().caches, fetch: async () => { fetches++; return json(WORDS.en); } });
  await w.push({ kind: "message", noticeCode: CODE, lang: "en" });
  await w.push({ kind: "block", lang: "en" });
  assert.equal(fetches, 0);
  assert.equal(bodyOf(w), "hi");
});

test("a notice the app looked at shows itself is not said, and no words are fetched", async () => {
  let fetches = 0;
  const w = worker([app(true)], false, { caches: storage().caches, fetch: async () => { fetches++; return json(WORDS.en); } });
  await w.push({ kind: "block", noticeCode: CODE, lang: "en" });
  assert.equal(w.shown.length, 0);
  assert.equal(fetches, 0);
});

test("with no language from the cloud, the browser's is used", async () => {
  const asked: string[] = [];
  const w = worker([app(false)], false, { language: "ja-JP", caches: storage().caches, fetch: async (url) => { asked.push(url); return json(WORDS.ja); } });
  await w.push({ kind: "block", noticeCode: CODE });
  assert.deepEqual(asked, ["/push-words/ja.json"]);
  assert.equal(bodyOf(w), JA_SAID);
});

test("a language the cloud says as a locale is read as the catalog's (zh-Hant, zh-TW, a language with no catalog)", async () => {
  const asked: string[] = [];
  for (const lang of ["zh-Hant-HK", "fr-FR", "ko_KR"]) {
    const w = worker([app(false)], false, { caches: storage().caches, fetch: async (url) => { asked.push(url); return json(WORDS.en); } });
    await w.push({ kind: "block", noticeCode: CODE, lang });
  }
  assert.deepEqual(asked, ["/push-words/zh-TW.json", "/push-words/en.json", "/push-words/ko.json"]);
});
