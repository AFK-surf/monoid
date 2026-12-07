// still.fail's app (apps/mbui, the same one every device runs) in a browser: mbui's web host (libs/ui/web/host.js)
// draws it on a canvas, and the core it talks to is this page's, the web's own worker (src/core/worker.ts), given to it
// as `globalThis.__mbcore` (mbui/core's js.mbt). What the app says is a message's JSON and maybe bytes beside it, as
// on the native hosts (src/core/core_native.c there); what the worker says back goes to mbui's queue on the channel
// "core" (the host's `post`), its bytes beside its JSON.
import { BUILT_AT } from "../core/built.ts";
import { BETA } from "../channel.ts";
import { PREVIEW_ORIGIN } from "../previewOrigin.ts";
import { takeShare } from "./share.ts";
import { ErrorGate, isNoise, thrownText } from "./client-error.ts";
import { planLinkHandoff, STAY_IN_WEB_KEY } from "./link-handoff.ts";
import { installWebReports } from "./reports.ts";
import { CoreWorker } from "./core-worker.ts";
import { PushSubscriber } from "./push.ts";
import { pageLife } from "./page-life.ts";
import { bootGoesWithFirstFrame, bootMarkOut, fetchedAhead } from "./boot.ts";
import { ScreenPeripherals } from "./screen-peripherals.ts";
import { claimAnswered, claimCall, claimer, type KeptIn, pending, taken } from "./referral.ts";
import { handedOn } from "../login/handed.ts";
// the app's words' face in a browser: the web's own Inter (its Latin, as the web's pages have it), not the whole face
// the native hosts carry (apps/mbui src/sfbase/inter_face_js.mbt)
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";

/// The worker's name, as the web's pages name theirs (src/core/client.ts): one build's pages share its core.
const workerName = `stillfail-core-${BUILT_AT}${BETA ? "-test" : ""}`;

interface MbHost {
  post(channel: string, json: string, bytes?: Uint8Array): void;
}

const host = (): MbHost | undefined => (globalThis as { __mbhost?: MbHost }).__mbhost;

/// The core's worker, one at a time, each handed the accounts signed in on the sign-in page since (core-worker.ts).
const cores = new CoreWorker<Worker>();

/// The ids of this page's own `client.error` calls (reportClientError): past the app's and HANDOVER's, their answers
/// not the app's.
const REPORT_FIRST = 2 ** 31 + 1;
let nextReport = REPORT_FIRST;

const gate = new ErrorGate();

/// This browser's storage, where it has one (a private window's may refuse).
function kept(): KeptIn | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

// Someone's referral code the page was opened with, taken off its address and kept before anything reads it (the
// sign-in it may go to, the link the app is told): claimed as the account that signs in (referral.ts).
{
  const ref = taken(location, kept(), Date.now());
  if (ref.replaceUrl !== null) {
    try {
      history.replaceState(history.state, "", ref.replaceUrl);
    } catch {
      // Address replacement refused: the code is kept all the same.
    }
  }
}

/// An error of the page's or of its core's worker, sent to the core as the app's are (its `client.error` span, mbui's
/// reports.mbt), only while the worker runs.
function reportClientError(source: string, message: string): void {
  const worker = cores.current;
  if (!worker) return;
  const summary = gate.pass(source, message, Date.now());
  if (summary === null) return;
  worker.postMessage({ id: nextReport++, call: "client.error", params: { source, message: summary } });
}

let errorsHeard = false;

/// The page's errors not caught and promises refused with nobody to hear it, reported (once a page).
function hearErrors(): void {
  if (errorsHeard) return;
  errorsHeard = true;
  addEventListener("error", (event: ErrorEvent) => {
    const text = thrownText(event.error) || (event.message ?? "");
    if (isNoise(text) || isNoise(event.message ?? "")) return;
    reportClientError("web_error", text);
  });
  addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    const text = thrownText(event.reason);
    if (isNoise(text)) return;
    reportClientError("web_rejection", text);
  });
}

