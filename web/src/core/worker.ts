// The worker that runs the core (). Every tab has a dedicated worker of its own;
// one of them runs the core: the one holding the Web Lock `stillfail-core`, as the core's databases are SQLite on
// OPFS, whose access handles only one worker can hold. The other tabs' workers relay their page's messages to it over
// a BroadcastChannel and what it says back; when the tab running the core goes, the lock goes to another worker, which
// starts the core from the same databases, and every page subscribes again (`rejoin`).
// The holder announces the grant and answers each `hello` while the core starts. A page can freeze after any reply.
// A worker busy in SQLite can miss a hello. Its page can ask for more time, up to 15 seconds in all.
// The core is the TypeScript one (client/core-ts, its web host); of Rust only iroh is left,
// client/iroh-wasm, loaded once the mesh is first needed while the core starts from its database.
import { checkShared, startWeb, type WasmSqlite, wasmCapiOf, type WebCore } from "@stillfail/core-ts/web";
import { BUILT_AT } from "./built.ts";
import { pageChannel } from "./worker-page.ts";
import initIroh, * as iroh from "./iroh-pkg/stillfail_iroh_wasm.js";
import type { WorkerFault } from "./client.ts";

/// This build as the apps number theirs (`0.1.<n>`, vite.config.ts), null outside a checkout: given to the core as it
/// starts, which says it to the stations with every request.
declare const __BUILD__: string | null;

// Typed by hand: the web tsconfig has the DOM lib, not the worker's.
interface Port {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

const scope = globalThis as unknown as Port & {
  close(): void;
  addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
  addEventListener(type: "unhandledrejection", listener: (event: PromiseRejectionEvent) => void): void;
};

/** This tab's worker, among the others of this origin. */
const tab = crypto.randomUUID();
/** The lock the worker running the core holds; each worker holds one of its own for as long as it lives. */
const CORE_LOCK = "stillfail-core";
const TAB_LOCK = "stillfail-tab-";
const tabLock = (id: string) => TAB_LOCK + id;
// The channel the workers of this origin and build talk on (another build's workers retire, below).
const relay = new BroadcastChannel(`stillfail-core-${BUILT_AT}`);

/// What the workers say to each other: a worker started (`hello`); who runs the core (`leader`, to one or all); who
/// holds the lock while its core starts (`holder`, to one or all); a page's message to the core (`up`),
/// and the core's to a page (`down`).
type Relayed =
  | { hello: string }
  | { leader: string; to?: string }
  | { holder: string; to?: string }
  | { from: string; to: string; up: unknown }
  | { from: string; to: string; down: unknown };

let core: WebCore | null = null;
let dead = false;
/** The worker running the core: this one once it holds the lock; null until it is known. */
let leader: string | null = null;
/** What this page said before the core was known, in order. */
let queued: unknown[] = [];
/** This page's client of the core when it runs here. */
let mine: number | null = null;
/** The other tabs' clients of the core running here, by their worker. */
const remotes = new Map<string, number>();
const clients = new Map<number, (message: unknown) => void>();

function toPage(message: unknown): void {
  try {
    // A screen view's frame (protocol.ts `bytes`): its buffer moves to the page rather than being copied; the core
    // made it for this message alone (client/core-ts/src/screens.ts).
    const bytes = (message as { bytes?: unknown } | null)?.bytes;
    if (bytes instanceof Uint8Array && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) scope.postMessage(message, [bytes.buffer]);
    else scope.postMessage(message);
  } catch {
    // The page is gone; this worker goes with it.
  }
}

function emit(client: number, message: unknown): void {
  const send = clients.get(client);
  if (!send) return;
  try {
    send(message);
  } catch {
    // A port that cannot take messages any more is gone. Not from inside
    // emit: the core is in the middle of something.
    queueMicrotask(() => gone(client));
  }
}

function gone(client: number): void {
  if (!clients.delete(client)) return;
  for (const [id, c] of remotes) if (c === client) remotes.delete(id);
  if (mine === client) mine = null;
  guard(() => core?.disconnect(client));
}

/**
 * A bug that ended one of the core's fibers (or a panic in iroh's wasm, a
 * RuntimeError from then on): this core is finished. Tell this page, which
 * starts a new worker, and end this one (its lock goes to another tab's).
 */
function fatal(reason: string): void {
  if (dead) return;
  dead = true;
  closeProbe();
  console.error("still.fail core: fatal:", reason);
  toPage({ fatal: reason });
  relay.close();
  scope.close();
}

/**
 * An error the core survives: logged here, and handed to this page for error
 * tracking (a worker's console is out of the page's reach).
 */
function fault(error: unknown): void {
  console.error("still.fail core:", error);
  const fault: WorkerFault = error instanceof Error
    ? { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) }
    : { name: "Error", message: String(error) };
  toPage({ fault });
}

