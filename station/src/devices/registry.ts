// The devices attached to this station (设备, 2026-11-10): a phone or a board on its USB, a camera, a printer or a router
// its network reaches, a serial port: what an agent uses that runs no station. Each was added by a member, whose it is,
// and is kept here, its host. A whole station is open to every chat of its workspace, so what is attached to it is
// too: no grant guards it, as none would keep an agent on this machine from its USB or its network (the user,
// 2026-11-10). One that should need its owner's approval is attached to a station that only runs tasks (rig/grants.ts).
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Device, type DeviceKind, type DeviceProtocol, deviceRefusalKey } from "../../../client/core-ts/src/rig-form.ts";
import { type Coded, type NoticeCode, code, coded, genericCode, render } from "../ops/notice-code.ts";

/// A device as kept: what it is, its workspace, whose it is, when it was added.
export type Kept = Device & { ws: string; owner: string; owner_email: string; owner_name: string; at: number };

const SCHEMA = `CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_by_ws ON devices (ws);`;

/// The most devices one workspace attaches to one station.
export const DEVICES_MAX = 200;

/// A device's add or re-pair refused: its status, its words, its code. `coded`: the words are the code's in the station's
/// language (`render` them again in the requester's); else they are the cause beside a generic code.
export type DeviceFailure = { ok: false; status: number; message: string; errorCode: NoticeCode; coded?: true };

/// `c` as a refusal with `status`.
export const failedWith = (status: number, c: NoticeCode): DeviceFailure => ({ ok: false, status, message: render(c), errorCode: c, coded: true });

/// A refusal no person causes with a current app: `cause` beside the generic code of `status`.
export const failedGeneric = (status: number, cause: string): DeviceFailure => ({ ok: false, status, message: cause, errorCode: genericCode(status) });

/// What `add` / `updateMeta` refused, as a failure with `status`.
export const failedOf = (status: number, why: Coded): DeviceFailure => failedWith(status, why.code);

/// Whether `made` is a refusal, not a kept device.
export const refusedOf = (made: unknown): made is Coded => made !== null && typeof made === "object" && "code" in made && "text" in made;

/// The words of a device the rig-form validator refused, as the code of its key.
const invalid = (d: unknown): Coded | null => {
  const key = deviceRefusalKey(d);
  return key === null ? null : coded(code(key));
};

export class DeviceRegistry {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(SCHEMA);
  }

  /// The workspace's devices attached here, in the order they were added.
  of(ws: string): Kept[] {
    return (this.#db.prepare("SELECT body FROM devices WHERE ws = ? ORDER BY rowid LIMIT ?").all(ws, DEVICES_MAX) as { body: string }[]).map((r) => JSON.parse(r.body) as Kept);
  }

  get(ws: string, id: string): Kept | null {
    const row = this.#db.prepare("SELECT body FROM devices WHERE id = ? AND ws = ?").get(id, ws) as { body: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.body) as Kept);
  }

  /// A device added by `by`: why not (words and code), or what was kept.
  add(
    ws: string,
    by: { sub: string; email: string; name: string },
    given: { name: unknown; kind: unknown; target: unknown; baud?: unknown; model?: unknown; protocols?: unknown; paired?: unknown },
    at: number,
  ): Kept | Coded {
    const model = typeof given.model === "string" && given.model.trim() !== "" ? given.model.trim() : undefined;
    const d: Device = {
      id: randomBytes(8).toString("hex"),
      name: typeof given.name === "string" ? given.name.trim() : "",
      kind: given.kind as DeviceKind,
      target: typeof given.target === "string" ? given.target.trim() : "",
      ...(given.baud === undefined || given.baud === null || given.baud === "" ? {} : { baud: Number(given.baud) }),
      ...(model !== undefined ? { model } : {}),
      ...(given.protocols !== undefined ? { protocols: given.protocols as DeviceProtocol[] } : {}),
      ...(given.paired !== undefined ? { paired: given.paired as boolean } : {}),
    };
    const why = invalid(d);
    if (why !== null) return why;
    const all = this.of(ws);
    if (all.length >= DEVICES_MAX) return coded(code("station.refused.device.limit", { limit: DEVICES_MAX }));
    if (all.some((x) => x.name.toLowerCase() === d.name.toLowerCase())) return coded(code("station.refused.device.nameTaken", { name: d.name }));
    const kept: Kept = { ...d, ws, owner: by.sub, owner_email: by.email.toLowerCase(), owner_name: by.name, at };
    this.#db.prepare("INSERT INTO devices (id, ws, body) VALUES (?, ?, ?)").run(kept.id, ws, JSON.stringify(kept));
    return kept;
  }

  /// Update metadata fields (e.g. after re-pairing an AirPlay or Android TV device).
  updateMeta(
    ws: string,
    id: string,
    patch: { model?: string; protocols?: DeviceProtocol[]; paired?: boolean },
  ): Kept | Coded | null {
    const cur = this.get(ws, id);
    if (cur === null) return null;
    const next: Kept = {
      ...cur,
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.protocols !== undefined ? { protocols: patch.protocols } : {}),
      ...(patch.paired !== undefined ? { paired: patch.paired } : {}),
    };
    const why = invalid(next);
    if (why !== null) return why;
    this.#db.prepare("UPDATE devices SET body = ? WHERE id = ? AND ws = ?").run(JSON.stringify(next), id, ws);
    return next;
  }

  remove(ws: string, id: string): boolean {
    return Number(this.#db.prepare("DELETE FROM devices WHERE id = ? AND ws = ?").run(id, ws).changes) > 0;
  }
}
