// The station a desktop app carries (pion/app/native/station_own.h runs it where the machine has none): its channel's
// published release for PLATFORM, held to the release's signed words, put in DIR as the app looks for it.
//   app-station.ts DIR darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64 [stable|beta]
//       DIR/station.tar.xz (macOS: its own tar reads it), station.tar.gz (Linux: xz is not on every machine) or
//       station.zip, and station.build beside it. On Linux and Windows DIR is the program's own.
// The release published last, not one of this very revision: the app's jobs do not wait for the station's, and a core
// speaks to a station a release behind (the root AGENTS.md, Checks and compatibility). A release from before stations had
// a door for the app (no stillfail/APP_DOOR in it) is not carried: a stable app takes the test channel's then, and where
// no release has one the app begins at its sign-in page, a warning on the build (STILLFAIL_STATION_REQUIRED=1:
// an error). Anything else that keeps it from being had or trusted fails the build, never an app shipped without it
// unsaid.
// STILLFAIL_RELEASES: where releases are fetched from (default https://app.still.fail/releases).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { verifyFeed } from "../shared/release-signed.ts";

const PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"];
const DOOR = "stillfail/APP_DOOR";
const NONE = "no published release has a door for the app: none carried, so the app begins at its sign-in page";

/// Whether a tar (whole, in memory) holds file `name`: its headers walked.
export function tarHas(tar: Uint8Array, name: string): boolean {
  const text = (at: number, n: number) => Buffer.from(tar.subarray(at, at + n)).toString("latin1").replace(/\0.*$/s, "");
  for (let at = 0; at + 512 <= tar.length; ) {
    const entry = text(at, 100);
    if (entry === "") return false;
    if (entry === name) return true;
    const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size)) return false;
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return false;
}

/// Whether a zip holds file `name`: named in its central directory (each entry's name is there as it is).
export function zipHas(zip: Uint8Array, name: string): boolean {
  const bytes = Buffer.from(zip);
  const want = Buffer.from(name);
  for (let at = bytes.indexOf("PK\u0001\u0002", 0, "latin1"); at >= 0; at = bytes.indexOf("PK\u0001\u0002", at + 4, "latin1")) {
    const n = bytes.readUInt16LE(at + 28);
    if (n === want.length && bytes.subarray(at + 46, at + 46 + n).equals(want)) return true;
  }
  return false;
}

async function getOptional(url: string): Promise<Buffer | null> {
  let why = "";
  for (let tries = 0; tries < 3; tries++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      if (r.status === 404) return null;
      why = `${r.status}`;
    } catch (e) {
      why = String(e);
    }
  }
  throw new Error(`${url}: ${why}`);
}

async function get(url: string): Promise<Buffer> {
  const body = await getOptional(url);
  if (body === null) throw new Error(`${url}: 404`);
  return body;
}

type Had = { build: number; version: string; file: Buffer; tar: Buffer | null };

/// `channel`'s published release for `platform`, held to its signed words; null where it has no door for an app.
async function published(platform: string, channel: string, base: string): Promise<Had | null> {
  const win = platform.startsWith("win32-");
  const beta = channel === "beta";
  const ext = win ? ".zip" : ".tar.gz";
  const feedUrl = `${base}/${beta ? "station-beta.json" : "station.json"}`;
  const mutableUrl = `${base}/${beta ? "beta/" : ""}stillfail-station-${platform}${ext}`;
  const mismatch = () => new Error(`the ${channel} release's ${platform} is not the one its signed words name (one put since: run again)`);
  const digestOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const readFeed = async () => {
    const release = verifyFeed(JSON.parse((await get(feedUrl)).toString("utf8")));
    const said = release.builds[platform];
    if (!said) throw new Error(`the ${channel} release ${release.version} has no ${platform}`);
    return { release, said };
  };
  const archiveUrlFor = (build: number, sha: string) =>
    Number.isSafeInteger(build) && build >= 0 && /^[0-9a-f]{64}$/i.test(sha)
      ? `${base}/station/archive/${beta ? "beta" : "stable"}/${build}-${sha.toLowerCase()}-${platform}${ext}`
      : null;

  let { release, said } = await readFeed();
  let file: Buffer;
  for (let reRead = 0; ; reRead++) {
    const archiveUrl = archiveUrlFor(release.build, said.sha256);
    const archived = archiveUrl ? await getOptional(archiveUrl) : null;
    if (archived !== null) {
      // Immutable archive returned 200: fail closed on mismatch and never fall back to the mutable alias.
      if (digestOf(archived) !== said.sha256.toLowerCase()) throw mismatch();
      file = archived;
      break;
    }
    const mutable = await get(mutableUrl);
    const digest = digestOf(mutable);
    if (digest === said.sha256.toLowerCase()) {
      file = mutable;
      break;
    }
    if (reRead >= 1) throw mismatch();
    const next = await readFeed();
    if (next.release.build < release.build || (next.release.build === release.build && next.said.sha256 === said.sha256)) {
      throw mismatch();
    }
    if (digest === next.said.sha256.toLowerCase()) {
      release = next.release;
      said = next.said;
      file = mutable;
      break;
    }
    release = next.release;
    said = next.said;
  }
  const tar = win ? null : gunzipSync(file, { maxOutputLength: 1 << 30 });
  return (tar ? tarHas(tar, DOOR) : zipHas(file, DOOR)) ? { build: release.build, version: release.version, file, tar } : null;
}

export async function carry(dir: string, platform: string, channel: string, base: string): Promise<string> {
  // (the first stable apps to carry one are built before a stable station with a door is out: the test channel's is, and
  // no app ever goes back to a station older than one it ran, station_own.h)
  const had = (await published(platform, channel, base)) ?? (channel === "stable" ? await published(platform, "beta", base) : null);
  if (!had) return NONE;
  mkdirSync(dir, { recursive: true });
  for (const name of ["station.tar.xz", "station.tar.gz", "station.zip", "station.build"]) rmSync(join(dir, name), { force: true });
  let name = platform.startsWith("win32-") ? "station.zip" : "station.tar.gz";
  let bytes: Uint8Array = had.file;
  if (platform === "darwin-arm64" && had.tar) {
    const xz = spawnSync("xz", ["-6", "-T0", "-c"], { input: had.tar, maxBuffer: 1 << 30 });
    // (no xz on the machine building it: the .tar.gz, larger, reads the same)
    if (xz.status === 0) (name = "station.tar.xz"), (bytes = xz.stdout);
  }
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, "station.build"), `${had.build}\n`);
  return `${name} ${had.version} ${bytes.length} bytes`;
}

if (import.meta.main) {
  const [dir, platform = "", channel = "stable"] = process.argv.slice(2);
  if (!dir || !PLATFORMS.includes(platform) || (channel !== "stable" && channel !== "beta")) {
    console.error(`usage: app-station.ts DIR ${PLATFORMS.join("|")} [stable|beta]`);
    process.exit(2);
  }
  try {
    const said = await carry(dir, platform, channel, process.env.STILLFAIL_RELEASES || "https://app.still.fail/releases");
    // (a stable release never goes out without one: stable.yml)
    if (said === NONE && process.env.STILLFAIL_STATION_REQUIRED === "1") throw new Error(said);
    console.log(`${said === NONE ? "::warning::" : ""}app-station: ${said}`);
  } catch (e) {
    console.error(`app-station: ${(e as Error).message}`);
    process.exit(1);
  }
}
