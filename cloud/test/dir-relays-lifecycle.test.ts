import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { digest } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryRelays } from "../src/directory/relays.ts";
import { MESH_RELAY_TABLES, type MeshRelay } from "../src/mesh-relay-registry.ts";
import { RELAY_TABLES } from "../src/relay-registry.ts";

interface Spies {
  meshChanged: MeshRelay[][];
  sendState: string[];
  tellAll: unknown[];
  relaysChanged: number;
  tell: Array<{ subs: string[]; events: unknown[] }>;
}

function makeHarness(adminSubs: string[] = ["admin-1"]) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(RELAY_TABLES);
  sqlite.exec(MESH_RELAY_TABLES);
  sqlite.exec("CREATE TABLE IF NOT EXISTS live (kind TEXT NOT NULL, key TEXT NOT NULL, gen INTEGER NOT NULL, PRIMARY KEY (kind, key));");

  const exec = (query: string, ...args: unknown[]) => {
    const trimmed = query.trim();
    if (!args.length && trimmed.includes(";")) {
      sqlite.exec(query);
      return { toArray: () => [], rowsWritten: 0 };
    }
    const stmt = sqlite.prepare(query);
    if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
      const rows = stmt.all(...(args as never[])).map((r) => ({ ...(r as Record<string, unknown>) }));
      return { toArray: () => rows, rowsWritten: rows.length };
    }
    const info = stmt.run(...(args as never[]));
    return { toArray: () => [], rowsWritten: Number(info.changes) };
  };

  let inTx = false;
  const ctx = {
    storage: {
      sql: { exec },
      transactionSync<T>(fn: () => T): T {
        if (inTx) return fn();
        inTx = true;
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        } finally {
          inTx = false;
        }
      },
    },
    getWebSockets: () => [],
  } as unknown as DurableObjectState;

  const env = { PUBLIC_ORIGIN: "https://still.fail" } as unknown as ConstructorParameters<typeof DirectoryDb>[1];
  const db = new DirectoryDb(ctx, env);

  const spies: Spies = { meshChanged: [], sendState: [], tellAll: [], tell: [], relaysChanged: 0 };
  const resetSpies = () => {
    spies.meshChanged.length = 0;
    spies.sendState.length = 0;
    spies.tellAll.length = 0;
    spies.tell.length = 0;
    spies.relaysChanged = 0;
  };

  const meshEvents = {
    changed(relays: MeshRelay[]) {
      spies.meshChanged.push(relays);
    },
  } as unknown as ConstructorParameters<typeof DirectoryRelays>[2];

  const host = {
    meshRelays: () => db.meshRelays(),
    sendState: (station: string) => {
      spies.sendState.push(station);
    },
    tellAll: (event: unknown) => {
      spies.tellAll.push(event);
    },
    tell: (subs: Iterable<string>, ...events: unknown[]) => {
      spies.tell.push({ subs: [...subs], events });
    },
    adminSubs: () => [...adminSubs],
    relaysChanged: () => {
      spies.relaysChanged++;
    },
  } as unknown as DirectoryHost;

  const relays = new DirectoryRelays(db, host, meshEvents);
  return { sqlite, db, relays, spies, resetSpies };
}

test("relayRemove clears last-heard memory so a replacement movable relay on the same URL can move without stale 409", async () => {
  const { sqlite, relays } = makeHarness();
  try {
    const urlA = "https://203.0.113.10";
    const urlB = "https://203.0.113.20";

    const tokA = await relays.relayToken("op@example.com", { name: "Relay A", url: urlA });
    const enrolledA = await relays.relayEnrolled(tokA.token, urlA);
    relays.relayPut("op@example.com", { url: urlA, name: "Relay A", move_to: ["203.0.113.20"] });
    const hashA = await digest(enrolledA.secret);
    assert.deepEqual(relays.relayHeard(hashA, "", "203.0.113.10", urlA), { kind: "ok", url: urlA });

    // Remove relay A and enroll a brand-new replacement movable relay at urlA.
    relays.relayRemove(urlA);
    const tokB = await relays.relayToken("op@example.com", { name: "Relay B", url: urlA });
    const enrolledB = await relays.relayEnrolled(tokB.token, urlA);
    relays.relayPut("op@example.com", { url: urlA, name: "Relay B", move_to: ["203.0.113.20"] });
    const hashB = await digest(enrolledB.secret);

    // Relay B has never reported from urlA, so moving to urlB must not fail with stale 409 relay_elsewhere.
    const heard = relays.relayHeard(hashB, "", "203.0.113.20", urlB);
    assert.deepEqual(heard, { kind: "move", fromUrl: urlA, toUrl: urlB, checkedSeq: 0 });
    const committed = relays.relayCommitMove(hashB, heard.fromUrl, heard.toUrl, "203.0.113.20", null, heard.checkedSeq);
    assert.deepEqual(committed, { url: urlB, moved: true });
    assert.deepEqual(relays.relayList().relays.map((r) => r.url), [urlB]);
  } finally {
    sqlite.close();
  }
});