/// What worker `from` says, to the app: its JSON without the bytes, and those beside it.
function toApp(data: unknown, from: Worker): void {
  if (typeof data !== "object" || data === null) return;
  // (the handover's answer; a `fatal` ends the worker, a `rejoin` hands the accounts again: then the app's, as all)
  if (cores.heard(data, from)) return;
  // (the referral's claim, this page's own: referral.ts)
  if (claimAnswered(kept(), data)) return;
  const id = (data as { id?: unknown }).id;
  // (the reports' and the screens' devices' own calls, screen-peripherals.ts: past REPORT_FIRST too)
  if (typeof id === "number" && id >= REPORT_FIRST) return;
  peripherals.fromCore(data);
  const message = data as { bytes?: unknown; retired?: boolean; rejoin?: boolean; fault?: { name: string; message: string; stack?: string } };
  // A newer build's core took over: this page is of the older build and loads the newer.
  if (message.retired) {
    location.reload();
    return;
  }
  // An error the core survived: the worker's console is out of reach, so said here.
  if (message.fault) {
    console.error("still.fail core:", message.fault.message, message.fault.stack ?? "");
    reportClientError("core_fault", `${message.fault.name}: ${message.fault.message}`);
    return;
  }
  // (`rejoin`: another tab's worker runs the core now; the app asks it again, mbui/core's core.mbt)
  if (message.bytes instanceof Uint8Array) {
    const { bytes, ...rest } = message;
    host()?.post("core", JSON.stringify(rest), bytes as Uint8Array);
  } else host()?.post("core", JSON.stringify(message));
}

/// What a screen's view takes of this browser's devices while the app drives it (its microphone, controllers, the
/// pointer held, the keys in full screen), following what the app and the core say of the views.
const peripherals = new ScreenPeripherals({
  post: (message) => cores.current?.postMessage(message),
  canvas: () => document.getElementById("c") as HTMLCanvasElement | null,
});

/// The core's worker, started as the page loads: its databases and the station links come up while the app's script is
/// still on its way (the app's `start` takes the one there is).
function startWorker(): void {
  cores.start(() => {
    void navigator.storage?.persist?.().catch(() => false);
    // Spelled out: Vite bundles a worker only from a literal `new Worker(new URL(…, import.meta.url))`.
    const started = new Worker(new URL("../core/worker.ts", import.meta.url), { type: "module", name: workerName });
    started.onmessage = (event: MessageEvent) => toApp(event.data, started);
    started.onerror = (event) => {
      cores.ended(started);
      host()?.post("core", JSON.stringify({ fatal: event.message || "the core's worker failed" }));
    };
    hearErrors();
    return started;
  });
}

function start(): boolean {
  startWorker();
  return true;
}

function send(json: string, bytes: Uint8Array | null): void {
  const worker = cores.current;
  if (!worker) return;
  let message: unknown;
  try {
    message = JSON.parse(json);
  } catch {
    return;
  }
  peripherals.fromApp(message);
  const taken = withFiles(message, bytes);
  // (bytes beside another call: handed over with it, as a native host's bridge hands them, src/core/worker.ts unwrap)
  if (bytes !== null && taken === message) worker.postMessage({ withBytes: message, bytes });
  else worker.postMessage(taken);
}

interface MbHostFiles {
  heldFile?(id: number): File | null;
}

/// The files of a `composer.add` as the web's core takes them, Blobs in the message itself (client/core-ts/src/
/// composer.ts FileIn): the app's are read whole and beside it (`blob.hostBytes`: where in `bytes`), or held by the
/// host (`blob.hostFile`: the page's File for it, web/host.js H.heldFile), as the native engines' bridge takes them
/// (client/core-ts/src/hosts/bridge.ts).
function withFiles(message: unknown, bytes: Uint8Array | null): unknown {
  const m = message as { call?: unknown; params?: { files?: unknown } } | null;
  if (m?.call !== "composer.add" || !Array.isArray(m.params?.files)) return message;
  const out = structuredClone(m) as typeof m & { params: { files: unknown[] } };
  for (const f of out.params.files as { blob?: { hostBytes?: unknown; hostFile?: unknown; type?: unknown } }[]) {
    const b = f?.blob;
    if (!b) continue;
    const type = typeof b.type === "string" ? b.type : "";
    const at = b.hostBytes;
    if (bytes && Array.isArray(at) && at.length === 2 && Number.isSafeInteger(at[0]) && Number.isSafeInteger(at[1]) && at[0] >= 0 && at[1] >= 0 && at[0] + at[1] <= bytes.length) {
      f.blob = new Blob([bytes.slice(at[0], at[0] + at[1])], { type }) as never;
    } else if (typeof b.hostFile === "number") {
      const file = (host() as (MbHost & MbHostFiles) | undefined)?.heldFile?.(b.hostFile) ?? null;
      if (file) f.blob = file as never;
      else delete f.blob;
    }
  }
  return out;
}

