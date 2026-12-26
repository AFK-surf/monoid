// Members' keyed writes whose effect must not come twice, kept in the store across processes (`kept_writes`), by the rules
// and statements of the Pion station (host_mesh member_writes_store.pion), so either takes up what the other left:
//
// - What is done in the store (a schedule run now, a relay's message) puts its answer in the transaction that does it.
// - What is done elsewhere (a call to Slack, a file) is kept as begun just before, and its answer once known. A process
//   ended between the two leaves a row begun with no answer: the next cannot say what came of it, so a retry under that
//   key is never done again but told so (`outcomeUnknown`). One asked again by the person has another key and is done.
// - A refusal that did nothing takes its row away, so a retry is asked anew.
//
// Only an answer a member was given is kept, never what they sent, and no answer of these routes holds a credential.
import type { Lang } from "../ops/i18n.ts";
import { tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { code } from "../ops/notice-code.ts";
import { KEPT_SEND_MS, type KeptWriteKey, type KeptWriteRow, type Store } from "../store/store.ts";
import { type Answer, type KeptWrite, type Request, Refused, json, refusalFields } from "./request.ts";

/// The writes kept so, by their route.
export type KeptWriteKind = "scheduleRun" | "relay" | "slackApp" | "slackToken" | "stationRestart" | "driveRemove";
const EXACT: Record<string, KeptWriteKind> = { "/slack/apps": "slackApp", "/slack/config-tokens": "slackToken", "/station/restart": "stationRestart", "/drive/remove": "driveRemove" };
const OF_ONE: Record<string, KeptWriteKind> = { "jobs trigger": "scheduleRun", "threads relay": "relay", "connects slack-app": "slackApp" };

/// Which of them `method` on `path` is, if any.
export function keptWriteKind(method: string, path: string): KeptWriteKind | null {
  if (method !== "POST") return null;
  if (Object.hasOwn(EXACT, path)) return EXACT[path]!;
  const m = /^\/([a-z]+)\/[^/]+\/([a-z-]+)$/.exec(path);
  const of = m === null ? "" : `${m[1]} ${m[2]}`;
  return Object.hasOwn(OF_ONE, of) ? OF_ONE[of]! : null;
}

/// The words one whose outcome is not known is told with, by their catalog key; none for one kept with its answer in one
/// step, never begun alone.
const UNKNOWN: Record<KeptWriteKind, string | null> = {
  relay: "station.outcomeUnknown.relay",
  slackApp: "station.outcomeUnknown.slackApp",
  slackToken: "station.outcomeUnknown.slackToken",
  driveRemove: "station.outcomeUnknown.driveRemove",
  scheduleRun: null,
  stationRestart: null,
};

/// What a write that may have been done or not is answered: what to look at before it is asked again.
export const outcomeUnknown = (lang: Lang, key: string, status = 409, rest: Record<string, unknown> = {}): Answer =>
  json(status, JSON.stringify(refusalFields(tr(lang, key), code(key), { code: "outcome_unknown", ...rest })));

/// Just before a route does what cannot be taken back: kept as begun where it is a keyed write, refused where its asker
/// no longer waits.
export function beginWrite(r: Request): void {
  if (r.signal?.aborted) throw new Refused(503, "request cancelled");
  r.kept?.begin();
}

const isUnknown = (body: string): boolean => {
  try {
    return JSON.parse(body)?.code === "outcome_unknown";
  } catch {
    return false;
  }
};

/// One keyed write under way, with its row.
export type StoredWrite = { answered(lang: Lang, write: (kept: KeptWrite) => Promise<Answer>): Promise<Answer> };

/// The keyed writes begun and not answered that this process knows of, and the rows of those it does.
export class KeptWrites {
  /// When each began, by its key: left so by a process before this one, or answered here a 5xx or `outcome_unknown`.
  readonly #begun = new Map<string, number>();
  readonly #store: () => Store;
  readonly #now: () => number;
  constructor(store: () => Store, now: () => number) {
    this.#store = store;
    this.#now = now;
  }

  /// Write `k` begun at `at`, with what came of it not known.
  left(k: KeptWriteKey, at: number): void {
    const now = this.#now();
    for (const [slot, was] of this.#begun) if (now < was || now - was >= KEPT_SEND_MS) this.#begun.delete(slot);
    this.#begun.set(slotOf(k), at);
  }

  of(k: KeptWriteKey): StoredWrite {
    return { answered: (lang, write) => this.#answered(k, lang, write) };
  }

  async #answered(k: KeptWriteKey, lang: Lang, write: (kept: KeptWrite) => Promise<Answer>): Promise<Answer> {
    const slot = slotOf(k);
    const at = this.#begun.get(slot);
    const now = this.#now();
    if (at !== undefined) {
      if (now < at || now - at >= KEPT_SEND_MS) {
        this.#begun.delete(slot);
      } else {
        const gap = k.path.indexOf(" ");
        const kind = gap < 0 ? null : keptWriteKind(k.path.slice(0, gap), k.path.slice(gap + 1));
        if (kind !== null) {
          const unknownKey = UNKNOWN[kind];
          // A removal is looked at first (routes/drive.ts); its row stays as it is, whatever is said.
          const said = kind === "driveRemove" ? await write(this.#receipt(k, true)) : unknownKey !== null ? outcomeUnknown(lang, unknownKey) : null;
          if (said !== null) return said.status < 300 ? said : { ...said, noCache: true };
        }
      }
    }
    let answer: Answer;
    try {
      answer = await write(this.#receipt(k, false));
    } catch (e) {
      this.#safely(() => this.#leftBegun(k, this.#store().keptWrite(k)));
      throw e;
    }
    return this.#settle(k, answer);
  }

  #receipt(k: KeptWriteKey, begunBefore: boolean): KeptWrite {
    const slot = slotOf(k);
    const or503 = (write: () => void) => {
      try {
        write();
      } catch (e) {
        log.warn("admin", "a member's keyed write is not kept", { path: k.path, error: (e as Error).message });
        throw new Refused(503, "the station is busy; try again shortly");
      }
    };
    return {
      begunBefore,
      begin: () => or503(() => this.#store().beginKeptWrite(k, this.#now())),
      put: (status, body) => or503(() => {
        this.#store().putKeptWrite(k, this.#now(), status, body);
        this.#begun.delete(slot);
      }),
      drop: () => this.#safely(() => {
        this.#store().dropKeptWrite(k);
        this.#begun.delete(slot);
      }),
    };
  }

  /// Its answer kept: a success with its body; a refusal takes the row away; what may have been done or not (a 5xx, or
  /// `outcome_unknown`) leaves it begun, known so here too, so a retry here is told as the next process's is. One whose
  /// answer was kept as it was done, and that failed after, was done: that answer is given.
  #settle(k: KeptWriteKey, answer: Answer): Answer {
    const body = Buffer.isBuffer(answer.body) ? answer.body.toString("utf8") : "";
    if (answer.status >= 200 && answer.status < 300) {
      this.#safely(() => {
        this.#store().putKeptWrite(k, this.#now(), answer.status, body);
        this.#begun.delete(slotOf(k));
      });
      return answer;
    }
    let given: Answer = answer;
    const unknown = answer.status < 400 || answer.status >= 500 || isUnknown(body);
    this.#safely(() => {
      const row = this.#store().keptWrite(k);
      if (row !== null && row.status !== 0) {
        log.warn("admin", "a member's keyed write failed after it was done", { path: k.path, status: answer.status });
        given = json(row.status, row.body);
        this.#begun.delete(slotOf(k));
      } else if (unknown) this.#leftBegun(k, row);
      else {
        if (row !== null) this.#store().dropKeptWrite(k);
        this.#begun.delete(slotOf(k));
      }
    });
    // (not kept as this key's answer: a removal is looked at again, and the row's time is the one that counts)
    return unknown && given === answer ? { ...answer, noCache: true } : given;
  }

  /// By its row: one refused before it was begun (the station busy) has none, and its retry is to be done.
  #leftBegun(k: KeptWriteKey, row: Pick<KeptWriteRow, "at" | "status"> | null): void {
    if (row?.status === 0) this.left(k, row.at);
    else this.#begun.delete(slotOf(k));
  }

  #safely(run: () => void): void {
    try {
      run();
    } catch (e) {
      log.warn("admin", "what came of a member's keyed write is not kept", { error: (e as Error).message });
    }
  }
}

const slotOf = (k: KeptWriteKey): string => [k.viewer, k.workspace, k.path, k.key].join("\0");
