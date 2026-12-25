// Adding a station by a code of six characters (the app's 添加 station; the station's `enroll` with a code): an app shows
// the code, the machine to be a station is given it, and the two prove to each other they hold the same one (CPace,
// pion/rules/packages/pair) in messages passed on here. The code's first two characters name the mailbox (`slot`, all
// this cloud ever hears of it); the other four are the app's own and reach the cloud from neither end, so this cloud, as
// anyone between them, gets one guess a try and cannot stand in for the machine: what a workspace in safe mode is
// signed for by. The enrollment itself is the one-time token there always was, made by the app once it knows the machine.
//
// One object a slot, holding one pairing at most, for minutes. The app hears of it on its events socket and says into it
// by calls; the machine keeps a WebSocket. Nothing of a workspace is kept here but whose pairing it is.
import { DurableObject } from "cloudflare:workers";
import { clock, digest, readJson, reply } from "./auth";
import { cleanName, fail } from "./directory/types";
import type { Env } from "./env";

/** A slot's two characters: the short codes' alphabet (shared/lock-form.ts `shortCodeOf`), none taken for another. */
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const SLOT = /^[2-9A-HJ-NP-Z]{2}$/;
/** How long a code waits for a machine, and one a machine came with (it downloads the release first; a person says yes). */
export const PAIRING_TTL_SEC = 15 * 60;
export const PAIRING_ARRIVED_TTL_SEC = 45 * 60;
/** The machines' connections a pairing takes: the app gives up after three wrong codes itself, never on this cloud's word. */
export const PAIRING_CONNECTIONS = 8;
const MESSAGE_BYTES = 4096;
/** What the machine said that is kept for an app whose events socket was away: more than any whole pairing says. */
const KEPT = 32;
/** The slots tried for a free one before the app is told to ask again. */
const SLOTS_TRIED = 12;

export type PairingEvent = { n: number } & (
  | { event: "arrived"; host: string; os: string }
  | { event: "said"; conn: number; data: unknown }
  | { event: "left"; conn: number }
  | { event: "expired" }
);
type Kept = { id: string; sub: string; workspace: string; rig: boolean; made: number; expires: number; conns: number; n: number; arrived: boolean; events: PairingEvent[]; left?: number[] };

const nowSec = () => Math.floor(clock.now() / 1000);

export class Pairing extends DurableObject<Env> {
  /** Test builds override it: what tells the person's devices. */
  protected async tell(sub: string, frame: string): Promise<void> {
    await this.env.ACCOUNTS.getByName(sub).deliver(sub, { frames: [frame] });
  }

