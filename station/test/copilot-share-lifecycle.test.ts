// Lifecycle, streaming proxy, error-handling, and body-cleanup tests for
// `station/src/share/copilot-door.ts` and `station/src/share/copilot.ts`.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { copilotDoor, copilotDoorToken } from "../src/share/copilot-door.ts";
import { CopilotLeases } from "../src/share/copilot.ts";

async function listenServer(
  t: { after: (fn: () => Promise<void> | void) => void },
  server: ReturnType<typeof createServer>,
): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

test("copilotDoor.request() awaits upstream response completion before resolving", async (t) => {
  let upstreamArrived!: () => void;
  const arrived = new Promise<void>((resolve) => (upstreamArrived = resolve));
  let releaseUpstream!: () => void;
  const gate = new Promise<void>((resolve) => (releaseUpstream = resolve));

  const upstream = createServer((_req, res) => {
    upstreamArrived();
    void gate.then(() => {
      if (!res.destroyed) res.writeHead(200).end("done");
    });
  });
  const upstreamPort = await listenServer(t, upstream);
  t.after(() => releaseUpstream());

  const route = copilotDoor(
    () => "secret",
    async () => ({ api: `http://127.0.0.1:${upstreamPort}`, token: "tok", expiresAt: 1e15 }),
    httpRequest,
  );

  let handlerResolved = false;
  let handlerSettled!: () => void;
  const done = new Promise<void>((resolve) => (handlerSettled = resolve));
  const doorServer = createServer((req, res) => {
    void route.request(req, res).finally(() => {
      handlerResolved = true;
      handlerSettled();
    });
  });
  const doorPort = await listenServer(t, doorServer);

  const fetching = fetch(`http://127.0.0.1:${doorPort}/copilot-api/s/p/models`, {
    headers: { authorization: `Bearer ${copilotDoorToken("secret", "p")}` },
  });
  fetching.catch(() => {});

  await arrived;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(handlerResolved, false, "route.request must not resolve before upstream responds");

  releaseUpstream();
  const res = await fetching;
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "done");
  await done;
  assert.equal(handlerResolved, true);
});

test("copilotDoor.request() answers 502 cleanly when connect() throws synchronously", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const route = copilotDoor(
    () => "secret",
    async () => ({ api: "https://api.githubcopilot.com", token: "tok", expiresAt: 1e15 }),
    (() => {
      throw new Error("invalid upstream header");
    }) as unknown as typeof httpRequest,
  );

  const doorServer = createServer((req, res) => {
    void route.request(req, res).catch(() => {
      if (!res.destroyed) res.destroy();
    });
  });
  const doorPort = await listenServer(t, doorServer);

  const res = await fetch(`http://127.0.0.1:${doorPort}/copilot-api/s/p/models`, {
    headers: { authorization: `Bearer ${copilotDoorToken("secret", "p")}` },
  });
  assert.equal(res.status, 502, "synchronous connect() throw must respond 502");
  assert.equal(await res.text(), "Copilot API unavailable");
  assert.deepEqual(unhandled, []);
});

test("copilotDoor.request() guards destroyed responses when upstream responds and drains answer without unhandledRejection", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const fakeUpstreams: Array<EventEmitter & { end: () => void; destroy: () => void }> = [];
  const fakeConnect = (() => {
    const up = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    up.end = () => {};
    up.destroy = () => {
      up.emit("close");
    };
    fakeUpstreams.push(up);
    return up;
  }) as unknown as typeof httpRequest;

  const route = copilotDoor(
    () => "secret",
    async () => ({ api: "https://api.githubcopilot.com", token: "tok", expiresAt: 1e15 }),
    fakeConnect,
  );

  const reqStream = new PassThrough();
  reqStream.end();
  const req = Object.assign(reqStream, {
    url: "/copilot-api/s/p/models",
    method: "GET",
    headers: { authorization: `Bearer ${copilotDoorToken("secret", "p")}` },
  }) as unknown as IncomingMessage;

  let writeHeadCalls = 0;
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    headersSent: false,
    writableEnded: false,
    writeHead() {
      writeHeadCalls++;
      if (this.destroyed) throw new Error("writeHead after destroy");
      return this;
    },
    end() {
      this.writableEnded = true;
      return this;
    },
    destroy() {
      this.destroyed = true;
      return this;
    },
  }) as unknown as ServerResponse;

  const running = route.request(req, res);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const capturedUpstream = fakeUpstreams[0];
  assert.ok(capturedUpstream !== undefined);

  // Client disconnects before upstream emits response (without emitting 'close' yet, e.g. same-tick destroy).
  (res as any).destroyed = true;
  const answer = Object.assign(new PassThrough(), { statusCode: 302, headers: {} });
  let resumedOrDestroyed = false;
  answer.on("close", () => (resumedOrDestroyed = true));
  answer.on("end", () => (resumedOrDestroyed = true));
  answer.end("redirect body");

  capturedUpstream.emit("response", answer);
  await running;
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(writeHeadCalls, 0, "must not call writeHead when response is already destroyed");
  assert.equal(resumedOrDestroyed, true, "upstream response stream must be drained or destroyed");
  assert.deepEqual(unhandled, [], "zero unhandledRejection events");
});