function guard(run: () => void): void {
  try {
    run();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) fatal(String(error));
    else fault(error);
  }
}

/**
 * One core per browser: a tab still on an earlier build keeps that build's worker, and two cores on the same storage
 * would race each other (a login refreshed twice is taken for theft). So the workers of this origin say which build
 * they are; an older one retires, and its pages reload onto this build.
 */
// The channel keeps its name from before the rename: a worker of a build from before it must hear of this one and retire.
const builds = new BroadcastChannel("stillfail-core-builds");
builds.onmessage = (event: MessageEvent) => {
  const other = (event.data as { built?: unknown } | null)?.built;
  if (typeof other !== "number" || other === BUILT_AT) return;
  if (other > BUILT_AT) retire();
  // An older one started after this: it hears of this one and retires.
  else builds.postMessage({ built: BUILT_AT });
};
builds.postMessage({ built: BUILT_AT });

function retire(): void {
  if (dead) return;
  dead = true;
  closeProbe();
  toPage({ retired: true });
  builds.close();
  relay.close();
  scope.close();
}

/** iroh's wasm, loaded once, the first time the core's mesh binds. */
let irohLoaded: Promise<typeof iroh> | null = null;
const loadIroh = () => (irohLoaded ??= initIroh().then(() => iroh));

/**
 * SQLite's WASM build and its pool of OPFS files (opfs-sahpool), loaded by the worker running the core alone: the
 * pool holds every file it has, so no other worker could.
 */
const loadSqlite = async (): Promise<WasmSqlite> => {
  const { default: init } = await import("@sqlite.org/sqlite-wasm");
  const sqlite3 = await init();
  // A browser without OPFS's synchronous handles has no pool: the databases are in memory this run (the core says so).
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: "stillfail", directory: "/stillfail-core", initialCapacity: 6 }).catch((error: unknown) => {
    console.error("still.fail core: no OPFS pool:", error);
    return null;
  });
  // A freeze can leave the pool smaller than its initial capacity. Each database needs
  // a slot for its journal even before the first write creates it.
  const files = new Set(pool?.getFileNames());
  let ready = Promise.resolve();
  return {
    open(path) {
      const result = ready.then(async () => {
        if (!pool) throw new Error("OPFS is not available here");
        const journal = path + "-journal";
        const extra = Number(!files.has(path)) + Number(!files.has(journal));
        await pool.reserveMinimumCapacity(files.size + extra);
        const db = new pool.OpfsSAHPoolDb(path);
        files.add(path).add(journal);
        return db;
      });
      // The next open waits for this one. A failed open can still leave a file in the pool.
      ready = result.then(() => {}, () => {
        for (const name of pool?.getFileNames() ?? []) files.add(name);
      });
      return result;
    },
    memory: () => new sqlite3.oo1.DB(":memory:") as never,
    unlink(path) {
      const removed = pool?.unlink(path) ?? false;
      files.delete(path);
      return removed;
    },
    capi: wasmCapiOf(sqlite3),
  };
};

// ── the page ──

/** What this page says goes to the core, where it runs. */
scope.onmessage = (event) => {
  const data: unknown = event.data;
  if (dead) return;
  if (core !== null) return local(data);
  if (leader === null) {
    queued.push(data);
    return;
  }
  relay.postMessage({ from: tab, to: leader, up: data } satisfies Relayed);
};

