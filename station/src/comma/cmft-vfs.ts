// Station-side local_path bridge for CMFT VFS MCP tools (`cft_vfs_write` / `cft_vfs_read`).
// Keeps binary/large file bytes out of LLM tool arguments and tool results by reading/writing
// local files directly on the station while forwarding standard VFS payloads to Cue.
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ToolReply } from "../tools/mcp.ts";

export const CMFT_VFS_MAX_WRITE_BYTES = 8 * 1024 * 1024;
export const CMFT_VFS_MAX_RESULT_BYTES = 12 * 1024 * 1024;

const WRITE_DESC_SUFFIX =
  " Station extension: pass local_path (absolute or relative to the session workspace) instead of content to upload a local file directly as base64 without putting file bytes into model context.";
const READ_DESC_SUFFIX =
  " Station extension: pass local_path (absolute or relative to the session workspace) to decode and save the file directly to disk and return only metadata (avoids returning base64 in model context).";

const WRITE_LOCAL_PATH_PROP = {
  type: "string",
  description:
    "Local file path on this station (absolute or relative to the session workspace) to read and upload as base64. Mutually exclusive with content.",
};
const READ_LOCAL_PATH_PROP = {
  type: "string",
  description:
    "Local file path on this station (absolute or relative to the session workspace) where the decoded VFS file will be saved; returns metadata only.",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorReply(text: string): ToolReply {
  return { content: [{ type: "text", text }], isError: true };
}

function textReply(text: string): ToolReply {
  return { content: [{ type: "text", text }] };
}

export function augmentCmftVfsTool(
  origName: string,
  description: string,
  inputSchema: unknown,
): { description: string; inputSchema: unknown } {
  if (origName !== "cft_vfs_write" && origName !== "cft_vfs_read") {
    return { description, inputSchema };
  }
  const suffix = origName === "cft_vfs_write" ? WRITE_DESC_SUFFIX : READ_DESC_SUFFIX;
  const nextDescription = description.includes("local_path")
    ? description
    : description
      ? `${description}${suffix}`
      : suffix.trimStart();

  const baseSchema = isRecord(inputSchema) ? inputSchema : {};
  const props = isRecord(baseSchema.properties) ? { ...baseSchema.properties } : {};
  props.local_path = origName === "cft_vfs_write" ? WRITE_LOCAL_PATH_PROP : READ_LOCAL_PATH_PROP;

  const nextSchema: Record<string, unknown> = {
    ...baseSchema,
    type: typeof baseSchema.type === "string" ? baseSchema.type : "object",
    properties: props,
  };
  if (origName === "cft_vfs_write" && Array.isArray(baseSchema.required)) {
    const filtered = baseSchema.required.filter((item) => item !== "content");
    if (filtered.length > 0) {
      nextSchema.required = filtered;
    } else {
      delete nextSchema.required;
    }
  }
  return { description: nextDescription, inputSchema: nextSchema };
}

function resolveLocalPath(raw: unknown, workspaceDir: string, toolName: string): { path: string } | { error: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { error: `${toolName}: local_path must be a non-empty string` };
  }
  if (raw.includes("\0")) {
    return { error: `${toolName}: local_path must not contain NUL bytes` };
  }
  const resolved = isAbsolute(raw) ? raw : workspaceDir ? resolve(workspaceDir, raw) : resolve(raw);
  return { path: resolved };
}

function errnoCode(err: unknown): string {
  return err !== null && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : "";
}

async function readLocalFileCapped(filePath: string): Promise<{ bytes: Buffer } | { error: string }> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const st = await stat(filePath);
    if (!st.isFile()) {
      return { error: `cft_vfs_write: local_path is not a regular file: ${filePath}` };
    }
    if (st.size > CMFT_VFS_MAX_WRITE_BYTES) {
      return {
        error: `cft_vfs_write: local_path exceeds 8 MiB limit (${st.size} bytes): ${filePath}`,
      };
    }
    fh = await open(filePath, "r");
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      return { error: `cft_vfs_write: local_path is not a regular file: ${filePath}` };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const want = Math.min(buf.length, CMFT_VFS_MAX_WRITE_BYTES + 1 - total);
      const { bytesRead } = await fh.read(buf, 0, want, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > CMFT_VFS_MAX_WRITE_BYTES) {
        return {
          error: `cft_vfs_write: local_path exceeds 8 MiB limit: ${filePath}`,
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { bytes: Buffer.concat(chunks, total) };
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { error: `cft_vfs_write: local_path not found: ${filePath}` };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { error: `cft_vfs_write: permission denied reading local_path: ${filePath}` };
    }
    if (code === "EISDIR") {
      return { error: `cft_vfs_write: local_path is not a regular file: ${filePath}` };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `cft_vfs_write: cannot read local_path: ${msg}` };
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function decodeStrictBase64(raw: string): Buffer | null {
  const cleaned = raw.replace(/[\r\n\t ]+/g, "");
  if (cleaned.length === 0) return Buffer.alloc(0);
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    return null;
  }
  return Buffer.from(cleaned, "base64");
}

