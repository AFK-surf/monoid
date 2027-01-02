import { CAP_ORG_ONEWAY, CAP_ORG_ONEWAY_CTRL, CAP_ORG_RPC, CAP_SCHEDULE_DUE, hasCap, requiresOneway, requiresOnewayCtrl } from "./station-caps";
// One station's own object, named by its key (hex): its presence socket (hibernatable, so an idle one costs nothing),
// and whether it is enrolled, which every request it signs asks (push.ts stationSender). What it is told (where it
// is, its peers, what is revoked: the `state` frame) stays the Directory's: this object reads it there as the socket
// opens, is told it as it changes (directory.ts #deliver), and keeps nothing of it but that the station is enrolled. Whether a station is up is not the cloud's to say: devices find it out over the mesh.
import { DurableObject } from "cloudflare:workers";
import { nowSeconds } from "./auth";
import { header } from "./compat";
import { CLOSE, SILENT_MS, sockets, type Delivery } from "./directory";
import { personLockReplyFrame, personLockRetryFrame, readPersonalLockWithRetry } from "./directory/sockets";
import type { DirectoryCalls, EnvBase } from "./env";
import { RELAY_TOKEN_TTL_SEC, relayTokenFrame } from "./grants";
import { giveMembership, membershipDue, type MemberGiven, type MemberWant } from "./membership";
import {
  RIG_REVOKE_MAILBOX_MAX,
  RIG_REVOKE_SYNC_PAGE,
  handleRigRevokePut,
  rigRevokeBatchFrame,
  rigRevokePushFrame,
  type RigRevokeMailboxEntry,
  type RigRevokePutStorageResult,
  type RigRevokeSyncResult,
} from "./rig-revoke";
import { isSocketOpen, sendIfOpen } from "./ws-send";
import { pushStationMissedSchedule, type PushCalls } from "./push";
import { stationDueFrom, STATION_DUE_GRACE_MS } from "./station-due";

type StationDue = { next_due_at: number; alerted: boolean; dueGen: number; epoch: number };

/** How long a station's socket opening is taken as noted (`fetch`): one replacing it meanwhile, same version, only reads its state. */
const STATION_SEEN_WINDOW_SEC = 300;

/** `gen`: as the Directory counted this socket's opening (stationConnected), said back as it closes. `origin`: a
 * guest's it connected on (guests.ts), which its state frames name in this cloud's place, so it stays where it is. */
/** `member`: the membership token it was last given (when, for which workspaces and origin: grants.ts `membershipFrame`). */
type Attachment = { station: string; caps?: string; at: number; gen: number; readonly openedGen?: number; dropped?: boolean; origin?: string; relayAt?: number; member?: MemberGiven; memberWant?: MemberWant };

/** A station's relay token is given again once half its life has gone, at the heartbeat's check (`sweep`). */
const RELAY_TOKEN_RENEW_MS = (RELAY_TOKEN_TTL_SEC * 1000) / 2;
const RPC_DEFAULT_TIMEOUT_MS = 28_000;
const RPC_MIN_TIMEOUT_MS = 1_000;
const RPC_MAX_TIMEOUT_MS = 30_000;
const RPC_MAX_INFLIGHT = 16;
const RPC_MAX_REQUEST_BYTES = 64 * 1024;
const RPC_MAX_REPLY_BYTES = 1024 * 1024;

// `rpc`, its request and its reply's type are kept unchanged for a downstream cloud that still calls them until its own
// subclass asks through `ask`; nothing in this cloud sends them, and they go once it no longer does.
export type StationRpcRequest = {
  method: string;
  params?: Record<string, unknown>;
  actor?: { email?: string; sub?: string; readOnly?: boolean };
};
const RPC_REPLY = "org_rpc_reply";

/** What a request `ask` sent the station came to: the station's reply (`data`, its `body`), or why there was none. */
export type StationRpcResult =
  | { ok: true; status: number; data: unknown }
  | { ok: false; status: number; error: string; detail?: string };

type PendingRpc = {
  ws: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: StationRpcResult) => void;
};


/** `frame` for a socket of `origin`: a state frame naming that origin (the Directory names this cloud's own). */
function framed(frame: string, origin: string | undefined): string {
  if (!origin || !frame.startsWith('{"type":"state"')) return frame;
  try {
    return JSON.stringify({ ...(JSON.parse(frame) as Record<string, unknown>), origin });
  } catch {
    return frame;
  }
}

/** What a station's object needs of the Env: its Directory's calls it makes (and pushing's) alone. */
export type StationEnv = EnvBase & {
  DIRECTORY: DirectoryCalls<PushCalls | "rigRevokeAuthorize" | "stationConnected" | "stationLeft" | "stationPersonLockAsks" | "stationSaid" | "stationScheduleEpoch" | "stationState">;
};

