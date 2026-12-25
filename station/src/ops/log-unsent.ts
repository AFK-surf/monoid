// Batches of the station's log on disk, in `<data>/run/log-unsent`, until the cloud takes them: each file a request's
// body as it goes, scrubbed. The Pion station's own (pion/station-host/host_upkeep/src/log_export_unsent.pion, whose head
// says why it is so): the same directory, names and bounds, and either engine sends what the other left. Here a file is
// written for what the launcher or a crash left (`LogExport.sayKept`), so a process killed before its log goes loses
// none of it. A file goes only once the cloud took it or refused it for good: sent twice is fine, lost is not.
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { wall } from "./fibers.ts";

const MOST_FILES = 100;
/// A write a killed process left half done is removed once this old.
const PART_MS = 10 * 60_000;
/// `<ms, 13 digits>-<process's or text's own hex>-<n>-<lines>.json`: names sort as they were written.
const NAME = /^\d{13,}-[0-9a-f]+-\d+-(\d+)\.json$/;

const dirOf = (data: string) => join(data, "run", "log-unsent");
const linesOf = (name: string) => Number(NAME.exec(name)?.[1] ?? 0);
const gone = (path: string) => unlink(path).then(() => true, (e: NodeJS.ErrnoException) => e.code === "ENOENT");

async function listed(data: string): Promise<string[]> {
  return readdir(dirOf(data)).catch(() => []);
}

/// Writes one batch of `lines` lines, named by when they were made (`at`) and their source (`own`, hex): written again
/// for the same it takes its own place. Throws where it cannot be written.
export async function keepUnsent(data: string, batch: { body: string; lines: number; at: number; own: string }, mostLines: number): Promise<void> {
  const name = `${String(Math.max(0, Math.trunc(batch.at))).padStart(13, "0")}-${batch.own}-0-${batch.lines}.json`;
  await mkdir(dirOf(data), { recursive: true, mode: 0o700 });
  // The oldest go until this one fits.
  const names = (await listed(data)).filter((n) => NAME.test(n) && n !== name).sort();
  let lines = names.reduce((sum, n) => sum + linesOf(n), batch.lines);
  for (let left = names.length + 1; names.length > 0 && (lines > mostLines || left > MOST_FILES); left--) {
    const oldest = names.shift()!;
    lines -= linesOf(oldest);
    await gone(join(dirOf(data), oldest));
  }
  const path = join(dirOf(data), name);
  const part = `${path}.${process.pid}.part`;
  try {
    await writeFile(part, batch.body, { mode: 0o600 });
    await rename(part, path);
  } catch (error) {
    await gone(part);
    throw error;
  }
}

/// Logs turned off: nothing is sent, nor kept.
export async function forgetUnsent(data: string): Promise<void> {
  for (const name of await listed(data)) await gone(join(dirOf(data), name));
}

/// Sends the files kept, the oldest first, while `on()`. `send` throws where one is to be tried again, which ends the
/// round; one refused for good it takes as sent. `sent`: those sent whose file could not be removed.
export async function resendUnsent(data: string, on: () => boolean, send: (body: string) => Promise<unknown>, sent: Set<string>): Promise<void> {
  for (const name of (await listed(data)).sort()) {
    if (!on()) return;
    const path = join(dirOf(data), name);
    if (name.endsWith(".part")) {
      const at = await stat(path).then((s) => s.mtimeMs, () => null);
      if (at !== null && wall.now() - at > PART_MS) await gone(path);
      continue;
    }
    // (a read-only disk keeps a file already sent: once a process is enough)
    if (!NAME.test(name) || sent.has(name)) continue;
    const body = await readFile(path, "utf8").catch(() => null);
    if (body === null) continue;
    let whole = false;
    try {
      whole = Array.isArray(JSON.parse(body)?.resourceLogs);
    } catch {}
    if (!on()) return;
    if (whole) await send(body);
    if (!(await gone(path))) sent.add(name);
  }
}
