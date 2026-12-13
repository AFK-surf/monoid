// Run with node test/browser/opfs-recovery.mjs. Set CHROMIUM_PATH to use a local Chromium executable.
// Interrupt a commit on the web host's SQLite VFS. A new worker must recover the last committed row.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { chromium } from "playwright-core";

async function worker() {
  const { default: init } = await import("/index.mjs");
  const sqlite = await init();
  // The next worker can take this lock only after the writer has stopped.
  await navigator.locks.request("recovery", async () => {
    const pool = await sqlite.installOpfsSAHPoolVfs({ directory: "/recovery" });
    // Only the new first page claims more pages than the file holds. Check again after the writer stops.
    function interrupted() {
      const bytes = pool.exportFile("/test.db");
      const header = new DataView(bytes.buffer);
      const pageSize = header.getUint16(16);
      if (header.getUint32(28) * pageSize <= bytes.length) return;
      const journal = pool.exportFile("/test.db-journal");
      if (journal.length <= 512 || new DataView(journal.buffer).getBigUint64(0) !== 0xd9d505f920a163d7n) {
        throw new Error("expected a hot rollback journal");
      }
      return pageSize;
    }
    if (self.name === "read" && !interrupted()) throw new Error("expected a partial commit before recovery");
    const db = new pool.OpfsSAHPoolDb("/test.db");
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=TRUNCATE; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-4096");
    if (self.name === "read") {
      const rows = db.selectValues("SELECT value FROM keep");
      const tables = db.selectValues("SELECT name FROM sqlite_schema WHERE type='table'");
      const integrity = db.selectValues("PRAGMA integrity_check");
      db.close();
      self.postMessage({ rows, tables, integrity });
      return;
    }

    db.exec("BEGIN IMMEDIATE; CREATE TABLE keep(value); INSERT INTO keep VALUES ('committed'); COMMIT");
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const proto = FileSystemSyncAccessHandle.prototype;
    const write = proto.write;
    proto.write = function (data, options) {
      const written = write.call(this, data, options);
      const pageSize = interrupted();
      if (!pageSize) return written;
      self.postMessage({ written, pageSize });
      // Keep SQLite inside the first page write until the page terminates this worker.
      Atomics.wait(stop, 0, 0, 15000);
      throw new Error("writer was not terminated");
    };
    db.exec("BEGIN IMMEDIATE; UPDATE keep SET value='dirty'; CREATE TABLE incoming(data); INSERT INTO incoming VALUES (zeroblob(32768)); COMMIT");
    throw new Error("commit did not write page one");
  });
}

function run(name) {
  return new Promise((resolve, reject) => {
    const w = new Worker("/worker.mjs", { type: "module", name });
    const timer = setTimeout(() => finish(new Error(name + " worker timed out")), 10000);
    function finish(error, result) {
      clearTimeout(timer);
      w.terminate();
      if (error) reject(error);
      else resolve(result);
    }
    w.onmessage = ({ data }) => finish(data.error && new Error(data.error), data);
    w.onerror = (event) => finish(new Error(event.message));
  });
}

const wasm = import.meta.resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm");
const files = new Map([
  ["/", ["text/html", "<!doctype html>"]],
  ["/worker.mjs", ["text/javascript", `(${worker})().catch(e => postMessage({ error: String(e) }))`]],
  ["/index.mjs", ["text/javascript", readFileSync(new URL("index.mjs", wasm))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL(wasm))]],
]);
const server = createServer((req, res) => {
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, {
    "Content-Type": file[0],
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  }).end(file[1]);
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const cut = await page.evaluate(run, "write");
  assert.ok(cut.pageSize > 0);
  assert.equal(cut.written, cut.pageSize);
  assert.deepEqual(await page.evaluate(run, "read"), { rows: ["committed"], tables: ["keep"], integrity: ["ok"] });
} finally {
  await browser.close();
  server.close();
}
