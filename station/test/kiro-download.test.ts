// How much of the Kiro CLI's package its own installer has downloaded (src/updates/kiro-download.ts): the directory it
// makes for it (one not there before), the file in it its manifest names and the size it gives, looked at as the
// updates' clock says.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { kiroPlaces, kiroStagingNow, watchKiroDownload } from "../src/updates/kiro-download.ts";

/// Looks every 20 ms until `f` holds: a real socket's answer has no event here.
async function until(f: () => boolean, signal: AbortSignal) {
  while (!f()) await sleep(20, undefined, { signal });
}

async function manifestServer(t: { after: (f: () => void) => void }): Promise<string> {
  const server: Server = createServer((req, res) => {
    if (req.url !== "/manifest.json") return void res.writeHead(404).end();
    const packages = [
      { download: "3.10.2/kirocli-x86_64-linux.zip", size: 1000 },
      { download: "3.10.2/kirocli-x86_64-linux-musl.zip", size: 2000 },
    ];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "3.10.2", packages }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/manifest.json`;
}

test("where the installer makes its download directory", () => {
  assert.deepEqual(kiroPlaces({ TMPDIR: "/t", HOME: "/h" }), ["/t"]);
  assert.deepEqual(kiroPlaces({ HOME: "/h" }), ["/tmp", "/h"]);
  assert.deepEqual(kiroPlaces({}), ["/tmp"]);
});

test("how much of the package is in is said as its file grows in the installer's new directory, until it is whole", async (t) => {
  const manifest = await manifestServer(t);
  const place = realpathSync(mkdtempSync(join(tmpdir(), "stillfail-kiro-")));
  // One a run before left: not this one's.
  const old = join(place, "kiro-cli-install-old");
  mkdirSync(old);
  writeFileSync(join(old, "kirocli-x86_64-linux.zip"), Buffer.alloc(900));
  const before = await kiroStagingNow([place]);
  assert.deepEqual([...before], [old]);

  const said: [string, number, number][] = [];
  let due: (() => void) | null = null;
  const stop = watchKiroDownload({
    manifest,
    places: [place],
    before,
    after: (ms, f) => {
      assert.equal(ms, 500);
      due = f;
      return () => (due = null);
    },
    said: (version, got, total) => said.push([version, got, total]),
  });
  t.after(stop);
  // Nothing of this run's yet.
  await until(() => due !== null, t.signal);
  assert.deepEqual(said, []);

  const dir = join(place, "kiro-cli-install-AbC123");
  mkdirSync(dir);
  writeFileSync(join(dir, "kirocli-x86_64-linux-musl.zip"), Buffer.alloc(500));
  let look = due!;
  due = null;
  look();
  await until(() => said.length === 1, t.signal);
  assert.deepEqual(said[0], ["3.10.2", 500, 2000]);

  writeFileSync(join(dir, "kirocli-x86_64-linux-musl.zip"), Buffer.alloc(2000));
  await until(() => due !== null, t.signal);
  look = due!;
  due = null;
  look();
  await until(() => said.length === 2, t.signal);
  assert.deepEqual(said[1], ["3.10.2", 2000, 2000]);
  // Whole: looked at no more.
  assert.equal(due, null);
});

test("stopped, it looks no more", async (t) => {
  const manifest = await manifestServer(t);
  const place = realpathSync(mkdtempSync(join(tmpdir(), "stillfail-kiro-")));
  let due: (() => void) | null = null;
  const stop = watchKiroDownload({
    manifest,
    places: [place],
    before: new Set(),
    after: (_ms, f) => {
      due = f;
      return () => (due = null);
    },
    said: () => assert.fail("nothing to say"),
  });
  await until(() => due !== null, t.signal);
  stop();
  assert.equal(due, null);
});