export class Station extends DurableObject<StationEnv> {
  /**
   * Sockets opening now (the Directory counts them already: `fetch`), and whether it was told something meanwhile (what
   * it read as it opened may be older), with the frames that were for its socket.
   */
  #opening = 0;
  #abortedGen = 0;
  #releaseSeq = 0;
  #releasedGen = 0;
  #toldMeanwhile = false;
  #framesMeanwhile: string[] = [];
  /** How many times it was let go while this object lives: an answer read before one is not kept after it. */
  #letGo = 0;
  /**
   * The version and when the Directory last noted a socket opening here (stationConnected), while one is open: a
   * reconnect replacing a socket still open (the network blipped), of the same version within the window, only reads
   * its state (stationState), as each noting is a write on the Directory, which every request waits behind.
   */
  #lastCaps = "";
  #lastVersion: string | null = null;
  #lastConnectedAt: number | null = null;
  #pendingRpcs = new Map<string, PendingRpc>();
  #revokeSchemaReady = false;
  #scheduleReportGen = 0;
  #scheduleReportSeq = 0;

  constructor(ctx: DurableObjectState, env: StationEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    if (sockets.where(env) === "primary") this.handBack();
  }

  /** Rolled back (directory.ts `sockets`): its socket closed as a restarting service's, so it reconnects onto the Directory. */
  protected handBack(): void {
    for (const ws of this.#open()) this.#drop(ws, 1012, "moved");
  }

  #directory() {
    return this.env.DIRECTORY.getByName("primary");
  }