function stop(): void {
  peripherals.stop();
  cores.stop();
}

installWebReports(String(BUILT_AT));

(globalThis as { __mbcore?: unknown }).__mbcore = {
  start: (_dataDir: string, _cloud: string, _beta: boolean) => start(),
  send,
  stop,
  // Signing in is the web's sign-in page (web/src/login, no core: `url`, the core's own way there, is not taken), which
  // brings it back here (mbui/core's js.mbt `auth_return_to`) with the account for this page's core (handOver).
  signIn: (_url: string) => {
    location.assign(`/login?return_to=${encodeURIComponent(location.pathname + location.search)}`);
    return true;
  },
};
// Hidden, the page lets go of what it asked of the core; shown again from the browser's back/forward cache, it asks
// again (`rejoin`, as when another tab's worker takes the core over) what the core let go of then (page-life.ts).
pageLife(globalThis, {
  bye: () => {
    peripherals.stop();
    const worker = cores.current;
    if (!worker) return false;
    worker.postMessage({ bye: true });
    return true;
  },
  rejoin: () => {
    // (the accounts still waiting handed again: the core let go of the page's asks as it was hidden)
    cores.rejoined();
    host()?.post("core", JSON.stringify({ rejoin: true }));
  },
});

/// The host, then the app: each a classic script, in order (the app runs as it loads, and finds both).
function load(src: string): Promise<void> {
  return new Promise((done, failed) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => done();
    s.onerror = () => failed(new Error(`${src} did not load`));
    document.body.appendChild(s);
  });
}

/// The accounts the sign-in page handed on, as the worker is handed them (handover.ts): the newest claims a referral.
const handed = handedOn();
startWorker();

/// The accounts signed in on the sign-in page since are handed to the core (startWorker) before the app asks who is
/// signed in: the app waits for that (`handOver`, below).

/// The files the app carries (fonts, the formulas' outlines: apps/mbui's tools/assets), fetched beside its script and
/// given to it as `globalThis.__mbassets`: the face its words start in before it runs, the rest once it runs (read as
/// they are drawn: code, a formula, the share card), the page drawn again as each comes. One
/// that does not come is left out: the app draws in the system's faces where its own is missing.
const assets: Record<string, Uint8Array> = {};
(globalThis as { __mbassets?: Record<string, Uint8Array> }).__mbassets = assets;
const fetchCarried = (name: string, url = `/mbui/assets/${name}?b=${BUILT_AT}`) =>
  fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null), () => null)
    .then((b) => { if (b) assets[name] = new Uint8Array(b); });
const starting = fetchCarried("inter.woff2", interLatin);
// the app's script fetched beside the host's, run only once the mark has gone (boot.ts)
const appScript = `/mbui/app.js?b=${BUILT_AT}`;
const appFetched = fetchedAhead(appScript);

// (named by this build: a page of a newer build never runs an older app's script from the browser's cache)
await load(`/mbui/host.js?b=${BUILT_AT}`);
// mbui.html's mark while the app comes, taken away with the app's first frame (boot.ts)
bootGoesWithFirstFrame(host() as never);
// where a web service's page is shown (cloud/src/preview.ts, the host's site view)
(host() as { siteFrame?: string } | undefined)!.siteFrame = `${PREVIEW_ORIGIN}/_stillfail/frame`;
// what /share was given, for the app to take (share.ts), said before the app runs
takeShare((channel, json) => host()?.post(channel, json), (open) => {
  const h = host() as { openUrl?(url: string): boolean } | undefined;
  if (h) h.openUrl = open;
});
await starting;
await cores.handOver;
claimReferral();
await appFetched;
await bootMarkOut();
await load(appScript);
for (const name of ["jetbrains_mono.ttf", "math_glyphs.gz", "share_400.gz", "share_600.gz"])
  void fetchCarried(name).then(() => (host() as { requestFrame?(): void } | undefined)?.requestFrame?.());

/// A referral code kept (referral.ts) claimed as the account just signed in here, or the one it was last tried as;
/// nothing where neither is, the code kept for the next sign-in.
function claimReferral(): void {
  const storage = kept();
  const worker = cores.current;
  const p = pending(storage, Date.now());
  if (!storage || !worker || !p) return;
  const account = claimer(p, handed);
  if (account !== null) worker.postMessage(claimCall(storage, p, account));
}

