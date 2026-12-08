// Live contract for Monoid Hub (`streams-v1`) on the compiled native Pion `core_runtime` + real Rust
// `libstillfail_shell`: verifies strictly monotonic OPEN stream IDs under 10-station concurrency
// (enforcing the real Hub's `sid <= lastStream -> RST PROTOCOL_ERROR` rule), immediate `hub` topic
// online transition when subscribed before the pool attaches, and immediate reconnect on `client.wake`
// network changes.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

function sendWs(socket, opcode, payload) {
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}
const sendWsText = (socket, text) => sendWs(socket, 1, Buffer.from(text, "utf8"));
const sendWsBin = (socket, bytes) => sendWs(socket, 2, bytes);

function encodeRes(sid, flags, status, headers, bodyBuf) {
  const meta = Buffer.from(JSON.stringify({ status, headers }), "utf8");
  const out = Buffer.alloc(8 + 4 + meta.length + bodyBuf.length);
  out[0] = 1;
  out[1] = 2;
  out.writeUInt16BE(flags, 2);
  out.writeUInt32BE(sid, 4);
  out.writeUInt32BE(meta.length, 8);
  meta.copy(out, 12);
  bodyBuf.copy(out, 12 + meta.length);
  return out;
}

function encodeData(sid, flags, bodyBuf) {
  const out = Buffer.alloc(8 + bodyBuf.length);
  out[0] = 1;
  out[1] = 3;
  out.writeUInt16BE(flags, 2);
  out.writeUInt32BE(sid, 4);
  bodyBuf.copy(out, 8);
  return out;
}

function encodeRst(sid, flags, code) {
  const out = Buffer.alloc(10);
  out[0] = 1;
  out[1] = 6;
  out.writeUInt16BE(flags, 2);
  out.writeUInt32BE(sid, 4);
  out.writeUInt16BE(code, 8);
  return out;
}

function attachWsReader(socket, onText, onBin, onClose) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(need);
      if (opcode === 1) onText(payload.toString("utf8"));
      else if (opcode === 2) onBin(payload);
      else if (opcode === 8) onClose();
    }
  });
}

