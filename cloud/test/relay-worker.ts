// Only the test bundler imports this entry: the relay Worker (src/relay-worker.ts) with a stand-in for the relay
// process (an echo, or TEST_RELAY, counting like iroh-relay's metrics) and ways to look into its budget.
import { DurableObject } from "cloudflare:workers";
import worker, { Relay as ProductionRelay, RelayBudget as ProductionRelayBudget, relayTokenOf } from "../relay/relay-worker";
import { relayClock, type BudgetStanding, type Quota } from "../relay/relay";
import { clock, nowSeconds } from "../src/auth";
import { LIMITS } from "../relay/limits";
import { TEST_CONNECTIONS } from "./relay-limit";
let testGen = "";
let adminTokenOverride: string | null = null;

function wrapNamespace<T extends object>(ns: T, gen: string): T {
  if (!gen || !ns) return ns;
  const prefix = `${gen}:`;
  return new Proxy(ns, {
    get(target, prop, receiver) {
      if (prop === "idFromName") {
        return (name: string) => (target as unknown as DurableObjectNamespace).idFromName(prefix + name);
      }
      if (prop === "getByName") {
        return (name: string, ...args: unknown[]) =>
          (target as unknown as { getByName(name: string, ...args: unknown[]): unknown }).getByName(prefix + name, ...args);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function isolatedRelayEnv<E extends Record<string, unknown>>(env: E): E {
  if (!testGen && adminTokenOverride === null) return env;
  const out = { ...env } as Record<string, unknown>;
  if (adminTokenOverride !== null) out.ADMIN_TOKEN = adminTokenOverride;
  if (testGen) {
    if (out.RELAY) out.RELAY = wrapNamespace(out.RELAY as object, testGen);
    if (out.RELAY_BUDGET) out.RELAY_BUDGET = wrapNamespace(out.RELAY_BUDGET as object, testGen);
  }
  return out as E;
}

export default {
  async fetch(request: Request, env: Parameters<typeof worker.fetch>[1]): Promise<Response> {
    if (new URL(request.url).pathname === "/__test/relay-reset") {
      const body = (await request.json()) as { gen?: string; adminToken?: string };
      testGen = body.gen ?? "";
      adminTokenOverride = body.adminToken ?? null;
      if (TEST_NOW_MS !== null) {
        clock.now = () => TEST_NOW_MS;
        relayClock.now = () => TEST_NOW_MS;
      }
      return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
    }
    return worker.fetch(request, isolatedRelayEnv(env as unknown as Record<string, unknown>) as unknown as Parameters<typeof worker.fetch>[1]);
  },
};

declare const TEST_NOW_MS: number | null;
if (TEST_NOW_MS !== null) {
  clock.now = () => TEST_NOW_MS;
  relayClock.now = () => TEST_NOW_MS;
}

let nextBudgetInstance = 0;

export class RelayBudget extends ProductionRelayBudget {
  readonly #instanceId = ++nextBudgetInstance;
  constructor(ctx: DurableObjectState, env: ConstructorParameters<typeof ProductionRelayBudget>[1]) {
    super(ctx, isolatedRelayEnv(env as unknown as Record<string, unknown>) as unknown as ConstructorParameters<typeof ProductionRelayBudget>[1]);
  }
  protected override connections = TEST_CONNECTIONS;
  instanceId(): number {
    return this.#instanceId;
  }
  /** Forces workerd to evict this DO instance while keeping committed SQLite/KV storage and alarms intact. */
  evict(): void {
    this.ctx.abort("test-evict");
  }
  /** Advances this test Worker's shared clock without waiting for wall time. */
  advanceClock(secs: number) {
    const now = clock.now() + secs * 1000;
    clock.now = () => now;
    relayClock.now = () => now;
    return nowSeconds();
  }
  exhaustBudget(kind: "bytes" | "frames" = "bytes") {
    // The budget is counted in memory and written now and then: exhausting it means both.
    const q = this.load();
    if (kind === "bytes") q.bytes = LIMITS.bytesPerDay;
    else q.frames = LIMITS.framesPerDay;
    this.ctx.storage.kv.put("quota", q);
  }
  /** A day's budget used up as counted before COUNTING (relay.ts), kept the way it was then. */
  /** With `counting`, as that counting kept it, having seen the relay's process count 30 GiB both ways. */
  exhaustedBefore(counting?: number) {
    const now = nowSeconds();
    this.quota = undefined;
    const seen = counting === undefined ? {} : { counting, seen: { bytes: 30 * 1024 ** 3, frames: 1000, accepts: 1, disconnects: 0 } };
    this.ctx.storage.kv.put("quota", { minute: Math.floor(now / 60), day: Math.floor(now / 86400), at: now, connects: 0, bytes: LIMITS.bytesPerDay, frames: 0, ...seen });
  }
  /** The frames a day the budget held to before 2026-11-19 (limits.ts), with no `standing` yet. */
  private before: number | null = null;
  /** As a budget deployed before `standing`, run out at its frames a day then: the API's Worker is deployed first. */
  exhaustedAsBefore() {
    this.before = 60_000_000;
    const q = this.load();
    q.frames = this.before;
    this.ctx.storage.kv.put("quota", q);
  }
  override standing(): BudgetStanding {
    if (this.before !== null) throw new TypeError("The RPC receiver does not implement the method \"standing\".");
    return super.standing();
  }
  protected override exhausted(q: Quota): boolean {
    return this.before === null ? super.exhausted(q) : q.bytes >= LIMITS.bytesPerDay || (q.frames ?? 0) >= this.before;
  }
  /** What the alarm does every minute while connections are open (clearing the fired alarm as the runtime does). */
  async poll() {
    await this.ctx.storage.deleteAlarm();
    return this.alarm();
  }
  alarmAt() {
    return this.ctx.storage.getAlarm();
  }
  statistics() {
    return this.quota ?? this.ctx.storage.kv.get("quota");
  }
}

export class Relay extends DurableObject<{ TEST_RELAY?: Fetcher }> {
  /** Upgrades held until release(), while a test holds them (hold()); null: none held. */
  private held: (() => void)[] | null = null;
  /** The `authorization` each upgrade reaching it carried (null: none). */
  private authorizations: (string | null)[] = [];
  heardAuthorizations() {
    return this.authorizations;
  }
  private arrivals: { n: number; resolve: () => void }[] = [];
  private closings: { n: number; resolve: () => void }[] = [];
  private destroyed = 0;
  private bytes = 0;
  private recvBytes = 0;
  private frames = 0;
  private failing = 0;
  private rawMetrics: string[] = [];
  private accepts = 0;
  private disconnects = 0;
  private sockets = new Set<WebSocket>();
  /** Whether the process runs: a connection starts it, destroy() stops it. */
  private running = true;
  private destroySlow = false;
  private destroyZeroCounters = false;
  private destroyHeld: (() => void)[] = [];
  private destroyWaiters: (() => void)[] = [];
  /** Holds the next `destroy()` before stopping the process until `releaseDestroy()` is called. */
  slowDestroy(zeroCounters = false) {
    this.destroySlow = true;
    this.destroyZeroCounters = zeroCounters;
  }
  waitDestroyStarted() {
    if (this.destroyHeld.length > 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.destroyWaiters.push(resolve));
  }
  releaseDestroy() {
    for (const go of this.destroyHeld.splice(0)) go();
  }
  async destroy() {
    if (this.destroySlow) {
      this.destroySlow = false;
      await new Promise<void>((go) => {
        this.destroyHeld.push(go);
        for (const w of this.destroyWaiters.splice(0)) w();
      });
    }
    this.destroyed++;
    this.running = false;
    // Like the process going away: every connection drops.
    for (const socket of this.sockets) socket.close(1012, "restarted");
    if (this.destroyZeroCounters) {
      this.destroyZeroCounters = false;
      this.sockets.clear();
      this.bytes = 0;
      this.recvBytes = 0;
      this.frames = 0;
      this.accepts = 0;
      this.disconnects = 0;
      return;
    }
    this.disconnects += this.sockets.size;
    this.sockets.clear();
  }
  /** Stops the container process as idle sleep or a real container restart does: drops sockets and zeroes counters. */
  stopProcess() {
    this.running = false;
    for (const socket of this.sockets) socket.close(1012, "stopped");
    this.sockets.clear();
    this.bytes = 0;
    this.recvBytes = 0;
    this.frames = 0;
    this.accepts = 0;
    this.disconnects = 0;
  }
  /** Marks the container process running with zero relay connections, as an admin /ping wake does. */
  startIdle() {
    this.running = true;
  }
  async metrics() {
    // Not started by being asked, as Container.metrics (relay-worker.ts).
    if (!this.running) return null;
    if (this.failing > 0) {
      this.failing--;
      throw new Error("the relay process did not answer");
    }
    const text =
      this.rawMetrics.length > 0
        ? this.rawMetrics.shift()!
        : [
            `relayserver_bytes_sent_total ${this.bytes}`,
            `relayserver_bytes_recv_total ${this.recvBytes}`,
            "relayserver_send_packets_sent_total 0",
            `relayserver_send_packets_recv_total ${this.frames}`,
            "relayserver_other_packets_sent_total 0",
            "relayserver_other_packets_recv_total 0",
            "relayserver_got_ping_total 0",
            "relayserver_sent_pong_total 0",
            `relayserver_accepts_total ${this.accepts}`,
            `relayserver_disconnects_total ${this.disconnects}`,
            "",
          ].join("\n");
    // Read now, answered only once the test lets it go (slowRead): what it says is what was counted when it was asked.
    if (this.slow > 0) {
      this.slow--;
      await new Promise<void>((go) => {
        this.slowed.push(go);
        for (const w of this.slowWaiters.splice(0)) w();
      });
    }
    return text;
  }
  private slow = 0;
  private slowed: (() => void)[] = [];
  private slowWaiters: (() => void)[] = [];
  /** The next read of its counters is answered late (releaseRead), after reads asked later. */
  slowRead() {
    this.slow = 1;
  }
  waitSlowReadStarted() {
    if (this.slowed.length > 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.slowWaiters.push(resolve));
  }
  releaseRead() {
    for (const go of this.slowed.splice(0)) go();
  }
  /** Reads asked and not yet answered (slowRead). */
  slowedReads() {
    return this.slowed.length;
  }
  /** Traffic through it, as the process counts it. */
  carried(bytes: number, frames = 0) {
    this.bytes += bytes;
    this.frames += frames;
  }
  /** Traffic it received from clients, as the process counts it. */
  received(bytes: number) {
    this.recvBytes += bytes;
  }
  /** The next `n` reads of its counters fail, as while the process is too busy to answer. */
  failReads(n = 1) {
    this.failing = n;
  }
  /** Queue a verbatim `metrics()` body for the next read (HTML error page, unrelated or partial metrics). */
  returnMetrics(body: string) {
    this.rawMetrics.push(body);
  }
  destroyCount() {
    return this.destroyed;
  }
  /** Calls the production Relay.metrics() against a fake container state and HTTP response. */
  async probeProductionMetrics(running: boolean, status: number, body = ""): Promise<{ ok: true; text: string | null; fetched: boolean } | { ok: false; error: string; fetched: boolean }> {
    let fetched = false;
    try {
      const text = await ProductionRelay.prototype.metrics.call({
        ctx: { container: { running } },
        containerFetch: async () => {
          fetched = true;
          return new Response(body, { status });
        },
      } as unknown as ProductionRelay);
      return { ok: true, text, fetched };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), fetched };
    }
  }
  /** From now on each upgrade waits here until release(): a test keeps some pending while it does something else. */
  hold() {
    this.held = [];
  }
  /** Resolves once `n` upgrades are waiting here (not on a guess of how long they take to arrive). */
  arrived(n: number) {
    return new Promise<void>((resolve) => {
      this.arrivals.push({ n, resolve });
      this.wake();
    });
  }
  /** Lets the oldest held upgrade proceed while keeping any others held. */
  releaseOne() {
    const go = this.held?.shift();
    go?.();
  }
  /** Lets every held upgrade go on, and holds no more. */
  release() {
    const held = this.held ?? [];
    this.held = null;
    for (const go of held) go();
  }
  /** Resolves once `n` connections in all have closed here. */
  disconnected(n: number) {
    return new Promise<void>((resolve) => {
      this.closings.push({ n, resolve });
      this.wake();
    });
  }
  private wake() {
    this.closings = this.closings.filter((c) => (c.n <= this.disconnects ? (c.resolve(), false) : true));
    const waiting = this.held?.length ?? 0;
    this.arrivals = this.arrivals.filter((a) => (a.n <= waiting ? (a.resolve(), false) : true));
  }
  async fetch(request: Request): Promise<Response> {
    if (this.held) {
      const held = this.held;
      await new Promise<void>((go) => {
        held.push(go);
        this.wake();
      });
    }
    // Only a relay token goes on to the relay process (relay-worker.ts relayTokenOf), as a bearer: no account's
    // credential, cookie or query.
    const authorization = request.headers.get("authorization");
    if ((authorization !== null && relayTokenOf(new Request("http://relay/", { headers: { authorization } }), new URL("http://relay/")) === null) || request.headers.has("cookie") || new URL(request.url).search) {
      return new Response("credential leak", { status: 500 });
    }
    this.authorizations.push(authorization);
    this.running = true;
    if (this.env.TEST_RELAY) {
      return this.env.TEST_RELAY.fetch(request);
    }
    const pair = new WebSocketPair();
    const server = pair[1];
    server.binaryType = "arraybuffer";
    server.accept();
    this.accepts++;
    this.sockets.add(server);
    server.addEventListener("message", (event) => server.send(event.data));
    server.addEventListener("close", () => {
      if (this.sockets.delete(server)) this.disconnects++;
      this.wake();
      server.close(1000, "closed");
    });
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: {
        "sec-websocket-protocol": request.headers.get("sec-websocket-protocol") ?? "iroh-relay",
      },
    });
  }
}