test("copilotDoor.request() handles mid-body client abort cleanly without throwing", async (t) => {
  const errors: unknown[] = [];
  const route = copilotDoor(
    () => "secret",
    async () => ({ api: "http://127.0.0.1:1", token: "tok", expiresAt: 1e15 }),
    httpRequest,
  );

  let settled!: () => void;
  const done = new Promise<void>((resolve) => (settled = resolve));
  const doorServer = createServer((req, res) => {
    void route.request(req, res).catch((err) => errors.push(err)).finally(() => settled());
  });
  const doorPort = await listenServer(t, doorServer);

  const sock = netConnect(doorPort, "127.0.0.1");
  t.after(() => sock.destroy());
  await new Promise<void>((resolve) => sock.once("connect", resolve));
  sock.write(
    `POST /copilot-api/s/p/responses HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${doorPort}\r\n` +
      `Authorization: Bearer ${copilotDoorToken("secret", "p")}\r\n` +
      `Content-Length: 1000\r\n\r\nhello`,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  sock.destroy();

  await done;
  assert.deepEqual(errors, [], "mid-body client disconnect must resolve cleanly without rejecting route.request");
});

test("CopilotLeases.get() cancels unread response body on non-2xx HTTP status", async () => {
  let cancelled = 0;
  const leases = new CopilotLeases();
  await assert.rejects(
    leases.get(
      "p",
      "login",
      0,
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled++;
            },
          }),
          { status: 403 },
        ),
    ),
    /HTTP 403/,
  );
  assert.equal(cancelled, 1, "non-2xx exchange response body must be cancelled");
});

test("CopilotLeases.get() maps invalid JSON, null, and non-numeric expires_at to readCopilotLease error", async () => {
  const leases = new CopilotLeases();
  await assert.rejects(
    leases.get("p1", "login", 0, async () => new Response("not-json", { status: 200 })),
    /invalid or expired Copilot API credential/,
  );
  await assert.rejects(
    leases.get("p2", "login", 0, async () => Response.json(null)),
    /invalid or expired Copilot API credential/,
  );
  await assert.rejects(
    leases.get(
      "p3",
      "login",
      0,
      async () => Response.json({ token: "tok", expires_at: "9999999999", endpoints: { api: "https://api.githubcopilot.com" } }),
    ),
    /invalid or expired Copilot API credential/,
  );
});

test("copilotDoor.request() destroys upstream cleanly when a streaming POST request errors", async () => {
  let upstreamDestroyed = false;
  const fakeConnect = (() => {
    const up = new PassThrough();
    const origDestroy = up.destroy.bind(up);
    up.destroy = ((err?: Error) => {
      upstreamDestroyed = true;
      return origDestroy(err);
    }) as typeof up.destroy;
    return up;
  }) as unknown as typeof httpRequest;

  const route = copilotDoor(
    () => "secret",
    async () => ({ api: "https://api.githubcopilot.com", token: "tok", expiresAt: 1e15 }),
    fakeConnect,
  );

  // Chunked / no content-length POST goes through streaming `req.pipe(upstream)`.
  const req = Object.assign(new PassThrough(), {
    url: "/copilot-api/s/p/responses",
    method: "POST",
    headers: { authorization: `Bearer ${copilotDoorToken("secret", "p")}`, "transfer-encoding": "chunked" },
  }) as unknown as IncomingMessage;
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    headersSent: false,
    writableEnded: false,
    writeHead() {
      this.headersSent = true;
      return this;
    },
    end() {
      this.writableEnded = true;
      return this;
    },
    destroy() {
      this.destroyed = true;
      return this;
    },
  }) as unknown as ServerResponse;

  const running = route.request(req, res);
  await new Promise<void>((resolve) => setImmediate(resolve));
  req.emit("error", new Error("client stream reset"));
  await running;
  assert.equal(upstreamDestroyed, true, "streaming request error must destroy upstream");
});