  #kept(): Kept | null {
    const kept = this.ctx.storage.kv.get<Kept>("pairing") ?? null;
    return kept !== null && kept.expires > nowSec() ? kept : null;
  }

  /** `kept` is `sub`'s own pairing `id`: any other is none to them. */
  #own(sub: string, id: string): Kept {
    const kept = this.#kept();
    return kept !== null && kept.sub === sub && kept.id === id ? kept : fail(404, "pairing_not_found");
  }

  #record(kept: Kept, event: { event: string } & Record<string, unknown>): string {
    const told = { n: ++kept.n, ...event } as PairingEvent;
    kept.events = [...kept.events, told].slice(-KEPT);
    this.ctx.storage.kv.put("pairing", kept);
    return JSON.stringify({ type: "station_pairing", id: kept.id, ...told });
  }

  async #event(kept: Kept, event: { event: string } & Record<string, unknown>): Promise<void> {
    await this.tell(kept.sub, this.#record(kept, event));
  }

  /** Test builds override it: schedules the pairing's expiry alarm. */
  protected scheduleAlarm(atMs: number): Promise<void> {
    return this.ctx.storage.setAlarm(atMs); // timer: the pairing's own deadline
  }

  /** Schedules the expiry alarm and reconciles if the slot's pairing or deadline changed while awaiting storage. */
  async #scheduleExpiry(id: string, expires: number): Promise<boolean> {
    await this.scheduleAlarm(expires * 1000);
    const current = this.ctx.storage.kv.get<Kept>("pairing");
    if (current === undefined) return false;
    if (current.expires !== expires) await this.scheduleAlarm(current.expires * 1000);
    return current.id === id;
  }

  /** The slot taken for a new pairing; false while another holds it. */
  async open(id: string, sub: string, workspace: string, rig: boolean): Promise<{ expires_at: number } | null> {
    if (this.#kept() !== null) return null;
    this.#clear("over");
    const made = nowSec();
    const kept: Kept = { id, sub, workspace, rig, made, expires: made + PAIRING_TTL_SEC, conns: 0, n: 0, arrived: false, events: [] };
    this.ctx.storage.kv.put("pairing", kept);
    await this.#scheduleExpiry(kept.id, kept.expires);
    return { expires_at: kept.expires };
  }

  /** What was told of it, for an app that was away. */
  read(sub: string, id: string): { expires_at: number; events: PairingEvent[] } {
    const kept = this.#own(sub, id);
    return { expires_at: kept.expires, events: kept.events };
  }

  /** The app's word to one machine's connection; `sent` false when it is gone. */
  say(sub: string, id: string, conn: unknown, data: unknown): { sent: boolean } {
    this.#own(sub, id);
    const text = JSON.stringify(data ?? null);
    if (text.length > MESSAGE_BYTES) fail(400, "invalid_request");
    const socket = this.ctx.getWebSockets(`conn:${String(conn)}`).find((ws) => ws.readyState === WebSocket.OPEN);
    if (!socket) return { sent: false };
    try {
      socket.send(text);
      return { sent: true };
    } catch {
      return { sent: false };
    }
  }

  /** The app is done with it: the slot free again. */
  end(sub: string, id: string): void {
    this.#own(sub, id);
    this.#clear("over");
  }

  #clear(reason: string): void {
    this.ctx.storage.kv.delete("pairing");
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4410, reason);
      } catch {
        // Closing already.
      }
    }
  }

  /** The machine began installing, as it says itself with no proof of the code yet: shown as that, and waited for longer. */
  async arrived(host: string, os: string): Promise<boolean> {
    const kept = this.#kept();
    if (kept === null) return false;
    if (kept.arrived) return true;
    kept.arrived = true;
    kept.expires = kept.made + PAIRING_ARRIVED_TTL_SEC;
    // Persist before awaiting the alarm so concurrent connects, CPace messages, retries, or end() cannot race a stale snapshot.
    const frame = this.#record(kept, { event: "arrived", host, os });
    if (await this.#scheduleExpiry(kept.id, kept.expires)) await this.tell(kept.sub, frame);
    return true;
  }

  /** The machine's connection. */
  async fetch(_request: Request): Promise<Response> {
    const kept = this.#kept();
    if (kept === null) return reply({ error: "pairing_not_found" }, 404);
    if (kept.conns >= PAIRING_CONNECTIONS) return reply({ error: "pairing_tries" }, 429);
    const conn = ++kept.conns;
    this.ctx.storage.kv.put("pairing", kept);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [`conn:${conn}`]);
    pair[1].serializeAttachment({ conn, id: kept.id });
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const { conn, id } = ws.deserializeAttachment() as { conn: number; id: string };
    const kept = this.#kept();
    if (kept === null || kept.id !== id) return ws.close(4410, "over");
    let data: unknown;
    try {
      data = typeof message === "string" && message.length <= MESSAGE_BYTES ? JSON.parse(message) : null;
    } catch {
      data = null;
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) return ws.close(4400, "invalid");
    // (a connection says three things in a whole pairing: one saying many is none of ours)
    if (kept.events.filter((e) => e.event === "said" && e.conn === conn).length >= 4) return ws.close(4400, "invalid");
    await this.#event(kept, { event: "said", conn, data });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const { conn, id } = ws.deserializeAttachment() as { conn: number; id: string };
    const kept = this.#kept();
    if (kept === null || kept.id !== id) return;
    const left = kept.left ?? [];
    if (left.includes(conn)) return;
    kept.left = [...left, conn];
    await this.#event(kept, { event: "left", conn });
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    const kept = this.ctx.storage.kv.get<Kept>("pairing");
    if (!kept) return;
    if (kept.expires > nowSec()) return void (await this.#scheduleExpiry(kept.id, kept.expires));
    this.#clear("expired");
    await this.tell(kept.sub, JSON.stringify({ type: "station_pairing", id: kept.id, n: kept.n + 1, event: "expired" }));
  }
}

/** A pairing opened for `sub` in a free slot, picked at random: `slot` its code's first two characters. */
export async function openPairing(env: Env, sub: string, workspace: string, rig: boolean): Promise<{ id: string; slot: string; expires_at: number }> {
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < SLOTS_TRIED; i++) {
    const slot = [...crypto.getRandomValues(new Uint8Array(2))].map((b) => ALPHABET[b % 32]).join("");
    const opened = await env.PAIRINGS.getByName(slot).open(id, sub, workspace, rig);
    if (opened) return { id, slot, ...opened };
  }
  return fail(503, "pairing_busy");
}

export const validSlot = (slot: unknown): slot is string => typeof slot === "string" && SLOT.test(slot);

/** One address may try the slots only so often: the short code's guesses are counted by the app, the noise here. */
async function limited(env: Env, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return !(await env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:pair:${ip}`)).consume());
}

/** The machine's two calls, asked with no account: it began installing, and its connection. */
export async function pairingMachine(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path === "/v1/pair/arrived" && request.method === "POST") {
    const input = await readJson(request).catch(() => null);
    if (!input || !validSlot(input.slot)) return reply({ error: "invalid_request" }, 400);
    if (await limited(env, request)) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    const known = await env.PAIRINGS.getByName(input.slot).arrived(cleanName(input.host) ?? "", cleanName(input.os) ?? "");
    return known ? reply({ ok: true }) : reply({ error: "pairing_not_found" }, 404);
  }
  if (path === "/v1/pair/connect" && request.method === "GET") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return reply({ error: "websocket_required" }, 426);
    const slot = new URL(request.url).searchParams.get("slot");
    if (!validSlot(slot)) return reply({ error: "invalid_request" }, 400);
    if (await limited(env, request)) return reply({ error: "rate_limited" }, 429, { "retry-after": "60" });
    return env.PAIRINGS.getByName(slot).fetch(new Request("https://pairing/connect", { headers: { upgrade: "websocket" } }));
  }
  return null;
}
