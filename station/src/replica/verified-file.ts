// Single-read immutable verified file reader shared by FolderPlace, S3Place, and PeerPlace:
// opens with O_RDONLY | O_NOFOLLOW | O_NONBLOCK, verifies regular file via fstat, reads ONCE
// into an immutable Buffer (<= 16 MiB) or private temp file (> 16 MiB) while computing SHA-256,
// and rejects before exposing any bytes if the digest mismatches (zero TOCTOU, zero symlink/FIFO).
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PIECE = 1 << 20;
const MEM_CAP = 16 * 1024 * 1024;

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
  readonly size: number;
  stream(): AsyncIterable<Buffer>;
  close(): Promise<void>;
};

export async function openVerifiedFile(path: string, expectedHash: string, tmpRoot?: string): Promise<VerifiedFile> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const src = await open(path, flags);
  let tmpPath: string | null = null;
  let tmpFd: FileHandle | null = null;
  try {
    const st = await src.stat();
    if (!st.isFile()) {
      throw new Error(`refusing to send non-regular file: ${path}`);
    }
    const h = createHash("sha256");
    if (st.size <= MEM_CAP) {
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const piece = Buffer.allocUnsafe(PIECE);
        const { bytesRead } = await src.read(piece, 0, PIECE, null);
        if (bytesRead === 0) break;
        const slice = piece.subarray(0, bytesRead);
        h.update(slice);
        chunks.push(Buffer.from(slice));
        total += bytesRead;
      }
      const actual = h.digest("hex");
      if (actual !== expectedHash) {
        throw new FileDigestMismatchError(path, expectedHash, actual);
      }
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
      return {
        size: buf.length,
        async *stream() {
          if (buf.length > 0) yield buf;
        },
        async close() {},
      };
    }

    const dir = join(tmpRoot ?? tmpdir(), ".send-tmp");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    tmpPath = join(dir, `${randomBytes(12).toString("hex")}.verified`);
    tmpFd = await open(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
    let total = 0;
    for (;;) {
      const piece = Buffer.allocUnsafe(PIECE);
      const { bytesRead } = await src.read(piece, 0, PIECE, null);
      if (bytesRead === 0) break;
      const slice = piece.subarray(0, bytesRead);
      h.update(slice);
      let off = 0;
      while (off < slice.length) {
        const { bytesWritten } = await tmpFd.write(slice, off, slice.length - off, total + off);
        off += bytesWritten;
      }
      total += bytesRead;
    }
    const actual = h.digest("hex");
    if (actual !== expectedHash) {
      throw new FileDigestMismatchError(path, expectedHash, actual);
    }
    const keptFd = tmpFd;
    const keptPath = tmpPath;
    tmpFd = null;
    tmpPath = null;
    let closed = false;
    return {
      size: total,
      async *stream() {
        let pos = 0;
        for (;;) {
          const piece = Buffer.allocUnsafe(PIECE);
          const { bytesRead } = await keptFd.read(piece, 0, PIECE, pos);
          if (bytesRead === 0) return;
          pos += bytesRead;
          yield piece.subarray(0, bytesRead);
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        await keptFd.close().catch(() => {});
        await rm(keptPath, { force: true }).catch(() => {});
      },
    };
  } catch (e) {
    if (tmpFd !== null) await tmpFd.close().catch(() => {});
    if (tmpPath !== null) await rm(tmpPath, { force: true }).catch(() => {});
    throw e;
  } finally {
    await src.close().catch(() => {});
  }
}
