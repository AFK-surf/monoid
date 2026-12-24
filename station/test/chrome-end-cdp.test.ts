// Real WebSocket `connectCdp` per-request abort & deadline cleanup regression (no sleeps).
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { connectCdp } from "../src/browser/cdp.ts";

test("N3: connectCdp aborts pending request immediately and clears timer without closing connection", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address() as { port: number };
  let received = 0;
  let resolveFirst!: () => void;
  const firstSeen = new Promise<void>((r) => (resolveFirst = r));
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      received++;
      if (msg.method === "Target.getTargets") resolveFirst();
      else if (msg.method === "Browser.getVersion") ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/test" } }));
    });
  });
  const cdp = await connectCdp(`ws://127.0.0.1:${addr.port}/devtools/browser/test`);
  try {
    const ac = new AbortController();
    const pending = cdp.send("Target.getTargets", {}, undefined, { signal: ac.signal, timeoutMs: 30_000 });
    await firstSeen;
    const t0 = performance.now();
    ac.abort();
    await assert.rejects(pending, /aborted/);
    assert.ok(performance.now() - t0 < 2_000, "abort should reject promptly, not wait for timeout");
    const ver = await cdp.send("Browser.getVersion", {}, undefined, { timeoutMs: 5_000 });
    assert.equal(ver.product, "Chrome/test");
    assert.equal(received, 2);

    const pre = new AbortController();
    pre.abort();
    await assert.rejects(cdp.send("Target.getTargets", {}, undefined, { signal: pre.signal }), /aborted/);
    assert.equal(received, 2);
  } finally {
    cdp.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
