import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompress, brotliDecompressSync, constants } from "node:zlib";

export function resolveBrotliCacheDir(dir?: string): string | undefined {
  return dir?.trim() || process.env.STILLFAIL_BROTLI_CACHE_DIR?.trim() || undefined;
}

export async function brotliQ11Cached(bytes: Uint8Array, cacheDir?: string): Promise<Buffer> {
  const dir = resolveBrotliCacheDir(cacheDir);
  const path = dir && join(dir, createHash("sha256").update(bytes).digest("hex") + ".q11.br");
  if (path) {
    try {
      const packed = readFileSync(path);
      // A damaged cache must never replace a boot file in a release.
      if (packed.length && brotliDecompressSync(packed, { maxOutputLength: bytes.length || 1 }).equals(bytes)) {
        const now = new Date();
        try { utimesSync(path, now, now); } catch { /* Read-only cache. */ }
        return packed;
      }
    } catch { /* Missing or corrupt entry. */ }
  }
  const packed = await new Promise<Buffer>((resolve, reject) => {
    brotliCompress(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }, (error, result) => error ? reject(error) : resolve(result));
  });
  if (dir && path) {
    const temp = path + ".tmp." + process.pid + "." + randomUUID();
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(temp, packed);
      renameSync(temp, path);
    } catch {
      try { unlinkSync(temp); } catch { /* No temporary file to remove. */ }
    }
  }
  return packed;
}

export function pruneBrotliCache(cacheDir?: string, maxEntries = 32): void {
  const dir = resolveBrotliCacheDir(cacheDir);
  if (!dir) return;
  const entries: { path: string; time: number }[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (name.includes(".q11.br.tmp.")) unlinkSync(path);
      else if (name.endsWith(".q11.br")) entries.push({ path, time: statSync(path).mtimeMs });
    } catch { /* Another writer can move or remove an entry. */ }
  }
  entries.sort((a, b) => b.time - a.time);
  for (const { path } of entries.slice(Math.max(0, maxEntries))) {
    try { unlinkSync(path); } catch { /* Best effort. */ }
  }
}
