// still.fail's app (`pion/app`, the same one every device runs) in a browser: Invar's web host (invar's web/host.js)
// draws it on a canvas, and the core it talks to is this page's, the web's own worker (src/core/worker.ts), given to it
// as `globalThis.__mbcore` (core/js.mbt). What the app says is a message's JSON and maybe bytes beside it, as
// on the native hosts (src/core/core_native.c there); what the worker says back goes to Invar's queue on the channel
// "core" (the host's `post`), its bytes beside its JSON.
import { type AccountsFrame, setAuthHint } from "./auth-hint.ts";
import { type PageWorker, takeWorker } from "./boot-worker.ts";
import { BETA } from "../channel.ts";
import { PREVIEW_ORIGIN } from "../previewOrigin.ts";
import { takeShare } from "./share.ts";
import { ClientErrors, type ErrorPost, isNoise, thrownText, WEB_FATAL } from "./client-error.ts";
import { LINK_OPENS_APP, LINK_OPENS_KEY, planLinkHandoff, STAY_IN_WEB_KEY } from "./link-handoff.ts";
import { acceptExtensionNavigation, stillfailWindowNavigateTarget } from "./navigate.ts";
import { PageHistory, placeOf } from "./page-history.ts";
import { signInFrom } from "../login/return-to.ts";
import { installWebReports } from "./reports.ts";
import { CoreWorker } from "./core-worker.ts";
import { warmAfterView } from "./warm-core.ts";
import { PushSubscriber } from "./push.ts";
import { pageLife } from "./page-life.ts";
import { DriveHeld, prepareCoreMessage } from "./drive-held.ts";
import { appFile, appVersion, appWasmHash, bootApp, bootChannelDone, bootCore, bootFailed, bootGoesWithFirstFrame, bootGone, bootGuidePending, bootGuideShown, bootIsTerminal, bootMarkOut, bootWaits, fetchOptionalAsset } from "./boot.ts";
import { hasWebgl2 } from "./gpu.ts";
import { createHostBackendTracker, type HostBackendLike } from "./host-backend.ts";
import { retryBoot, retryUrl, waitBounded } from "./boot-fetch.ts";
import { ScreenPeripherals } from "./screen-peripherals.ts";
import { type KeptIn, ReferralClaimer } from "./referral.ts";
import { isPageRevisit, stayedRoute } from "./boot-gate.ts";
import { handedOn } from "../login/handed.ts";
import { asksSelectAccount, markSelectAccount } from "../login/select-account.ts";

declare const __BUILD__: string | null;
// the app's words' face in a browser: the web's own Inter (its Latin, as the web's pages have it), not the whole face
// the native hosts carry (src/sfbase/inter_face_js.mbt)
import { SpeechInput } from "./speech.ts";
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";

interface MbHost {
  post(channel: string, json: string, bytes?: Uint8Array): void;
}

const host = (): MbHost | undefined => (globalThis as { __mbhost?: MbHost }).__mbhost;

// The worker can send auth or fail before host.js installs its message queue.
const earlyPosts: [string, Uint8Array | undefined][] = [];
function postCore(json: string, bytes?: Uint8Array): void {
  const h = host();
  if (h && earlyPosts.length === 0) h.post("core", json, bytes);
  else earlyPosts.push([json, bytes]);
}

function flushCorePosts(): void {
  const h = host()!;
  for (const [json, bytes] of earlyPosts) h.post("core", json, bytes);
  earlyPosts.length = 0;
}

/// The core's worker, one at a time, each handed the accounts signed in on the sign-in page since (core-worker.ts).
const cores = new CoreWorker<PageWorker>();
const splitCore = bootCore() === "core.hot.wasm";
declare const __APP_SPLIT__: boolean;
const splitApp = bootApp() === "stillfail_web.hot.wasm";
let splitPage: ReturnType<typeof import("./split-app.ts").prepareSplitApp> | undefined;
const warm = splitCore || splitApp ? warmAfterView(() => {
  if (!bootIsTerminal()) splitPage?.warm();
  if (!splitCore) return;
  const request = () => {
    if (!bootIsTerminal() && cores.isReady) cores.current?.warmCore();
  };
  request();
  cores.onReady(request); // A fresh worker after page restore needs its own table.
}, location, retry => splitPage?.deferIfBusy(retry)) : undefined;

