// The relay records a station keeps. How one is signed and read is test/support/mesh/relay-records.ts's, given on here.
import type { DatabaseSync } from "node:sqlite";
import { RELAY_RECORD_TABLE } from "../store/mesh-schema.ts";
import { type SignedRelayRecord, relayRecordOf } from "../../test/support/mesh/relay-records.ts";

export { type SignedRelayRecord, relayRecordOf, signRelayRecord } from "../../test/support/mesh/relay-records.ts";

export class RelayRecords {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; db.exec(RELAY_RECORD_TABLE); }
  take(signed: SignedRelayRecord, scope: string, issuers: ReadonlySet<string>): boolean {
    const record = relayRecordOf(signed, scope, issuers);
    // Admission and its bounded capacity decision are one writer transaction.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const old = this.db.prepare("SELECT issuer,generation FROM mesh_relay_records WHERE scope=? AND node=?").get(scope, record.node);
      if (old && old.issuer !== record.issuer) throw new Error("relay identity already has another issuer");
      if (!old) {
        const count = this.db.prepare("SELECT COUNT(*) AS n FROM mesh_relay_records WHERE scope=?").get(scope)!;
        if (Number(count.n) >= 256) throw new Error("too many relay identities in this scope");
      }
      const result = this.db.prepare(`INSERT INTO mesh_relay_records(scope,node,issuer,generation,body,signature) VALUES(?,?,?,?,?,?)
        ON CONFLICT(scope,node) DO UPDATE SET generation=excluded.generation,body=excluded.body,signature=excluded.signature
        WHERE mesh_relay_records.issuer=excluded.issuer AND mesh_relay_records.generation<excluded.generation`)
        .run(scope, record.node, record.issuer, record.generation, signed.body, signed.signature);
      this.db.exec("COMMIT");
      return Number(result.changes) === 1;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
}
