import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A pending proposal written before the agent tool was retired. Only the fixture
// writes the old entry. The real member routes must read and resolve it.
export function seedProposal(data: string, thread: number, proposer: string, fields: { name: string; note?: string; refs?: string[] }) {
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    const at = Date.now();
    const ts = (at / 1000).toFixed(6);
    const proposal = { id: randomUUID(), proposer, status: "pending", ...fields };
    const row = db.prepare(`
      INSERT INTO entries(thread, n, ts, kind, author_kind, author, text, proposal, at)
      SELECT ?, COALESCE(MAX(n), 0) + 1, ?, 'message', 'agent', ?, ?, ?, ?
      FROM entries WHERE thread = ? RETURNING n
    `).get(thread, ts, proposer, fields.name, JSON.stringify(proposal), at, thread) as { n: number };
    return { n: row.n, ts };
  } finally {
    db.close();
  }
}