test("relayRemove also revokes pending relay tokens keyed on removed entry URLs", async () => {
  const { sqlite, relays } = makeHarness();
  try {
    const relayUrl = "https://203.0.113.10";
    const entryUrl = "https://entry.example";
    relays.relayPut("op@example.com", { url: relayUrl, name: "Origin" });
    relays.relayPut("op@example.com", { url: entryUrl, name: "Entry", target: relayUrl });

    // Token minted for the entry URL itself (with target null, e.g. promoting or re-enrolling that URL).
    const entryToken = await relays.relayToken("op@example.com", { name: "Entry Reenroll", url: entryUrl });
    assert.equal(relays.relayList().tokens.length, 1);

    relays.relayRemove(relayUrl);
    assert.deepEqual(relays.relayList().relays, []);
    assert.deepEqual(relays.relayList().tokens, []);
    await assert.rejects(() => relays.relayEnrolled(entryToken.token, entryUrl), /invalid_token/);
  } finally {
    sqlite.close();
  }
});

test("relayCommitMove revokes pending relay tokens for toUrl as well as fromUrl", async () => {
  const { sqlite, relays } = makeHarness();
  try {
    const urlA = "https://203.0.113.10";
    const urlB = "https://203.0.113.20";

    const tokA = await relays.relayToken("op@example.com", { name: "Movable", url: urlA });
    const enrolledA = await relays.relayEnrolled(tokA.token, urlA);
    relays.relayPut("op@example.com", { url: urlA, name: "Movable", move_to: ["203.0.113.20"] });
    const hashA = await digest(enrolledA.secret);

    // Unused pending tokens exist for both source and destination URLs before the move commits.
    const staleFrom = await relays.relayToken("op@example.com", { name: "Stale A", url: urlA });
    const staleTo = await relays.relayToken("op@example.com", { name: "Stale B", url: urlB });
    assert.equal(relays.relayList().tokens.length, 2);

    const heard = relays.relayHeard(hashA, "", "203.0.113.20", urlB);
    assert.equal(heard.kind, "move");
    assert.deepEqual(relays.relayCommitMove(hashA, heard.fromUrl, heard.toUrl, "203.0.113.20", null, heard.checkedSeq), {
      url: urlB,
      moved: true,
    });

    assert.deepEqual(relays.relayList().tokens, []);
    await assert.rejects(() => relays.relayEnrolled(staleFrom.token, urlA), /invalid_token/);
    await assert.rejects(() => relays.relayEnrolled(staleTo.token, urlB), /invalid_token/);
    // Moved relay keeps its secret and name intact.
    assert.deepEqual(relays.relayHeard(hashA, "", "203.0.113.20", urlB), { kind: "ok", url: urlB });
    assert.equal(relays.relayList().relays[0]?.name, "Movable");
  } finally {
    sqlite.close();
  }
});

