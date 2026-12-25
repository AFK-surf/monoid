// A relay's self-signature proves its identity, not its workspace membership.
// Only a currently admitted issuing station can grant or revoke that identity.
import { createPublicKey, verify } from "node:crypto";

export type RelayRegistration = {
  scope: string; node: string; issuer: string; generation: number;
  name: string; made_by: string; revoked: number;
};
export type SignedRelayRecord = { body: string; signature: string };
const KEY = /^[0-9a-f]{64}$/;
const DOMAIN = "mesh-relay-registration/v1\0";
export function relayRecordOf(signed: SignedRelayRecord, scope: string, issuers: ReadonlySet<string>): RelayRegistration {
  if (issuers.size > 256 || typeof signed?.body !== "string" || Buffer.byteLength(signed.body) > 16 * 1024
      || typeof signed.signature !== "string" || !/^[0-9a-f]{128}$/i.test(signed.signature)) throw new Error("invalid relay record");
  const record = JSON.parse(signed.body);
  if (record?.scope !== scope || !KEY.test(scope) || !KEY.test(record.node) || !KEY.test(record.issuer) || !issuers.has(record.issuer)
      || !Number.isSafeInteger(record.generation) || record.generation < 1 || !(record.revoked === 0 || record.revoked === 1)
      || typeof record.name !== "string" || record.name.length < 1 || record.name.length > 80
      || typeof record.made_by !== "string" || record.made_by.length > 200) throw new Error("relay record is outside the admitted workspace");
  const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(record.issuer, "hex")]), format: "der", type: "spki" });
  if (!verify(null, Buffer.from(DOMAIN + signed.body), key, Buffer.from(signed.signature, "hex"))) throw new Error("invalid relay issuer signature");
  return record;
}
export function signRelayRecord(record: RelayRegistration, sign: (body: string) => string): SignedRelayRecord {
  const body = JSON.stringify({ scope: record.scope, node: record.node, issuer: record.issuer, generation: record.generation,
    name: record.name, made_by: record.made_by, revoked: record.revoked });
  return { body, signature: sign(DOMAIN + body) };
}