/// The ids of this page's own `client.error` calls (reportClientError): past the app's and HANDOVER's, their answers
/// not the app's.
const REPORT_FIRST = 2 ** 31 + 1;
let nextReport = REPORT_FIRST;

const errors = new ClientErrors();

/// This browser's storage, where it has one (a private window's may refuse).
function kept(): KeptIn | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

// (someone's referral code the page was opened with was taken off its address and kept before this was fetched,
// boot-gate.ts: claimed as the account that signs in, referral.ts)

/// The core's worker running now, as where a `client.error` goes (null: none).
function errorPost(): ErrorPost {
  const worker = cores.current;
  if (!worker) return null;
  return (source, message) => worker.postMessage({ id: nextReport++, call: "client.error", params: { source, message } });
}

/// An error of the page's or of its core's worker, sent to the core as the app's are (its `client.error` span,
/// pion/app's reports.pion), while the worker runs; the app's end (`web_fatal`) kept until one does (client-error.ts).
function reportClientError(source: string, message: string): void {
  errors.report(errorPost(), source, message);
}

let errorsHeard = false;
let firstFrameDrawn = false;
let pendingNavigate: string | null = null;
const backendTracker = createHostBackendTracker((state, fromEvent) => {
  (globalThis as { __stillfailBackend?: typeof state }).__stillfailBackend = state;
  if (fromEvent && state.fallbackReason !== null) {
    console.info(`still.fail graphics backend: ${state.backend} (fallback: ${state.fallbackReason})`);
  }
});

/// The page's errors not caught, promises refused with nobody to hear it, and the app's Wasm instance ending
/// (`invar:fatal`: a trap, a Pion panic, its `main` throwing, or graphics double-failure), reported (once a page,
/// before the app's script loads, so an end before its first frame is heard too). Also tracks `invar:backend` and
/// `H.ready` for non-sensitive graphics backend diagnostics.
function hearErrors(): void {
  if (errorsHeard) return;
  errorsHeard = true;
  addEventListener("invar:backend", (event: Event) => {
    backendTracker.onBackendEvent(event);
  });
  addEventListener("invar:fatal", (event: Event) => {
    const detail = (event as CustomEvent<{ backend?: unknown }>).detail;
    backendTracker.onFatalEvent(event, {
      firstFrameDrawn,
      reportFatal: (text) => reportClientError(WEB_FATAL, text),
      onBootFailed: () => {
        stop();
        // Default WebGL 2 fatal events may omit `backend: "none"`, so probe real WebGL 2 only on this cold fatal path.
        const noBackend = detail?.backend === "none" || !hasWebgl2(() => document.createElement("canvas"));
        if (noBackend) {
          bootGuidePending();
          void retryBoot(() => import("./gpu-page.ts"))
            .then((page) => {
              page.showGpuGuide();
              bootGuideShown();
              bootGone();
            })
            .catch(() => bootFailed({ force: true }));
          return;
        }
        bootFailed();
      },
    });
  });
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

// The leader sends the same sign-out decision to all tabs with the accounts list.
let signedOut = false;

/// What worker `from` says, to the app: its JSON without the bytes, and those beside it.
function toApp(data: unknown, from: PageWorker): void {
  if (typeof data !== "object" || data === null) return;
  // (the handover's answer; a `fatal` ends the worker, a `rejoin` hands the accounts again: then the app's, as all)
  if (cores.heard(data, from)) return;
  // (the referral's claim, this page's own, which hears the core's authorization as the app does: referral.ts)
  if (referral.heard(data)) return;
  const id = (data as { id?: unknown }).id;
  // (the reports' and the screens' devices' own calls, screen-peripherals.ts: past REPORT_FIRST too)
  if (typeof id === "number" && id >= REPORT_FIRST) return;
  if ("accountsAt" in data) {
    signedOut = setAuthHint(data as AccountsFrame, handedOn);
    const { accountsAt: _, signedOut: __, ...rest } = data as AccountsFrame;
    data = rest;
  }
  peripherals.fromCore(data);
  const message = data as { bytes?: unknown; retired?: boolean; rejoin?: boolean; fault?: { name: string; message: string; stack?: string } };
  // A newer build's core took over: this page is of the older build and loads the newer.
  if (message.retired) {
    location.reload();
    return;
  }
  // An error the core survived: the worker's console is out of reach, so said here.
  if (message.fault) {
    if (message.fault.name === "WasmSplit") {
      errors.split(errorPost(), message.fault.message);
      return;
    }
    console.error("still.fail core:", message.fault.message, message.fault.stack ?? "");
    reportClientError("core_fault", `${message.fault.name}: ${message.fault.message}`);
    return;
  }
  // (`rejoin`: another tab's worker runs the core now; the app asks it again, core/core.mbt)
  if (message.bytes instanceof Uint8Array) {
    const { bytes, ...rest } = message;
    postCore(JSON.stringify(rest), bytes as Uint8Array);
  } else postCore(JSON.stringify(message));
  warm?.received(data);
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
    const started = takeWorker({
      message: (data) => toApp(data, started),
      ready: () => {
        if (cores.current !== started) return;
        bootChannelDone("core");
        cores.markReady(started);
      },
    });
    referral.reset();
    return started;
  });
  errors.flush(errorPost());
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
  warm?.sent(message);
  peripherals.fromApp(message);
  // (an account signed out: the sign-in page asks which account next, even after a reload with none left)
  if ((message as { call?: unknown } | null)?.call === "auth.signOut") markSelectAccount();
  worker.postMessage(prepareCoreMessage(message, bytes, driveHeld, (id) => (host() as (MbHost & MbHostFiles) | undefined)?.heldFile?.(id) ?? null));
}

