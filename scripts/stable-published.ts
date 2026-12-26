// Whether a stable version is out on an app's feed already (still.fail's or monoid's), which a new Publish stable run
// of it would build again (.github/workflows/stable.yml's plan): run before anything is built.
//   node scripts/stable-published.ts <build> [<origin>…]   (default: both clouds)
// Exits 1 naming each feed that has it, 2 when a feed could not be read; 0 when none has it.
//
// A run builds each app anew, so a second run of one version makes other bytes under the names the first published,
// which the cloud serves as never changing (cloud/src/releases.ts isImmutableRelease): Publish stable ran twice for
// 0.1.13817 (2026-12-09), the second over a first whose Windows on ARM64 job had failed, and data centers that kept the
// first's x64 installer served it against the second's feed (FB-138). scripts/release-put.sh refuses such a put; this
// refuses the run before its hours of builds. A release that failed in part is finished by re-running only its failed
// jobs in the run that published the rest (which never builds those again), or by releasing another commit.
export const ORIGINS = ["https://app.still.fail", "https://app.monoid.build"];
/** The apps' own updaters' stable feeds (cloud/src/releases.ts FEEDS: mac, android, win, win-arm64). */
export const FEEDS = ["mac/latest.json", "android/latest.json", "win/latest.json", "win-arm64/latest.json"];

export type Found = { published: string[]; unread: string[] };
export type PublishedOptions = { sleep?: (ms: number) => Promise<void>; maxAttempts?: number };

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)); // timer: retry backoff on transient release feed error

export function parseBuild(raw: string | undefined): number {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) {
    throw new Error(`invalid build: ${raw ?? "(missing)"}`);
  }
  const build = Number(raw);
  if (!Number.isSafeInteger(build) || build <= 0) {
    throw new Error(`invalid build: ${raw}`);
  }
  return build;
}

export function normalizeOrigins(origins: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of origins) {
    if (!raw || raw !== raw.trim() || raw.startsWith("-")) {
      throw new Error(`invalid origin: ${raw || "(empty)"}`);
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`invalid origin: ${raw}`);
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.search || parsed.hash) {
      throw new Error(`invalid origin: ${raw}`);
    }
    const normalized = raw.replace(/\/+$/, "");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function parseArgs(argv: readonly string[]): { build: number; origins: string[] } {
  const usage = "usage: node scripts/stable-published.ts <build> [<origin>…]";
  if (argv.length === 0) throw new Error(usage);
  for (const arg of argv) {
    if (arg.startsWith("-")) throw new Error(`invalid option: ${arg}`);
  }
  const build = parseBuild(argv[0]);
  const origins = argv.length > 1 ? normalizeOrigins(argv.slice(1)) : [...ORIGINS];
  return { build, origins };
}

function parseFeedVersion(parsed: unknown): { versionCode: number | null; versionName: string | null } {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid feed JSON");
  }
  const obj = parsed as { versionCode?: unknown; versionName?: unknown };
  let versionCode: number | null = null;
  if (obj.versionCode !== undefined) {
    if (typeof obj.versionCode === "number" && Number.isSafeInteger(obj.versionCode) && obj.versionCode > 0) {
      versionCode = obj.versionCode;
    } else if (typeof obj.versionCode === "string" && /^[1-9]\d*$/.test(obj.versionCode)) {
      const n = Number(obj.versionCode);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error("invalid feed versionCode");
      versionCode = n;
    } else {
      throw new Error("invalid feed versionCode");
    }
  }
  let versionName: string | null = null;
  if (obj.versionName !== undefined) {
    if (typeof obj.versionName !== "string" || obj.versionName.trim().length === 0) {
      throw new Error("invalid feed versionName");
    }
    versionName = obj.versionName;
  }
  if (versionCode === null && versionName === null) {
    throw new Error("invalid feed JSON: missing versionCode and versionName");
  }
  return { versionCode, versionName };
}

/** Each feed of each origin naming `build` (its versionCode, or versionName 0.1.<build>), and each not read. */
export async function publishedOn(
  build: number,
  origins: readonly string[] = ORIGINS,
  get: typeof fetch = fetch,
  opts: PublishedOptions = {},
): Promise<Found> {
  if (!Number.isSafeInteger(build) || build <= 0) {
    throw new RangeError(`invalid build: ${build}`);
  }
  const sleep = opts.sleep ?? defaultSleep;
  const maxAttempts = opts.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`invalid maxAttempts: ${maxAttempts}`);
  }
  const uniqueOrigins = normalizeOrigins(origins);
  const found: Found = { published: [], unread: [] };
  await Promise.all(uniqueOrigins.flatMap((origin) => FEEDS.map(async (feed) => {
    const url = `${origin}/releases/${feed}`;
    try {
      let answer: Response | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let res: Response;
        try {
          res = await get(url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(20_000) });
        } catch (error) {
          if (attempt === maxAttempts) throw error;
          await sleep(attempt * 500);
          continue;
        }
        // (none of that app there: nothing of it to build again)
        if (res.status === 404) {
          await res.body?.cancel().catch(() => {});
          return;
        }
        if (res.ok) {
          answer = res;
          break;
        }
        await res.body?.cancel().catch(() => {});
        const httpError = new Error(`HTTP ${res.status}`);
        if (attempt === maxAttempts || !RETRY_STATUS.has(res.status)) throw httpError;
        await sleep(attempt * 500);
      }
      const { versionCode, versionName } = parseFeedVersion(await answer!.json());
      if (versionCode === build || versionName === `0.1.${build}`) found.published.push(url);
    } catch (error) {
      found.unread.push(`${url} (${error instanceof Error ? error.message : String(error)})`);
    }
  })));
  found.published.sort();
  found.unread.sort();
  return found;
}

export function verdict(build: number, found: Found): { code: 0 | 1 | 2; said: string } {
  if (found.published.length) {
    return {
      code: 1,
      said: `0.1.${build} is published already on ${found.published.join(", ")}. A new run would build its apps again and ` +
        `put other bytes under the names it published, which are served as never changing. To finish that release, open ` +
        `the run that published it and choose "Re-run failed jobs" (its finished jobs are not built again); else release ` +
        `another commit.`,
    };
  }
  if (found.unread.length) return { code: 2, said: `Could not tell whether 0.1.${build} is published: ${found.unread.join("; ")}` };
  return { code: 0, said: `0.1.${build} is on no app's feed yet` };
}

if (import.meta.main) {
  let parsed: { build: number; origins: string[] };
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("usage: node scripts/stable-published.ts <build> [<origin>…]");
    process.exit(2);
  }
  const { code, said } = verdict(parsed.build, await publishedOn(parsed.build, parsed.origins));
  (code ? console.error : console.log)(code ? `::error::${said}` : said);
  process.exit(code);
}
