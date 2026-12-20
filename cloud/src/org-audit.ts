// One enterprise org's audit log, on an object of its own (named by the org's id), off the Directory's storage: what
// grows with every change an org's people make never holds the Directory's answers behind its output gate. The
// Directory writes each event into its outbox in the same transaction as the change it records (directory/orgs.ts
// `#audit`), and delivers it here as it delivers to accounts and stations (in order, again until it gets there): an
// event is kept once by its id however often it comes.
import { DurableObject } from "cloudflare:workers";
import type { Delivery } from "./directory/types";
import type { Env } from "./env";
import { OrgAuditStore, type OrgAuditQuery } from "./org-audit-store";
export { AUDIT_PAGE_MOST, AUDIT_EXPORT_MOST, type OrgAuditQuery } from "./org-audit-store";

export class OrgAudit extends DurableObject<Env> {
  #store: OrgAuditStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new OrgAuditStore(ctx.storage);
  }

  deliver(org: string, body: Delivery) {
    return this.#store.deliver(org, body);
  }

  list(query: OrgAuditQuery) {
    return this.#store.list(query);
  }

  exportEvents(query: OrgAuditQuery, format: "jsonl" | "csv", most?: number) {
    return this.#store.exportEvents(query, format, most);
  }
}