/// The host's say of pushes (web/host.js: H.pushToken, H.pushService, H.noticeTapped).
interface MbHostPush {
  pushToken: string;
  pushService: string;
  noticeTapped(opens: string): void;
  requestFrame?(): void;
}

/// Pushes while no page of the app is open, through the service worker (/sw.js) as the web's
/// pages had them (src/notify.ts syncPush): once the browser lets the page notify, this browser's subscription to the
/// cloud's key, given to the app as its push token (`web`), which registers it with the accounts as its `notify` says
/// (apps/mbui sfbase/notices.mbt push_sync); one that failed on the way is tried again online (push.ts). A push's
/// notification clicked opens its chat in the app.
const pushes = new PushSubscriber({
  allowed: () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && Notification.permission === "granted" && host() !== undefined,
  key: async () => {
    // (the worker registered first, as it serves the drive too: whatever comes of the key)
    await navigator.serviceWorker.register("/sw.js");
    const answer = await fetch("/v1/push/key");
    if (!answer.ok) return null;
    return (await answer.json() as { vapid: string }).vapid;
  },
  subscribe: async (key) => {
    const registration = await navigator.serviceWorker.register("/sw.js");
    const current = await registration.pushManager.getSubscription();
    const same = current && new Uint8Array(current.options.applicationServerKey ?? new ArrayBuffer(0)).join() === key.join();
    if (current && !same) await current.unsubscribe();
    const subscription = same ? current : await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    return subscription.toJSON();
  },
  give: (token) => {
    const h = host() as (MbHost & MbHostPush) | undefined;
    if (!h) return;
    h.pushService = "web";
    h.pushToken = token;
    h.requestFrame?.();
  },
  onOnline: (listener) => addEventListener("online", listener),
});
const subscribePush = () => pushes.subscribe();
void subscribePush();
// allowed later (asked from the app): subscribed then
void navigator.permissions?.query({ name: "notifications" }).then((status) => {
  status.addEventListener("change", () => void subscribePush());
}, () => undefined);
// The service worker's asks of a notice (public/sw.js), answered once the app runs (a page that has not answered is
// not taken for the app's): whether this page shows them itself (any answer: its app runs), and a notice tapped opened
// here.
navigator.serviceWorker?.addEventListener("message", (event: MessageEvent) => {
  const data = event.data as { stillfailNavigate?: unknown; stillfailShowing?: unknown } | null;
  if (data?.stillfailShowing) {
    event.ports[0]?.postMessage({ showing: document.visibilityState === "visible" });
    return;
  }
  const opens = data?.stillfailNavigate;
  if (typeof opens !== "string") return;
  const h = host() as (MbHost & MbHostPush) | undefined;
  if (!h) return;
  h.noticeTapped(opens);
});

/// The page's address as a link the app was opened with (mbui's system channel, `{"link": url}`: a chat's
/// /w/…/chats/… or /o/… page, or /w/…/login/…, as the app takes one the system opens it with), as it loads and as the
/// browser goes back or forward to another; the app's own page names nothing. On initial load in a desktop browser,
/// also hands the link to the desktop app via its URL scheme (`stillfail://…`, `stillfail-beta://…`) so a link clicked
/// in Slack or another app opens the matching desktop app channel (`still.fail` vs `youdid.wtf`), unless the link was
/// explicitly opened in the browser from the app (`web=1`).
function tellLink(initial = false): void {
  let storedStay: string | null = null;
  try {
    storedStay = sessionStorage.getItem(STAY_IN_WEB_KEY);
  } catch {
    storedStay = null;
  }
  const plan = planLinkHandoff({
    href: location.href,
    hostname: location.hostname,
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    beta: BETA,
    initial,
    webdriver: Boolean(navigator.webdriver),
    userAgent: navigator.userAgent,
    storedStay,
  });
  if (plan.appLink === null) return;
  if (plan.saveStay !== null) {
    try {
      sessionStorage.setItem(STAY_IN_WEB_KEY, plan.saveStay);
    } catch {
      // Storage refused: keep staying in the browser for this load.
    }
  }
  if (plan.replaceUrl !== null) {
    try {
      history.replaceState(history.state, "", plan.replaceUrl);
    } catch {
      // Address replacement refused: continue with the normalized link.
    }
  }
  host()?.post("system", JSON.stringify({ link: plan.appLink }));
  if (plan.desktopUrl !== null) {
    location.assign(plan.desktopUrl);
  }
}
tellLink(true);
addEventListener("popstate", () => tellLink(false));
