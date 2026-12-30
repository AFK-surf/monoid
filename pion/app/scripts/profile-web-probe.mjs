// Run in the page and its worker before their first Wasm instantiation. Neither
// the production loader nor the SQLite worker has an entry point for this.
export function readProfile(exports, runtime) {
  const size = exports.__write_profile(0, 0);
  if (!Number.isSafeInteger(size) || size <= 8 || size % 4) throw Error("Invalid Binaryen profile size");
  const ptr = runtime.pion_ptr_alloc(BigInt(size));
  if (!ptr) throw Error("Profile allocation failed");
  try {
    const offset = Number(ptr);
    if (exports.__write_profile(offset, size) !== size) throw Error("Incomplete Binaryen profile");
    // The allocator can grow memory. Reacquire the buffer and detach the result from the heap.
    const bytes = new Uint8Array(exports.memory.buffer, offset, size).slice();
    if (!bytes.subarray(8).some(Boolean)) throw Error("Empty Binaryen profile");
    return bytes;
  } finally {
    runtime.pion_ptr_free(ptr);
  }
}

// The offline core retries its events socket after the first open fails.
// The worker has its own clock. Advancing the page clock cannot fire that timer.
export function observeReconnect() {
  const retry = Promise.withResolvers();
  globalThis.eventsRetry = retry.promise;
  const dials = [];
  globalThis.WebSocket = new Proxy(WebSocket, {
    construct(Target, args) {
      const socket = new Target(...args);
      if (dials.length < 2 && new URL(socket.url).pathname === "/v1/events") {
        dials.push(performance.timeOrigin + performance.now());
        if (dials.length === 2) retry.resolve(dials);
      }
      return socket;
    },
  });
}

export function observeWasm(mode, readProfile) {
  let take;
  let waking = false;
  // On the third open the core builds the pending indexes, then fills the
  // chat columns. Each wake does one step. A zero delay asks for another
  // step at once, even if the page has already drawn the list.
  function observeWake(wake) {
    const promising = WebAssembly.promising;
    WebAssembly.promising = fn => {
      const call = promising.call(WebAssembly, fn);
      if (fn !== wake) return call;
      WebAssembly.promising = promising;
      return async (...args) => {
        let more = false;
        waking = true;
        try {
          const delay = await call(...args);
          more = delay === 0n;
          return delay;
        } finally {
          waking = more;
        }
      };
    };
  }
  const status = globalThis.splitStatus = { attempts: [], resumes: 0, links: 0, slots: 0 };
  const slots = new WeakMap();
  let indices, primary, runtime;
  if (mode === "replay" || mode === "calibrate") {
    WebAssembly.Suspending = new Proxy(WebAssembly.Suspending, {
      construct(Target, [callback]) {
        const marker = new Target(function (...args) {
          if (!slots.has(marker)) return callback(...args);
          status.firstDemandAt ??= performance.timeOrigin + performance.now();
          status.attempts.push(slots.get(marker));
          // Also leave a trace before starting fetch, even if the host exits.
          if (mode === "replay" && status.attempts.length === 1) console.debug("First deferred call " +
            (typeof document === "undefined" ? "core" : "web") + " " + status.attempts[0]);
          return callback(...args).then(value => { status.resumes++; return value; });
        });
        return marker;
      },
    });
  }
  for (const operation of ["instantiate", "instantiateStreaming"]) {
    const original = WebAssembly[operation];
    WebAssembly[operation] = async (input, imports, ...rest) => {
      const deferred = imports?.["deferred.deferred"];
      if (deferred) for (const [slot, marker] of Object.entries(deferred)) slots.set(marker, Number(slot));
      const table = imports?.primary?.__indirect_function_table;
      const before = table && indices.map(i => table.get(i));
      const result = await original.call(WebAssembly, input, imports, ...rest);
      const ex = (result.instance ?? result).exports;
      if (typeof ex.__write_profile === "function") {
        if (mode === "replay" || take) throw Error("Unexpected instrumented instance");
        if (mode === "calibrate") {
          if (!primary || imports.primary !== primary) throw Error("Expected the instrumented cold module");
          // The cold module shares memory with the hot one. Use the allocator
          // of that very instance, even if another Wasm library loaded first.
          take = () => readProfile({ memory: primary.memory, __write_profile: ex.__write_profile }, runtime);
        } else {
          take = () => readProfile(ex, imports.pion_rt);
          if (ex.pion_core_runtime_on_wake) observeWake(ex.pion_core_runtime_on_wake);
        }
      }
      if (deferred) {
        primary = ex;
        runtime = imports.pion_rt;
        indices = Object.keys(deferred).map(Number);
        status.slots = indices.length;
      }
      if (table) {
        status.links++;
        status.samePrimary = primary === imports.primary;
        status.stale = indices.filter((i, j) => typeof table.get(i) !== "function" || table.get(i) === before[j]).length;
      }
      return result;
    };
  }
  globalThis.takeProfile = () => {
    // Wait for the immediate work in capture and for a cold call in calibration.
    if (waking || status.attempts.length > status.resumes) return undefined;
    if (mode === "calibrate" && primary && !status.links) return null;
    if (!take) throw Error("No instrumented instance");
    const bytes = take();
    let s = "";
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(s);
  };
}

