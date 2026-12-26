// The transcript manifest a station's own copy keeps: a root of up to 256 leaves, each the chunks whose hash begins with
// its two hex digits, canonical JSON named by the SHA-256 of its bytes. As the last station on Node encoded it.
//   root {"v":1,"buckets":{"00":"<leaf hash>",...}}, leaf {"v":1,"files":{"<chunk hash>":<stored bytes>,...}}
import { createHash } from "node:crypto";

export type EncodedManifest = { rootHash: string; rootBytes: Buffer; leaves: Map<string, { bucket: string; bytes: Buffer }> };

const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export function encodeTranscriptManifest(files: Record<string, number>): EncodedManifest {
  const grouped = new Map<string, string[]>();
  // (sorted whole, so each leaf's entries and the leaves come in order)
  for (const hash of Object.keys(files).sort()) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`invalid transcript chunk hash: ${hash}`);
    const bucket = hash.slice(0, 2);
    let list = grouped.get(bucket);
    if (list === undefined) grouped.set(bucket, (list = []));
    list.push(`"${hash}":${files[hash]}`);
  }
  const leaves = new Map<string, { bucket: string; bytes: Buffer }>();
  const buckets: string[] = [];
  for (const [bucket, list] of grouped) {
    const bytes = Buffer.from(`{"v":1,"files":{${list.join(",")}}}`);
    const hash = sha256Hex(bytes);
    leaves.set(hash, { bucket, bytes });
    buckets.push(`"${bucket}":"${hash}"`);
  }
  const rootBytes = Buffer.from(`{"v":1,"buckets":{${buckets.join(",")}}}`);
  return { rootHash: sha256Hex(rootBytes), rootBytes, leaves };
}