  #ensureRevokeMailbox(): void {
    if (this.#revokeSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rig_revokes (
        seq INTEGER PRIMARY KEY,
        ws TEXT NOT NULL,
        request_id TEXT NOT NULL,
        body TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        UNIQUE(ws, request_id)
      );
      CREATE INDEX IF NOT EXISTS rig_revokes_expires ON rig_revokes (expires_at);
      CREATE TABLE IF NOT EXISTS rig_revoke_meta (
        k TEXT PRIMARY KEY,
        v INTEGER NOT NULL
      );
    `);
  }

  /**
   * Stores a verified revocation in this rig Station DO's mailbox and live-pushes it to any open presence socket.
   * Prunes only expired rows (`expires_at <= now`); rejects with `mailbox_full` rather than evicting unexpired rows.
   */
  rigRevokePut(input: {
    ws: string;
    requestId: string;
    bodyJson: string;
    expiresAt: number;
    now?: number;
  }): RigRevokePutStorageResult {
    const ts = input.now ?? nowSeconds();
    const res = this.ctx.storage.transactionSync<RigRevokePutStorageResult>(() => {
      this.#ensureRevokeMailbox();
      this.ctx.storage.sql.exec("DELETE FROM rig_revokes WHERE expires_at <= ?", ts);
      const existing = this.ctx.storage.sql
        .exec("SELECT seq FROM rig_revokes WHERE ws = ? AND request_id = ? LIMIT 1", input.ws, input.requestId)
        .toArray()[0];
      const headRow = this.ctx.storage.sql
        .exec("SELECT v FROM rig_revoke_meta WHERE k = 'head_seq' LIMIT 1")
        .toArray()[0];
      const headSeq = typeof headRow?.v === "number" ? headRow.v : 0;
      if (existing && typeof existing.seq === "number") {
        return { ok: true, seq: existing.seq, head_seq: headSeq, stored: false };
      }
      const countRow = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM rig_revokes").toArray()[0];
      const count = typeof countRow?.n === "number" ? countRow.n : 0;
      if (count >= RIG_REVOKE_MAILBOX_MAX) {
        return { ok: false, error: "mailbox_full", retryable: true };
      }
      const nextSeq = headSeq + 1;
      this.ctx.storage.sql.exec(
        "INSERT INTO rig_revoke_meta (k, v) VALUES ('head_seq', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        nextSeq,
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO rig_revokes (seq, ws, request_id, body, expires_at) VALUES (?, ?, ?, ?, ?)",
        nextSeq,
        input.ws,
        input.requestId,
        input.bodyJson,
        input.expiresAt,
      );
      return { ok: true, seq: nextSeq, head_seq: nextSeq, stored: true };
    });
    this.#revokeSchemaReady = true;
    if (res.ok && res.stored) {
      try {
        const parsed = JSON.parse(input.bodyJson) as { signed: RigRevokeMailboxEntry["signed"]; chain?: unknown[] | null };
        this.#send(rigRevokePushFrame(res.seq, res.head_seq, input.ws, parsed.signed, parsed.chain ?? null));
      } catch {
        // Stored durably; rig will catch up via `rig_revoke.sync`.
      }
    }
    return res;
  }

  /**
   * Returns a page of unexpired revocations with `seq > after`, plus the monotonic `head_seq` so the rig can advance
   * its cursor past expired rows safely (see expiry invariant in `rig-revoke.ts`).
   */
  rigRevokeSync(after: number, now?: number): RigRevokeSyncResult {
    const safeAfter = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const ts = now ?? nowSeconds();
    const res = this.ctx.storage.transactionSync<RigRevokeSyncResult>(() => {
      this.#ensureRevokeMailbox();
      this.ctx.storage.sql.exec("DELETE FROM rig_revokes WHERE expires_at <= ?", ts);
      const headRow = this.ctx.storage.sql
        .exec("SELECT v FROM rig_revoke_meta WHERE k = 'head_seq' LIMIT 1")
        .toArray()[0];
      const headSeq = typeof headRow?.v === "number" ? headRow.v : 0;
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT seq, ws, body FROM rig_revokes WHERE seq > ? ORDER BY seq ASC LIMIT ?",
          safeAfter,
          RIG_REVOKE_SYNC_PAGE + 1,
        )
        .toArray();
      const more = rows.length > RIG_REVOKE_SYNC_PAGE;
      const page = more ? rows.slice(0, RIG_REVOKE_SYNC_PAGE) : rows;
      const entries: RigRevokeMailboxEntry[] = [];
      for (const row of page) {
        if (typeof row.seq !== "number" || typeof row.ws !== "string" || typeof row.body !== "string") continue;
        try {
          const parsed = JSON.parse(row.body) as { signed: RigRevokeMailboxEntry["signed"]; chain?: unknown[] | null };
          entries.push({
            seq: row.seq,
            workspace: row.ws,
            signed: parsed.signed,
            ...(Array.isArray(parsed.chain) && parsed.chain.length > 0 ? { chain: parsed.chain } : {}),
          });
        } catch {
          // Skip malformed stored row.
        }
      }
      return { after: safeAfter, head_seq: headSeq, entries, more };
    });
    this.#revokeSchemaReady = true;
    return res;
  }

  /** Whether the station is enrolled (in some workspace): asked of the Directory once, kept until it is let go. */
  async isStation(station: string): Promise<boolean> {
    if (this.ctx.storage.kv.get("enrolled")) return true;
    const before = this.#letGo;
    const enrolled = await this.#directory().isStation(station);
    if (enrolled && before === this.#letGo) this.ctx.storage.kv.put("enrolled", true);
    return enrolled;
  }

  /** Whether the station currently holds an open presence socket (for `mesh.connect` trace enrichment). */
  async isOnline(): Promise<boolean> {
    return this.#open().length > 0;
  }

  /**
   * The presence socket, which the Worker authenticated (`x-stillfail-station`, whose signature it checked; its
   * version in `x-stillfail-version`). One per station: a reconnect replaces the one it gave up on.
   */
  async fetch(request: Request): Promise<Response> {
    const station = header(request, "station")!;
    const caps = header(request, "caps") ?? "";
    let before = this.#letGo;
    this.#opening++;
    let opening = true;
    let client: WebSocket;
    let server: WebSocket;
    let initialState: string;
    let frames: string[];
    let told: boolean;
    let saidGen = 0;
    let abortResponse: Response | null = null;
    let thrown: unknown;
    let didThrow = false;
    try {
      if (this.#opening === 1) {
        this.#toldMeanwhile = false;
        this.#framesMeanwhile = [];
      }
      let openedReleaseSeq = this.#releaseSeq;
      let said = await this.#opened(station, header(request, "version"), caps);
      if (said.frame === null) {
        this.#gone();
        return Response.json({ error: "station_removed" }, { status: 404 });
      }
      saidGen = said.gen;
      if ((!hasCap(caps, CAP_ORG_ONEWAY) && requiresOneway(said.frame)) || (!hasCap(caps, CAP_ORG_ONEWAY_CTRL) && requiresOnewayCtrl(said.frame))) {
        this.#lastConnectedAt = null;
        abortResponse = Response.json({ error: "capabilities_changed" }, { status: 409 });
      } else {
        const relayToken = await this.relayToken(station);
        while (before !== this.#letGo || (this.#releaseSeq !== openedReleaseSeq && said.gen <= this.#releasedGen) ||
          (hasCap(caps, CAP_SCHEDULE_DUE) && said.gen <= this.#scheduleClearedGen())) {
          before = this.#letGo;
          openedReleaseSeq = this.#releaseSeq;
          said = await this.#opened(station, header(request, "version"), caps);
          if (said.frame === null) {
            this.#gone();
            return Response.json({ error: "station_removed" }, { status: 404 });
          }
          saidGen = said.gen;
          if ((!hasCap(caps, CAP_ORG_ONEWAY) && requiresOneway(said.frame)) || (!hasCap(caps, CAP_ORG_ONEWAY_CTRL) && requiresOnewayCtrl(said.frame))) {
            this.#lastConnectedAt = null;
            abortResponse = Response.json({ error: "capabilities_changed" }, { status: 409 });
            break;
          }
        }
        if (!abortResponse) {
          if (before === this.#letGo && !this.ctx.storage.kv.get("enrolled")) this.ctx.storage.kv.put("enrolled", true);
          let gen = Math.max(said.gen, this.#abortedGen);
          for (const old of this.#open()) {
            gen = Math.max(gen, (old.deserializeAttachment() as Attachment).gen);
            this.#drop(old, CLOSE.replaced, "replaced");
          }
          this.#abortedGen = 0;
          if (!hasCap(caps, CAP_SCHEDULE_DUE)) {
            this.#scheduleReportSeq++;
            this.ctx.storage.kv.delete("scheduleDue");
          }
          const pair = new WebSocketPair();
          client = pair[0];
          server = pair[1];
          this.ctx.acceptWebSocket(server);
          const origin = header(request, "origin") ?? undefined;
          const at = Date.now();
          saidGen = gen;
          server.serializeAttachment({ station, caps, at, gen, openedGen: said.gen, ...(origin ? { origin } : {}) } satisfies Attachment);
          initialState = framed(said.frame, origin);
          if (!sendIfOpen(server, initialState) || !sendIfOpen(server, relayToken)) {
            if (isSocketOpen(server)) this.#drop(server, 1011, "initial_send_failed");
            abortResponse = Response.json({ error: "initial_send_failed" }, { status: 503 });
          } else {
            server.serializeAttachment({ ...(server.deserializeAttachment() as Attachment), relayAt: at } satisfies Attachment);
            opening = false;
            this.#opening--;
            frames = this.#opening === 0 ? this.#framesMeanwhile.splice(0) : [...this.#framesMeanwhile];
            told = this.#toldMeanwhile;
            if (this.#opening === 0) this.#toldMeanwhile = false;
          }
        }
      }
    } catch (error) {
      if (before === this.#letGo) this.#lastConnectedAt = null;
      thrown = error;
      didThrow = true;
    } finally {
      if (opening) {
        this.#opening--;
        if (this.#opening === 0) {
          this.#toldMeanwhile = false;
          this.#framesMeanwhile = [];
        }
      }
    }
    if (didThrow) {
      if (before === this.#letGo) {
        try {
          await this.#reconcileAbortedOpening(station, saidGen);
        } catch {
          // Keep the original opening error visible.
        }
      }
      throw thrown;
    }
    if (abortResponse) {
      if (before === this.#letGo) await this.#reconcileAbortedOpening(station, saidGen);
      return abortResponse;
    }
    let postError: unknown;
    let postThrew = false;
    try {
      await this.#member(server!, initialState!);
      if (isSocketOpen(server!)) {
        for (const frame of frames!) this.#send(frame);
        if (told!) await this.#sendState(station);
      }
      if (isSocketOpen(server!)) {
        await this.#armPresenceAlarm(Date.now() + SILENT_MS);
      }
    } catch (error) {
      postError = error;
      postThrew = true;
    }
    if (postThrew) {
      const current = server!.deserializeAttachment() as Attachment;
      if (isSocketOpen(server!)) this.#drop(server!, 1011, "handshake_failed");
      if (before === this.#letGo) {
        try {
          await this.#reconcileAbortedOpening(station, Math.max(saidGen, current.gen));
        } catch {
          // Keep the original opening error visible.
        }
      }
      throw postError;
    }
    if (!isSocketOpen(server!)) {
      const current = server!.deserializeAttachment() as Attachment;
      if (current.dropped && before === this.#letGo) await this.#reconcileAbortedOpening(station, Math.max(saidGen, current.gen));
      return Response.json({ error: "station_disconnected" }, { status: 503 });
    }
    return new Response(null, { status: 101, webSocket: client! });
  }

  /**
   * What to tell a socket opening first, and its gen: read only, while the socket it replaces is still open, of the
   * same version and noted within STATION_SEEN_WINDOW_SEC (that socket's gen is the Directory's still); noted otherwise.
   */
  async #opened(station: string, version: string | null, caps = ""): Promise<{ frame: string | null; gen: number }> {
    const now = nowSeconds();
    if (this.#open().length > 0 && caps === this.#lastCaps && (version === null || version === this.#lastVersion) && this.#lastConnectedAt !== null && now >= this.#lastConnectedAt && now - this.#lastConnectedAt < STATION_SEEN_WINDOW_SEC) {
      const frame = await this.state(station);
      const refresh = frame === null ||
        (!hasCap(caps, CAP_ORG_ONEWAY) && (JSON.parse(frame).org?.managed || requiresOneway(frame))) ||
        (!hasCap(caps, CAP_ORG_ONEWAY_CTRL) && requiresOnewayCtrl(frame));
      // The socket it replaces may have gone while that was read (its close took it out of the Directory's `live`).
      const still = this.#open()[0];
      if (still && !refresh && this.#lastConnectedAt !== null && caps === this.#lastCaps) {
        const { gen, openedGen } = still.deserializeAttachment() as Attachment;
        if (!hasCap(caps, CAP_SCHEDULE_DUE) || (openedGen === gen && openedGen > this.#scheduleClearedGen())) return { frame, gen };
      }
    }
    const said = await this.connected(station, version, caps);
    if (said.frame !== null) {
      this.#lastCaps = caps;
      this.#lastVersion = version ?? this.#lastVersion;
      this.#lastConnectedAt = nowSeconds();
    }
    return said;
  }

  /** Its state as the Directory has it, read only as a socket replaces one still open (a test makes its answer late). */
  protected async state(station: string): Promise<string | null> {
    return this.#directory().stationState(station);
  }

  /** The Directory notes its socket opening, and says what to tell it first (a test makes its answer late). */
  protected async connected(station: string, version: string | null, caps = ""): Promise<{ frame: string | null; gen: number }> {
    return this.#directory().stationConnected(station, version, caps);
  }

  /** Signs the initial relay token frame for a socket opening (a test makes it late or fail). */
  protected relayToken(station: string): Promise<string> {
    return relayTokenFrame(this.env, station);
  }

  /** What the Directory tells it (directory.ts #deliver): sent on its socket; whether it holds one. */
  async deliver(station: string, body: Delivery): Promise<{ live: boolean }> {
    if (body.capsChanged) this.#lastConnectedAt = null;
    if (body.clearScheduleDueThrough !== undefined) {
      const cleared = Math.max(this.#scheduleClearedGen(), body.clearScheduleDueThrough);
      this.ctx.storage.kv.put("scheduleClearedGen", cleared);
      for (const ws of this.#open()) {
        const { openedGen, caps } = ws.deserializeAttachment() as Attachment;
        if ((openedGen ?? 0) <= cleared && hasCap(caps, CAP_SCHEDULE_DUE)) this.#drop(ws, 1012, "schedule ownership changed");
      }
      await this.#clearScheduleDue(cleared);
    }
    const liveOnly = body.liveOnly === true;
    // One opening is told as it opens, and is a socket already to the Directory, which would else stop telling it.
    // `liveOnly` deliveries never queue into `#framesMeanwhile` or claim live while still opening.
    if (this.#opening > 0 && !liveOnly) {
      if (body.state) this.#toldMeanwhile = true;
      this.#framesMeanwhile.push(...(body.frames ?? []));
    }
    if (body.state && !(await this.#sendState(station, body.frame))) return { live: false };
    let sentAny = false;
    for (const frame of body.frames ?? []) {
      if (this.#send(frame)) sentAny = true;
    }
    if (liveOnly) {
      return { live: (body.frames?.length ?? 0) > 0 ? sentAny : this.#open().length > 0 };
    }
    return { live: this.#open().length > 0 || this.#opening > 0 };
  }

  /** Its state as the Directory has it now (`told` with a delivery, else asked), sent; in no workspace now, it is let go (false). */
  async #sendState(station: string, told?: string | null): Promise<boolean> {
    const frame = told !== undefined ? told : await this.#directory().stationState(station);
    if (frame === null) {
      this.#gone();
      return false;
    }
    if (requiresOneway(frame) || requiresOnewayCtrl(frame)) {
      for (const ws of this.#open()) {
        const wsCaps = (ws.deserializeAttachment() as Attachment).caps;
        if ((requiresOneway(frame) && !hasCap(wsCaps, CAP_ORG_ONEWAY)) || (requiresOnewayCtrl(frame) && !hasCap(wsCaps, CAP_ORG_ONEWAY_CTRL))) this.#drop(ws, CLOSE.replaced, "station capabilities changed");
      }
    }
    this.#send(frame);
    for (const ws of this.#open()) await this.#member(ws, framed(frame, (ws.deserializeAttachment() as Attachment).origin));
    return true;
  }

  /** Its membership token (membership.ts `giveMembership`) for state frame `frame`, the station's as it is now. */
  async #member(ws: WebSocket, frame: string | null): Promise<void> {
    await giveMembership(this.env, ws, frame, Date.now(), this.signMembership);
  }

  /** How a membership frame is signed (a test makes it fail or late). */
  protected signMembership: Parameters<typeof giveMembership>[4];

  /** At the heartbeat's check: a token due whatever the state says (membership.ts `membershipDue`) given for the state
   * as the Directory has it now, never as it was last given. */
  async #memberDue(ws: WebSocket, station: string, now: number): Promise<void> {
    if (!membershipDue(ws.deserializeAttachment() as Attachment, now)) return;
    try {
      const frame = await this.#directory().stationState(station);
      await this.#member(ws, frame === null ? null : framed(frame, (ws.deserializeAttachment() as Attachment).origin));
    } catch {
      // Given at the next check.
    }
  }

  /** The types of the station's frames that answer a request `ask` sent (`{ type, id, status, body }`): none here but
   * `rpc`'s; a subclass asking the station something names its reply's type. Each is taken as such a reply and nothing
   * else. */
  protected readonly replies: ReadonlySet<string> = new Set();

  /**
   * Sends one bounded request over the station's live presence socket and waits for its reply: `frame` with a fresh `id`,
   * to a station saying it has `cap`, answered by its frame of a type in `replies` with that id. Never buffers across
   * reconnects: the socket's close fails it, and no reply within `timeoutMs` (1 s to 30 s) leaves its outcome unknown.
   */
  protected async ask(station: string, cap: string, frame: Record<string, unknown> & { type: string }, timeoutMs = RPC_DEFAULT_TIMEOUT_MS): Promise<StationRpcResult> {
    const ws = this.#open()[0];
    if (!ws) return { ok: false, status: 503, error: "station_offline" };
    const attachment = ws.deserializeAttachment() as Attachment;
    if (attachment.station !== station) return { ok: false, status: 503, error: "station_offline" };
    if (!hasCap(attachment.caps, cap)) return { ok: false, status: 501, error: "station_upgrade_required" };
    if (this.#pendingRpcs.size >= RPC_MAX_INFLIGHT) return { ok: false, status: 429, error: "station_busy" };
    const id = crypto.randomUUID();
    // The request's own id, never one `frame` carries: a reply is matched to it by that id alone.
    const { type, id: _given, ...rest } = frame;
    const sent = JSON.stringify({ type, id, ...rest });
    if (new TextEncoder().encode(sent).length > RPC_MAX_REQUEST_BYTES) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
    const waitMs = Math.min(RPC_MAX_TIMEOUT_MS, Math.max(RPC_MIN_TIMEOUT_MS, Math.floor(Number.isFinite(timeoutMs) ? timeoutMs : RPC_DEFAULT_TIMEOUT_MS)));
    return await new Promise<StationRpcResult>((resolve) => {
      const timer = setTimeout(() => { // timer: bound single-shot station request timeout
        const entry = this.#pendingRpcs.get(id);
        if (!entry) return;
        this.#pendingRpcs.delete(id);
        entry.resolve({ ok: false, status: 504, error: "outcome_unknown" });
      }, waitMs);
      this.#pendingRpcs.set(id, { ws, timer, resolve });
      if (!sendIfOpen(ws, sent)) {
        clearTimeout(timer);
        this.#pendingRpcs.delete(id);
        resolve({ ok: false, status: 503, error: "station_offline" });
      }
    });
  }

  /** One bounded request-reply RPC over the station's live presence socket (`ask`, to a station with `CAP_ORG_RPC`). */
  async rpc(station: string, request: StationRpcRequest, timeoutMs = RPC_DEFAULT_TIMEOUT_MS): Promise<StationRpcResult> {
    if (typeof request?.method !== "string" || request.method.length === 0 || request.method.length > 64) {
      return { ok: false, status: 400, error: "invalid_rpc_method" };
    }
    return await this.ask(station, CAP_ORG_RPC, {
      type: "org_rpc",
      method: request.method,
      params: request.params ?? {},
      ...(request.actor ? {
        actor: {
          ...(typeof request.actor.email === "string" ? { email: request.actor.email } : {}),
          ...(typeof request.actor.sub === "string" ? { sub: request.actor.sub } : {}),
          ...(request.actor.readOnly === true ? { readOnly: true } : {}),
        },
      } : {}),
    }, timeoutMs);
  }

  #failPendingRpcs(ws: WebSocket | null, error: string): void {
    for (const [id, entry] of this.#pendingRpcs) {
      if (ws !== null && entry.ws !== ws) continue;
      clearTimeout(entry.timer);
      this.#pendingRpcs.delete(id);
      entry.resolve({ ok: false, status: 503, error });
    }
  }

  #handleRpcReply(ws: WebSocket, raw: string, parsed: { id?: unknown; status?: unknown; body?: unknown }): void {
    if (typeof parsed.id !== "string") return;
    const entry = this.#pendingRpcs.get(parsed.id);
    if (!entry || entry.ws !== ws) return;
    clearTimeout(entry.timer);
    this.#pendingRpcs.delete(parsed.id);
    if (raw.length > RPC_MAX_REPLY_BYTES || new TextEncoder().encode(raw).length > RPC_MAX_REPLY_BYTES) {
      entry.resolve({ ok: false, status: 502, error: "reply_too_large" });
      return;
    }
    const status = typeof parsed.status === "number" && Number.isInteger(parsed.status) && parsed.status >= 100 && parsed.status <= 599
      ? parsed.status
      : 502;
    const body = parsed.body ?? null;
    if (status < 400) {
      entry.resolve({ ok: true, status, data: body });
      return;
    }
    const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    const error = typeof record?.error === "string" && record.error.length > 0 ? record.error : "station_rpc_failed";
    const detail = typeof record?.detail === "string" && record.detail.length > 0 ? record.detail : undefined;
    entry.resolve({ ok: false, status, error, ...(detail ? { detail } : {}) });
  }

  /** Reconciles Directory `live` after an opening with `gen` aborts before keeping a socket. */
  async #reconcileAbortedOpening(station: string, gen: number): Promise<void> {
    const releaseGen = Math.max(gen, this.#abortedGen);
    if (releaseGen === 0) return;
    if (this.#opening > 0) {
      this.#abortedGen = releaseGen;
      return;
    }
    this.#abortedGen = 0;
    const open = this.#open();
    if (open.length > 0) {
      for (const ws of open) {
        const att = ws.deserializeAttachment() as Attachment;
        if (att.gen < releaseGen) ws.serializeAttachment({ ...att, gen: releaseGen } satisfies Attachment);
      }
      return;
    }
    this.#lastConnectedAt = null;
    this.#releaseSeq++;
    this.#releasedGen = Math.max(this.#releasedGen, releaseGen);
    await this.#directory().stationLeft(station, releaseGen);
  }

  /** In no workspace: no longer a station, its socket closed for good (4004: it stops reconnecting). */
  #gone(): void {
    this.#letGo++;
    this.#abortedGen = 0;
    this.#lastConnectedAt = null;
    this.#failPendingRpcs(null, "station_removed");
    this.ctx.storage.kv.delete("enrolled");
    this.ctx.storage.kv.delete("scheduleDue");
    for (const ws of this.#open()) this.#drop(ws, CLOSE.removed, "station_removed");
  }

  #send(frame: string): boolean {
    let sent = false;
    for (const ws of this.#open()) {
      if (sendIfOpen(ws, framed(frame, (ws.deserializeAttachment() as Attachment).origin))) sent = true;
    }
    return sent;
  }

