// Puts the Monoid station's L4ES system image (station/l4es/mk-image.sh's output directory) in the releases bucket:
// the image under its content address, uploaded in parts over R2's S3 API with credentials Cloudflare issues for the
// `l4es/` prefix alone, then the manifest naming it (`l4es/monoid-station.json`, cloud/src/l4es.ts `stationImage`),
// so the manifest never names a file not there yet. An image already there (the same build again) is not put again.
//   node scripts/l4es-image-put.ts [--dry-run] <dir>
// Needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID, else the token's first account) and the AWS CLI; --dry-run
// checks what it would put and says where, asking Cloudflare nothing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { issueR2DeleteCredentials } from "./release-prune.ts";

const BUCKET = "stillfail-releases";
const dryRun = process.argv.includes("--dry-run");
const dir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";
const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
if (!dir || (!token && !dryRun)) throw new Error("usage: CLOUDFLARE_API_TOKEN=… node scripts/l4es-image-put.ts [--dry-run] <dir>");
const manifest = JSON.parse(readFileSync(path.join(dir, "monoid-station.json"), "utf8")) as { file: string; sha256: string };
if (!/^l4es\/monoid-station-[0-9a-f]{64}\.erofs\.zst$/.test(manifest.file) || !manifest.file.includes(manifest.sha256)) throw new Error(`not a manifest: ${JSON.stringify(manifest)}`);
const image = path.join(dir, path.basename(manifest.file));
const hash = createHash("sha256");
for await (const chunk of createReadStream(image)) hash.update(chunk as Buffer);
const got = hash.digest("hex");
if (got !== manifest.sha256) throw new Error(`${image}: sha256 ${got}, the manifest says ${manifest.sha256}`);
if (dryRun) {
  console.log(`would put ${image} (${statSync(image).size} bytes) at ${manifest.file}, then l4es/monoid-station.json: ${JSON.stringify(manifest)}`);
  process.exit(0);
}

let account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
if (!account) {
  const answer = await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } });
  account = ((await answer.json()) as { result?: { id: string }[] }).result?.[0]?.id ?? "";
}
const issued = await issueR2DeleteCredentials(fetch, token, account, BUCKET, ["l4es/"], "permission-only");
if (!issued) throw new Error("Cloudflare issued no R2 credentials for l4es/");
const env = { ...process.env, AWS_ACCESS_KEY_ID: issued.creds.accessKeyId, AWS_SECRET_ACCESS_KEY: issued.creds.secretAccessKey, AWS_SESSION_TOKEN: issued.creds.sessionToken, AWS_DEFAULT_REGION: "auto" };
const s3 = (...args: string[]) => execFileSync("aws", ["s3", ...args, "--endpoint-url", `https://${account}.r2.cloudflarestorage.com`, "--only-show-errors"], { env, stdio: "inherit" });
const there = (() => {
  try {
    execFileSync("aws", ["s3api", "head-object", "--bucket", BUCKET, "--key", manifest.file, "--endpoint-url", `https://${account}.r2.cloudflarestorage.com`], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
if (!there) s3("cp", image, `s3://${BUCKET}/${manifest.file}`, "--content-type", "application/zstd");
s3("cp", path.join(dir, "monoid-station.json"), `s3://${BUCKET}/l4es/monoid-station.json`, "--content-type", "application/json");
console.log(`${there ? "kept" : "put"} ${manifest.file}; l4es/monoid-station.json names it`);
