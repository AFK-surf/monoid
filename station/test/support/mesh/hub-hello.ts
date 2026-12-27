// How a station's `hello` to its workspace's hub is signed and checked (station/src/mesh/hub-client.ts says it).
import { createPublicKey, verify as pqVerify } from "node:crypto";

/// ML-DSA-87 (FIPS 204 / CNSA 2.0) raw public key and signature lengths in bytes.
export const HUB_MLDSA87_PUBLIC_KEY_BYTES = 2592;
export const HUB_MLDSA87_SIGNATURE_BYTES = 4627;

/// Canonical UTF-8 string signed by a station's ML-DSA-87 key over the Hub's challenge nonce.
export function hubHelloSignMessage(nonce: string, station: string, epoch: number, workspaces: string[]): string {
  const ws = [...new Set(workspaces)].sort().join(",");
  return `monoid-hub:v1:${nonce}:${station}:${epoch}:${ws}`;
}

/// RFC 9881 SPKI DER prefix for FIPS 204 / CNSA 2.0 ML-DSA-87 (`id-ml-dsa-87`, 22 bytes + 2592 raw pubkey bytes).
const SPKI_MLDSA87_HEADER = Buffer.from("30820a32300b060960864801650304031303820a2100", "hex");

/// Verifies a raw base64url ML-DSA-87 signature against a raw base64url ML-DSA-87 public key.
export function verifyHubPqSignature(publicKeyB64: string, message: string, signatureB64: string): boolean {
  try {
    const rawPub = Buffer.from(publicKeyB64, "base64url");
    const sig = Buffer.from(signatureB64, "base64url");
    if (rawPub.length !== HUB_MLDSA87_PUBLIC_KEY_BYTES || sig.length !== HUB_MLDSA87_SIGNATURE_BYTES) return false;
    const pub = createPublicKey({ key: Buffer.concat([SPKI_MLDSA87_HEADER, rawPub]), format: "der", type: "spki" });
    return pqVerify(null, Buffer.from(message, "utf8"), pub, sig);
  } catch {
    return false;
  }
}
