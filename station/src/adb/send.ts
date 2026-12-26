// phone_send: a file sent to a granted phone the way a chat's file is downloaded (GET /sessions/:key/parts, the phone
// fetching it a part at a time), not over adb, whose every packet waits for the phone's OKAY across the link (the phone's
// own session has no delayed_ack: client/shell adb.rs) and whose push begins again from nothing when a tunnel breaks.
// The file is put in the session's uploads under a name of its content, so a fetch cut short goes on from what the
// phone has of it when asked again.
import { createHash, randomBytes } from "node:crypto";
import { type FileHandle, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { sessionUploadsDir } from "../sessions/uploads-dir.ts";
import { wall } from "../ops/fibers.ts";
import type { Connection, Stream } from "../mesh/native.ts";
import { Reader, writeLine } from "../mesh/serve.ts";

/// How long the phone has to take the fetch's stream.
const FETCH_OPEN = 10_000;

/// Bytes read per chunk when hashing and staging a file in one pass.
const STAGE_CHUNK = 64 * 1024;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

function validByteCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/// `given` (absolute, or in the session's `workspace`) in its uploads as `<sha256 prefix>-<name>`: its name there and size.
export async function staged(workspace: string, given: string, dataDir?: string, sessionKey?: string): Promise<{ name: string; size: number }> {
  const path = isAbsolute(given) ? given : join(workspace, given);
  const meta = await stat(path).catch(() => null);
  if (meta === null) throw new Error(`no such file: ${given}`);
  if (!meta.isFile()) throw new Error(`not a file: ${given}`);
  const dir = dataDir !== undefined && sessionKey !== undefined
    ? sessionUploadsDir(dataDir, sessionKey, workspace)
    : join(workspace, "uploads");
  let src: FileHandle | null = null;
  let dst: FileHandle | null = null;
  let tmp: string | null = null;
  let kept = false;
  try {
    try {
      src = await open(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error(`no such file: ${given}`);
      throw error;
    }
    const fdMeta = await src.stat();
    if (!fdMeta.isFile()) throw new Error(`not a file: ${given}`);
    await mkdir(dir, { recursive: true });
    tmp = join(dir, `.staging-${randomBytes(8).toString("hex")}.part`);
    dst = await open(tmp, "wx");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(STAGE_CHUNK);
    let size = 0;
    for (;;) {
      const { bytesRead } = await src.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      const chunk = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      hash.update(chunk);
      let written = 0;
      while (written < bytesRead) {
        const res = await dst.write(chunk, written, bytesRead - written);
        written += res.bytesWritten;
      }
      size += bytesRead;
    }
    const closingDst = dst;
    dst = null;
    await closingDst.close();
    const closingSrc = src;
    src = null;
    await closingSrc.close();
    const rawSafe = Array.from(basename(path)).map((c) => (c === "\\" || c === "/" || c.codePointAt(0)! < 0x20 ? "_" : c)).join("");
    const safe = rawSafe.length === 0 ? "file" : rawSafe;
    const name = `${hash.digest("hex").slice(0, 16)}-${safe}`;
    const at = join(dir, name);
    const existing = await stat(at).catch(() => null);
    if (existing?.isFile() && existing.size === size) return { name, size };
    await rename(tmp, at);
    kept = true;
    return { name, size };
  } finally {
    await dst?.close().catch(() => {});
    await src?.close().catch(() => {});
    if (!kept && tmp !== null) await unlink(tmp).catch(() => {});
  }
}

/// What the phone said of a fetch: where it put the file, or why it stopped and how much it has.
export type Fetched = { path: string } | { error: string; at: number; old: boolean };

/// The phone on `conn` asked to fetch session `key`'s upload `name` (`size` bytes); `heard` as each part comes.
export async function fetchOnPhone(conn: Connection, key: string, name: string, size: number, heard?: (at: number) => void, signal?: AbortSignal): Promise<Fetched> {
  if (signal?.aborted) throw abortReason(signal);
  let stream: Stream | null = null;
  let streamReset = false;
  const resetStream = (s: Stream | null) => {
    if (s === null || streamReset) return;
    streamReset = true;
    void s.reset(0).catch(() => {});
  };
  let rejectAbort: ((reason: unknown) => void) | null = null;
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        rejectAbort = reject;
      })
    : null;
  aborted?.catch(() => {});
  const raceAbort = <T>(p: Promise<T>): Promise<T> => {
    if (!aborted) return p;
    p.catch(() => {});
    return Promise.race([p, aborted]);
  };
  const abort = () => {
    resetStream(stream);
    rejectAbort?.(abortReason(signal!));
  };
  signal?.addEventListener("abort", abort, { once: true });
  let at = 0;
  try {
    let openAbandoned = false;
    let openedStream: Stream | null = null;
    const opened = conn.openBi();
    void opened.then(
      (s) => {
        openedStream = s;
        if (openAbandoned) resetStream(s);
      },
      () => {},
    );
    try {
      stream = await wall.within(FETCH_OPEN, raceAbort(opened), "the phone did not take the file");
    } catch (error) {
      openAbandoned = true;
      resetStream(openedStream);
      throw error;
    }
    if (signal?.aborted) throw abortReason(signal);
    await raceAbort(writeLine(stream, { fetch: { key, name, size } }));
    await raceAbort(stream.finish());
    const reader = new Reader(stream);
    for (;;) {
      if (signal?.aborted) throw abortReason(signal);
      const said = await raceAbort(reader.line());
      if (signal?.aborted) throw abortReason(signal);
      if (said === null) return { error: "the phone ended the fetch", at, old: false };
      if (typeof said !== "object" || Array.isArray(said)) {
        resetStream(stream);
        return { error: "invalid phone fetch reply", at, old: false };
      }
      if (said.path !== undefined && said.path !== null && typeof said.path !== "string") {
        resetStream(stream);
        return { error: "invalid phone fetch reply", at, old: false };
      }
      if (said.error !== undefined && said.error !== null && typeof said.error !== "string") {
        resetStream(stream);
        return { error: "invalid phone fetch reply", at, old: false };
      }
      if (typeof said.path === "string") return { path: said.path };
      if (typeof said.error === "string") {
        // An app from before fetches takes the stream for a tunnel of a kind it does not know.
        const reportedAt = validByteCount(said.at) ? said.at : at;
        return {
          error: said.error,
          at: reportedAt,
          old: (said.at === undefined || said.at === null) && said.error === "无法识别的通道",
        };
      }
      if (said.at !== undefined && said.at !== null) {
        if (!validByteCount(said.at)) {
          resetStream(stream);
          return { error: "invalid phone fetch reply", at, old: false };
        }
        at = said.at;
        heard?.(at);
      }
    }
  } catch (error) {
    resetStream(stream);
    if (signal?.aborted) throw abortReason(signal);
    return { error: error instanceof Error ? error.message : String(error), at, old: false };
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
