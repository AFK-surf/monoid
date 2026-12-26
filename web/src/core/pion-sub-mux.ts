// Multiplex each browser tab's request and subscription IDs onto disjoint core IDs so multiple tabs sharing one
// worker never answer each other, and route each core message back to the tab and local ID it was asked under.
// A subscription let go of with `keep: true` stays routed until the core says its version (`{ id, v }`, a token or
// null): the app's client (pion/app's `Client::take`) waits for that word before it asks the topic again, and a word
// dropped here left the topic waiting for good. A subscription's `from` (another subscription of the same tab) is
// rewritten both ways, never pointing at another tab's subscription. A `client.metric` of kind `chat_open` names the
// subscription it timed by `attrs.open_id`, rewritten to its core ID (the core's `chat.open` carries that one) or to 0
// when the tab has none: each tab keeps its last 32 let-go subscriptions for this, as a cancelled open is often timed
// after its unsubscribe, and another tab's local ID never lands on a core ID by chance.
export type SubEntry = {
  client: number;
  localId: number;
  isSub: boolean;
  keeping?: boolean;
  composerPickedIds?: number[];
};

export type Outbound =
  | {
    client: number;
    msg: Record<string, unknown>;
    // The picked files a refused `composer.add` registered, to let go of.
    release?: number[];
  }
  | {
    client?: undefined;
    msg?: undefined;
    // The picked files a refused `composer.add` from a disconnected tab registered, to let go of.
    release: number[];
  };