interface MbHostFiles {
  heldFile?(id: number): File | null;
}

/// The files going up into a drive held by the host, by their ids there (drive-held.ts).
const driveHeld = new DriveHeld();

function stop(): void {
  // A failed worker is already gone. core.pion's restart calls stop and start in the same turn.
  // The upload row still has its retry button, and only this page still has the picked file.
  if (cores.current === null && !pageSuspended()) {
    queueMicrotask(() => { if (cores.current === null) driveHeld.clear(); });
  } else driveHeld.clear();
  peripherals.stop();
  cores.stop();
}

installWebReports(() => host()?.post("reporting", "{}"));

(globalThis as { __mbcore?: unknown }).__mbcore = {
  start: (_dataDir: string, _cloud: string, _beta: boolean) => start(),
  send,
  stop,
  // Signing in is the web's sign-in page (web/src/login, no core: `url`, the core's own way there, is not taken), which
  // brings it back here (core/js.mbt `auth_return_to`) with the account for this page's core (handOver): to
  // the address whole, its fragment too (an invitation's token).
  signIn: (url: string) => {
    // (the core's own address is not taken, but whether it asks which account is: adding one, or after a sign-out)
    if (asksSelectAccount(url)) markSelectAccount();
    location.assign(signInFrom(location));
    return true;
  },
};
const pageSuspended = pageLife(globalThis, document, {
  leave: () => {
    peripherals.stop();
    cores.current?.postMessage({ bye: true });
  },
  suspend: () => {
    peripherals.stop();
    cores.suspend();
  },
  resume: () => {
    try {
      // Let the app wait for auth before the new worker can answer join.
      cores.resume((rejoinId) => postCore(JSON.stringify({ rejoin: true, rejoinId })));
      errors.flush(errorPost());
    } catch (error) {
      postCore(JSON.stringify({ fatal: error instanceof Error ? error.message : String(error) }));
    }
  },
});

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((done, failed) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => done();
    s.onerror = () => {
      s.remove();
      failed(new Error(`${src} did not load`));
    };
    document.body.appendChild(s);
  });
}

/// The host, then the app: each a classic script, in order (the app runs as it loads, and finds both).
function load(src: string): Promise<void> {
  return retryBoot((attempt) => loadScriptOnce(retryUrl(src, attempt)));
}

