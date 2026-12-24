// The copies of this station's chats (replica/copies.ts), as its settings ask of them: on a station with no chat of its
// own, one of the lost stations' copies the overview's `copies.restorable` offers taken back (POST /copies/restore
// `{station, gen, from: {station}}`), by the workspace's owners and admins. And one chat of a station that does not
// answer gone on with here from its copy (POST /copies/handoff `{origin, thread}`, replica/handoff.ts), by any member.
import { createHash } from "node:crypto";
import { code } from "../../ops/notice-code.ts";
import { type Request, codedError, error, json, param, refusalFields } from "../request.ts";
import type { Route } from "../admin.ts";
import { managesStation } from "../../mesh/credential.ts";
import type { ConfigFile } from "../../ops/config.ts";
import type { Copies, RestoreFrom } from "../../replica/copies.ts";
import type { Retire } from "../../replica/retire.ts";
import { type HandedOff, type HandoffAsk, HandoffRefused } from "../../replica/handoff.ts";
import { type NormalizedBackupConfig, type NormalizedS3Target, applyBackupUpdate, keptSigner, normalizeS3Target, readBackupConfig, s3ConfigVersion, takesWs, targetsMoved } from "../../replica/backup-config.ts";
import { backupRefusalCode, restoreRefusalCode, retireRefusalCode } from "../../replica/refusal-codes.ts";
import { deleteTargetScope } from "../../replica/catalog-access.ts";
import { UNVERIFIED_BACKUP } from "../../store/cloud-archive.ts";
import { backupStatus } from "../../replica/cloud-deletes.ts";
import { WORKSPACE } from "../../replica/format.ts";
import { S3Client, S3ConnectionError } from "../../replica/s3.ts";
import { Refused } from "../../mesh/bus.ts";
import { tr } from "../../ops/i18n.ts";

type Binding = [string, string];

/// Why a change of the targets was refused as other workspaces' conversations are read from one of them: how many.
class HeldOthers extends Error {
  readonly n: number;
  readonly code: "archiveHeldOthers" | "heldUnreachable";
  constructor(n: number, code: "archiveHeldOthers" | "heldUnreachable") {
    super(code === "archiveHeldOthers"
      ? `${n} archived conversation(s) of other workspaces are still only in a target this would remove or change: this station is bringing them back, try again once none is left`
      : `${n} archived conversation(s) of other workspaces are still only in this target, and it cannot be read with these settings: check the access key and secret`);
    this.n = n;
    this.code = code;
  }
}

/// The targets of `before` that `after` signs or reaches otherwise in the same place: read there as before, if the bucket
/// takes it.
const reachedOtherwise = (before: NormalizedBackupConfig, after: NormalizedBackupConfig): NormalizedS3Target[] =>
  after.s3.filter((n) => {
    const t = before.s3.find((x) => x.id === n.id);
    return t !== undefined && n.legacy && deleteTargetScope(t) === deleteTargetScope(n)
      && (t.accessKeyId !== n.accessKeyId || t.secretAccessKey !== n.secretAccessKey || t.region !== n.region || t.forcePathStyle !== n.forcePathStyle);
  });

export function removalToken(before: Binding[], removed: Binding[]) {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const lines = (list: Binding[]) => [...list].sort(([a, x], [b, y]) => compare(a, b) || compare(x, y))
    .map(([id, scope]) => `${id}\t${scope}\n`).join("");
  return createHash("sha256").update("before\n" + lines(before) + "removed\n" + lines(removed)).digest("hex");
}

const body = (r: Request): any => {
  try {
    return JSON.parse(r.body.toString("utf8") || "{}") ?? {};
  } catch {
    return null;
  }
};

