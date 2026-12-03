// Run the launcher protocol without mesh or an agent runtime.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const binary = process.argv[2];
const data = await mkdtemp(join(tmpdir(), "host-life-"));
const active = new Set();
const cli = async (...args) => (await run(binary, [...args, "--data", data], { timeout: 5000 })).stdout.trim();

async function start() {
  const listeners = [];
  try {
    for (let i = 0; i < 2; i++) {
      const s = createServer();
      listeners.push(s);
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
    }
    const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-fds", "3,4,5"], {
      stdio: ["ignore", "ignore", "inherit", ...listeners.map(s => s._handle.fd), "pipe"],
    });
    const ended = once(child, "exit");
    const peer = { child, ended };
    active.add(peer);
    const fd = child.stdio[5];
    const lines = createInterface({ input: fd })[Symbol.asyncIterator]();
    return {
      child, ended,
      send(message) { fd.write(JSON.stringify(message) + "\n"); },
      async next(key) {
        for (;;) {
          const { value, done } = await lines.next();
          if (done) break;
          const message = JSON.parse(value);
          if (Object.hasOwn(message, key)) return message[key];
        }
        throw new Error("control channel ended before " + key);
      },
    };
  } finally {
    for (const s of listeners) s.close();
  }
}

try {
  const ids = await Promise.all(Array.from({ length: 4 }, () => cli("id")));
  const path = join(data, "mesh", "secret.key");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const seed = await readFile(path);
  assert.equal(seed.length, 32);
  const key = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
  const expected = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  assert.ok(ids.every(id => id === expected));

  await writeFile(join(data, "BUILD"), "");
  const a = await start();
  assert.equal(await a.next("ready"), true);
  assert.equal(await a.next("serving"), "admin");
  assert.match(await cli("status"), /0\.1\.0/);
  const snapshot = JSON.parse(await cli("heap", "--json")).path;
  assert.equal(JSON.parse(await readFile(snapshot)).pid, a.child.pid);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  assert.equal(await cli("channel", "beta"), "beta");
  assert.equal(await cli("channel"), "beta");

  const carry = { "live.plans": [["a", 3]], "live.tails": [1], vault: { queued: [] } };
  a.send({ op: "carried", carried: carry });
  const b = await start();
  assert.equal(await b.next("taking"), true);
  a.send({ op: "handover" });
  assert.deepEqual(await a.next("carry"), carry);
  assert.deepEqual(await a.ended, [0, null]);
  b.send({ op: "carried", carried: carry });
  assert.equal(await b.next("serving"), "admin");
  b.send({ op: "drain" });
  assert.equal(await b.next("drained"), "idle");
  b.send({ op: "handover" });
  assert.deepEqual(await b.next("carry"), carry);
  assert.deepEqual(await b.ended, [0, null]);
} finally {
  for (const { child, ended } of active) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  }
  await rm(data, { recursive: true, force: true });
}