/// The referral kept, claimed as the newest of the accounts the sign-in page handed on, as the worker is handed them
/// (handover.ts), once the accounts are handed (below).
const referral = new ReferralClaimer(kept, handedOn() ?? [], (message) => cores.current?.postMessage(message), () => Date.now());
hearErrors();
let splitFailed = false;
cores.onReady(() => {
  if (!splitFailed) errors.flushSplit(errorPost());
});
startWorker();
const preparing = __APP_SPLIT__ && splitApp ? retryBoot(() => import("./split-app.ts")).then(({ prepareSplitApp }) =>
  prepareSplitApp(() => {
    stop();
    bootFailed();
  }, code => {
    if (code.includes(".demand.")) splitFailed = true;
    errors.split(errorPost(), "app." + code);
  })) : undefined;
// The host and the fonts load in parallel. The boot below awaits the original promise.
preparing?.catch(() => undefined);
(globalThis as { __mbWasmHash?: string | undefined }).__mbWasmHash = appWasmHash("stillfail_web.wasm") ?? undefined;

/// The accounts signed in on the sign-in page since are handed to the core (startWorker) before the app asks who is
/// signed in: the app waits for that (`handOver`, below).

/// The files the app carries (fonts, the formulas' outlines: the MoonBit app's tools/assets), fetched beside its script and
/// given to it as `globalThis.__mbassets`: the face its words start in before it runs, the rest once it runs (read as
/// they are drawn: code, a formula, the share card), the page drawn again as each comes. One
/// that does not come is left out: the app draws in the system's faces where its own is missing.
const assets: Record<string, Uint8Array> = {};
(globalThis as { __mbassets?: Record<string, Uint8Array> }).__mbassets = assets;
const fetchCarried = async (name: string, url = appFile(`assets/${name}`), timeoutMs = 0): Promise<boolean> => {
  const bytes = await fetchOptionalAsset(url, timeoutMs);
  if (bytes === null || bytes.length === 0) return false;
  if (name.endsWith(".gz") && (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b)) return false;
  assets[name] = bytes;
  return true;
};
const starting = fetchCarried("inter.woff2", interLatin);
await load(appFile("host.js"));
flushCorePosts();
backendTracker.seedFromHost(host() as HostBackendLike | undefined);
const DEFERRED_CARRIED = ["jetbrains_mono.ttf", "math_glyphs.gz", "share_400.gz", "share_600.gz"] as const;
const DEFERRED_RETRY_COOLDOWN_MS = 2000;
let deferredScheduled = false;
const deferredLoaded = new Set<string>();
const deferredInFlight = new Set<string>();
const deferredFailedAt = new Map<string, number>();
let unbindDeferred: (() => void) | null = null;
function loadDeferredCarriedNow(forceRetry = false): void {
  if (deferredLoaded.size === DEFERRED_CARRIED.length) {
    unbindDeferred?.();
    return;
  }
  const now = Date.now();
  for (const name of DEFERRED_CARRIED) {
    if (deferredLoaded.has(name) || deferredInFlight.has(name)) continue;
    const failedAt = deferredFailedAt.get(name);
    if (!forceRetry && failedAt !== undefined && now - failedAt < DEFERRED_RETRY_COOLDOWN_MS) continue;
    deferredInFlight.add(name);
    void fetchCarried(name, undefined, 15_000)
      .then((ok) => {
        if (ok) {
          deferredLoaded.add(name);
          deferredFailedAt.delete(name);
          (host() as { requestFrame?(): void } | undefined)?.requestFrame?.();
          if (deferredLoaded.size === DEFERRED_CARRIED.length) unbindDeferred?.();
        } else {
          deferredFailedAt.set(name, Date.now());
          if (name === "share_400.gz" || name === "share_600.gz") {
            (host() as { post?(ch: string, data: string): void } | undefined)?.post?.("asset:share_failed", "");
          }
        }
      })
      .finally(() => {
        deferredInFlight.delete(name);
      });
  }
}
function scheduleDeferredCarried(): void {
  if (deferredScheduled) return;
  deferredScheduled = true;
  const onInteract = () => loadDeferredCarriedNow(false);
  const onOnline = () => loadDeferredCarriedNow(true);
  if (typeof addEventListener === "function") {
    addEventListener("pointerdown", onInteract, { capture: true, passive: true });
    addEventListener("keydown", onInteract, { capture: true, passive: true });
    addEventListener("online", onOnline);
    unbindDeferred = () => {
      if (typeof removeEventListener !== "function") return;
      removeEventListener("pointerdown", onInteract, true);
      removeEventListener("keydown", onInteract, true);
      removeEventListener("online", onOnline);
      unbindDeferred = null;
    };
  }
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === "function") {
    ric(onInteract, { timeout: 1500 });
  } else {
    // timer: defer non-critical fonts/glyphs until after first frame settles
    setTimeout(onInteract, 1500);
  }
}
// app.html's mark while the app comes, taken away only while both the first frame and a live worker are ready (boot.ts)
bootGoesWithFirstFrame(host() as never, () => {
  firstFrameDrawn = true;
  if (pendingNavigate !== null) {
    const next = pendingNavigate;
    pendingNavigate = null;
    handleStillfailNavigate(next);
  }
  scheduleDeferredCarried();
}, { isReady: () => cores.isReady, onReady: (cb) => cores.onReady(cb), onVisible: () => warm?.visible() });
// where a web service's page is shown (cloud/src/preview.ts, the host's site view)
(host() as { siteFrame?: string } | undefined)!.siteFrame = `${PREVIEW_ORIGIN}/_stillfail/frame`;
// what /share was given, for the app to take (share.ts), said before the app runs
takeShare((channel, json) => host()?.post(channel, json), (open) => {
  const h = host() as { openUrl?(url: string): boolean } | undefined;
  if (h) h.openUrl = open;
});
// Compile Wasm while the font and accounts arrive. Bound the font wait so slow networks still paint with system fonts,
// and redraw if Inter arrives after first frame. The script and the fallback share one wait.
async function prepareMain(): Promise<void> {
  const fontReady = await waitBounded(starting, 1500);
  if (!fontReady) {
    void starting.then(() => (host() as { requestFrame?(): void } | undefined)?.requestFrame?.());
  }
  await cores.handOver;
  // Let main() and GPU pipeline setup overlap with Worker core.wasm boot (worker.ts queues early messages).
  // Keep #boot progress and 15s stall recovery active until a live worker signals ready.
  const onFirstWorkerReady = async () => {
    if (bootIsTerminal()) return;
    referral.want();
    if (firstFrameDrawn && cores.isReady) {
      void bootMarkOut();
      return;
    }
    await bootMarkOut();
    if ((!firstFrameDrawn || !cores.isReady) && !bootIsTerminal()) {
      bootWaits({ showProgress: false });
    }
  };
  if (cores.isReady) {
    void onFirstWorkerReady();
  } else {
    const off = cores.onReady(() => {
      off();
      void onFirstWorkerReady();
    });
  }
}
let ready: Promise<void> | undefined;
const beforeRun = () => (ready ??= prepareMain());
let appBoot: Promise<unknown> | null = null;
const bootGlobal = globalThis as {
  __mbappBoot?: (p: Promise<unknown>) => void;
  __mbBeforeRun?: () => Promise<void>;
  __mbSplitApp?: ReturnType<typeof import("./split-app.ts").prepareSplitApp>["load"];
};
bootGlobal.__mbappBoot = (p) => { appBoot = p; };
bootGlobal.__mbBeforeRun = beforeRun;
try {
  if (preparing) {
    splitPage = await preparing;
    bootGlobal.__mbSplitApp = splitPage.load;
  }
  await load(appFile("app.js"));
  // A failed boot must reach start.ts before this page answers the service worker.
  if (appBoot !== null) await appBoot;
  else await beforeRun();
} catch (failed) {
  if (preparing && splitFailed) throw failed; // The tab already kept the category for the next worker.
  // (reported as the app's end, once: one its instance's `invar:fatal` said already is the same summary, the gate's)
  const text = thrownText(failed);
  if (text !== "" && !isNoise(text)) reportClientError(WEB_FATAL, text);
  throw failed;
} finally {
  delete bootGlobal.__mbappBoot;
  delete bootGlobal.__mbBeforeRun;
  delete bootGlobal.__mbSplitApp;
}
void navigator.serviceWorker?.register("/sw.js").then(async (reg) => {
  const version = appVersion();
  if (!version) return;
  const payload = {
    stillfailBuild: version,
    warmUrls: [appFile(bootApp()), appFile(bootCore())],
  };
  let target = navigator.serviceWorker.controller ?? reg?.active ?? null;
  if (!target && navigator.serviceWorker.ready) {
    const readyReg = await navigator.serviceWorker.ready;
    target = navigator.serviceWorker.controller ?? readyReg?.active ?? null;
  }
  target?.postMessage(payload);
}).catch(() => undefined);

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
/// (sfbase/notices.mbt push_sync); one that failed on the way is tried again online (push.ts). A push's
/// notification clicked opens its chat in the app.
function givePushToken(token: string): void {
  const h = host() as (MbHost & MbHostPush) | undefined;
  if (!h) return;
  h.pushService = "web";
  h.pushToken = token;
  h.requestFrame?.();
}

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
  give: givePushToken,
  onOnline: (listener) => addEventListener("online", listener),
  onVisible: (listener) => document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") listener();
  }),
  schedule: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
});
const subscribePush = () => pushes.subscribe();
void subscribePush();
// allowed later (asked from the app): subscribed then
void navigator.permissions?.query({ name: "notifications" }).then((status) => {
  status.addEventListener("change", () => void subscribePush());
}, () => undefined);
function handleStillfailNavigate(opens: unknown): boolean {
  if (typeof opens !== "string" || opens === "") return false;
  const h = host() as (MbHost & MbHostPush) | undefined;
  if (typeof h?.noticeTapped !== "function") return false;
  h.noticeTapped(opens);
  return true;
}