export function registerHubTests({ Core, viewOf, WS, BUILD }) {
  test("live contract: Hub streams-v1 keeps OPEN stream IDs strictly monotonic across 10 concurrent stations and reconnects on network wake", { timeout: 20_000 }, async (t) => {
    const stations = Array.from({ length: 10 }, (_, i) => i.toString(16).repeat(64));
    let hubUrl = "";
    let tokenFetches = 0;
    let wsUpgrades = 0;
    let totalOpens = 0;
    let outOfOrderOpens = 0;
    const seenSseStations = new Set();
    const seenHttpStations = new Set();
    const sockets = new Set();
    let resolveAllStations;
    const allStationsServed = new Promise((r) => { resolveAllStations = r; });
    let resolveSecondHub;
    const secondHubWelcomed = new Promise((r) => { resolveSecondHub = r; });

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/v1/me") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            user: { sub: "u-hub", email: "lin@example.com", name: "Lin", picture: "" },
            workspaces: [{ id: WS, name: "Hub WS", role: "owner", created_at: 1700000000, stations: stations.length, members: 1, hub_url: hubUrl }],
            relay_urls: [],
            invitations: [],
          }));
          return;
        }
        if (req.url === `/v1/workspaces/${WS}`) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: WS,
            name: "Hub WS",
            rev: 1,
            role: "owner",
            created_at: 1700000000,
            locked: false,
            hub_url: hubUrl,
            stations: stations.map((id, i) => ({ id, name: `st-${i}`, online: true })),
            members: [{ sub: "u-hub", email: "lin@example.com", role: "owner" }],
          }));
          return;
        }
        if (req.url?.endsWith("/credential")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            credential: "eyJhbGciOiJFZERTQSJ9.eyJkZXZpY2UiOiJkZXYxIiwic3ViIjoidS1odWIifQ.c2ln",
            issued_at: Math.floor(Date.now() / 1000) - 10,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            relay_url: "",
          }));
          return;
        }
        if (req.url === "/v1/hub/token") {
          tokenFetches += 1;
          const parsed = JSON.parse(body || "{}");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            hub_url: hubUrl,
            client_id: "cli-" + String(parsed.pk_sha256 || "").slice(0, 16),
            token: `hub.jwt.${tokenFetches}`,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            workspaces: [WS],
            read_only: false,
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });

    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const proto = req.headers["sec-websocket-protocol"];
      const protoLine = proto ? `Sec-WebSocket-Protocol: ${proto.split(",")[0].trim()}\r\n` : "";
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        protoLine + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (req.url !== "/v1/hub/ws") return;
      const connNo = ++wsUpgrades;
      let lastSid = 0;
      sendWsText(socket, JSON.stringify({ type: "challenge", nonce: `nonce-${connNo}` }));
      attachWsReader(socket, (text) => {
        const frame = JSON.parse(text);
        if (frame.type === "hello") {
          sendWsText(socket, JSON.stringify({ type: "welcome", caps: ["streams-v1", "connectors"] }));
        } else if (frame.type === "client.stations") {
          sendWsText(socket, JSON.stringify({
            type: "client.stations.ok",
            id: frame.id,
            workspace: frame.workspace,
            stations: stations.map((s) => ({ station: s, status: "online", mode: "resident", epoch: 1, at: Date.now() })),
          }));
          if (connNo >= 2) resolveSecondHub();
        } else if (frame.type === "connect.list") {
          sendWsText(socket, JSON.stringify({ type: "connect.list.ok", id: frame.id, workspace: frame.workspace, connects: [] }));
        }
      }, (bin) => {
        const kind = bin[1];
        const flags = bin.readUInt16BE(2);
        const sid = bin.readUInt32BE(4);
        if (kind !== 1) return;
        totalOpens += 1;
        // Mirror production Monoid Hub (`station/test/mock-hub.ts`): strictly monotonic stream IDs.
        if (sid <= lastSid) {
          outOfOrderOpens += 1;
          sendWsBin(socket, encodeRst(sid, flags & 4, 7));
          return;
        }
        assert.equal(sid, lastSid + 1, `conn #${connNo} expected sid=${lastSid + 1}, got ${sid}`);
        lastSid = sid;
        let at = 8;
        const wsLen = bin.readUInt16BE(at); at += 2 + wsLen;
        const stLen = bin.readUInt16BE(at); at += 2;
        const st = bin.subarray(at, at + stLen).toString("utf8"); at += stLen;
        const metaLen = bin.readUInt32BE(at); at += 4;
        const meta = JSON.parse(bin.subarray(at, at + metaLen).toString("utf8"));
        if (meta.sse) {
          seenSseStations.add(st);
          sendWsBin(socket, encodeRes(sid, 4, 200, [["content-type", "text/event-stream"], ["stillfail-build", BUILD]], Buffer.alloc(0)));
          const sse = Buffer.from(
            `id: 1\nevent: overview\ndata: ${JSON.stringify({ station: st, accounts: [], profiles: [], models: [], counts: {} })}\n\n` +
            `id: 2\nevent: made\ndata: {}\n\n`,
            "utf8",
          );
          sendWsBin(socket, encodeData(sid, 6, zstdCompressSync(sse)));
        } else {
          seenHttpStations.add(st);
          const raw = Buffer.from(JSON.stringify({ ok: true, items: [] }), "utf8");
          sendWsBin(socket, encodeRes(sid, 1, 200, [["content-type", "application/json"]], raw));
        }
        if (seenSseStations.size === stations.length && seenHttpStations.size === stations.length) {
          resolveAllStations();
        }
      }, () => {});
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    hubUrl = `ws://127.0.0.1:${port}/v1/hub/ws`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-hub-"));
    fs.writeFileSync(path.join(dataDir, "accounts"), JSON.stringify([
      {
        sub: "u-hub",
        email: "lin@example.com",
        name: "Lin",
        picture: "",
        access: "hub-access-token",
        refresh: "hub-refresh-token",
        access_expires: Math.floor(Date.now() / 1000) + 3600,
        session: "s-hub",
      },
    ]));

    const core = new Core(dataDir, origin, { STILLFAIL_E2E_USE_MESH: "1" });
    t.after(async () => {
      await core.stop();
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Subscribe to `hub` BEFORE the Hub pool attaches (startup race) and `stations`.
    core.send({ id: 7, call: "prefs.set", params: { workspace: WS } });
    core.send({ id: 10, subscribe: { topic: "hub", scope: WS } });
    core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });

    await core.waitFor(() => {
      const hub = viewOf(core, 10);
      return hub != null && hub.online === true && hub.routedStations === stations.length;
    });
    await allStationsServed;

    assert.equal(outOfOrderOpens, 0, "zero out-of-order OPEN frames across all 10 stations");
    assert.ok(totalOpens >= stations.length * 2, `expected >=20 OPEN streams, got ${totalOpens}`);
    assert.equal(seenSseStations.size, stations.length, "all 10 stations opened /events over Hub");
    assert.equal(seenHttpStations.size, stations.length, "all 10 stations served HTTP reads over Hub");

    // Network switch wake must immediately reconnect Hub instead of waiting for heartbeat timeout.
    const wakeRes = await core.call(12, "client.wake", { away: 0, network: true, retry: false });
    assert.ok(!wakeRes.error, JSON.stringify(wakeRes));
    await secondHubWelcomed;
    assert.ok(wsUpgrades >= 2, `expected replacement Hub socket after network wake, got ${wsUpgrades}`);
    assert.ok(tokenFetches >= 2, `expected fresh /v1/hub/token on reconnect, got ${tokenFetches}`);
    assert.equal(outOfOrderOpens, 0, "zero out-of-order OPEN frames after reconnect");
  });
}
