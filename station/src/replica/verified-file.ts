// Single-fd streaming verified file reader shared by FolderPlace, S3Place, and PeerPlace:
// opens ONCE with O_RDONLY | O_NOFOLLOW | O_NONBLOCK, verifies regular file via fstat,
// streams chunks in bounded PIECE increments while computing SHA-256, and throws
// FileDigestMismatchError at EOF if the digest mismatches — zero temp-file copies,
// zero whole-file memory buffering, zero TOCTOU, zero symlink/FIFO following.
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

const PIECE = 1 << 20;

export class FileDigestMismatchError extends Error {
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
  constructor(path: string, expected: string, actual: string) {
    super(`refusing to send file whose sha256 changed (${expected} != ${actual}): ${path}`);
    this.name = "FileDigestMismatchError";
    this.path = path;
    this.expected = expected;
    this.actual = actual;
  }
}

export function isSkippableSendFileError(e: unknown): boolean {
  if (e instanceof FileDigestMismatchError) return true;
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "ENOENT" || code === "ELOOP") return true;
  if (e instanceof Error && (e.message.startsWith("ENOENT:") || e.message.startsWith("ELOOP:") || e.message.startsWith("refusing to send non-regular file:"))) {
    return true;
  }
  return false;
}

export type VerifiedFile = {
  stream(): AsyncIterable<Buffer>;
  close(): Promise<void>;
};

export async function openVerifiedFile(path: string, expectedHash: string): Promise<VerifiedFile> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const src: FileHandle = await open(path, flags);
  try {
    const st = await src.stat();
    if (!st.isFile()) throw new Error(`refusing to send non-regular file: ${path}`);
    // Pre-verify SHA-256 on the opened O_NOFOLLOW fd BEFORE delivering a single byte to any peer/S3.
    const pre = createHash("sha256");
    for (let pos = 0; ; ) {
      const piece = Buffer.allocUnsafe(PIECE);
      const { bytesRead } = await src.read(piece, 0, PIECE, pos);
      if (bytesRead === 0) break;
      pre.update(piece.subarray(0, bytesRead));
      pos += bytesRead;
    }
    const actualPre = pre.digest("hex");
    if (actualPre !== expectedHash) throw new FileDigestMismatchError(path, expectedHash, actualPre);
  } catch (e) {
    await src.close().catch(() => {});
    throw e;
  }

  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    await src.close().catch(() => {});
  };

  return {
    async *stream() {
      const h = createHash("sha256");
      try {
        // Stream from offset 0 on the same fd and re-verify SHA-256 at EOF against concurrent mutation.
        for (let pos = 0; ; ) {
          const piece = Buffer.allocUnsafe(PIECE);
          const { bytesRead } = await src.read(piece, 0, PIECE, pos);
          if (bytesRead === 0) break;
          const slice = piece.subarray(0, bytesRead);
          h.update(slice);
          pos += bytesRead;
          yield slice;
        }
        const actual = h.digest("hex");
        if (actual !== expectedHash) throw new FileDigestMismatchError(path, expectedHash, actual);
      } finally {
        await closeOnce();
      }
    },
    close: closeOnce,
  };
}
