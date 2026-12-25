// Chats' files in Monoid Garden: which files a row says, and the bytes this station still has of each. A file goes to
// the Garden chat its row is in, under the `uri` its record says it by, so whoever reads the chat opens it.
// 1:1 parity with `pion/station-host/host_upkeep/src/garden_chat_files.pion`.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { anyBaseName, clean, inside, segments } from "../ops/paths.ts";
import { withLock, workspaceFile } from "../sessions/archive.ts";
import { roomOfSoon } from "../sessions/footprint.ts";

/** What Garden keeps of one chat file at most. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;

export interface SaidFile {
  name: string;
  path: string;
  size: number;
}

/** A file's bytes; else why there are none for good, or `unread` where they may be had later. */
export type ChatFileRead = { bytes: Uint8Array<ArrayBuffer> } | "gone" | "too_large" | "unread";

/** What a record calls the file at `path`, and what Garden keeps its bytes under. */
export const chatFileUri = (path: string): string => `file://${path}`;

/** The files a row's `attachments` says, but those with no path. */
export function saidFiles(raw: unknown): SaidFile[] {
  if (typeof raw !== "string" || raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const files: SaidFile[] = [];
  for (const item of parsed as unknown[]) {
    const o = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
    if (typeof o.path !== "string" || o.path === "") continue;
    files.push({
      name: typeof o.name === "string" ? o.name : "",
      path: o.path,
      size: typeof o.size === "number" && Number.isFinite(o.size) ? o.size : 0,
    });
  }
  return files;
}

/** Only what the station itself put among a session's uploads is a chat's file: a path a record names elsewhere is never read. */
export function isChatUpload(data: string, path: string): boolean {
  const at = clean(path);
  if (!inside(at, clean(data))) return false;
  const parts = segments(at);
  return parts.at(-2) === "uploads" || parts.at(-3) === "session-uploads";
}

const bounded = (bytes: Uint8Array): ChatFileRead =>
  bytes.byteLength > FILE_MAX_BYTES ? "too_large" : { bytes: new Uint8Array(bytes) };

/** What the archive of an archived chat's workspace holds of an upload. */
async function readPacked(data: string, path: string): Promise<ChatFileRead> {
  const room = await roomOfSoon(data, dirname(dirname(path)));
  if (room === null) return "gone";
  const bytes = await withLock(room, () => workspaceFile(room, `uploads/${anyBaseName(path)}`));
  return bytes === null ? "gone" : bounded(bytes);
}

/** A file's bytes, from where it was put or the archive its workspace was packed into. */
export async function readChatFile(data: string, file: SaidFile): Promise<ChatFileRead> {
  const path = clean(file.path);
  if (!isChatUpload(data, path) || anyBaseName(path) === "") return "gone";
  // (an archive's file is read whole before its size is known)
  if (file.size > FILE_MAX_BYTES) return "too_large";
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return "gone";
      if (stat.size > FILE_MAX_BYTES) return "too_large";
      return bounded(await handle.readFile());
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return "gone";
    if (code !== "ENOENT" && code !== "ENOTDIR") return "unread";
  }
  try {
    return await readPacked(data, path);
  } catch {
    return "unread";
  }
}

/** How long `size` bytes may take: what any request has, and a slow line's 64 KB a second after it. */
export function uploadTimeoutMs(baseMs: number, size: number): number {
  return baseMs + Math.ceil(size / 64);
}