// How many let-go subscriptions a tab keeps for its `chat_open` metrics.
const RECENT_SUBS = 32;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class WorkerSubMux {
  private nextCoreId = 0;
  private readonly coreToClient = new Map<number, SubEntry>();
  private readonly orphanedComposer = new Map<number, number[]>();
  private readonly clientSubs = new Map<number, Map<number, number>>();
  private readonly clientCalls = new Map<number, Map<number, number>>();
  private readonly recentSubs = new Map<number, Map<number, number>>();

  // A core ID no tab asked under (the worker's own calls).
  allocate(): number {
    return ++this.nextCoreId;
  }

  connect(client: number): void {
    if (!this.clientSubs.has(client)) this.clientSubs.set(client, new Map());
    if (!this.clientCalls.has(client)) this.clientCalls.set(client, new Map());
  }

  // What to send the core for a tab's message with a numeric `id`, in order (an earlier subscription the same local
  // ID replaces is let go of first). Empty when there is nothing to send.
  inbound(client: number, msg: Record<string, unknown>, composerPickedIds?: number[]): Record<string, unknown>[] {
    const localId = msg.id;
    const subs = this.clientSubs.get(client);
    const calls = this.clientCalls.get(client);
    if (typeof localId !== "number" || !Number.isSafeInteger(localId) || localId < 0 || !subs || !calls) return [];
    if ("unsubscribe" in msg) {
      const coreId = subs.get(localId);
      if (coreId === undefined) return [];
      subs.delete(localId);
      this.remember(client, localId, coreId);
      const entry = this.coreToClient.get(coreId);
      if (msg.keep === true && entry) entry.keeping = true;
      else this.coreToClient.delete(coreId);
      return [{ ...msg, id: coreId }];
    }
    // (a page took over a subscription read ahead of it: said of that one, never a request of its own)
    if ("shown" in msg) {
      const coreId = subs.get(localId);
      return coreId === undefined ? [] : [{ ...msg, id: coreId }];
    }
    // (cancelling an in-flight call targets its existing core ID; keep coreToClient until the core replies)
    if ("cancel" in msg) {
      const coreId = calls.get(localId);
      if (coreId === undefined) return [];
      calls.delete(localId);
      return [{ ...msg, id: coreId }];
    }
    const out: Record<string, unknown>[] = [];
    const isSub = "subscribe" in msg;
    if (isSub) {
      const existing = subs.get(localId);
      if (existing !== undefined) {
        this.coreToClient.delete(existing);
        subs.delete(localId);
        out.push({ id: existing, unsubscribe: true });
      }
    }
    const coreId = ++this.nextCoreId;
    const trackedPicked = composerPickedIds && composerPickedIds.length > 0 ? composerPickedIds.slice() : undefined;
    this.coreToClient.set(coreId, { client, localId, isSub, ...(trackedPicked ? { composerPickedIds: trackedPicked } : {}) });
    let rewritten: Record<string, unknown> = { ...msg, id: coreId };
    if (msg.call === "client.metric") rewritten = this.rewriteChatOpen(client, subs, rewritten);
    if (isSub && "from" in msg) {
      const fromCore = typeof msg.from === "number" ? subs.get(msg.from) : undefined;
      if (fromCore !== undefined) rewritten.from = fromCore;
      else {
        const { from: _, ...rest } = rewritten;
        rewritten = rest;
      }
    }
    if (isSub) {
      subs.set(localId, coreId);
      this.recentSubs.get(client)?.delete(localId);
    } else {
      calls.set(localId, coreId);
    }
    out.push(rewritten);
    return out;
  }

  private remember(client: number, localId: number, coreId: number): void {
    let recent = this.recentSubs.get(client);
    if (!recent) this.recentSubs.set(client, (recent = new Map()));
    recent.delete(localId);
    recent.set(localId, coreId);
    if (recent.size > RECENT_SUBS) recent.delete(recent.keys().next().value!);
  }

  private rewriteChatOpen(client: number, subs: Map<number, number>, msg: Record<string, unknown>): Record<string, unknown> {
    const params = msg.params;
    if (!isRecord(params) || params.kind !== "chat_open" || !isRecord(params.attrs)) return msg;
    const openId = params.attrs.open_id;
    if (typeof openId !== "number" || !(openId > 0)) return msg;
    const coreId = subs.get(openId) ?? this.recentSubs.get(client)?.get(openId);
    return { ...msg, params: { ...params, attrs: { ...params.attrs, open_id: coreId ?? 0 } } };
  }

  // Where a core message with a numeric `id` goes, rewritten to its tab's IDs; undefined when no tab waits for it.
  // An orphaned `composer.add` whose tab disconnected before the reply still hands back its picked IDs on error.
  outbound(msg: Record<string, unknown>): Outbound | undefined {
    const id = msg.id;
    if (typeof id !== "number") return undefined;
    const entry = this.coreToClient.get(id);
    if (!entry) {
      const orphan = this.orphanedComposer.get(id);
      if (!orphan) return undefined;
      if ("ok" in msg || "error" in msg) {
        this.orphanedComposer.delete(id);
        if ("error" in msg) return { release: orphan };
      }
      return undefined;
    }
    let release: number[] | undefined;
    if (!entry.isSub && ("ok" in msg || "error" in msg)) {
      this.coreToClient.delete(id);
      const calls = this.clientCalls.get(entry.client);
      if (calls?.get(entry.localId) === id) calls.delete(entry.localId);
      if ("error" in msg && entry.composerPickedIds) release = entry.composerPickedIds;
    } else if (entry.keeping && "v" in msg) {
      this.coreToClient.delete(id);
    }
    let rewritten: Record<string, unknown> = { ...msg, id: entry.localId };
    if ("from" in msg) {
      const fromEntry = typeof msg.from === "number" ? this.coreToClient.get(msg.from) : undefined;
      const fromValid = fromEntry !== undefined
        && fromEntry.isSub
        && fromEntry.client === entry.client
        && (!fromEntry.keeping || !this.clientSubs.get(entry.client)?.has(fromEntry.localId));
      if (fromValid) rewritten.from = fromEntry.localId;
      else {
        const { from: _, ...rest } = rewritten;
        rewritten = rest;
      }
    }
    return { client: entry.client, msg: rewritten, ...(release ? { release } : {}) };
  }

  // The tab's live subscriptions to let go of in the core; everything routed to it is forgotten.
  // Pending `composer.add` picked IDs stay tracked until the core answers so a refusal can still release them.
  disconnect(client: number): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const subs = this.clientSubs.get(client);
    this.clientSubs.delete(client);
    this.clientCalls.delete(client);
    this.recentSubs.delete(client);
    if (subs) for (const coreId of subs.values()) out.push({ id: coreId, unsubscribe: true });
    for (const [coreId, entry] of this.coreToClient) {
      if (entry.client === client) {
        if (!entry.isSub && entry.composerPickedIds && entry.composerPickedIds.length > 0) {
          this.orphanedComposer.set(coreId, entry.composerPickedIds);
        }
        this.coreToClient.delete(coreId);
      }
    }
    return out;
  }

  // How many core IDs are still routed (tests).
  get routed(): number {
    return this.coreToClient.size;
  }

  clear(): void {
    this.coreToClient.clear();
    this.orphanedComposer.clear();
    this.clientSubs.clear();
    this.clientCalls.clear();
    this.recentSubs.clear();
  }
}
