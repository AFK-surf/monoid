// What agents asked of the vault (agent 用密钥): GET vault/requests, those still waiting that the viewer
// may decide (they are a member of the request's vault, or own the plain library's item); POST vault/grants and
// vault/denials, the decision as the viewer's app signed it. The grant's secret is sealed to the request's box and opened
// only by the keeper; a refused one says why. GET vault/uses: the requests decided, as a vault's uses.
//
// The plain library (vault/plain.ts 不加锁的库), a workspace's without security mode: GET vault/plain (the
// viewer's items, without their fields, and their longest grant), GET vault/plain/item?id= (one, with them), PUT
// vault/plain (a version; security mode on, only a deletion: the items are moved into the viewer's vault), PUT
// vault/plain/lasts ({lasts, at}: the longest grant of the viewer's items that say none), and POST vault/plain/grants and
// vault/plain/denials (its requests decided by the item's owner, not signed: nothing here is encrypted).
//
// A secret an agent asked to keep (secret_save agent 存入), approved: POST vault/saves `{request, vault}`
// once the viewer's app wrote it into their vault (and brought its copy here), POST vault/plain/saves `{request}` to
// write it into their plain library here (`{request, fields}`: one they typed in on its card). Turned down: vault/denials or vault/plain/denials, as any request.
//
// A request to rename an item or say what it is (secret_describe 改名和说明), approved: POST vault/described `{request}`
// once the viewer's app wrote the item's next version saying so (and brought it here), POST vault/plain/described
// `{request}` to write it into the plain library here. It grants nothing (POST vault/grants refuses it).
//
// A request to delete an item (secret_delete 删除), approved: POST vault/removed `{request}` once the viewer's app wrote
// the item's deleted version (and brought it here), POST vault/plain/removed `{request}` to delete it from the plain
// library here. It grants nothing either.
//
// The grants held here (授权管理): GET vault/grants, those the viewer sees (never a secret); POST vault/grants/revoke
// and vault/grants/amend, one taken back or given another end as the viewer's device signed it (`GrantRevoke`,
// `GrantAmend`, for this station alone); POST vault/plain/grants/revoke and vault/plain/grants/amend, the plain
// library's by its item's owner. Each change is told as `vault-grants-changed`, with nothing in it.
import { admit, type LockState } from "../../../../shared/lock.ts";
import { wall } from "../../ops/fibers.ts";
import type { BrowseAnswer, Deny, Grant } from "../../vault/crypto.ts";
import { LIBRARY_BUSY, LibraryRefused, isHeldName } from "../../vault/plain-accounts.ts";
import { PLAIN, type PlainItem, type PlainStore, OPEN_REFUSED, openToWorkspace, plainOk, shown } from "../../vault/plain.ts";
import type { Secrets } from "../../vault/secrets.ts";
import type { Viewer } from "../../mesh/credential.ts";
import type { Route } from "../admin.ts";
import type { Events } from "../events.ts";
import { type Answer, type Request, json, param, refusalFields } from "../request.ts";
import { vaultRefusalCode } from "../../vault/refusal-codes.ts";

export type VaultRequestsDeps = {
  secrets: Secrets;
  plain: PlainStore;
  /// The lock a workspace's vault goes by (Cloud `vaultLock`); null when there is none. `viewer`: who asks.
  lock(workspace: string, viewer?: Viewer): LockState | null;
  events?: Events;
};

const refuse = (status: number, code: string, error: string, more: Record<string, unknown> = {}, personal = false): Answer =>
  json(status, JSON.stringify(refusalFields(error, vaultRefusalCode(code, error, { personal }), { code, ...more })));