/**
 * A page's message as the core takes it: itself, or (`{withBytes, bytes}`: still.fail's app, src/mbui/core.ts) one
 * with bytes beside it.
 */
function unwrap(data: unknown): [unknown, Uint8Array | undefined] {
  const d = data as { withBytes?: unknown; bytes?: unknown } | null;
  if (typeof d === "object" && d !== null && "withBytes" in d && d.bytes instanceof Uint8Array) return [d.withBytes, d.bytes];
  return [data, undefined];
}

/** A message of this page to the core running here. */
function local(data: unknown): void {
  const running = core!;
  if (typeof data === "object" && data !== null && "bye" in data) {
    if (mine !== null) gone(mine);
    return;
  }
  if (typeof data === "object" && data !== null && "join" in data) {
    guard(() => {
      if (mine !== null) gone(mine);
      mine = running.connect();
      clients.set(mine, toPage);
    });
    return;
  }
  guard(() => {
    if (mine === null) {
      mine = running.connect();
      clients.set(mine, toPage);
    }
    running.receive(mine, ...unwrap(data));
  });
}

// ── the other workers ──

function relayed(event: MessageEvent): void {
  const data = event.data as Relayed;
  if (dead || typeof data !== "object" || data === null) return;
  if ("hello" in data) {
    // A worker started: told who runs the core, if it is this one, or that the lock is this one's while its core starts.
    if (core !== null) relay.postMessage({ leader: tab, to: data.hello } satisfies Relayed);
    else if (holding) relay.postMessage({ holder: tab, to: data.hello } satisfies Relayed);
    return;
  }
  if ("holder" in data) {
    if (data.to === undefined || data.to === tab) {
      holderReplies++;
      closeProbe();
    }
    return;
  }
  if ("leader" in data) {
    if (data.to !== undefined && data.to !== tab) return;
    follow(data.leader);
    return;
  }
  if (data.to !== tab) return;
  if ("up" in data) {
    if (core !== null) fromTab(data.from, data.up);
  } else if (core === null && data.from === leader) {
    // What the core running elsewhere says to this page.
    toPage(data.down);
  }
}

/** The core runs in worker `id`: what was queued goes to it; when it is another than before, the page subscribes anew. */
function follow(id: string): void {
  if (core !== null || id === leader) return;
  closeProbe();
  const before = leader;
  leader = id;
  if (before !== null) {
    // The core this page talked to is gone: what was asked of it is lost, and the page asks the new one again.
    // Connect on the new leader immediately so pages with no focus/reports still receive the fresh `{ auth }` snapshot.
    queued = [];
    toPage({ rejoin: true });
    relay.postMessage({ from: tab, to: id, up: { join: true } } satisfies Relayed);
    return;
  }
  const waiting = queued;
  queued = [];
  for (const message of waiting) relay.postMessage({ from: tab, to: id, up: message } satisfies Relayed);
}

/** A message of another tab's page to the core running here. */
function fromTab(id: string, message: unknown): void {
  void ready?.then((running) => {
    if (dead) return;
    let client = remotes.get(id);
    if (typeof message === "object" && message !== null && "bye" in message) {
      if (client !== undefined) gone(client);
      return;
    }
    if (typeof message === "object" && message !== null && "join" in message) {
      guard(() => {
        if (client !== undefined) gone(client);
        client = running.connect();
        remotes.set(id, client);
        clients.set(client, (out) => relay.postMessage({ from: tab, to: id, down: out } satisfies Relayed));
        const c = client;
        void navigator.locks.request(tabLock(id), () => {
          if (remotes.get(id) === c) gone(c);
        });
      });
      return;
    }
    guard(() => {
      if (client === undefined) {
        client = running.connect();
        remotes.set(id, client);
        clients.set(client, (out) => relay.postMessage({ from: tab, to: id, down: out } satisfies Relayed));
        // That tab's worker holds its own lock for as long as it lives: granted here once it is gone.
        const c = client;
        void navigator.locks.request(tabLock(id), () => {
          if (remotes.get(id) === c) gone(c);
        });
      }
      running.receive(client, ...unwrap(message));
    });
  });
}

