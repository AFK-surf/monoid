// Each pass starts with one untouched SQLite image. The next three pages
// reopen the same OPFS files, without sharing a running worker or Wasm heap.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export function heldFixture() {
  const dir = new URL("../../client-core/test/fixtures/view-work/", import.meta.url);
  const read = name => gunzipSync(readFileSync(new URL(name, dir)));
  const { me, wsView, sub, dbFile, changelogInitial, chatStation, chatThread } = JSON.parse(read("corpus.json.gz")).scales[0];
  assert.equal(dbFile, "held1.sqlite.gz");
  assert.equal(sub, "s1");
  const stations = wsView.stations.slice(0, 2).map(s => ({ address: wsView.id + "/" + s.id, name: s.name }));
  assert.equal(stations.length, 2);
  return {
    snapshot: read(dbFile), changelogInitial,
    data: { user: { sub, name: me.user.name, email: me.user.email }, workspace: wsView.id, stations,
      station: chatStation, thread: chatThread, draft: "Bring the blue notebook" },
  };
}

// Run only SQLite in this worker. Starting a core before the handover would
// omit its startup reads and the account migration from the measured visit.
async function openSnapshot({ sample, data }) {
  const { default: init } = await import("/sqlite.mjs");
  const sqlite = await init();
  const pool = await sqlite.installOpfsSAHPoolVfs({
    name: "stillfail", directory: "/stillfail-core", initialCapacity: 12,
    preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true,
  });
  try {
    const path = "/account-s1.sqlite3";
    if (sample === "migrate") {
      const bytes = new Uint8Array(await (await fetch("/snapshot.sqlite")).arrayBuffer());
      await pool.importDb(path, bytes);
    }
    const db = new pool.OpfsSAHPoolDb(path);
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE;");
      const counts = ["chat", "entry", "workspace"].map(table => db.selectValue("SELECT count(*) FROM " + table));
      // The corpus's direct link is an existing chat with an agent. Its two
      // visible posts are in the agent transcript, not the entry history.
      const row = db.selectObject(`SELECT session, json_extract(json, '$.title') AS title,
        json_extract(json, '$.agents[0].key') AS agent FROM chat WHERE station = ? AND thread = ?`,
        [data.station, data.thread]);
      const body = db.selectValue("SELECT text FROM slack_said WHERE station = ? AND session = ? ORDER BY i DESC LIMIT 1",
        [data.station, row.agent]);
      const sums = sample === "migrate" ? 0 : db.selectValue("SELECT count(*) FROM chat_marks_sum");
      if (sample.startsWith("chat")) {
        // Give this chat a local, unsent draft. Never touch a chat, message
        // or its metadata, or open the chat before the measured navigation.
        db.exec("INSERT OR REPLACE INTO draft(station, chat, json) VALUES (?, ?, ?)", {
          bind: [data.station, row.session, JSON.stringify({ id: "held-draft", text: data.draft,
            files: [], quotes: [], contentRev: 1, version: 1 })],
        });
      }
      return { ...row, body, counts, sums };
    } finally {
      db.close();
    }
  } finally {
    pool.pauseVfs();
  }
}

export async function prepareVisit(page, origin, state, sample, fixture) {
  const { snapshot, data, changelogInitial } = fixture;
  const first = sample === "migrate";
  if (first) state.files.set("/snapshot.sqlite", ["application/octet-stream", snapshot]);
  state.files.set("/snapshot.mjs", ["text/javascript",
    `onmessage = e => (${openSnapshot})(e.data).then(value => postMessage({ value }), e => postMessage({ error: String(e) }));`]);
  state.files.set("/v1/changelog", ["application/json", JSON.stringify(changelogInitial)]);
  await page.goto(origin + "/seed");
  const row = await page.evaluate(async ({ sample, data }) => {
    // The old worker must have released its handles before SQLite opens the pool.
    await navigator.locks.request("stillfail-core", () => {});
    if (localStorage.getItem("stillfail.signedIn")) throw Error("Unfinished handover");
    if (sample === "migrate") {
      const account = { ...data.user, picture: "", access: "offline-fixture", refresh: "offline-fixture", accessExpires: Date.now() + 86400000 };
      localStorage.setItem("stillfail.signedIn", JSON.stringify([account]));
    }
    sessionStorage.setItem("stillfail.tabWorkspace", data.workspace);
    const worker = new Worker("/snapshot.mjs", { type: "module" });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.value);
        worker.onerror = e => reject(Error(e.message));
        worker.postMessage({ sample, data });
      });
    } finally {
      worker.terminate();
    }
  }, { sample, data });
  state.files.delete("/snapshot.sqlite");
  state.files.delete("/snapshot.mjs");
  assert.deepEqual(state.requests, [], "Core ran during SQLite setup");
  assert.deepEqual(row.counts, [720, 1600, 2], "Incomplete OPFS snapshot");
  assert(first || row.sums > 0, "Missing persisted station summaries");
  assert(row.session && row.title && row.agent && row.body, "Missing held chat or transcript");
  return { ...data, ...row };
}
