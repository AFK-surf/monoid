// Persistent state of the Telegram connects, <data>/telegram-state.json, the same file and bytes as the Pion station's:
//   {"v":1,"bots":{"<workspace>|<botId>|<connectId>":{"offset":731000042}},"pairings":[{"connect":…,"workspace":…,"code":…,"by":…,"byName":…,"expiresAt":…}]}
// compact JSON, no trailing newline, the keys in this order.
// - `offset`: the next update to ask for; Telegram drops what is before it once it is asked for
// - `pairings`: pairing codes handed out and not used yet (ten minutes each), by the member who asked for them
import { readFileSync } from "node:fs";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";

export type Pairing = {
  connect: string;
  workspace: string | null;
  code: string;
  by: string;
  byName: string;
  expiresAt: number;
};

type Kept = { v: 1; bots: Record<string, { offset: number }>; pairings: Pairing[] };

export class TelegramState {
  readonly path: string;
  private readonly file: PrivateFile;
  private kept: Kept = { v: 1, bots: {}, pairings: [] };
  /// The file is there but cannot be read, parsed or is not this version's: it is never written over, and what is kept
  /// (offsets) stays in memory (the Pion station's `tg_kept_read` / `TgOffsetMem`).
  #blocked = false;
  /// The last write failed.
  #writeFailed = false;

  constructor(path: string) {
    this.path = path;
    this.file = new PrivateFile(path);
    try {
      const v = JSON.parse(readFileSync(path, "utf8")); // sync: read once, before the station serves
      if (v !== null && typeof v === "object" && !Array.isArray(v) && v.v === 1) {
        this.kept = { v: 1, bots: v.bots !== null && typeof v.bots === "object" ? v.bots : {}, pairings: Array.isArray(v.pairings) ? v.pairings : [] };
      } else {
        this.#blocked = true;
        log.warn("telegram", "telegram state file is not this version's; left as it is", { path });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.#blocked = true;
        log.warn("telegram", "telegram state file unreadable; left as it is", { error: (error as Error).message });
      }
    }
  }

  private save() {
    if (this.#blocked) return;
    this.file.write(JSON.stringify(this.kept)).then(
      () => {
        this.#writeFailed = false;
      },
      (error) => {
        this.#writeFailed = true;
        log.warn("telegram", "telegram state not kept", { error: (error as Error).message });
      },
    );
  }

  /// The file cannot be kept (unreadable, or its last write failed): offsets are held in memory, and codes are refused.
  unwritable(): boolean {
    return this.#blocked || this.#writeFailed;
  }

  /// Resolves once all pending writes have completed.
  written(): Promise<void> {
    return this.file.written();
  }

  /// The next update to ask for (null: none kept: Telegram gives what it has not dropped).
  offset(scope: string): number | null {
    const o = this.kept.bots[scope]?.offset;
    return typeof o === "number" ? o : null;
  }

  setOffset(scope: string, offset: number) {
    if (this.kept.bots[scope]?.offset === offset) return;
    this.kept.bots[scope] = { offset };
    this.save();
  }

  /// The pairing codes not expired at `now`.
  pairings(now: number): Pairing[] {
    return this.kept.pairings.filter((p) => p.expiresAt > now);
  }

  /// Keeps `p` as the only code its member has for its connect; the expired ones go.
  addPairing(p: Pairing, now: number) {
    if (this.#blocked) throw new Error("the pairing code could not be kept");
    this.kept.pairings = [...this.pairings(now).filter((q) => !(q.connect === p.connect && q.by === p.by)), p];
    this.save();
  }

  /// Takes `connect`'s codes away (those of `by` alone when given, the one `code` names when that is); whether any went.
  removePairings(connect: string, by?: string, code?: string): boolean {
    const before = this.kept.pairings.length;
    this.kept.pairings = this.kept.pairings.filter((p) => !(p.connect === connect && (by === undefined || p.by === by) && (code === undefined || p.code === code)));
    if (this.kept.pairings.length === before) return false;
    this.save();
    return true;
  }

  /// Drops what no longer belongs to an active connect (`scopes`: its bot's key; `connects`: its id).
  prune(scopes: ReadonlySet<string>, connects: ReadonlySet<string>) {
    let changed = false;
    for (const key of Object.keys(this.kept.bots)) {
      if (!scopes.has(key)) {
        delete this.kept.bots[key];
        changed = true;
      }
    }
    const kept = this.kept.pairings.filter((p) => connects.has(p.connect));
    if (kept.length !== this.kept.pairings.length) {
      this.kept.pairings = kept;
      changed = true;
    }
    if (changed) this.save();
  }
}