test("relayCommitMove concurrent already-moved branch clears quarantine and notifies once", async () => {
  const { sqlite, relays, spies, resetSpies } = makeHarness();
  try {
    const urlA = "https://203.0.113.10";
    const urlB = "https://203.0.113.20";

    const tok = await relays.relayToken("op@example.com", { name: "Movable", url: urlB });
    const enrolled = await relays.relayEnrolled(tok.token, urlB);
    relays.relayPut("op@example.com", { url: urlB, name: "Movable", move_to: ["203.0.113.10", "203.0.113.20"] });
    const hash = await digest(enrolled.secret);

    // Quarantine urlB, then simulate a concurrent duplicate move commit arriving for urlB.
    relays.relaySetQuarantined([{ url: urlB, quarantined_at: 1_700_000_000 }]);
    assert.equal(relays.relayList().relays[0]?.quarantined_at, 1_700_000_000);

    resetSpies();
    const res = relays.relayCommitMove(hash, urlA, urlB, "203.0.113.20", null, 0);
    assert.deepEqual(res, { url: urlB, moved: false });
    assert.equal(relays.relayList().relays[0]?.quarantined_at, null);
    assert.equal(spies.tellAll.length, 1);

    // A second duplicate commit once healthy emits no broadcast.
    resetSpies();
    const again = relays.relayCommitMove(hash, urlA, urlB, "203.0.113.20", null, 0);
    assert.deepEqual(again, { url: urlB, moved: false });
    assert.equal(spies.tellAll.length, 0);
    assert.equal(spies.sendState.length, 0);
  } finally {
    sqlite.close();
  }
});

test("relayTokenRevoke tells relaysChanged once, without waking stations, users, or mesh watchers", async () => {
  const { sqlite, db, relays, spies, resetSpies } = makeHarness(["admin-1", "admin-2"]);
  try {
    db.run("INSERT INTO live (kind, key, gen) VALUES ('station', 'station-1', 1)");
    await relays.relayToken("op@example.com", { name: "Pending", url: "https://203.0.113.30" });
    const tokenId = (relays.relayList().tokens[0] as unknown as { id: string }).id;

    resetSpies();
    assert.deepEqual(relays.relayTokenRevoke(tokenId), { revoked: true });
    assert.equal(spies.relaysChanged, 1);
    assert.equal(spies.meshChanged.length, 0);
    assert.equal(spies.sendState.length, 0);
    assert.equal(spies.tellAll.length, 0);

    // Revoking an already-gone token emits nothing at all.
    resetSpies();
    assert.deepEqual(relays.relayTokenRevoke(tokenId), { revoked: true });
    assert.equal(spies.tell.length, 0);
    assert.equal(spies.tellAll.length, 0);
    assert.equal(spies.relaysChanged, 0);
    // A relay listed or removed tells it with the stations.
    const enroll = await relays.relayToken("op@example.com", { name: "Listed", url: "https://203.0.113.31" });
    await relays.relayEnrolled(enroll.token, "https://203.0.113.31");
    resetSpies();
    relays.relayRemove("https://203.0.113.31");
    assert.equal(spies.relaysChanged, 1);
    assert.equal(spies.tellAll.length, 1);
  } finally {
    sqlite.close();
  }
});

test("meshRelayRemove broadcasts once on revocation and skips redundant broadcasts on already-revoked nodes", () => {
  const { sqlite, db, relays, spies, resetSpies } = makeHarness(["admin-1"]);
  try {
    const node = "ab".repeat(32);
    const missing = "cd".repeat(32);
    db.run("INSERT INTO live (kind, key, gen) VALUES ('station', 'station-1', 1)");
    db.run(
      "INSERT INTO mesh_relays (node, name, generation, revision, address, revoked, added_at, added_by) VALUES (?, ?, 1, 1, ?, 0, 1000, 'op@example.com')",
      node,
      "Mesh 1",
      JSON.stringify({ id: node, addrs: [{ Ip: "203.0.113.40:4567" }] }),
    );

    assert.throws(() => relays.meshRelayRemove(missing), /mesh_relay_not_found/);

    resetSpies();
    relays.meshRelayRemove(node);
    assert.equal(spies.meshChanged.length, 1);
    assert.deepEqual(spies.sendState, ["station-1"]);
    assert.equal(spies.tellAll.length, 1);
    assert.equal(db.one("SELECT revoked FROM mesh_relays WHERE node = ?", node)?.revoked, 1);

    // Repeat call on already-revoked node succeeds idempotently with zero fleet broadcasts.
    resetSpies();
    relays.meshRelayRemove(node);
    assert.equal(spies.meshChanged.length, 0);
    assert.equal(spies.sendState.length, 0);
    assert.equal(spies.tellAll.length, 0);
    assert.equal(spies.tell.length, 0);
  } finally {
    sqlite.close();
  }
});
