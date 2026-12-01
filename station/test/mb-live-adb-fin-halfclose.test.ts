// Regression test for P0-1: real clients (`client/core-ts/src/adb.ts` `Link.ask`) immediately
// half-close (FIN) their send side after writing the `op: "share"` request head, then keep reading
// the 200 NDJSON status stream. The Pion station must keep the share registered across FIN and
// retire it only when the stream is reset/closed or the connection ends.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { loadMesh, type Stream as MeshStream } from "../src/mesh/native.ts";
import { Reader } from "../src/mesh/wire.ts";
import { Store } from "../src/store/store.ts";
import { GrantKey } from "./fake-control-plane.ts";
import { mbStationBinary } from "./mb-harness.ts";

const binary = mbStationBinary();
const addon = (() => {
  try { return loadMesh(); } catch { return null; }
})();

const skip = binary === null
  ? "station binary not built"
  : addon === null
    ? "mesh addon not built"
    : process.platform === "win32"
      ? "posix shell fake adb"
      : false;

const cleanups: (() => void | Promise<void>)[] = [];
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch {}
  }
});

const freeUdpPort = () => new Promise<number>((resolve, reject) => {
  const s = createSocket("udp4");
  s.once("error", reject);
  s.bind(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

const line = (s: MeshStream, value: unknown) => s.write(Buffer.from(`${JSON.stringify(value)}\n`));

async function mcpTool(port: number, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `mcp HTTP ${res.status}: ${text}`);
  const body = JSON.parse(text) as any;
  assert.equal(body.error, undefined, text);
  return String(body.result?.content?.[0]?.text ?? text);
}

test("ADB op: share stays registered after client half-closes (FIN) the request stream, and retires on close", { skip, timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "sf-adb-fin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const app = join(root, "app");
  const binDir = join(root, "bin");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(app, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(app, "BUILD"), "10400\n");

  const fakeAdb = join(binDir, "adb");
  writeFileSync(fakeAdb, `#!/bin/sh\nif [ "$1" = "-P" ]; then shift 2; fi\nif [ "$1" = "-s" ]; then shift 2; fi\ncase "$1" in get-state) echo device ;; *) echo ok ;; esac\n`, { mode: 0o755 });
  chmodSync(fakeAdb, 0o755);

  const WS = "ws-fin-test";
  const id = execFileSync(binary!, ["id", "--data", data], { encoding: "utf8" }).trim();
  const grantKey = new GrantKey();
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
    origin: "http://127.0.0.1:9",
    station: id,
    workspace: WS,
    workspace_name: "FinTeam",
    name: "here",
    relay_url: "",
    relay_urls: [],
    grant_keys: { keys: [grantKey.jwk] },
    peers: [],
    revocations: [],
  }));

  const store = Store.open(join(data, "stillfail.db"));
  const wsDir = join(root, "ws-s1");
  mkdirSync(wsDir, { recursive: true });
  store.insertSession({ key: "s1", connect: "chat", runtime: "claude", profile: "default", workspace: wsDir, token: "t-s1", createdBy: "pat@example.com", ws: WS, createdAt: Date.now(), lastActiveAt: Date.now() } as never);
  store.close();

  const meshPort = await freeUdpPort();
  const listener = () => new Promise<ReturnType<typeof createServer>>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const [mcpSrv, loopSrv] = [await listener(), await listener()];
  const fd = (s: ReturnType<typeof createServer>) => (s as any)._handle.fd as number;

  const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5"], {
    stdio: ["ignore", "pipe", "pipe", fd(mcpSrv), fd(loopSrv), "pipe"],
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_LOCAL_ADMIN: "1",
      STILLFAIL_MESH_BIND_ADDR: `127.0.0.1:${meshPort}`,
    },
  });
  mcpSrv.close();
  loopSrv.close();
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const channel = (child.stdio as readonly unknown[])[5] as Socket;
  cleanups.push(async () => {
    try { channel.destroy(); } catch {}
    try { child.kill("SIGTERM"); } catch {}
    await Promise.race([ended, new Promise((r) => setTimeout(r, 2000))]);
  });

  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += d.toString(); });
  const mcpPort = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`station did not start: ${stderr.slice(-1000)}`)), 20_000);
    let ready = false;
    let port = 0;
    createInterface({ input: channel }).on("line", (l) => {
      try {
        const m = JSON.parse(l);
        if (m.ready === true) ready = true;
        if (m.serving === "mcp" && typeof m.port === "number") port = m.port;
        if (ready && port > 0) { clearTimeout(timer); resolve(port); }
      } catch {}
    });
  });

  const client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  cleanups.push(() => client.close());
  const conn = await client.connect({ id, ips: [`127.0.0.1:${meshPort}`] }, Buffer.from("stillfail/admin/1"));
  cleanups.push(() => conn.close(0, "done"));

  const now = Math.floor(Date.now() / 1000);
  const cred = grantKey.credential(
    { typ: "stillfail-member+jwt" },
    { iss: "stillfail-cloud", sub: "pat", email: "pat@example.com", name: "Pat", ws: WS, role: "owner", device: client.id(), sid: "s-fin", iat: now, exp: now + 3600 },
  );

  const ctrl = await conn.openBi();
  await line(ctrl, { credential: cred });
  const ctrlReader = new Reader(ctrl);
  const helloResp = await ctrlReader.line();
  assert.equal(helloResp.ok, true, JSON.stringify(helloResp));

  // Real client behavior (`client/core-ts/src/adb.ts` `Link.ask`): write request head and immediately half-close (FIN).
  const share = await conn.openBi();
  await line(share, {
    method: "POST",
    path: "/admin/api/adb",
    headers: { "content-type": "application/json" },
    adb: { op: "share", phone: randomBytes(16).toString("hex"), device: "Pixel-FIN-HalfClose", model: "Pixel 9" },
  });
  await share.finish();

  const shareReader = new Reader(share);
  const head = await shareReader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  const firstStatus = await shareReader.line();
  assert.match(String(firstStatus.serial ?? ""), /^127\.0\.0\.1:\d+$/, JSON.stringify(firstStatus));

  // Verify the phone remains listed after client FIN half-close.
  const listed = await mcpTool(mcpPort, "t-s1", "device_list");
  assert.ok(listed.includes("Pixel-FIN-HalfClose"), `expected Pixel-FIN-HalfClose in device_list after FIN, got: ${listed}`);

  // Now close the connection and verify the share retires cleanly.
  conn.close(0, "client stopped");
  const deadline = Date.now() + 5_000;
  let gone = false;
  while (Date.now() < deadline) {
    const afterClose = await mcpTool(mcpPort, "t-s1", "device_list");
    if (!afterClose.includes("Pixel-FIN-HalfClose")) { gone = true; break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(gone, true, "share should retire once connection closes");
});
