import { readdir, realpath, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

const session = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const files = {
  segments: /^\d{16}\.jsonl(?:\.zst)?$/,
  artifacts: /^live-[0-7][0-9A-HJKMNP-TV-Z]{25}\.log$/,
};

/// A MAR session owns its segments and tool logs. The lock, compression
/// scratch files and any directories reached via aliases stay in place.
export async function marFiles(realData: string, id: string): Promise<string[]> {
  if (!session.test(id)) return [];
  const out: string[] = [];
  for (const [part, valid] of Object.entries(files)) {
    const dir = join(realData, "transcripts", "mar", id, part);
    const real = await realpath(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (real !== dir) continue;
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (file.isFile() && valid.test(file.name)) out.push(join(dir, file.name));
    }
  }
  return out.sort();
}

/// A deletion never follows a directory alias or removes unrelated files.
export async function removeMarSession(realData: string, id: string, referenced: () => boolean) {
  if (!session.test(id) || referenced()) return;
  const root = join(realData, "transcripts", "mar", id);
  if (await realpath(root).catch(() => null) !== root) return;
  for (const part of ["segments", "artifacts", ""] as const) {
    const dir = join(root, part);
    if (await realpath(dir).catch(() => null) !== dir) continue;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      const owned = part === "" ? name === ".session.lock" || name === "session.lock"
        : files[part].test(name) || (part === "segments" && /^\d{16}\.jsonl\.zst\.tmp$/.test(name));
      if (owned && !referenced()) await rm(join(dir, name), { force: true });
    }
    if (referenced()) return;
    await rmdir(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") throw e;
    });
  }
}