/// Preparation is shared; a caller that disconnects stops waiting without cancelling the other callers' work.
async function preparedBeforeCancel(preparing: Promise<void>, signal?: AbortSignal): Promise<boolean> {
  if (signal === undefined) { await preparing; return true; }
  return new Promise<boolean>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); resolve(false); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    preparing.then(() => { signal.removeEventListener("abort", abort); resolve(!signal.aborted); }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

function body(r: Request): unknown {
  try {
    return JSON.parse(r.body.toString("utf8"));
  } catch {
    return undefined;
  }
}

export const routes = ({ secrets, plain, lock, events }: VaultRequestsDeps): Route[] => {
  const locked = (r: Request) => lock(r.viewer.workspace, r.viewer);
  const NEEDS_LOCK = () => refuse(409, "vault_needs_lock", "the vault needs the workspace's security mode (its lock) pinned on this station");
  /// A decision: taken, or why not. `personal`: the lock is its members' own (no security mode), told apart in the code.
  const decide = (r: Request, f: (o: any) => string | null, personal = false): Answer => {
    const o = body(r);
    if (o === null || typeof o !== "object") return refuse(400, "vault_invalid", "a decision, as JSON");
    const why = f(o);
    return why === null ? json(200, JSON.stringify({ ok: true })) : refuse(409, "vault_refused", why, {}, personal);
  };
  /// A step on the viewer's plain library, by the name it stands under: this account's, never the email it came with.
  const libraryOf = (r: Request) => plain.accounts.libraryOf(r.viewer.workspace, r.viewer.sub, r.viewer.email);
  const saidWhy = async (f: () => Answer | Promise<Answer>): Promise<Answer> => {
    try { return await f(); } catch (e) {
      if ((e as { errcode?: number }).errcode === 5) return refuse(503, "vault_unavailable", LIBRARY_BUSY);
      if (!(e instanceof LibraryRefused)) throw e;
      return refuse(e.status, e.status === 409 ? "vault_conflict" : "vault_unavailable", e.message);
    }
  };
  /// (one that writes: the name taken here once, and looked at again in the write's own transaction, `PlainAccounts.check`)
  const ofPlain = (r: Request, f: (library: string) => Answer): Promise<Answer> => saidWhy(() => f(libraryOf(r)));
  const readPlain = (r: Request, f: (library: string) => Answer | Promise<Answer>): Promise<Answer> =>
    saidWhy(() => plain.accounts.read(r.viewer.workspace, r.viewer.sub, () => libraryOf(r), f));
  const libraryIfSaid = (r: Request): string => {
    try { return libraryOf(r); } catch (e) {
      if (!(e instanceof LibraryRefused) && (e as { errcode?: number }).errcode !== 5) throw e;
      return "";
    }
  };
  /// The viewer, for what is not the plain library's alone: where theirs cannot be said now, with none of it in.
  const viewing = (r: Request, f: (viewer: { sub: string; email: string; library: string }) => Answer | Promise<Answer>): Promise<Answer> =>
    saidWhy(() => plain.accounts.read(r.viewer.workspace, r.viewer.sub, () => libraryIfSaid(r), (name) => f({ sub: r.viewer.sub, email: r.viewer.email, library: name })));
  /// An item kept, told to its account's devices.
  const written = (i: PlainItem) => events?.tell("vault-plain", shown(i), `vault-plain\0${i.id}`, plain.accounts.to(i.ws, i.owner));
  /// No such item of the viewer's: one saved under an email this account and another used, said why and what to do.
  const notTheirs = (r: Request, i: PlainItem | null) =>
    refuse(404, "vault_unknown", (i !== null && isHeldName(i.owner) ? plain.accounts.heldFor(r.viewer.workspace, r.viewer.sub)?.why : undefined) ?? "no such item here, or not yours");
  /// A change of a grant answered: done (`revoked`: the chats' grants taken back), or why not.
  const changed = (why: { status: number; code: string; error: string } | { revoked: string[] } | null): Answer =>
    why === null ? json(200, JSON.stringify({ ok: true })) : "revoked" in why ? json(200, JSON.stringify({ ok: true, revoked: why.revoked })) : refuse(why.status, why.code, why.error);
  const callerDeviceOf = (l: LockState, v: Viewer): string => {
    try {
      return admit(l, { sub: v.sub, endpoint: v.device, base: v.lockDevice?.base, proof: v.lockDevice?.proof }, Math.floor(wall.now() / 1000)).device.id;
    } catch {
      return "";
    }
  };
  return [
    {
      method: "GET",
      pattern: /^\/vault\/grants$/,
      handle: (r) => viewing(r, async (viewer) => json(200, JSON.stringify({ grants: await secrets.grantsFor(r.viewer.workspace, locked(r), viewer) }))),
    },
    {
      method: "POST",
      pattern: /^\/vault\/grants\/revoke$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : changed(secrets.revokeGrant(l, r.viewer, body(r), callerDeviceOf(l, r.viewer)));
      },
    },
    {
      method: "POST",
      pattern: /^\/vault\/grants\/amend$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : changed(secrets.amendGrant(l, r.viewer, body(r), callerDeviceOf(l, r.viewer)));
      },
    },
    {
      method: "POST",
      pattern: /^\/vault\/plain\/grants\/revoke$/,
      handle: (r) => ofPlain(r, (library) => changed(secrets.revokeGrantPlain(r.viewer.workspace, library, (body(r) ?? {}) as Record<string, unknown>, r.viewer.sub))),
    },
    {
      method: "POST",
      pattern: /^\/vault\/plain\/grants\/amend$/,
      handle: (r) => ofPlain(r, (library) => changed(secrets.amendGrantPlain(r.viewer.workspace, library, (body(r) ?? {}) as Record<string, unknown>, r.viewer.sub))),
    },
    {
      method: "GET",
      pattern: /^\/vault\/requests$/,
      handle: async (r) => {
        let current = locked(r);
        for (;;) {
          const before = current;
          if (r.signal?.aborted) return refuse(503, "read_cancelled", "read cancelled");
          if (!await preparedBeforeCancel(secrets.preparePending(r.viewer.workspace, before !== null), r.signal)) return refuse(503, "read_cancelled", "read cancelled");
          current = locked(r);
          if (current === before) break;
          if (current === null) return refuse(409, "lock_changed", "the workspace's security mode changed while the requests were prepared; try again");
          // (its members' own locks, no security mode: nothing of this device's to admit again, whose vault may not be on)
          if (current.genesis === "") continue;
          const v = r.viewer;
          try {
            admit(current, { sub: v.sub, endpoint: v.device, base: v.lockDevice?.base, proof: v.lockDevice?.proof }, Math.floor(wall.now() / 1000));
          } catch {
            return refuse(403, "lock_unconfirmed", "this device is no longer admitted to the workspace");
          }
        }
        const lock = current;
        return viewing(r, (viewer) => json(200, JSON.stringify({ requests: secrets.pending(r.viewer.workspace, lock, viewer) })));
      },
    },
    {
      method: "POST",
      pattern: /^\/vault\/grants$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => secrets.grant(l, r.viewer.sub, o as Grant, callerDeviceOf(l, r.viewer)), l.genesis === "");
      },
    },
    {
      method: "POST",
      pattern: /^\/vault\/denials$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => secrets.deny(l, r.viewer.sub, o as Deny, r.viewer.email, callerDeviceOf(l, r.viewer)));
      },
    },
    {
      // A secret an agent asked to keep, written into the viewer's vault by their app: `{request, vault}`.
      method: "POST",
      pattern: /^\/vault\/saves$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => secrets.saved(l, r.viewer.sub, o, callerDeviceOf(l, r.viewer)));
      },
    },
    {
      // A request to rename an item (secret_describe), approved by the viewer's app once it wrote the item: `{request}`.
      method: "POST",
      pattern: /^\/vault\/described$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => secrets.described(l, r.viewer.sub, o));
      },
    },
    {
      // A request to delete an item (secret_delete), approved by the viewer's app once it deleted the item: `{request}`.
      method: "POST",
      pattern: /^\/vault\/removed$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => secrets.removed(l, r.viewer.sub, o));
      },
    },
    {
      // A request to browse the viewer's personal secrets from other workspaces (`secret_list` other_workspaces).
      method: "POST",
      pattern: /^\/vault\/browses$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => secrets.browsed(l, r.viewer.sub, o as BrowseAnswer, callerDeviceOf(l, r.viewer)), l.genesis === "");
      },
    },
    {
      method: "GET",
      pattern: /^\/vault\/uses$/,
      handle: async (r) => {
        const vault = param(r, "vault") ?? "";
        const uses = async (library: string) => json(200, JSON.stringify({ uses: await secrets.uses(r.viewer.workspace, locked(r), vault, { sub: r.viewer.sub, email: r.viewer.email, library }) }));
        return vault === PLAIN ? readPlain(r, uses) : uses("");
      },
    },
    {
      method: "GET",
      pattern: /^\/vault\/cross-uses$/,
      handle: (r) => viewing(r, async (viewer) => json(200, JSON.stringify({ uses: await secrets.crossUses(r.viewer.workspace, viewer) }))),
    },
    {
      method: "GET",
      pattern: /^\/vault\/plain$/,
      handle: (r) => readPlain(r, (library) => {
        const lasts = plain.lasts(r.viewer.workspace, library);
        const held = plain.accounts.heldFor(r.viewer.workspace, r.viewer.sub);
        return json(200, JSON.stringify({ items: plain.items(r.viewer.workspace, library).map(shown), locked: locked(r) !== null, ...(lasts ? { lasts: lasts.lasts, lastsAt: lasts.at } : {}), ...(held ? { held } : {}) }));
      }),
    },
    {
      method: "PUT",
      pattern: /^\/vault\/plain\/lasts$/,
      handle: (r) => ofPlain(r, (library) => {
        const o = body(r) as { lasts?: unknown; at?: unknown } | null;
        const why = plain.accounts.write(r.viewer.workspace, library, r.viewer.sub, () => plain.setLasts(r.viewer.workspace, library, o?.lasts, o?.at));
        return why === null ? json(200, JSON.stringify({ ok: true })) : refuse(400, "vault_invalid", why);
      }),
    },
    {
      method: "GET",
      pattern: /^\/vault\/plain\/item$/,
      handle: (r) => readPlain(r, (library) => {
        const i = plain.item(r.viewer.workspace, param(r, "id") ?? "");
        if (i === null || i.owner !== library || i.deleted) return notTheirs(r, i);
        return json(200, JSON.stringify({ item: i }));
      }),
    },
    {
      method: "PUT",
      pattern: /^\/vault\/plain$/,
      handle: (r) => ofPlain(r, (library) => {
        const ws = r.viewer.workspace;
        const o = body(r) as PlainItem;
        if (o === null || typeof o !== "object") return refuse(400, "vault_invalid", "an item, as JSON");
        const next: PlainItem = { ...o, ws, owner: library };
        // Security mode on, the plain library only empties: what it held goes into the person's vault, encrypted.
        if (locked(r) !== null && next.deleted !== true) return refuse(409, "vault_locked", "secrets now go into the encrypted vault");
        const prev = plain.item(ws, next.id);
        if (prev !== null && prev.owner !== library) return notTheirs(r, prev);
        const follows = prev === null ? 0 : prev.version + 1;
        if (next.version !== follows) return refuse(409, "vault_conflict", `version ${follows} is the one that follows`, { item: prev && shown(prev) });
        if (r.viewer.role !== "owner" && r.viewer.role !== "admin" && (openToWorkspace(next) || openToWorkspace(prev))) return refuse(403, "vault_not_admin", OPEN_REFUSED);
        const why = plainOk(prev, next, library);
        if (why !== null) return refuse(400, "vault_invalid", why);
        plain.accounts.write(ws, library, r.viewer.sub, () => plain.put(next));
        const kept = plain.item(ws, next.id)!;
        written(kept);
        return json(200, JSON.stringify({ item: shown(kept) }));
      }),
    },
    { method: "POST", pattern: /^\/vault\/plain\/grants$/, handle: (r) => ofPlain(r, (library) => decide(r, (o) => secrets.grantPlain(r.viewer.workspace, locked(r), library, o, r.viewer.sub))) },
    { method: "POST", pattern: /^\/vault\/plain\/denials$/, handle: (r) => ofPlain(r, (library) => decide(r, (o) => secrets.denyPlain(r.viewer.workspace, library, o, r.viewer.sub))) },
    {
      // A request to rename an item of the plain library, approved by its owner: written here.
      method: "POST",
      pattern: /^\/vault\/plain\/described$/,
      handle: (r) => ofPlain(r, (library) =>
        decide(r, (o) => {
          const kept = secrets.describedPlain(r.viewer.workspace, locked(r), library, o, r.viewer.sub);
          if (typeof kept === "string") return kept;
          written(kept);
          return null;
        })),
    },
    {
      // A request to delete an item of the plain library, approved by its owner: deleted here (security mode on or not:
      // only deletions are written to it once it is on).
      method: "POST",
      pattern: /^\/vault\/plain\/removed$/,
      handle: (r) => ofPlain(r, (library) =>
        decide(r, (o) => {
          const kept = secrets.removedPlain(r.viewer.workspace, library, o, r.viewer.sub);
          if (typeof kept === "string") return kept;
          written(kept);
          return null;
        })),
    },
    {
      // A secret an agent asked to keep, approved by whoever it is for: written into their plain library here.
      method: "POST",
      pattern: /^\/vault\/plain\/saves$/,
      handle: (r) => ofPlain(r, (library) =>
        decide(r, (o) => {
          const kept = secrets.savedPlain(r.viewer.workspace, locked(r), library, o, r.viewer.sub);
          if (typeof kept === "string") return kept;
          written(kept);
          return null;
        })),
    },
  ];
};