// A page can show a title from the sidebar before the chat view exists. Match
// each value to the subscription the app sent, and check the rendered text too.
export function replies(data, scene) {
  const { user, workspace, station, session, title, body, draft } = data;
  const key = station + ":" + session;
  const seen = {};
  const titles = new Set();
  const pending = new Map();
  function sent(m) {
    const sub = m?.subscribe;
    if (sub) pending.set(m.id, sub);
    if (m?.call === "client.metric") {
      if (m.params.kind === "first_page" && m.params.attrs?.expired) seen.expired = true;
      if (m.params.kind === "first_page_ready") seen.readyMetricAt = performance.now();
    }
    if (sub?.topic === "chat" && sub.station === station && sub.session === session) {
      seen.chatSentAt ??= performance.now();
      seen.compact ??= sub.compact === true;
    }
    if (sub?.topic === "chatJobs" && sub.station === station && sub.session === session && sub.summary) seen.jobs = true;
    if (sub?.topic === "accounts") seen.accountsSent = performance.now();
    if (m?.unsubscribe) pending.delete(m.id);
    if (m?.call === "auth.begin") seen.signIn = true;
    if (m?.call === "link.parse") pending.set(m.id, { topic: "link" });
    if (m?.call === "composer.text" && m.params.key === key && m.params.text === draft + "z") {
      pending.set(m.id, { topic: "edit" });
    }
    if (m?.warmCore) seen.error = "Unexpected warmup";
    if (m?.call === "migrate") {
      const accounts = m.params?.accounts;
      if (scene !== "migrate" || seen.migrateId != null || seen.readyAt != null || !Number.isSafeInteger(m.id) ||
          accounts?.length !== 1 || accounts[0]?.sub !== user.sub || !accounts[0].access || !accounts[0].refresh) {
        seen.error = "Unexpected handover";
        return;
      }
      seen.migrateId = m.id;
      seen.migrateAt = performance.now();
    }
  }
  function received(m) {
    if (m.fatal || m.retired || m.fault) seen.error = m.fatal || m.fault?.message || "Worker retired";
    if (scene === "migrate") {
      if (m.coreReady) seen.readyAt = performance.now();
      if (Number.isSafeInteger(m.auth?.global)) {
        seen.initialAuth ??= m.auth.global;
        seen.currentAuth = m.auth.global;
      }
      // The worker queues the request until the core is ready. Its reply
      // can arrive after the page has already sent its subscriptions.
      if (seen.migrateId != null && seen.migrateId === m.id) {
        if (seen.readyAt == null || seen.migratedAt != null || m.error !== undefined || !Object.hasOwn(m, "ok") ||
            !Number.isSafeInteger(m.conn) || !Number.isSafeInteger(m.authGen)) {
          seen.error = "Invalid handover reply";
          return;
        }
        seen.authGen = m.authGen;
        seen.migratedAt = performance.now();
      }
    }
    const sub = pending.get(m.id);
    if (!sub) return;
    const v = m.value;
    switch (sub.topic) {
      case "accounts":
        if (Array.isArray(v)) {
          seen.empty = v.length === 0;
          seen.account = v.length === 1 && v[0].sub === user.sub;
        }
        break;
      case "prefs":
        if (v) {
          const { workspace: current, lang, appearance } = v;
          seen.observedPrefs = { workspace: current, lang, appearance };
          seen.prefs = scene === "migrate" ? !!lang : current === workspace && lang === "en" && appearance === "light";
        }
        break;
      case "chats":
        if (sub.scope === workspace && v?.days) {
          const rows = v.days.flatMap(day => day.items);
          if (rows.some(row => row.session === session && row.station === station && row.title === title)) {
            seen.list = true;
            for (const row of rows) if (row.title && row.session) titles.add(row.title);
          }
        }
        break;
      case "chatJobs":
        if (sub.station === station && sub.session === session && sub.summary && v != null) {
          seen.summaryAt ??= performance.now();
        }
        break;
      case "chat":
        if (seen.switchAt && v?.thread && v.title === seen.nextTitle && (sub.session !== session || sub.station !== station)) {
          seen.switchedAt ??= performance.now();
        }
        if (sub.station === station && sub.session === session && v?.thread?.id === data.thread &&
            v.title === title && v.elsewhere?.some(post => post.text === body)) seen.chat = true;
        break;
      case "composer":
        if (sub.key === key && v?.ready && v.text === draft) seen.draft = true;
        break;
      case "edit":
        if (m.ok?.contentRev > 1) seen.edited = true;
    }
  }
  return { seen, sent, received, titles, pending };
}

