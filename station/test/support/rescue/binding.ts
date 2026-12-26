// A station's word for its rescue endpoint, `"stillfail-rescue-bind-v1\0" || stationId || rescueId` signed by the
// station's `<data>/mesh/secret.key` (station/src/rescue/trust.ts signs it and keeps what it vouches for).
import { createPublicKey, verify as edVerify } from "node:crypto";

export const RESCUE_BIND_PREFIX = "stillfail-rescue-bind-v1\0";

// SubjectPublicKeyInfo (SPKI) DER prefix for a raw 32-byte Ed25519 public key.
export const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export function isValidRescueNodeId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw);
}

export function isValidHexSig(raw: unknown): raw is string {
  return typeof raw === "string" && /^[0-9a-f]{128}$/.test(raw);
}

export function rescueBindingPayload(stationId: string, rescueId: string): Buffer {
  return Buffer.from(`${RESCUE_BIND_PREFIX}${stationId}${rescueId}`, "utf8");
}

export function verifyRescueBinding(stationId: string, rescueId: string, sigHex: string): boolean {
  if (!isValidRescueNodeId(stationId) || !isValidRescueNodeId(rescueId) || !isValidHexSig(sigHex)) return false;
  try {
    const pubDer = Buffer.concat([SPKI_ED25519, Buffer.from(stationId, "hex")]);
    const pubKey = createPublicKey({ key: pubDer, format: "der", type: "spki" });
    return edVerify(null, rescueBindingPayload(stationId, rescueId), pubKey, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}