  /** The open presence sockets (at most one, but a replaced one may linger). */
  #open(): WebSocket[] {
    return this.ctx.getWebSockets().filter(isSocketOpen);
  }

  /** Closes a socket from this side; its close event then changes nothing. */
  #drop(ws: WebSocket, code: number, reason: string): void {
    this.#failPendingRpcs(ws, "station_disconnected");
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), dropped: true });
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  // Called only by the authenticated presence socket, or by the Directory when it holds that socket.
  #scheduleClearedGen(): number {
    return this.ctx.storage.kv.get<number>("scheduleClearedGen") ?? 0;
  }

  async stationScheduleDue(next: number | null, gen: number, knownEpoch?: number): Promise<void> {
    if (gen <= this.#scheduleClearedGen() || gen < this.#scheduleReportGen) return;
    this.#scheduleReportGen = gen;
    const seq = ++this.#scheduleReportSeq;
    const station = this.ctx.id?.name;
    const epoch = knownEpoch ?? (station ? await this.#directory().stationScheduleEpoch(station, gen) : null);
    const prior = this.ctx.storage.kv.get<StationDue>("scheduleDue");
    if (epoch === null || seq !== this.#scheduleReportSeq || gen <= this.#scheduleClearedGen() || gen < (prior?.dueGen ?? 0)) return;
    if (next === null) return this.#clearScheduleDue(gen);
    const alerted = prior?.epoch === epoch && prior.next_due_at === next && prior.alerted;
    this.ctx.storage.kv.put("scheduleDue", { next_due_at: next, alerted, dueGen: gen, epoch } satisfies StationDue);
    if (!alerted) await this.#armPresenceAlarm(next + STATION_DUE_GRACE_MS);
  }

  async #clearScheduleDue(through: number): Promise<void> {
    const due = this.ctx.storage.kv.get<StationDue>("scheduleDue");
    if (due && (due.dueGen ?? 0) <= through) this.ctx.storage.kv.delete("scheduleDue");
    if (this.#open().length) await this.#armPresenceAlarm(Date.now() + SILENT_MS);
  }

  #sameScheduleDue(due: StationDue): boolean {
    const latest = this.ctx.storage.kv.get<StationDue>("scheduleDue");
    return latest?.next_due_at === due.next_due_at && latest.dueGen === due.dueGen && latest.epoch === due.epoch;
  }

  protected pushMissedSchedule(station: string, dueGen: number, stillCurrent: () => boolean): Promise<"sent" | "stale" | "skipped"> {
    return pushStationMissedSchedule(this.env, station, dueGen, stillCurrent);
  }

  async #armPresenceAlarm(at: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || at < existing) await this.ctx.storage.setAlarm(at); // timer: presence heartbeat or scheduled check deadline
  }

  /** "ping" is answered by the runtime; what else a station says (of the workspace locks, of its ways) is answered by
   * the Directory. `person_lock.get` asks are authorized synchronously by the Directory and fanned out directly to each
   * Account DO so each root's entries travel in their own independent RPC (avoiding single-RPC batch size limits and
   * isolating individual Account failures). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const { station, origin, caps, dropped, openedGen } = ws.deserializeAttachment() as Attachment;
    let parsed: { type?: unknown; id?: unknown; status?: unknown; body?: unknown } | null = null;
    try {
      parsed = JSON.parse(message) as { type?: unknown; id?: unknown; status?: unknown; body?: unknown } | null;
    } catch {
      return;
    }
    const due = stationDueFrom(parsed);
    if (due !== undefined) {
      if (hasCap(caps, CAP_SCHEDULE_DUE) && !dropped && isSocketOpen(ws)) await this.stationScheduleDue(due, openedGen ?? 0);
      return;
    }
    if (parsed !== null && typeof parsed === "object" && typeof parsed.type === "string" && (parsed.type === RPC_REPLY || this.replies.has(parsed.type))) {
      this.#handleRpcReply(ws, message, parsed);
      return;
    }
    if (parsed !== null && typeof parsed === "object" && parsed.type === "rig_revoke.put") {
      const ack = await handleRigRevokePut({
        env: this.env,
        sender: station,
        rawBytesLength: new TextEncoder().encode(message).length,
        parsed: parsed as Record<string, unknown>,
        authorize: (sender, workspace, rig, sub) => this.#directory().rigRevokeAuthorize(sender, workspace, rig, sub),
      });
      sendIfOpen(ws, ack);
      return;
    }
    if (parsed !== null && typeof parsed === "object" && parsed.type === "rig_revoke.sync") {
      const rawAfter = (parsed as { after?: unknown }).after;
      const after = typeof rawAfter === "number" && Number.isSafeInteger(rawAfter) && rawAfter >= 0 ? rawAfter : 0;
      const batch = this.rigRevokeSync(after);
      sendIfOpen(ws, rigRevokeBatchFrame(batch));
      return;
    }
    const isPersonLockGet = parsed !== null && typeof parsed === "object" && parsed.type === "person_lock.get";
    if (isPersonLockGet) {
      const asks = await this.#directory().stationPersonLockAsks(station, message);
      if (asks.length === 0) return;
      await Promise.allSettled(
        asks.map(async (q) => {
          try {
            const state = await readPersonalLockWithRetry(this.env.ACCOUNTS, q);
            if (isSocketOpen(ws)) sendIfOpen(ws, personLockReplyFrame(q, state));
          } catch (err) {
            console.warn(`person_lock.get failed for ${q.sub}: ${err instanceof Error ? err.message : String(err)}`);
            if (isSocketOpen(ws)) {
              const retry = personLockRetryFrame(q);
              if (retry !== null) sendIfOpen(ws, retry);
            }
          }
        }),
      );
      return;
    }
    for (const frame of await this.#directory().stationSaid(station, message)) {
      if (!sendIfOpen(ws, framed(frame, origin))) break;
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // The runtime completed the close.
    }
    await this.#left(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.#left(ws);
  }

  /** A socket gone that this side did not close: when the station was last here, and it holds none now. */
  async #left(ws: WebSocket): Promise<void> {
    this.#failPendingRpcs(ws, "station_disconnected");
    const { station, gen, dropped } = ws.deserializeAttachment() as Attachment;
    if (dropped) return;
    this.#lastConnectedAt = null;
    this.#releaseSeq++;
    this.#releasedGen = Math.max(this.#releasedGen, gen);
    await this.#directory().stationLeft(station, gen);
  }

  // A station that vanishes without closing (power cut, network gone) can leave a socket the runtime keeps for a long
  // time. It sends "ping" every PING_SEC and the runtime answers without waking this object, noting when; while its
  // socket is open an alarm looks at that every SILENT_MS and drops it when silent, so when it was last here (the
  // console's and the app's last seen) is when it went, not when the runtime happened to notice.
  async alarm(): Promise<void> {
    const now = Date.now();
    const connected = await this.sweep(now);
    const due = this.ctx.storage.kv.get<StationDue>("scheduleDue");
    let next = connected ? now + SILENT_MS : Infinity;
    try {
      if (due && !due.alerted) {
        const at = due.next_due_at + STATION_DUE_GRACE_MS;
        if (at > now) {
          next = Math.min(next, at);
        } else {
          const station = this.ctx.id.name;
          if (station) {
            const result = await this.pushMissedSchedule(station, due.dueGen ?? 0, () => this.#sameScheduleDue(due));
            if (this.#sameScheduleDue(due)) {
              if (result === "stale") this.ctx.storage.kv.delete("scheduleDue");
              if (result === "sent") this.ctx.storage.kv.put("scheduleDue", { ...due, alerted: true } satisfies StationDue);
            }
          }
        }
      }
    } catch (error) {
      if (due && this.#sameScheduleDue(due)) {
        next = Math.min(next, now + 60_000);
      }
      throw error;
    } finally {
      if (Number.isFinite(next)) await this.#armPresenceAlarm(next);
    }
  }

  /** Drops its socket if silent at `now`; says whether it is still connected. */
  protected async sweep(now: number): Promise<boolean> {
    let connected = false;
    for (const ws of this.#open()) {
      const attachment = ws.deserializeAttachment() as Attachment;
      const answered = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      if (now - Math.max(attachment.at, answered) > SILENT_MS) {
        this.#drop(ws, CLOSE.silent, "silent");
        this.#lastConnectedAt = null;
        this.#releaseSeq++;
        this.#releasedGen = Math.max(this.#releasedGen, attachment.gen);
        await this.#directory().stationLeft(attachment.station, attachment.gen);
      } else {
        connected = true;
        if (now - (attachment.relayAt ?? attachment.at) > RELAY_TOKEN_RENEW_MS) {
          try {
            const token = await relayTokenFrame(this.env, attachment.station);
            if (sendIfOpen(ws, token)) {
              ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), relayAt: now });
            }
          } catch {
            // Signing failed; next heartbeat retries.
          }
        }
        await this.#memberDue(ws, attachment.station, now);
      }
    }
    return connected;
  }
}
