// The backoff of a place that failed to be brought level, kept across restarts (`<data>/replica/retry-gate.json`), so
// a station handed over several times an hour goes on waiting where it was instead of trying a place that does not
// answer again at RETRY_MS. Read once as copies start; written only as a place fails, or as one that failed goes well
// or is set anew: a station whose places all go well never writes it. The Pion station reads and writes the same file
// (`pion/station-host/host_upkeep/src/copies_retry_gate.pion`).
//
//   {"v":1,"entries":{"<ws>\ns3:<id>":{"tries":3,"nextAtMs":1797303600000,"fp":"<sha256 hex>"},
//                     "<ws>\nstation:<peer>":{"tries":5,"nextAtMs":1797303160000,"fp":""}}}
//
// `fp` binds an S3 target's backoff to how it is set (`s3RetryFingerprint`): one changed in any field is tried at once.
// No secret is kept, only its hash. A wait read back is never longer than RETRY_MOST_MS from now, whichever way the
// clock moved meanwhile; one more than a day past is none.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../ops/log.ts";
import type { NormalizedS3Target } from "./backup-config.ts";

export const retryGateFile = (data: string) => join(data, "replica", "retry-gate.json");

/// A place's first retry waits this long, twice as long each time after, up to RETRY_MOST_MS (copies.ts).
export const RETRY_GATE_FIRST_MS = 5_000;
export const RETRY_GATE_MOST_MS = 10 * 60_000;
/// An entry whose retry is more than this past is dropped.
export const RETRY_GATE_KEPT_MS = 24 * 60 * 60_000;
/// Most entries kept: past it the ones due soonest go first.
export const RETRY_GATE_MOST = 512;

export type RetryEntry = { tries: number; nextAtMs: number; fp: string };

/// What an S3 target's backoff is bound to: the SHA-256 hex of each field as `<utf-8 bytes>:<value>\n`.
export function s3RetryFingerprint(t: NormalizedS3Target): string {
  const parts = [
    t.endpoint,
    t.region,
    t.bucket,
    t.prefix,
    t.forcePathStyle ? "path" : "vhost",
    t.accessKeyId,
    t.secretAccessKey,
    t.encryptionKey,
    t.includeTranscripts ? "1" : "0",
    ...(t.includeAttachments === false ? ["no-attachments"] : []),
  ];
  let text = "";
  for (const p of parts) text += `${Buffer.byteLength(p, "utf8")}:${p}\n`;
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseEntries(raw: unknown): Map<string, RetryEntry> {
  const out = new Map<string, RetryEntry>();
  if (raw === null || typeof raw !== "object") return out;
  const obj = raw as { v?: unknown; entries?: unknown };
  if (obj.v !== 1 || obj.entries === null || typeof obj.entries !== "object") return out;
  for (const [key, e] of Object.entries(obj.entries as Record<string, unknown>)) {
    if (e === null || typeof e !== "object") continue;
    const { tries, nextAtMs, fp } = e as Record<string, unknown>;
    if (typeof tries !== "number" || !Number.isInteger(tries) || tries <= 0) continue;
    if (typeof nextAtMs !== "number" || !Number.isFinite(nextAtMs)) continue;
    if (typeof fp !== "string") continue;
    out.set(key, { tries, nextAtMs: Math.trunc(nextAtMs), fp });
  }
  return out;
}

export class RetryGate {
  readonly #data: string;
  readonly #entries: Map<string, RetryEntry>;
  #saving: Promise<void> | null = null;
  #saveAgain = false;

  private constructor(data: string, entries: Map<string, RetryEntry>) {
    this.#data = data;
    this.#entries = entries;
  }

  /// The table kept in `data`: none where the file is missing or not one.
  static load(data: string, nowMs: number): RetryGate {
    let entries = new Map<string, RetryEntry>();
    try {
      entries = parseEntries(JSON.parse(readFileSync(retryGateFile(data), "utf8"))); // sync: read once, before the station serves
    } catch {}
    const gate = new RetryGate(data, entries);
    gate.#prune(nowMs);
    return gate;
  }

  /// The backoff kept for `key` under `fp`, its retry no later than RETRY_MOST_MS from now; none where it is not kept,
  /// was kept for another `fp` or is more than a day past.
  get(key: string, fp: string, nowMs: number): RetryEntry | undefined {
    const e = this.#entries.get(key);
    if (e === undefined || e.tries <= 0 || e.fp !== fp || nowMs - e.nextAtMs > RETRY_GATE_KEPT_MS) return undefined;
    return { tries: e.tries, nextAtMs: Math.min(e.nextAtMs, nowMs + RETRY_GATE_MOST_MS), fp: e.fp };
  }

  /// `key` failed once more: its next retry, twice as far as the last, kept.
  noteFailure(key: string, fp: string, nowMs: number): RetryEntry {
    const tries = this.get(key, fp, nowMs)?.tries ?? 0;
    const wait = Math.min(RETRY_GATE_FIRST_MS * 2 ** Math.min(tries, 7), RETRY_GATE_MOST_MS);
    const e = { tries: tries + 1, nextAtMs: nowMs + wait, fp };
    this.#entries.delete(key);
    this.#entries.set(key, e);
    this.#prune(nowMs);
    this.#save();
    return { ...e };
  }

  /// `key` went well: its backoff forgotten (nothing written where none was kept).
  noteSuccess(key: string, nowMs: number): void {
    this.clear(key, nowMs);
  }

  /// `key`'s backoff forgotten: it is to be tried at once (set anew, or heard from).
  clear(key: string, nowMs: number): void {
    if (!this.#entries.delete(key)) return;
    this.#prune(nowMs);
    this.#save();
  }

  /// The last write done (tests, and before the station hands over).
  async saved(): Promise<void> {
    while (this.#saving !== null) await this.#saving.catch(() => {});
  }

  #prune(nowMs: number): void {
    for (const [k, e] of this.#entries) if (nowMs - e.nextAtMs > RETRY_GATE_KEPT_MS) this.#entries.delete(k);
    if (this.#entries.size <= RETRY_GATE_MOST) return;
    const byDue = [...this.#entries.entries()].sort((a, b) => a[1].nextAtMs - b[1].nextAtMs);
    for (const [k] of byDue.slice(0, this.#entries.size - RETRY_GATE_MOST)) this.#entries.delete(k);
  }

  #save(): void {
    if (this.#saving !== null) {
      this.#saveAgain = true;
      return;
    }
    this.#saveAgain = false;
    const path = retryGateFile(this.#data);
    const tmp = `${path}.tmp`;
    const entries: Record<string, RetryEntry> = {};
    for (const [k, e] of this.#entries) entries[k] = { tries: e.tries, nextAtMs: e.nextAtMs, fp: e.fp };
    const payload = JSON.stringify({ v: 1, entries });
    const run = (async () => {
      try {
        await mkdir(join(this.#data, "replica"), { recursive: true });
        await writeFile(tmp, payload, "utf8");
        await rename(tmp, path);
      } catch (e) {
        log.warn("copies", "retry backoff not saved", { error: (e as Error).message });
      }
    })();
    this.#saving = run;
    void run.finally(() => {
      if (this.#saving === run) this.#saving = null;
      if (this.#saveAgain) this.#save();
    });
  }
}
