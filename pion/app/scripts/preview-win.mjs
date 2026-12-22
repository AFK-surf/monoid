// Restore only the signed preview for this architecture, directly from R2. A new
// object may not be visible through the public cache. Check it even on the first
// release, when release-deltas has no base and never opens the new installer.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { verifySigned } from "../../../shared/release-signed.ts";

const [part, hand, dir] = process.argv.slice(2);
const json = readFileSync(join(hand, "latest.json"));
const feed = JSON.parse(json);
const signed = verifySigned(feed.signed);
const arch = part === "win" ? "x64" : "arm64";
const exe = `stillfail-mbui-${signed.build}-${arch}-win.exe`;
const file = `win/${exe}`;
if (signed.kind !== "stillfail-desktop-win" || !Number.isSafeInteger(signed.build) || signed.file !== exe ||
    feed.versionCode !== signed.build || feed.versionName !== signed.version || feed.file !== file ||
    feed.sha256 !== signed.sha256 || feed.size !== signed.size || feed.deltas !== undefined || feed.raw !== undefined) {
  throw new Error(`invalid signed preview for ${part}`);
}
const names = signed.raw ? [file, file + ".raw.zst"] : [file];
mkdirSync(join(dir, "win"), { recursive: true });
for (const name of names) writeFileSync(join(dir, name + ".staged"), name);
try {
  execFileSync("sh", ["scripts/release-put.sh", "--unstage", dir], { stdio: "inherit" });
} finally {
  // --files deletes the R2 objects named by staging markers. These are permanent.
  for (const name of names) rmSync(join(dir, name + ".staged"));
}
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const [installer, compressed] = names.map(name => readFileSync(join(dir, name)));
if (installer.length !== signed.size || sha(installer) !== signed.sha256) throw new Error("wrong installer");
if (compressed) {
  const raw = zstdDecompressSync(compressed);
  if (raw.length !== signed.raw.size || sha(raw) !== signed.raw.sha256) throw new Error("wrong raw installer");
}
const hashes = [json, installer, ...(compressed ? [compressed] : [])].map(sha).join("\n") + "\n";
if (readFileSync(join(hand, "receipt"), "utf8") !== hashes) throw new Error("preview receipt mismatch");
mkdirSync(join(dir, part, "mbui"), { recursive: true });
writeFileSync(join(dir, part, "mbui/latest.json"), json);
