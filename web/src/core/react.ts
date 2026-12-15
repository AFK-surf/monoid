// The pages on the core: `useTopic` renders a topic's current value. Components that want the same topic share one subscription.
import { useCallback, useContext, useSyncExternalStore } from "preact/compat";
import { InBones } from "@stillfail/ui/inBones.ts";
import { BUILT_AT } from "./built.ts";
import { connectCore, type CoreClient, type CoreError, type Topic } from "./client.ts";

declare const __BUILD__: string | null;

let client: CoreClient | null = null;

/** The page's core client, started on first use. */
export function core(): CoreClient {
  if (!client) {
    client = connectCore();
    // What this device is, said once: the core decides what follows from it (phone or computer, the name it signs in
    // as, the app a message is sent from). A core from before it has the page say those itself.
    const builtAt = (import.meta as { env?: { DEV?: boolean } }).env?.DEV ? 0 : BUILT_AT;
    client.call("client.device", {
      app: "web",
      build: typeof __BUILD__ === "string" ? __BUILD__ : "",
      ...(builtAt > 0 ? { builtAt } : {}),
      userAgent: navigator.userAgent,
      locale: navigator.language ?? "",
    }).catch(() => undefined);
  }
  return client;
}

export interface TopicState<T> {
  value: T | undefined;
  error: CoreError | null;
  /** No value and no error yet. */
  loading: boolean;
  /** Loading, and the core said it waits on a station for it: none of what it shows is on the device. */
  waiting?: boolean;
}

interface Entry {
  state: TopicState<unknown>;
  listeners: Set<() => void>;
  unsubscribe: (() => void) | null;
  drop: ReturnType<typeof setTimeout> | null;
  /** What a render waits on for its first value (`useReady`), settled once waited, whether it came or not. */
  ready?: Promise<void>;
  /** How long it is kept once nobody watches it, when not LINGER_MS. */
  linger?: number;
}

// A topic nobody watches is let go after a while: going back to what was just
// shown (switching chats quickly, a remount) finds it current at once, with
// no frame waiting for the core's first answer.
const LINGER_MS = 30_000;
// A chat is kept longer: going back to one read a few minutes ago shows it as it is, with nothing to wait for.
const LINGER_CHAT_MS = 5 * 60_000;
const entries = new Map<string, Entry>();

/** What a page knows of a topic before any core answers: nothing, unless it said (setTopicSource). */
let known: ((topic: Topic) => unknown) | null = null;

/**
 * For a page whose data is its own (the site's demo): each topic starts at the value `source` gives, instead of loading,
 * so the first render (on the server too: the site is built to HTML) already shows it.
 */
function setTopicSource(source: (topic: Topic) => unknown): void {
  known = source;
}

/** What the page knows of a topic before any core answers (setTopicSource), if it knows anything. */
export function knownOf(topic: Topic): unknown {
  return known?.(topic) ?? undefined;
}
const IDLE: TopicState<never> = { value: undefined, error: null, loading: false };

/** The same key for the same topic, whatever order its fields were written in. */
export function topicKey(topic: Topic): string {
  return JSON.stringify(Object.entries(topic).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function entry(key: string, topic?: Topic): Entry {
  let found = entries.get(key);
  if (!found) {
    const value = topic && known ? known(topic) : undefined;
    found = { state: value === undefined || value === null ? { value: undefined, error: null, loading: true } : { value, error: null, loading: false }, listeners: new Set(), unsubscribe: null, drop: null };
    if (topic?.topic === "chat") found.linger = LINGER_CHAT_MS;
    entries.set(key, found);
    // Created by a render that may never commit: dropped unless someone listens.
    linger(key, found);
  }
  return found;
}

function linger(key: string, e: Entry): void {
  if (e.drop) clearTimeout(e.drop);
  e.drop = setTimeout(() => {
    if (e.listeners.size > 0) return;
    e.unsubscribe?.();
    entries.delete(key);
  }, e.linger ?? LINGER_MS);
}

function update(e: Entry, state: TopicState<unknown>): void {
  e.state = state;
  for (const listener of e.listeners) listener();
}

function listen(key: string, topic: Topic, listener: () => void): () => void {
  const e = entry(key, topic);
  if (e.drop) clearTimeout(e.drop);
  e.drop = null;
  e.listeners.add(listener);
  e.unsubscribe ??= core().subscribe(
    topic,
    // A value clears an earlier error: the topic is readable again.
    (value) => update(e, { value, error: null, loading: false }),
    (error) => update(e, { value: e.state.value, error, loading: false }),
    // Boundary invalidation clears any held value immediately so stale data is never rendered or acted on.
    () => update(e, e.state.loading ? { ...e.state, waiting: true } : { value: undefined, error: null, loading: true, waiting: true }),
  );
  return () => {
    e.listeners.delete(listener);
    if (e.listeners.size === 0) linger(key, e);
  };
}

/**
 * A topic's current value, kept up to date by the core. `null` subscribes to nothing; nor does a page's bones (what they are
 * drawn of is made up: @stillfail/ui waiting.tsx Bones), nor is anything there called.
 */
export function useTopic<T = unknown>(topic: Topic | null): TopicState<T> {
  if (useContext(InBones)) topic = null;
  const key = topic ? topicKey(topic) : null;
  // The topic object is new each render; its key is what counts.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const subscribe = useCallback((listener: () => void) => (topic && key ? listen(key, topic, listener) : () => undefined), [key]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const snapshot = useCallback(() => (key ? entry(key, topic!).state : IDLE), [key]);
  // On the server (the site built to HTML) the same: what is known already.
  return useSyncExternalStore(subscribe, snapshot, snapshot) as TopicState<T>;
}
