// Read an operator's lists while a topic that uses them is shown. Views name their sources in views/admin.ts.
import { Effect, Fiber } from "effect";
import type { Inner } from "../core.ts";
import type { Owner } from "../core/routing.ts";
import { topicKey, type Topic } from "../protocol.ts";
import { ADMIN_LISTS } from "./cloud.ts";

type Shown = { topic: Topic; fiber: Fiber.Fiber<unknown, unknown> | null; again: boolean };

export class AdminRelays implements Owner {
  readonly #core: Inner;
  readonly #live = new Map<string, Shown>();

  constructor(core: Inner) {
    this.#core = core;
  }

  owns(topic: Topic): boolean {
    return topic.topic === "admin" && (ADMIN_LISTS.includes(String(topic.list)) || topic.list === "relays" || topic.list === "audit" || topic.list === "keys" || topic.list === "hub" || topic.list === "hub/load" || topic.list === "client-metrics" || (typeof topic.list === "string" && topic.list.startsWith("feedback/")));
  }

  start(topic: Topic): void {
    const key = topicKey(topic);
    if (this.#live.has(key)) return;
    this.#live.set(key, { topic, fiber: null, again: false });
    this.#read(key);
  }

  /// still.fail cloud said `prefix` changed (`relays`, `audit`; `feedback/`, any report's): each such list shown for
  /// that account read again.
  told(sub: string, prefix = "relays"): Effect.Effect<void> {
    const reads: Fiber.Fiber<unknown, unknown>[] = [];
    for (const [key, shown] of this.#live) {
      const list = String(shown.topic.list);
      if (shown.topic.account === sub && (list === prefix || (prefix.endsWith("/") && list.startsWith(prefix)))) {
        const fiber = this.#read(key);
        if (fiber !== null) reads.push(fiber);
      }
    }
    return Effect.forEach(reads, Fiber.await, { concurrency: "unbounded", discard: true });
  }

  stop(topic: Topic): void {
    const shown = this.#live.get(topicKey(topic));
    this.#live.delete(topicKey(topic));
    if (shown?.fiber) this.#core.runner.interrupt(shown.fiber);
  }

  /// Reads it once a page of the app is in view; asked again meanwhile, once more after.
  #read(key: string): Fiber.Fiber<unknown, unknown> | null {
    const shown = this.#live.get(key);
    if (!shown) return null;
    const sub = String(shown.topic.account);
    const list = String(shown.topic.list);
    if (!this.#core.cloudSync.needsAdminList(sub, list)) return null;
    if (shown.fiber !== null) {
      shown.again = true;
      return shown.fiber;
    }
    const inView = Effect.suspend(() => this.#core.attention?.attend.untilShown() ?? Effect.void);
    const read = this.#core.cloudSync.adminList(sub, list);
    shown.fiber = this.#core.runner.fork(
      Effect.andThen(inView, read).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            shown.fiber = null;
            if (shown.again && this.#live.get(key) === shown) {
              shown.again = false;
              this.#read(key);
            }
          }),
        ),
      ),
    ) as Fiber.Fiber<unknown, unknown>;
    return shown.fiber;
  }
}
