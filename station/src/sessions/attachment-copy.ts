// Each attachment owns its copy, even when several files have the same name in one second. Claim the name as it is
// copied, so overlapping posts cannot replace each other's files either.
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { cloneFile } from "../ops/clone.ts";
import { iso } from "../read/transcript.ts";

export function copyAttachment(source: string, dir: string, name: string, now: number): Promise<string> {
  return claimed(dir, name, now, (into) => cloneFile(source, into, { excl: true }));
}

/// The same, copied from a file already open (a guest's chat's, opened as it was checked: conversations.ts `attach`).
export function copyOpenedAttachment(source: FileHandle, dir: string, name: string, now: number): Promise<string> {
  return claimed(dir, name, now, async (into) => {
    const to = await open(into, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      // (50 MB at most, as an attachment is: read whole off the main thread, then written)
      await to.writeFile(await source.readFile());
    } finally {
      await to.close();
    }
  });
}

async function claimed(dir: string, name: string, now: number, copy: (into: string) => Promise<unknown>): Promise<string> {
  const stamp = iso(now).slice(0, 19).replace(/[:.]/g, "-");
  const safe = Array.from(name)
    .map((c) => (c === "\\" || c === "/" || c.codePointAt(0)! < 0x20 ? "_" : c))
    .join("");
  for (let n = 1; ; n++) {
    const into = join(dir, `${stamp}${n === 1 ? "" : `-${n}`}-${safe}`);
    try {
      await copy(into);
      return into;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}