// The service worker's asks of a notice (public/sw.js), answered once the app has presented its first frame (a page
// that has not answered is not taken for the app's): whether this page shows them itself (any answer: its app runs),
// a notice tapped opened here (queued if the app has not presented its first frame yet), and rotated push subscriptions.
navigator.serviceWorker?.addEventListener("message", (event: MessageEvent) => {
  const data = event.data as { stillfailNavigate?: unknown; stillfailShowing?: unknown; stillfailPushChanged?: unknown; token?: unknown } | null;
  if (data?.stillfailPushChanged) {
    if (typeof data.token === "string" && data.token !== "" && host() !== undefined) {
      givePushToken(data.token);
    } else {
      void subscribePush();
    }
    return;
  }
  if (!firstFrameDrawn) {
    if (typeof data?.stillfailNavigate === "string" && data.stillfailNavigate !== "") {
      pendingNavigate = data.stillfailNavigate;
    }
    return;
  }
  if (data?.stillfailShowing) {
    event.ports[0]?.postMessage({ showing: document.visibilityState === "visible" });
    return;
  }
  handleStillfailNavigate(data?.stillfailNavigate);
});
// Older extension builds still send a same-window message.
window.addEventListener("message", (event: MessageEvent) => {
  handleStillfailNavigate(stillfailWindowNavigateTarget(event, window, location.origin));
});
// Acknowledge only after the app can accept the chat. An unready page lets the extension try another tab.
window.addEventListener("stillfail.share.open", (event) => {
  acceptExtensionNavigation(event, firstFrameDrawn, handleStillfailNavigate);
});

