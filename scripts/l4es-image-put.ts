// Puts one of Monoid's L4ES system images (the output directory of station/l4es/mk-image.sh, or cloud/l4es/mk-relay.sh,
// mk-entry.sh: `<name>` monoid-station by default, monoid-relay, monoid-entry) in the releases bucket: the image under
// its content address, uploaded in parts over R2's S3 API with credentials Cloudflare issues for the `l4es/` prefix
// alone, then its manifest (`l4es/<name>.json`; the station's is what cloud/src/l4es.ts `stationImage` reads), so a
// manifest never names a file not there yet. An image already there (the same build again) is not put again.
//   node scripts/l4es-image-put.ts [--dry-run] <dir> [<name>]
// Needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID, else the token's first account) and the AWS CLI; --dry-run
// checks what it would put and says where, asking Cloudflare nothing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { apiWithRetry, issueR2DeleteCredentials, type Sleep } from "./release-prune.ts";

const BUCKET = "stillfail-releases";
const USAGE = "usage: CLOUDFLARE_API_TOKEN=… node scripts/l4es-image-put.ts [--dry-run] <dir> [<name>]";

export type L4esImageName = "monoid-station" | "monoid-relay" | "monoid-entry";
export type L4esManifest = {
  file: string;
  sha256: string;
  verity: { root_hash: string; salt: string; data_blocks: number };
};

export function parseCli(
  argv: string[],
): { ok: true; dir: string; name: L4esImageName; dryRun: boolean } | { ok: false; error: string } {
  let dryRun = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `unknown flag: ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length === 0) return { ok: false, error: "missing <dir>" };
  if (positional.length > 2) return { ok: false, error: `unexpected extra argument: ${positional[2]}` };
  const dir = positional[0]!;
  const name = positional[1] ?? "monoid-station";
  if (!/^monoid-(station|relay|entry)$/.test(name)) {
    return { ok: false, error: `not one of Monoid's L4ES images: ${name}` };
  }
  return { ok: true, dir, name: name as L4esImageName, dryRun };
}

const isHex64 = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

export function parseManifest(raw: unknown, name: L4esImageName): L4esManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`not a manifest: ${JSON.stringify(raw)}`);
  }
  const obj = raw as { file?: unknown; sha256?: unknown; verity?: unknown };
  const verity = obj.verity && typeof obj.verity === "object" && !Array.isArray(obj.verity)
    ? (obj.verity as { root_hash?: unknown; salt?: unknown; data_blocks?: unknown })
    : null;
  if (
    !isHex64(obj.sha256) ||
    obj.file !== `l4es/${name}-${obj.sha256}.erofs.zst` ||
    !verity ||
    !isHex64(verity.root_hash) ||
    !isHex64(verity.salt) ||
    typeof verity.data_blocks !== "number" ||
    !Number.isSafeInteger(verity.data_blocks) ||
    verity.data_blocks <= 0
  ) {
    throw new Error(`not a manifest: ${JSON.stringify(raw)}`);
  }
  return {
    file: obj.file,
    sha256: obj.sha256,
    verity: { root_hash: verity.root_hash, salt: verity.salt, data_blocks: verity.data_blocks },
  };
}

export async function resolveAccount(
  token: string,
  fetcher: typeof fetch = fetch,
  sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  const answer = await apiWithRetry(fetcher, sleep, token, "/accounts");
  if (!answer.ok) {
    await answer.body?.cancel().catch(() => {});
    throw new Error(`/accounts: HTTP ${answer.status}`);
  }
  const body = (await answer.json()) as { result?: { id?: unknown }[] };
  const id = body?.result?.[0]?.id;
  if (typeof id !== "string" || !id) throw new Error("no Cloudflare account found for token");
  return id;
}

export function objectExists(runHead: () => void): boolean {
  try {
    runHead();
    return true;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
    if (e?.code === "ENOENT") throw err;
    const stderr = typeof e?.stderr === "string" ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString("utf8") : "";
    const msg = `${e?.message ?? ""}\n${stderr}`;
    if (/\b404\b|\bNot Found\b|\bNoSuchKey\b/i.test(msg)) return false;
    if (stderr.trim()) throw new Error(`head-object failed: ${stderr.trim()}`);
    throw err;
  }
}

async function main(argv: string[]): Promise<void> {
  const parsed = parseCli(argv);
  if (!parsed.ok) {
    console.error(`l4es-image-put: ${parsed.error}`);
    console.error(USAGE);
    process.exit(2);
  }
  const { dir, name, dryRun } = parsed;
  const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
  if (!token && !dryRun) {
    console.error(USAGE);
    process.exit(2);
  }
  const manifestPath = path.join(dir, `${name}.json`);
  const manifest = parseManifest(JSON.parse(readFileSync(manifestPath, "utf8")), name);
  const image = path.join(dir, path.basename(manifest.file));
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(image)) {
    const buf = chunk as Buffer;
    hash.update(buf);
    size += buf.length;
  }
  if (size !== statSync(image).size) throw new Error(`${image}: file size changed while hashing`);
  const got = hash.digest("hex");
  if (got !== manifest.sha256) throw new Error(`${image}: sha256 ${got}, the manifest says ${manifest.sha256}`);
  if (dryRun) {
    console.log(`would put ${image} (${size} bytes) at ${manifest.file}, then l4es/${name}.json: ${JSON.stringify(manifest)}`);
    process.exit(0);
  }

  const account = process.env.CLOUDFLARE_ACCOUNT_ID || (await resolveAccount(token));
  const issued = await issueR2DeleteCredentials(fetch, token, account, BUCKET, ["l4es/"], "permission-only");
  if (!issued) throw new Error("Cloudflare issued no R2 credentials for l4es/");
  const env = {
    ...process.env,
    AWS_ACCESS_KEY_ID: issued.creds.accessKeyId,
    AWS_SECRET_ACCESS_KEY: issued.creds.secretAccessKey,
    AWS_SESSION_TOKEN: issued.creds.sessionToken,
    AWS_DEFAULT_REGION: "auto",
  };
  const endpoint = `https://${account}.r2.cloudflarestorage.com`;
  const s3 = (...args: string[]) => execFileSync("aws", ["s3", ...args, "--endpoint-url", endpoint, "--only-show-errors"], { env, stdio: "inherit" });
  const there = objectExists(() => {
    execFileSync("aws", ["s3api", "head-object", "--bucket", BUCKET, "--key", manifest.file, "--endpoint-url", endpoint], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  });
  if (!there) s3("cp", image, `s3://${BUCKET}/${manifest.file}`, "--content-type", "application/zstd");
  s3("cp", manifestPath, `s3://${BUCKET}/l4es/${name}.json`, "--content-type", "application/json");
  console.log(`${there ? "kept" : "put"} ${manifest.file}; l4es/${name}.json names it`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    console.error(`l4es-image-put: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