// ── who runs the core ──

let ready: Promise<WebCore> | null = null;
/** This worker holds the lock (its core starting or running). */
let holding = false;
/** Each hello counts only the holder announcements and replies that follow it. */
let holderReplies = 0;

/**
 * Give the holder this long to answer each hello. SQLite can take longer to start.
 * On iOS, the back/forward cache can freeze the worker with its lock when the app returns from sign-in.
 */
const SILENT_HOLDER_MS = 3000;
const BUSY_HOLDER_MS = 15_000;

/** The lock taken from this worker by another that heard nothing from it: this core is done, and its page starts a worker that follows that one. */
const lost = (error: unknown) => {
  if ((error as { name?: unknown } | null)?.name === "AbortError") fatal("core lock taken by another tab");
  else fault(error);
};

const waiting = () => !dead && !holding && leader === null;

const TAKEOVER_LOCK = "stillfail-core-takeover";
const ATTEMPT = "stillfail-attempt-";
let round = 0;
let probe: BroadcastChannel | undefined;

function closeProbe() {
  probe?.close();
  probe = undefined;
}

// The core lock and the tab lock belong to the same worker. Only compare client IDs in memory.
function lockOf(held: Map<string, string>, owner: string, prefix: string) {
  for (const [name, id] of held) if (id === owner && name.startsWith(prefix)) return name.slice(prefix.length);
}

// Compare lock owners only within one hello window. A frozen worker can hold a takeover lock too.
async function owners(): Promise<Map<string, string> | undefined> {
  try {
    const held = new Map<string, string>();
    for (const { name, clientId } of (await navigator.locks.query()).held ?? []) {
      if (name === CORE_LOCK || name?.startsWith(TAKEOVER_LOCK) || name?.startsWith(ATTEMPT) || name?.startsWith(TAB_LOCK)) {
        if (!clientId) return undefined;
        held.set(name, clientId);
      }
    }
    return held;
  } catch {
    return undefined;
  }
}

function ask(previous?: { owner: string; until: number }): void {
  const replies = holderReplies;
  const serial = `${tab}-${++round}`;
  const until = Date.now() + BUSY_HOLDER_MS;
  let listening = true, answered = false;
  let budget: typeof previous;
  const before = owners();
  void before.then((held) => {
    if (!held || !listening || !waiting() || holderReplies !== replies) return;
    const owner = held.get(CORE_LOCK);
    if (!owner) return;
    budget = previous?.owner === owner ? previous : { owner, until };
    const id = lockOf(held, owner, TAB_LOCK);
    if (!id) return;
    try {
      const channel = probe = pageChannel(id);
      channel.onmessage = ({ data }) => {
        if (probe !== channel || data?.reply !== serial) return;
        answered = true;
        closeProbe();
      };
      channel.postMessage({ ask: serial });
    } catch {
      closeProbe();
    }
  });
  relay.postMessage({ hello: tab } satisfies Relayed);
  setTimeout(async () => {
    listening = false;
    closeProbe();
    if (!waiting()) return;
    if (holderReplies !== replies) return ask();
    if (answered && budget && Date.now() < budget.until) return ask(budget);
    // A late reply counts even during the check. Only one of the check and its deadline can end this round.
    let expired = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (action: "take" | "retry") => {
      if (expired || !waiting()) return;
      expired = true;
      clearTimeout(timer);
      if (holderReplies !== replies) return ask();
      if (action === "retry") return ask(budget);
      navigator.locks.request(CORE_LOCK, { steal: true }, lead).catch(lost);
    };
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => { resolve(); finish("take"); }, SILENT_HOLDER_MS);
    });
    const first = await Promise.race([before, deadline]);
    if (expired || !waiting()) return;
    if (holderReplies !== replies) return finish("retry");
    if (!first && typeof navigator.locks.query === "function") return;
    // Tabs can start in different rounds. Use the first free lock in the snapshot they saw at hello.
    const skipped: string[] = [];
    let guard = TAKEOVER_LOCK;
    while (first?.has(guard)) {
      skipped.push(guard);
      guard = `${TAKEOVER_LOCK}-${skipped.length}`;
    }
    try {
      // The same worker can release a guard and get it again between snapshots. Mark each grant separately.
      const retry = await navigator.locks.request(ATTEMPT + serial, { ifAvailable: true }, (marker) => {
        if (!marker || expired || !waiting()) return;
        if (holderReplies !== replies) return true;
        return navigator.locks.request(guard, { ifAvailable: true }, async (permit) => {
          if (expired || !waiting()) return;
          if (holderReplies !== replies) return true;
          if (!first) {
            if (permit) finish("take");
            return;
          }
          if (!permit) return true;
          const current = await Promise.race([owners(), deadline]);
          if (!current || !waiting()) return;
          // A tab that saw a lower lock free can take it. Defer if any skipped lock changed hands.
          for (const name of skipped) {
            const owner = first.get(name)!;
            if (owner !== current.get(name) || lockOf(first, owner, ATTEMPT) !== lockOf(current, owner, ATTEMPT)) return true;
          }
          if (first.get(CORE_LOCK) !== current.get(CORE_LOCK)) return true;
          if (current.has(CORE_LOCK)) finish("take");
        });
      });
      // Let the guard go before the next snapshot. Never wait for lead, which runs for the tab's lifetime.
      if (retry) finish("retry");
    } catch {
      // A browser that refuses the short lock still has the deadline.
    }
  }, SILENT_HOLDER_MS);
}