/// The channel the app hears the page on (pion/app's sfbase web_history.pion `web_page_channel`): the tab's own back
/// and forward, and the desktop app a link can open in.
const PAGE_CHANNEL = "stillfail.page";
const tellApp = (said: unknown) => host()?.post(PAGE_CHANNEL, JSON.stringify(said));

const storedIn = (storage: () => Storage, key: string): string | null => {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
};

/// The page's address as the app takes it and as the desktop app would (link-handoff.ts); `initial`: as it loads.
function planHere(initial: boolean, revisit: boolean) {
  return planLinkHandoff({
    href: location.href,
    hostname: location.hostname,
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    beta: BETA,
    initial,
    webdriver: Boolean(navigator.webdriver),
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    // (chosen on this load before the app came, start.ts, kept in memory too where this tab's storage refused it)
    storedStay: stayedRoute() ?? storedIn(() => sessionStorage, STAY_IN_WEB_KEY),
    linkOpens: storedIn(() => localStorage, LINK_OPENS_KEY),
    revisit,
  });
}

/// The tab's history and address, the same as the app's (page-history.ts): the app says where it is
/// (`stillfail.page.place`), the person's own back and forward are told to it.
const pageHistory = new PageHistory(
  {
    state: () => history.state as unknown,
    here: () => location.pathname + location.search + location.hash,
    push: (state, to) => history.pushState(state, "", to),
    replace: (state, to) => history.replaceState(state, "", to),
    go: (by) => history.go(by),
  },
  (went) => tellApp(went),
  () => planHere(false, true).appLink ?? "",
);

