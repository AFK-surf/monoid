// Chats' files in Monoid Garden: which Drive object holds an attachment, and the bytes this station still has of it.
// 1:1 parity with `pion/station-host/host_upkeep/src/garden_chat_files.pion`: both engines name one file's object alike,
// so a chat handed from one to the other goes on with the same objects.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { CloudGarden } from "../cloud/state.ts";
import { anyBaseName, clean, inside, segments } from "../ops/paths.ts";
import { sha256Hex } from "./chat-records.ts";

/** Where a chat's files go in a bucket granted whole: the one directory whose readers are chosen by the bucket's roles. */
const CHAT_FILES_PREFIX = "chats/";
/** An S3 key holds at most 1024 bytes; a file's name keeps its end, which has its extension. */
const NAME_BYTES = 200;
/** What Comma is given of a chat's files too: a larger one would hold every chat's words back while it goes. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;

export interface ChatFileObject {
  bucket_id: string;
  key: string;
}

/** The Drive object of the attachment at `path`, told apart in its chat by its path alone, so an edit that says it again names the same one. */
export type PlaceChatFile = (path: string, name: string) => ChatFileObject | null;

function objectName(name: string): string {
  const flat = Buffer.from(name.replace(/[\x00-\x1f\x7f/\\]/g, "_"), "utf8");
  let from = Math.max(0, flat.length - NAME_BYTES);
  while (from < flat.length && (flat[from]! & 0xc0) === 0x80) from += 1;
  return flat.toString("utf8", from) || "file";
}

export function chatFileObject(bucket: NonNullable<CloudGarden["bucket"]>, address: string, path: string, name: string): ChatFileObject {
  const chat = sha256Hex(address).slice(0, 32);
  return { bucket_id: bucket.id, key: `${bucket.prefix ?? CHAT_FILES_PREFIX}${chat}/${sha256Hex(path).slice(0, 12)}-${objectName(name)}` };
}

/** Only what the station itself put among a session's uploads is a chat's file: a path a record names elsewhere is never read. */
export function isChatUpload(data: string, path: string): boolean {
  const at = clean(path);
  if (!inside(at, clean(data))) return false;
  const parts = segments(at);
  return parts.at(-2) === "uploads" || parts.at(-3) === "session-uploads";
}

/** An attachment's bytes, or null where this station has none of it (cleaned up, packed away with its workspace, a link) or it is too large. */
export async function readChatFile(data: string, path: string): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!isChatUpload(data, path) || anyBaseName(path) === "") return null;
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > FILE_MAX_BYTES) return null;
      return new Uint8Array(await file.readFile());
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** How long `size` bytes may take: what any request has, and a slow line's 64 KB a second after it. */
export function uploadTimeoutMs(baseMs: number, size: number): number {
  return baseMs + Math.ceil(size / 64);
}
