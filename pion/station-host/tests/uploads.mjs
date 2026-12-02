// A file sent as the app sends one (POST /admin-api/uploads, hub.ts `saveUpload`): taken whole past the 1 MiB of a
// JSON body, kept in the uploads under its name made safe, refused past 50 MiB.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2];
const data = await mkdtemp(join(tmpdir(), "host-up-"));

const post = (port, path, body) => new Promise((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-length": body.length } }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d));
    res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(body);
});

const listeners = [];
for (let i = 0; i < 2; i++) {
  const s = createServer();
  listeners.push(s);
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
}
await writeFile(join(data, "BUILD"), "");
const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-fds", "3,4,5"], {
  stdio: ["ignore", "ignore", "inherit", ...listeners.map((s) => s._handle.fd), "pipe"],
  env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1" },
});
for (const s of listeners) s.close();
const ended = once(child, "exit");
const control = child.stdio[5];
const lines = createInterface({ input: control })[Symbol.asyncIterator]();
try {
  let port = 0;
  while (port === 0) {
    const { value, done } = await lines.next();
    if (done) throw new Error("control channel ended before the agents' door opened");
    const m = JSON.parse(value);
    if (m.serving === "mcp") port = m.port;
  }
  const bytes = randomBytes(2 * 1024 * 1024);
  const up = await post(port, "/admin-api/uploads?name=..%2F.big%01.bin", bytes);
  assert.equal(up.status, 200, up.text);
  const said = JSON.parse(up.text);
  assert.equal(said.name, "big_.bin");
  assert.equal(said.size, bytes.length);
  assert.ok(said.path.startsWith(join(data, "uploads") + "/"), said.path);
  assert.deepEqual(await readFile(said.path), bytes);
  // (refused as its length is said, before any of it is read)
  const big = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/admin-api/uploads?name=huge.bin", method: "POST", headers: { "content-length": 50 * 1024 * 1024 + 1 } }, (res) => { res.resume(); resolve(res.statusCode); req.destroy(); });
    req.on("error", reject);
    req.flushHeaders();
  });
  assert.equal(big, 413);
  control.write(JSON.stringify({ op: "stop" }) + "\n");
  assert.deepEqual(await ended, [0, null]);
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await rm(data, { recursive: true, force: true });
}
