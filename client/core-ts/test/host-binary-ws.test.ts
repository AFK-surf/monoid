import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { Effect } from "effect";
import { WebSocketServer } from "ws";
import type { WsFrame } from "../src/host.ts";
import { Bridge, BridgeHost } from "../src/hosts/bridge.ts";
import { WebHost } from "../src/hosts/web.ts";
import { NodeShell } from "./node-shell.ts";

for (const platform of ["Node", "Bridge", "Web"] as const) {
  test(`${platform} duplex WebSocket sends and receives mixed frames in order`, async (t) => {
    const native = new NodeShell(".");
    native.bridge = new Bridge(native);
    const host = platform === "Node" ? native.host
      : platform === "Bridge" ? new BridgeHost(native.bridge, "http://unused", false)
      : new WebHost(() => {}, false, async () => { throw new Error("SQLite is unused"); });

    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const payload = Uint8Array.from({ length: 32 * 1024 + 2 }, (_, i) => i % 251).subarray(1, -1);
    const sent: WsFrame[] = ["challenge π", new Uint8Array(), payload, "done"];
    const received: WsFrame[] = [];
    server.on("connection", (socket) => {
      assert.equal(socket.protocol, "hub");
      socket.on("message", (data, binary) => {
        assert.ok(Buffer.isBuffer(data));
        received.push(binary ? Uint8Array.from(data) : data.toString());
        socket.send(data, { binary });
        if (received.length === sent.length) socket.close();
      });
    });

    const echoed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const socket = yield* host.websocketDuplex(`ws://127.0.0.1:${address.port}/`, ["hub"]);
      for (const frame of sent) yield* socket.send(frame);
      const echoed: WsFrame[] = [];
      for (;;) {
        const frame = yield* socket.take;
        if (frame === null) return echoed;
        echoed.push(frame);
      }
    })), { signal: t.signal });
    assert.deepEqual(received, sent);
    assert.deepEqual(echoed, sent);
  });
}

test("Node duplex WebSocket reports a refused upgrade", async (t) => {
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { host } = new NodeShell(".");
  await assert.rejects(
    Effect.runPromise(Effect.scoped(host.websocketDuplex(`ws://127.0.0.1:${address.port}/`, [])), { signal: t.signal }),
    /websocket refused \(403\)/,
  );
});
