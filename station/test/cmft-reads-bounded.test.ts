import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CMFT_OPEN_TURN_ID_SQL, CMFT_PENDING_DELIVERIES_SQL } from "../src/comma/cmft.ts";
import { openStore } from "./support/store/fresh.ts";
import { SIZES } from "./support/scale/fixture.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// New CMFT connect SQLite reads must use their named indexes (`deliveries_pending`, `turns_by_end`)
// and return bounded results regardless of total sessions, delivered history, or closed turns.
test("cmft pending deliveries and open turn reads use named indexes and stay bounded at scale", () => {
  const measure = (count: number) => {
    const data = mkdtempSync(join(tmpdir(), "scale-cmft-reads-"));
    dirs.push(data);
    const db = openStore(join(data, "stillfail.db"));
    try {
      const target = "channel:c:comma-scale:cmft:router:target";
      db.exec(`
        INSERT INTO threads(id,surface,channel,thread_ts,created_at) VALUES(1,'chat','CHAT','1',1);
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,running,created_at,last_active_at,ws)
          SELECT 'channel:c:comma-scale:cmft:router:s-'||i,'channel','all','S','pat@example.com','claude','p1','/tmp','tok-'||i,0,i,i,'ws-1' FROM seq;
        INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,running,created_at,last_active_at,ws)
        VALUES('${target}','channel','all','T','pat@example.com','claude','p1','/tmp','tok-t',1,1,1,'ws-1');
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO deliveries(thread,n,session,delivered_at) SELECT 1,i,'${target}',i FROM seq;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO deliveries(thread,n,session,delivered_at) SELECT 1,${count}+i,'channel:c:comma-scale:cmft:router:s-'||i,NULL FROM seq;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<600)
          INSERT INTO deliveries(thread,n,session,delivered_at) SELECT 1,${count * 2}+i,'${target}',NULL FROM seq;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome) SELECT 'closed-'||i,'${target}','message',i,i+1,'done' FROM seq;
        INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome) VALUES('open-older','${target}','message',${count + 10},NULL,NULL);
        INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome) VALUES('open-newest','${target}','message',${count + 20},NULL,NULL);
      `);
      const pendingPlan = (db.prepare(`EXPLAIN QUERY PLAN ${CMFT_PENDING_DELIVERIES_SQL}`).all(target) as { detail: string }[])
        .map((r) => r.detail)
        .join(" | ");
      assert.match(pendingPlan, /SEARCH deliveries USING INDEX deliveries_pending \(session=\?\)/, pendingPlan);
      assert.doesNotMatch(pendingPlan, /\bSCAN\b|\bAUTOMATIC\b/, pendingPlan);

      const turnPlan = (db.prepare(`EXPLAIN QUERY PLAN ${CMFT_OPEN_TURN_ID_SQL}`).all(target) as { detail: string }[])
        .map((r) => r.detail)
        .join(" | ");
      assert.match(turnPlan, /SEARCH turns USING INDEX turns_by_end \(session_key=\? AND ended_at=\?\)/, turnPlan);
      assert.doesNotMatch(turnPlan, /\bSCAN\b|\bAUTOMATIC\b/, turnPlan);

      const pendingRows = db.prepare(CMFT_PENDING_DELIVERIES_SQL).all(target) as { thread: number; n: number }[];
      assert.equal(pendingRows.length, 512, "pending deliveries read stays capped at 512");
      const openTurn = db.prepare(CMFT_OPEN_TURN_ID_SQL).get(target) as { id?: string } | undefined;
      assert.equal(openTurn?.id, "open-newest", "open turn read returns single newest open turn");
    } finally {
      db.close();
    }
  };
  measure(SIZES.one.chats);
  measure(SIZES.three.chats);
});
