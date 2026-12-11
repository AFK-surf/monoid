// What an Antigravity CLI keeps of one conversation in a profile's home (its `--gemini-dir`'s `antigravity-cli/`), said
// once for whatever carries, archives, brings in or lets it go: its database and what SQLite keeps beside it, its
// annotations, its brain, and what of the brain the CLI makes again. A conversation goes where its session goes: away
// with the session deleted (sessions/lifecycle.ts `deleteSession`), once the session went on in another
// (`packLeftSegments`, sessions/cold.ts `dropLeftAgy`: all but its scratch), from the home it was brought in from
// (agy.ts `agyBringIn`), what is made again of it once archived (replica/cloud-archive.ts `dropDerivedCaches`), and a
// text-only one's that nothing names (ops/storage.ts `relieveAgyOrphans`, each round of archive upkeep and on a low
// disk). Pion's is station_drivers `agy_kept`; both are held to
// `station/test/fixtures/agy-kept.json`.
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { within } from "../ops/paths.ts";
import { walkBounded } from "../ops/walk.ts";
import { sharedTranscripts } from "../read/transcript.ts";
import { withLock } from "../sessions/archive.ts";

/// Where a profile's home keeps its Antigravity CLI's own files.
export const AGY_CLI = ["agy", ".gemini", "antigravity-cli"] as const;
export const agyCli = (home: string) => join(home, ...AGY_CLI);
/// What SQLite keeps beside a conversation's database.
export const AGY_DB_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
/// What of a conversation's brain no copy keeps (replica/AGENTS.md): what Antigravity makes again, and its scratch.
export const AGY_DERIVED = [join(".system_generated", "steps"), join(".system_generated", "logs", "chunks"), "scratch"] as const;
/// What of `AGY_DERIVED` Antigravity makes again itself: let go of an archived conversation with no backup target.
export const AGY_REMADE = [join(".system_generated", "steps"), join(".system_generated", "logs", "chunks")] as const;
/// Where an agent of the conversation keeps its own work in its brain, which a later turn of its session may still use
/// by its path: it goes only with its session (`deleteSession`), or into a sealed cloud archive's let go with the rest.
/// Letting it go by age is a product decision not taken.
export const AGY_SCRATCH = "scratch";
/// A conversation's id as the CLI makes it: only such an id's files are ever let go.
export const AGY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/// An id that is one path segment of its own (a conversation brought from another station may have been named so).
const ONE_SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/;

export type AgyKept = {
  /// The database, then its `-wal`, `-shm` and `-journal`.
  db: string[];
  annotations: string;
  brain: string;
  /// The parts of `brain` no copy keeps (`AGY_DERIVED`, its scratch with them).
  derived: string[];
  /// The parts of `brain` the CLI makes again itself (`AGY_REMADE`).
  remade: string[];
  /// The agent's own work in `brain`.
  scratch: string;
};

/// Conversation `id`'s files in profile home `home`; null for an id that is not one path segment.
export function agyKept(home: string, id: string): AgyKept | null {
  if (!ONE_SEGMENT.test(id) || id === "." || id === "..") return null;
  const cli = agyCli(home);
  const brain = join(cli, "brain", id);
  return {
    db: AGY_DB_SUFFIXES.map((s) => join(cli, "conversations", `${id}.db${s}`)),
    annotations: join(cli, "annotations", `${id}.pbtxt`),
    brain,
    derived: AGY_DERIVED.map((d) => join(brain, d)),
    remade: AGY_REMADE.map((d) => join(brain, d)),
    scratch: join(brain, AGY_SCRATCH),
  };
}

/// The homes a conversation may be kept in on this station: the profiles' (`first`'s first), then every other under
/// `<data>/homes` that has an Antigravity CLI (a profile removed since, a login lent once), each once by its real path.
export async function agyHomes(dataDir: string, profileHomes: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = async (home: string) => {
    const real = await realpath(home).catch(() => null);
    if (real === null || seen.has(real)) return;
    seen.add(real);
    out.push(home);
  };
  for (const home of profileHomes) await add(home);
  const homes = join(dataDir, "homes");
  for (const name of (await readdir(homes).catch(() => [] as string[])).sort()) {
    if (name.startsWith(".")) continue;
    const home = join(homes, name);
    const st = await lstat(agyCli(home)).catch(() => null);
    if (st !== null && st.isDirectory()) await add(home);
  }
  return out;
}

/// When anything of `kept` was last written (its database files, annotations and the brain directory's own entry): null
/// where none of it is there.
export async function agyLastWritten(kept: AgyKept): Promise<number | null> {
  let at: number | null = null;
  for (const p of [...kept.db, kept.annotations, kept.brain]) {
    const st = await lstat(p).catch(() => null);
    if (st !== null) at = Math.max(at ?? 0, st.mtimeMs);
  }
  return at;
}

/// Whether nothing of `kept` is there but its scratch (none at all included): nothing left of it to let go but with its
/// session.
export async function agyOnlyScratch(kept: AgyKept): Promise<boolean> {
  for (const p of [...kept.db, kept.annotations]) if ((await lstat(p).catch(() => null)) !== null) return false;
  const names = await readdir(kept.brain).catch(() => [] as string[]);
  return names.every((n) => join(kept.brain, n) === kept.scratch);
}

/// What of `kept` is there, let go, never through a link nor outside the real data directory `realData`: all of it, or
/// all but its scratch (`keepScratch`). The bytes let go.
export async function agyLetGo(kept: AgyKept, realData: string, opts: { keepScratch?: boolean } = {}): Promise<number> {
  const paths = [...kept.db, kept.annotations, kept.brain];
  let freed = 0;
  for (const p of paths) {
    const st = await lstat(p).catch(() => null);
    if (st === null || st.isSymbolicLink()) continue;
    const real = await realpath(p).catch(() => null);
    if (real === null || !within(real, realData)) continue;
    if (st.isDirectory() && p === kept.brain && opts.keepScratch) {
      // (the brain but its scratch: what else is in it goes, the directory stays for the scratch to go later)
      for (const name of await readdir(p).catch(() => [] as string[])) {
        const child = join(p, name);
        if (child === kept.scratch) continue;
        freed += await removed(child);
      }
      continue;
    }
    freed += await removed(p);
  }
  return freed;
}

/// A path's blocks, then the path removed (a directory whole). Never through a link.
async function removed(path: string): Promise<number> {
  const st = await lstat(path).catch(() => null);
  if (st === null) return 0;
  let bytes = blocks(st);
  if (st.isDirectory()) {
    await walkBounded(path, (e) => {
      if (e.stats !== null) bytes += blocks(e.stats);
    }, { stat: true, maxEntries: 2_000_000, maxDepth: 256, maxDurationMs: 60_000 });
  }
  await rm(path, { recursive: true, force: true });
  return bytes;
}

const blocks = (st: { blocks?: number | bigint; size: number | bigint }) =>
  st.blocks !== undefined && Number(st.blocks) >= 0 ? Number(st.blocks) * 512 : Number(st.size);

/// `f` under the station's one lock of its Antigravity conversations (`<data>/transcripts/agy`), held by whatever brings
/// one in or lets one go, so a conversation is never let go while it is brought in, nor brought in half gone.
export async function withAgyLock<T>(dataDir: string, f: () => Promise<T>): Promise<T> {
  const dir = sharedTranscripts(dataDir, "agy");
  await mkdir(dir, { recursive: true });
  return await withLock(dir, f);
}