/// `starts`: whether a retirement may be started here (replica/module.ts `RETIRE_STARTS`); off, POST /retire is refused
/// in words and writes nothing, the rest answering as before.
export const routes = ({
  copies,
  retire,
  starts,
  config,
  home = () => null,
  changed,
  handoff,
  quiet,
  cloudStranded,
  cloudDeletePending,
  cloudDeleteUnverified,
  pendingLegacy,
  pendingCompaction,
  compact,
}: {
  copies: Copies;
  retire: Retire;
  starts: boolean;
  config?: Pick<ConfigFile, "raw" | "updateSoon">;
  /// The station's home workspace: whose a target is while config.json does not say.
  home?: () => string | null;
  changed?: () => void;
  handoff?: (a: HandoffAsk) => Promise<HandedOff>;
  /// Whether this station hands workspace `ws`'s chats to another now (replica/retire.ts): no chat is opened there then.
  quiet?: (ws: string) => boolean;
  /// How many conversations let go to the cloud the targets named would leave with no archive (store `cloudStranded`);
  /// `not`: those of every workspace but this.
  cloudStranded?: (change: { before: [string, string][]; after: [string, string, (string | null)?][] }, not?: string) => number;
  /// How many deleted conversations still have pending remote cloud-archive deletions on the targets named.
  cloudDeletePending?: (gone: readonly string[]) => number;
  pendingCompaction?: (scope: string) => boolean;
  pendingLegacy?: (scope: string) => boolean;
  cloudDeleteUnverified?: (gone: readonly string[]) => boolean;
  compact?: (workspace: string) => boolean;
}): Route[] => [
  // This station retired from the asker's workspace: its chats there go on on `to` (replica/retire.ts). The
  // workspace's owners and admins; GET /retire/preview says what it would move; DELETE calls it off (refused, in words, where it cannot be), POST /retire/again tries
  // a step that failed again now: resting at `sent` after a hand-over failed, the hand-over itself (its chats pause
  // again: the person asked it). One started here goes on from `sent` by itself (the panel said the chats would
  // pause); one an agent asked for (station_retire) waits there for its card.
  {
    method: "POST",
    pattern: /^\/retire$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins retire a station", "station.refused.retire.managersOnly");
      if (!starts) return error(409, tr(r.lang, "station.retire.off"));
      const b = body(r);
      if (typeof b?.to !== "string") return error(400, "to is needed: the station the chats go to");
      try {
        await retire.retire(r.viewer.workspace, b.to, r.viewer.email);
      } catch (e) {
        return error(e instanceof Refused ? 409 : 500, (e as Error).message);
      }
      return json(202, JSON.stringify({ retiring: true }));
    },
  },
  // What retiring this station from the asker's workspace would move, shown before a person retires it.
  {
    method: "GET",
    pattern: /^\/retire\/preview$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins retire a station", "station.refused.retire.managersOnly");
      try {
        return json(200, JSON.stringify(await retire.preview(r.viewer.workspace)));
      } catch (e) {
        return error(500, (e as Error).message);
      }
    },
  },
  {
    method: "DELETE",
    pattern: /^\/retire$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins retire a station", "station.refused.retire.managersOnly");
      try {
        await retire.cancel(r.viewer.workspace);
      } catch (e) {
        return error(e instanceof Refused ? 409 : 500, (e as Error).message);
      }
      return json(200, JSON.stringify({ ok: true }));
    },
  },
  {
    method: "POST",
    pattern: /^\/retire\/again$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins retire a station", "station.refused.retire.managersOnly");
      try {
        await retire.again(r.viewer.workspace);
      } catch (e) {
        if (e instanceof Refused) return error(409, (e as Error).message, retireRefusalCode((e as Error).message));
        return error(500, (e as Error).message);
      }
      return json(202, JSON.stringify({ ok: true }));
    },
  },
  {
    method: "GET",
    pattern: /^\/copies\/history$/,
    handle: async (r: Request) => {
      const rawLimit = param(r, "limit");
      const parsed = rawLimit !== undefined && rawLimit !== "" ? Number.parseInt(rawLimit, 10) : 30;
      const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(50, parsed)) : 30;
      return json(200, JSON.stringify({ records: copies.history(r.viewer.workspace, limit) }));
    },
  },
  {
    method: "GET",
    pattern: /^\/copies\/settings$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins manage backup settings", "station.refused.copies.settingsManagersOnly");
      return json(200, JSON.stringify(backupStatus(copies.backupView(r.viewer.workspace), !!compact, true)));
    },
  },
  {
    method: "PUT",
    pattern: /^\/copies\/settings$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins manage backup settings", "station.refused.copies.settingsManagersOnly");
      if (config === undefined) return error(500, "config is not available");
      const b = body(r);
      if (b === null || typeof b !== "object" || Array.isArray(b)) return error(400, "invalid JSON");
      const { forceRemovePending = false, forceRemoveToken, expectedS3Version, ...changes } = b;
      if (expectedS3Version !== undefined && typeof expectedS3Version !== "string") return error(400, "Set expectedS3Version to a string.");
      if (typeof forceRemovePending !== "boolean") return error(400, "Set forceRemovePending to true or false.");
      if (forceRemoveToken !== undefined && typeof forceRemoveToken !== "string") return error(400, "Set forceRemoveToken to a string.");
      const ws = r.viewer.workspace ?? home();
      const read = (raw: unknown) => readBackupConfig(raw, home());
      const own = (c: NormalizedBackupConfig) => c.s3.filter((t) => takesWs(t, ws));
      const reach = (t: NormalizedS3Target): Binding => [t.id, deleteTargetScope(t)];
      const othersIn = (t: NormalizedS3Target) => cloudStranded?.({ before: [reach(t)], after: [] }, ws ?? "") ?? 0;
      // (another key or secret for a target other workspaces' conversations are still read from: tried before it is
      // saved, off the config's lock, and only what was tried is taken there)
      const tried = new Set<string>();
      try {
        const now = config.raw();
        for (const t of reachedOtherwise(read(now), read(applyBackupUpdate(now, changes, ws, home())))) {
          const n = othersIn(t);
          if (n === 0) continue;
          await new S3Client(t).testConnection().catch(() => { throw new HeldOthers(n, "heldUnreachable"); });
          tried.add(JSON.stringify(t));
        }
      } catch (e) {
        if (e instanceof HeldOthers) return codedError(409, e.message, "station.refused.copies.heldUnreachable", { n: e.n });
        // (what is wrong with the change itself is said as it is applied below)
      }
      let forceToken: string | undefined;
      let generatedKeys: Record<string, string> = {};
      let stranded = 0;
      let pendingDeletes = 0;
      let pendingObjects = false;
      let compaction = false;
      try {
        await config.updateSoon((raw) => {
          // (a target that holds conversations let go to it stays as it is while nothing else holds them: they are read
          // back from there alone; checked against the config as it is written)
          const before = read(raw);
          if (expectedS3Version !== undefined && expectedS3Version !== s3ConfigVersion(own(before))) {
            throw new Refused("Backup settings changed. Reload and try again.");
          }
          const updated = applyBackupUpdate(raw, changes, ws, home());
          generatedKeys = updated.generatedKeys;
          const after = read(updated);
          const put = () => {
            raw.backup = updated.backup;
            if (updated.workspaceBackups === undefined) delete raw.workspaceBackups;
            else raw.workspaceBackups = updated.workspaceBackups;
          };
          for (const t of reachedOtherwise(before, after)) {
            if (!tried.has(JSON.stringify(t)) && othersIn(t) > 0) throw new Refused("Backup settings changed. Reload and try again.");
          }
          const gone = targetsMoved(before, after);
          if (gone.length || forceRemovePending) {
            const bindings = (config: typeof before) => config.s3.map(reach);
            const current = bindings(before);
            const next = bindings(after);
            const kept = new Set(next.map(([, scope]) => scope));
            const removed = current.filter(([, scope]) => !kept.has(scope));
            forceToken = removalToken(current, removed);
            const change = { before: current, after: after.s3.map((t): [string, string, string | null] => [...reach(t), t.legacy ? null : t.ws]) };
            const others = cloudStranded?.(change, ws ?? "") ?? 0;
            stranded = (cloudStranded?.(change) ?? 0) - others;
            if (stranded > 0) throw new Error(`${stranded} archived conversation(s) are kept only in the cloud archive of a target this would remove or change: show them again first, or keep that target as it is`);
            if (others > 0) throw new HeldOthers(others, "archiveHeldOthers");
            if (forceRemovePending && forceRemoveToken === forceToken) {
              put();
              return;
            }
            const ids = removed.map(([id]) => id);
            pendingDeletes = ids.length ? cloudDeletePending?.(ids) ?? 0 : 0;
            pendingObjects = removed.some(([, scope]) => pendingLegacy?.(scope));
            compaction = removed.some(([, scope]) => pendingCompaction?.(scope));
            const pending = pendingDeletes || pendingObjects || compaction;
            if (forceRemovePending && (forceRemoveToken || !pending)) {
              throw new Refused("Backup settings changed before confirmation. Reload and try again.");
            }
            if (pendingDeletes && cloudDeleteUnverified?.(ids)) throw new Error(UNVERIFIED_BACKUP);
            if (pending) {
              throw new Error("Run Clean up now and wait for remote cleanup. If the bucket is unreachable, force removal can leave old objects in it.");
            }
          }
          put();
        });
      } catch (e) {
        if (e instanceof HeldOthers) return codedError(409, e.message, `station.refused.copies.${e.code}`, { n: e.n });
        // (coded, so the person reads it in their language: the target left as it is, the chats to show again first)
        if (stranded > 0) return codedError(409, (e as Error).message, "station.refused.copies.archiveHeld", { n: stranded });
        if (e instanceof Refused) return error(409, e.message);
        if (pendingDeletes || pendingObjects || compaction) {
          const errorArgs = { deletes: pendingDeletes, legacy: Number(pendingObjects), compaction: Number(compaction) };
          return json(409, JSON.stringify(refusalFields((e as Error).message,
            code("station.refused.copies.cleanupPending", errorArgs), { forceToken })));
        }
        return error(400, (e as Error).message, backupRefusalCode((e as Error).message));
      }
      copies.configChanged();
      changed?.();
      const view = backupStatus(copies.backupView(r.viewer.workspace), !!compact, true);
      return json(200, JSON.stringify({ ...view, generatedKeys }));
    },
  },
  {
    method: "POST",
    pattern: /^\/copies\/compact$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return error(403, "Only a workspace owner or admin can request backup cleanup.");
      if (!/^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(r.body.toString("utf8"))) {
        return error(400, "Send an empty JSON object.");
      }
      const ws = r.viewer.workspace;
      if (typeof ws !== "string" || !WORKSPACE.test(ws)) return error(400, "Invalid workspace.");
      if (!compact) return error(503, "The backup service is not ready. Try again.");
      if (copies.backupView(ws).s3.length === 0) return error(409, "Configure an S3 target before cleanup.");
      if (!compact(ws)) return error(503, "The backup service is not ready. Try again.");
      return json(202, JSON.stringify({ accepted: true }));
    },
  },
  {
    method: "POST",
    pattern: /^\/copies\/s3\/test$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins test backup targets", "station.refused.copies.testManagersOnly");
      const b = body(r);
      if (b === null || typeof b !== "object" || Array.isArray(b)) return error(400, "invalid JSON");
      // (what is kept of the asker's workspace's own targets alone, and its key and secret only for the same endpoint)
      const ws = r.viewer.workspace ?? home();
      const saved = config === undefined ? [] : readBackupConfig(config.raw(), home()).s3.filter((t) => takesWs(t, ws));
      const prev = typeof b.id === "string" && b.id !== "" ? saved.find((t) => t.id === b.id) : undefined;
      const signer = keptSigner(prev, b.endpoint ?? prev?.endpoint);
      let target;
      try {
        target = normalizeS3Target(
          {
            id: typeof b.id === "string" && b.id !== "" ? b.id : "test",
            name: typeof b.name === "string" && b.name.trim() !== "" ? b.name : (prev?.name ?? "test"),
            endpoint: b.endpoint ?? prev?.endpoint,
            region: b.region ?? prev?.region,
            bucket: b.bucket ?? prev?.bucket,
            prefix: b.prefix ?? prev?.prefix,
            forcePathStyle: b.forcePathStyle ?? prev?.forcePathStyle,
            accessKeyId: typeof b.accessKeyId === "string" && b.accessKeyId.trim() !== "" ? b.accessKeyId.trim() : signer?.accessKeyId,
            secretAccessKey: typeof b.secretAccessKey === "string" && b.secretAccessKey !== "" ? b.secretAccessKey : signer?.secretAccessKey,
            // encryptionKey is not needed to test S3 connectivity; use a valid dummy 64-hex if absent.
            encryptionKey: typeof b.encryptionKey === "string" && b.encryptionKey !== "" ? b.encryptionKey : (prev?.encryptionKey ?? "0".repeat(64)),
            includeAttachments: b.includeAttachments ?? prev?.includeAttachments,
            includeTranscripts: b.includeTranscripts ?? prev?.includeTranscripts,
          },
          0,
        );
      } catch (e) {
        return error(400, (e as Error).message, backupRefusalCode((e as Error).message));
      }
      try {
        await new S3Client(target).testConnection();
        return json(200, JSON.stringify({ ok: true }));
      } catch (e) {
        if (e instanceof S3ConnectionError) return json(200, JSON.stringify({ ok: false, error: e.message, reason: "conditional-write" }));
        return json(200, JSON.stringify({ ok: false, error: (e as Error).message }));
      }
    },
  },
  // Chat `thread` of station `origin` (one of the asker's workspace that does not answer) gone on with in a new chat of
  // the asker's here, its first message a handoff prompt read from the copy a station keeps of it: `{session, thread}`
  // of the chat opened; asked again with the same `key`, the same chat. Refused in words where that station answers (the chat goes on there), where no station keeps a
  // copy of it, or where the copy does not hold the chat. Refused too while this station hands the asker's workspace's
  // chats to another, as POST /sessions is.
  {
    method: "POST",
    pattern: /^\/copies\/handoff$/,
    handle: async (r: Request) => {
      if (handoff === undefined) return error(404, `no route ${r.method} ${r.path}`);
      if (r.viewer.workspace !== null && quiet?.(r.viewer.workspace) === true) return error(503, tr(r.lang, "station.retire.moving"));
      const b = body(r);
      if (typeof b?.origin !== "string" || typeof b?.thread !== "number") return error(400, "origin (the station's id) and thread (its chat's id) are needed");
      const named = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 200) : null);
      try {
        const done = await handoff({ ws: r.viewer.workspace, origin: b.origin, thread: b.thread, by: r.viewer.email, lang: r.lang, runtime: named(b.runtime), model: named(b.model), key: named(b.key) });
        return json(200, JSON.stringify(done));
      } catch (e) {
        return error(e instanceof HandoffRefused ? e.status : 500, (e as Error).message);
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/copies\/restore$/,
    handle: async (r: Request) => {
      if (!managesStation(r.viewer)) return codedError(403, "only the workspace's owners and admins restore a lost station's chats", "station.refused.copies.restoreManagersOnly");
      const b = body(r);
      const from = b?.from;
      let restoreFrom: RestoreFrom | null = null;
      if (typeof from?.station === "string" && from.station !== "") restoreFrom = { station: from.station };
      else if (typeof from?.s3 === "string" && from.s3 !== "") restoreFrom = { s3: from.s3 };
      if (typeof b?.station !== "string" || typeof b?.gen !== "string" || restoreFrom === null) {
        return error(400, "station, gen and from: {station} or {s3} are needed");
      }
      try {
        // (it goes on as the copy is brought; how far it is, the station's settings show)
        copies.restore(r.viewer.workspace, b.station, b.gen, restoreFrom).catch(() => {});
      } catch (e) {
        return error(409, (e as Error).message, restoreRefusalCode((e as Error).message));
      }
      return json(202, JSON.stringify({ restoring: true }));
    },
  },
];