async function writeLocalFileAtomic(filePath: string, bytes: Buffer): Promise<string | null> {
  const parent = dirname(filePath);
  if (parent && parent !== filePath) {
    try {
      await mkdir(parent, { recursive: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `cft_vfs_read: cannot create parent directory for local_path: ${msg}`;
    }
  }
  const tmpPath = join(parent, `.sf-vfs-tmp.${process.pid}.${randomBytes(8).toString("hex")}`);
  try {
    await writeFile(tmpPath, bytes, { flag: "wx" });
    await rename(tmpPath, filePath);
    return null;
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    return `cft_vfs_read: cannot write local_path: ${msg}`;
  }
}

export type CmftVfsInvoke = (
  toolName: string,
  args: Record<string, unknown>,
  maxResultBytes?: number,
) => Promise<ToolReply>;

export async function callCmftVfsTool(
  origName: string,
  args: Record<string, unknown>,
  workspaceDir: string,
  invoke: CmftVfsInvoke,
): Promise<ToolReply> {
  const hasLocalPath = Object.prototype.hasOwnProperty.call(args, "local_path") && args.local_path !== undefined && args.local_path !== null;
  if (!hasLocalPath || (origName !== "cft_vfs_write" && origName !== "cft_vfs_read")) {
    return await invoke(origName, args);
  }

  if (origName === "cft_vfs_write") {
    if (Object.prototype.hasOwnProperty.call(args, "content") && args.content !== undefined && args.content !== null) {
      return errorReply("cft_vfs_write: pass either local_path or content, not both");
    }
    const resolved = resolveLocalPath(args.local_path, workspaceDir, "cft_vfs_write");
    if ("error" in resolved) return errorReply(resolved.error);
    const read = await readLocalFileCapped(resolved.path);
    if ("error" in read) return errorReply(read.error);
    const forwarded: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (k === "local_path" || k === "content" || k === "encoding") continue;
      forwarded[k] = v;
    }
    forwarded.content = read.bytes.toString("base64");
    forwarded.encoding = "base64";
    return await invoke(origName, forwarded);
  }

  // cft_vfs_read with local_path
  const resolved = resolveLocalPath(args.local_path, workspaceDir, "cft_vfs_read");
  if ("error" in resolved) return errorReply(resolved.error);
  try {
    const existing = await stat(resolved.path);
    if (existing.isDirectory()) {
      return errorReply(`cft_vfs_read: local_path is a directory: ${resolved.path}`);
    }
  } catch (err) {
    const code = errnoCode(err);
    if (code && code !== "ENOENT" && code !== "ENOTDIR") {
      const msg = err instanceof Error ? err.message : String(err);
      return errorReply(`cft_vfs_read: cannot inspect local_path: ${msg}`);
    }
  }

  const forwarded: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "local_path") continue;
    forwarded[k] = v;
  }

  const reply = await invoke(origName, forwarded, CMFT_VFS_MAX_RESULT_BYTES);
  if (reply.isError) return reply;

  const textItem = reply.content.find((c): c is { type: "text"; text: string } => c.type === "text");
  if (!textItem) {
    return errorReply("cft_vfs_read: unexpected upstream response format (no text payload); cannot save to local_path");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textItem.text);
  } catch {
    return errorReply("cft_vfs_read: unexpected upstream response format (invalid JSON); cannot save to local_path");
  }
  if (!isRecord(parsed) || typeof parsed.content !== "string") {
    return errorReply("cft_vfs_read: unexpected upstream response format (missing content); cannot save to local_path");
  }
  const encoding = parsed.encoding === undefined ? "text" : parsed.encoding;
  let bytes: Buffer;
  if (encoding === "base64") {
    const decoded = decodeStrictBase64(parsed.content);
    if (decoded === null) {
      return errorReply("cft_vfs_read: upstream returned invalid base64 content; cannot save to local_path");
    }
    bytes = decoded;
  } else if (encoding === "text") {
    bytes = Buffer.from(parsed.content, "utf8");
  } else {
    return errorReply(`cft_vfs_read: unsupported upstream encoding ${JSON.stringify(encoding)}; cannot save to local_path`);
  }

  const writeErr = await writeLocalFileAtomic(resolved.path, bytes);
  if (writeErr !== null) return errorReply(writeErr);

  const summary: Record<string, unknown> = {
    path: typeof parsed.path === "string" ? parsed.path : typeof forwarded.path === "string" ? forwarded.path : "",
    local_path: resolved.path,
    size: bytes.length,
    saved: true,
  };
  if (typeof parsed.mime === "string") summary.mime = parsed.mime;
  if (parsed.file_ref !== undefined) summary.file_ref = parsed.file_ref;
  return textReply(JSON.stringify(summary));
}