// The leader watches this lock to disconnect the client. If we speak before the grant, it can think we already left.
void navigator.locks.request(tabLock(tab), () => {
  if (dead) return;
  relay.onmessage = relayed;
  ask();
  navigator.locks.request(CORE_LOCK, lead).catch(lost);
  return new Promise<void>(() => {});
}).catch(() => fatal("could not hold the tab lock"));

async function lead(): Promise<void> {
  if (dead || holding) return;
  holding = true;
  closeProbe();
  toPage({ coreHolder: tab });
  // Other workers can send all their hellos before this grant. Let them wait for SQLite.
  relay.postMessage({ holder: tab } satisfies Relayed);
  const followed = leader !== null;
  // On the test channel the page names the worker so (core/client.ts workerName): the core's words say youdid.wtf.
  // A defect's stack goes to error tracking first (as a fault): the fatal the pages hear is its message only. What the
  // core reports and goes on after (a database it cannot open or made again) is a fault too.
  // In development what the core shares is frozen where it is shared: a write on it throws where it is written.
  if (import.meta.env.DEV) checkShared(true);
  ready = startWeb(emit, (globalThis as { name?: string }).name?.endsWith("-test") ?? false, loadIroh, (reason, error) => {
    if (!dead) fault(error);
    fatal(reason);
  }, loadSqlite, fault, typeof __BUILD__ === "string" ? __BUILD__ : "", import.meta.env.DEV ? 0 : BUILT_AT);
  ready.catch((error: unknown) => fatal(`core failed to start: ${String(error)}`));
  const running = await ready;
  if (dead) return;
  core = running;
  leader = tab;
  relay.postMessage({ leader: tab } satisfies Relayed);
  if (followed) {
    // This page talked to the core of another tab, gone now: it asks this one again.
    // Connect locally right after posting `rejoin` so `{ auth }` arrives in FIFO order even without upstream calls.
    queued = [];
    toPage({ rejoin: true });
    local({ join: true });
  } else {
    const waiting = queued;
    queued = [];
    for (const message of waiting) local(message);
  }
  // Held until this worker ends.
  await new Promise<void>(() => {});
}

// Errors in the core's own tasks surface here, not at a call.
scope.addEventListener("error", (event) => {
  if (event.error instanceof WebAssembly.RuntimeError) fatal(String(event.error));
  else fault(event.error ?? event.message);
  // Handled: a dedicated Worker's page would otherwise take it as the worker failing.
  event.preventDefault();
});
scope.addEventListener("unhandledrejection", (event) => {
  if (event.reason instanceof WebAssembly.RuntimeError) fatal(String(event.reason));
  else fault(event.reason);
  event.preventDefault();
});