/// The desktop app's address for the link the page loaded on, where it is only offered (link-handoff.ts).
let desktopOffer: string | null = null;

/// The voice input's microphone and the browser's own recognizer (speech.ts), what they hear posted as a host's.
const speech = new SpeechInput((channel, json, bytes) => host()?.post(channel, json, bytes));

/// What the app tells the page by name (hostapi's app_tell, past the host's own `invar.page.*`): the page's own
/// names taken here (the voice input's `speech.*` among them), any other left to what the host had (its `said` too).
const hostCalls = (host() as { appCalls?: { tell?(name: string, arg: string): void; said?(name: string): string } } | undefined)!.appCalls;
(host() as { appCalls?: unknown } | undefined)!.appCalls = {
  ...hostCalls,
  said(name: string): string {
    if (name === "stillfail.page.signOut") return signedOut ? "1" : "";
    if (name === "stillfail.page.origin") return location.origin;
    if (name === "stillfail.page.beta") return BETA ? "1" : "";
    if (name === "stillfail.page.build") return typeof __BUILD__ === "string" ? __BUILD__ : "";
    if (name === "stillfail.page.backend") return backendTracker.serialized();
    if (name === "speech.capabilities") return speech.capabilities();
    return hostCalls?.said?.(name) ?? "";
  },
  tell(name: string, arg: string): void {
    if (speech.tell(name, arg)) return;
    if (name === "stillfail.page.place") {
      const place = placeOf(arg);
      if (place !== null) {
        try {
          pageHistory.place(place);
        } catch {
          // An address the page may not set (a browser's limit on how often): the next one puts it right.
        }
      }
      return;
    }
    if (name !== "stillfail.page.handoff") {
      hostCalls?.tell?.(name, arg);
      return;
    }
    // The offer taken: this browser hands its links to the desktop app from now on; or let go of again.
    try {
      if (arg === "open") localStorage.setItem(LINK_OPENS_KEY, LINK_OPENS_APP);
      else localStorage.removeItem(LINK_OPENS_KEY);
    } catch {
      // Storage refused: opened this once, not remembered.
    }
    if (arg === "open" && desktopOffer !== null) location.assign(desktopOffer);
  },
};

/// The page's address as a link the app was opened with (Invar's system channel, `{"link": url}`: a chat's
/// /w/…/chats/… or /o/… page, or /w/…/login/…, as the app takes one the system opens it with), as it loads; the app's
/// own page names nothing. The link takes the place of where the app starts (`led`: no entry added for it, so a page
/// loaded again does not grow the tab's history). A link opened from another app in a desktop browser can also open
/// in the desktop app (`stillfail://…`, `stillfail-beta://…`, the channel matching `still.fail` vs `youdid.wtf`): the
/// app offers it, and hands it over at once only where the person chose so before (link-handoff.ts), unless the link
/// was explicitly opened in the browser from the app (`web=1`).
function tellLink(): void {
  const navigation = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  const revisit = isPageRevisit(history.state, navigation?.type);
  const plan = planHere(true, revisit);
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
  tellApp({ led: true });
  host()?.post("system", JSON.stringify({ link: plan.appLink }));
  if (plan.desktopUrl !== null) {
    tellApp({ handoff: "opened" });
    location.assign(plan.desktopUrl);
  } else if (plan.offerUrl !== null) {
    desktopOffer = plan.offerUrl;
    tellApp({ handoff: "offer" });
  }
}
tellLink();
addEventListener("popstate", () => pageHistory.popped());