// Invar tells a disabled button by aria-disabled alone and leaves the native
// property unset, so a disabled button can keep the focus.
export function loginOpening(button) {
  return button.getAttribute("aria-disabled") === "true" && button.innerText === "Opening";
}

export function loginReady(button) {
  return !button.disabled && button.getAttribute("aria-disabled") !== "true" && button.innerText === "Sign in or sign up";
}

// Keep the actual Worker reply, not a second request or a synthetic login.
// Progress and all other subscriptions must still reach the app immediately.
export function holdLogin(worker, seen) {
  const reply = Promise.withResolvers();
  function hold(event) {
    if (seen.loginId == null || event.data?.id !== seen.loginId || !("ok" in event.data || "error" in event.data)) return;
    event.stopImmediatePropagation();
    worker.removeEventListener("message", hold);
    reply.resolve(event.data);
  }
  worker.addEventListener("message", hold);
  return async () => {
    const data = await reply.promise;
    if (!data.ok?.url) throw Error("Missing auth.begin URL");
    if (seen.releasedAt != null || seen.openingAt == null) throw Error("Unexpected auth.begin release");
    seen.releasedAt = performance.now();
    worker.dispatchEvent(new MessageEvent("message", { data }));
  };
}

// Delay real responses at the worker boundary. Accounts and workspaces
// must pass through so that the first-page deadline starts. Keep the blank
// new-chat pane visible as it waits for the station selection.
export function holdList(worker, seen, pending) {
  const queue = [];
  function hold(event) {
    const topic = pending.get(event.data?.id)?.topic;
    if (topic !== "chats" && topic !== "newChat" && topic !== "workspace") return;
    event.stopImmediatePropagation();
    queue.push(event.data);
    if (topic === "chats") seen.listHeldAt ??= performance.now();
    if (topic === "newChat") seen.newHeldAt ??= performance.now();
  }
  worker.addEventListener("message", hold);
  return () => {
    if (seen.listReleasedAt != null || seen.listHeldAt == null || seen.newHeldAt == null ||
        performance.now() - seen.listHeldAt <= 1000) throw Error("Missed slow list");
    seen.listReleasedAt = performance.now();
    worker.removeEventListener("message", hold);
    for (const data of queue) worker.dispatchEvent(new MessageEvent("message", { data }));
  };
}

// A chat's address opens in three steps, and each looks different when it is slow.
// Until link.parse is back, the page shows a blank New chat, whose composer then
// moves to the chat. With every station offline, a reply for the new chat would
// take that composer away. Until the chat is back, for more than 400 ms
// (sf::later_ms), its page shows made-up messages. A draft that comes after the
// composer is there changes its words. Hold the real replies of each.
export function holdChat(worker, seen, pending) {
  const queues = { link: [], chat: [], composer: [] };
  function hold(event) {
    const topic = pending.get(event.data?.id)?.topic;
    const step = topic === "newChat" ? "chat" : topic;
    if (!Object.hasOwn(queues, step)) return;
    event.stopImmediatePropagation();
    queues[step].push(event.data);
    seen[topic + "HeldAt"] ??= performance.now();
  }
  worker.addEventListener("message", hold);
  return step => {
    if (!queues[step] || !(performance.now() - seen[step + "HeldAt"] > 400)) throw Error("Missed slow " + step);
    const queue = queues[step];
    delete queues[step];
    seen[step + "ReleasedAt"] = performance.now();
    for (const data of queue) worker.dispatchEvent(new MessageEvent("message", { data }));
  };
}

export function observePage(sample, data, replies, loginOpening, loginReady, holdLogin, holdList, holdChat) {
  const scene = sample.split("-")[0];
  const { seen, sent, received, titles, pending } = replies(data, scene);
  globalThis.checkpoint = seen;
  seen.timeOrigin = performance.timeOrigin;
  const idle = requestIdleCallback;
  globalThis.requestIdleCallback = (f, options) => {
    // warm-core.ts:8 and core.ts:411 both use 1500 ms. Hold warmAfterView's
    // post-boot downloads, but let the boot-time font callback run.
    if (options?.timeout === 1500 && !document.getElementById("boot")) {
      seen.held = true;
      return 0;
    }
    return idle.call(window, f, options);
  };
  globalThis.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      if (new URL(url, location.href).pathname !== "/src/core/worker.ts") return;
      if (seen.worker) seen.error = "Second core worker";
      seen.worker = true;
      if (sample === "list-slow") globalThis.releaseList = holdList(this, seen, pending);
      if (sample === "chat-slow") globalThis.releaseChat = holdChat(this, seen, pending);
      // After the signed-out checkpoint, change a local preference and read
      // it back through a fresh subscription. This invokes the real worker.
      if (scene === "login" || scene === "migrate" || scene === "chat") {
        // This must be the first listener, before workerPage sets onmessage.
        if (scene === "login") globalThis.releaseAuth = holdLogin(this, seen);
        let next = 1_000_000;
        const ask = message => new Promise((resolve, reject) => {
          const id = ++next;
          const onReply = ({ data }) => {
            if (data.id !== id || !(data.error || Object.hasOwn(data, "ok") || Object.hasOwn(data, "value"))) return;
            this.removeEventListener("message", onReply);
            if (data.error) reject(Error(JSON.stringify(data.error)));
            else resolve(data);
          };
          this.addEventListener("message", onReply);
          this.postMessage({ id, ...message });
        });
        if (scene === "chat") {
          // The app subscribes to compact chat and a jobs summary. Ask the
          // same worker for the actual agent rows, not just a has-jobs flag.
          globalThis.readJob = async () => {
            const { station, session, agent } = data;
            const { id, value } = await ask({ subscribe: { topic: "chat", station, session, compact: false } });
            this.postMessage({ id, unsubscribe: true });
            const row = value?.agents?.find(a => a.session?.key === agent);
            if (value?.thread?.id !== data.thread || !row?.jobs?.some(j => j.id && j.name && j.state)) {
              throw Error("Missing full agent jobs " + JSON.stringify([value?.thread?.id, row?.hasJobs, row?.jobs?.length]));
            }
            seen.detailJobs = row.jobs.length;
            seen.detailAt = performance.now();
          };
          // Use only a currently visible link from the confirmed chats reply.
          globalThis.nextChat = () => {
            for (const e of document.querySelectorAll('[role="link"]')) {
              const title = e.getAttribute("aria-label");
              if (!titles.has(title) || title === data.title) continue;
              const r = e.getBoundingClientRect();
              if (r.width < 1 || r.height < 1 || r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) continue;
              seen.switchAt = performance.now();
              seen.nextTitle = title;
              return [r.x + r.width / 2, r.y + r.height / 2];
            }
            throw Error("No other visible chat");
          };
        }
        // Set preferences once after measurement. Hiding flushes the account
        // DB. The device write has its own transaction in IndexedDB.
        if (scene === "migrate") globalThis.finishMigration = async () => {
          const workspace = data.workspace;
          const saved = await ask({ call: "prefs.set", params: { workspace, language: "en", appearance: "light" } });
          if (!Object.hasOwn(saved, "ok")) throw Error("Missing preference acknowledgement");
          await ask({ call: "client.focus", params: { workspace, visible: false, focused: false } });
          const { WebStorage } = await import("/web-idb.mjs");
          const storage = new WebStorage(key => key);
          globalThis.savedPreferences = async () => {
            const raw = await storage.get("device/prefs");
            if (!raw) return false;
            const { device } = JSON.parse(new TextDecoder().decode(raw));
            const { workspace: current, language, appearance } = device;
            seen.devicePrefs = { workspace: current, language, appearance };
            return current === workspace && language === "en" && appearance === "light";
          };
        };
        globalThis.setAppearance = async appearance => {
          if (!Object.hasOwn(await ask({ call: "prefs.set", params: { appearance } }), "ok")) throw Error("No write acknowledgement");
          const { id, value } = await ask({ subscribe: { topic: "prefs" } });
          this.postMessage({ id, unsubscribe: true });
          return value.appearance;
        };
      }
      this.addEventListener("message", ({ data }) => received(data));
      this.postMessage = (raw, ...args) => {
        const message = raw?.withBytes ?? raw;
        sent(message);
        if (scene === "login" && message?.call === "auth.begin") {
          if (seen.loginId != null) throw Error("Second auth.begin");
          seen.signInAt = performance.now();
          seen.loginId = message.id;
          // The real auth reply would navigate away and destroy both Wasm
          // instances. Decline the external browser session in this host.
          // Wait for Pion to re-enable the sign-in button after it returns.
          globalThis.__mbcore.signIn = () => { seen.declined = true; seen.declinedAt = performance.now(); return false; };
        }
        return super.postMessage(raw, ...args);
      };
    }
  };
  addEventListener("invar:fatal", e => { seen.error = String(e.detail); });
  const layout = new MutationObserver(() => {
    if (!document.body) return;
    // The button already animates under the 160 ms boot fade. Only the
    // opening marker can precede the removal of the overlay.
    if (document.getElementById("boot") && (scene !== "login" || seen.declined)) return;
    const visible = e => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top < innerHeight && r.left < innerWidth && r.bottom > 0 && r.right > 0;
    };
    if (scene === "login") {
      const buttons = [...document.querySelectorAll("button[data-a11y-id]")].filter(visible);
      if (!seen.declined) {
        if (seen.signIn && buttons.some(loginOpening)) seen.openingAt ??= performance.now();
        return;
      }
      const button = buttons.find(loginReady);
      if (!button) return;
      seen.button = button.innerText;
    } else if (scene === "migrate") {
      const text = document.body.innerText;
      if (!data.stations.every(s => text.includes(s.name))) return;
      seen.titleAt ??= performance.now();
    } else {
      // The target itself may be scrolled out. Verify a visible link against
      // the same reply that supplied the target, never just a sidebar label.
      const link = [...document.querySelectorAll('[role="link"]')].find(e =>
        titles.has(e.getAttribute("aria-label")) && visible(e));
      if (!link) return;
      seen.titleAt ??= performance.now();
    }
    if (scene === "chat") {
      const message = [...document.querySelectorAll("span[data-a11y-id]")].find(e =>
        e.innerText === data.body && !e.closest('[role="link"]') && visible(e));
      if (!message) return;
      if (!seen.bodyAt) {
        seen.bodyAt = performance.now();
        requestAnimationFrame(() => { seen.bodyFrame = performance.now(); });
      }
      const input = [...document.querySelectorAll('[role="textbox"]')].find(e => visible(e) && e.innerText === data.draft);
      if (!input) return;
    }
    seen.at = performance.now();
    layout.disconnect();
    requestAnimationFrame(() => {
      if (scene === "login" && ![...document.querySelectorAll("button[data-a11y-id]")].some(e => loginReady(e) && visible(e))) {
        seen.error = "Sign-in button is unavailable";
      }
      seen.frame = performance.now();
    });
  });
  layout.observe(document, { childList: true, attributes: true, characterData: true, subtree: true });
}
