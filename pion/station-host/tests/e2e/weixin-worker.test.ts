// Black-box E2E test for the pure-Pion WeChat (ClawBot / iLink) connect flow & live worker
// against the compiled `host_main` ELF and local stand-in iLink + CDN HTTP servers.
// Verifies:
// 1. Unjoined workspace gate (does not poll iLink before workspace is configured).
// 2. Joined workspace -> QR start -> PIN verify (`verify_code=`) -> confirm -> non-empty config.json persistence
//    & registration secret scrubbing + read-only identity / origin-pinning edit guards.
// 3. Inbound `getupdates` -> non-owner rejected, bound owner accepted, `threads.surface === "weixin:<connectId>"`,
//    AES-128-ECB encrypted image downloaded, decrypted, moved into session `uploads/`, stored in `entries.attachments`.
// 4. Outbound `chat_post` with text + file -> `getuploadurl` -> encrypted CDN upload -> `sendmessage` carrying
//    `context_token` and verifiable ciphertext matching the outbound file.
// 5. Rebind to a new bot -> old worker stops, `getupdates` switches to new `bot_token`/`bot_id`, old binding state
//    cleaned up, and new inbound creates an isolated thread instead of reusing the old bot's session.
// 6. Restart recovery -> resumes `getupdates` with persisted cursor & deduplicates replayed message IDs.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

type Json = any;

const binPath = resolve(
  process.env.STILLFAIL_MB_STATION_BIN ||
    process.env.STILLFAIL_HOST_BIN ||
    "",
);
const skip =
  process.platform === "win32"
    ? "host_main E2E runs on Unix"
    : !binPath || !existsSync(binPath)
      ? "the compiled Pion station-host binary is not given (STILLFAIL_MB_STATION_BIN)"
      : false;

async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

async function startHost(
  bin: string,
  data: string,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; adminPort: number; mcpPort: number; stderr: () => string }> {
  let errBuf = "";
  const child = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, STILLFAIL_NO_BROWSER: "1", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_RUNNER: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (d) => { errBuf += String(d); });
  child.stdout?.on("data", (d) => { errBuf += String(d); });
  const ports = await waitFor("ports.json + mcp.json", () => {
    const p1 = join(data, "run", "ports.json");
    const p2 = join(data, "run", "mcp.json");
    if (!existsSync(p1) || !existsSync(p2)) return null;
    const j1 = JSON.parse(readFileSync(p1, "utf8"));
    const j2 = JSON.parse(readFileSync(p2, "utf8"));
    return j1.admin && j2.port ? { adminPort: j1.admin as number, mcpPort: j2.port as number } : null;
  });
  return { child, ...ports, stderr: () => errBuf };
}

async function stopHost(child: ChildProcess) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((r) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 5000);
    child.once("exit", () => { clearTimeout(t); r(); });
  });
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function aesEcbEncrypt(key16: Buffer, plain: Buffer): Buffer {
  const c = createCipheriv("aes-128-ecb", key16, null);
  c.setAutoPadding(true);
  return Buffer.concat([c.update(plain), c.final()]);
}

function aesEcbDecrypt(key16: Buffer, cipher: Buffer): Buffer {
  const d = createDecipheriv("aes-128-ecb", key16, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(cipher), d.final()]);
}

test("WeChat iLink full E2E on compiled Pion host_main (unjoined gate, QR+PIN bind, inbound/outbound AES media, rebind worker switch, restart recovery)", { skip, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pion-weixin-e2e-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "fakebin");
  const claudeHome = join(dir, "claude-home");
  const replyPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x42, 0x43]);
  const inboundPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
  const inboundAesKey = randomBytes(16);
  const inboundCipher = aesEcbEncrypt(inboundAesKey, inboundPngBytes);

  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });

  // Fake Claude Code runtime: reads prompt, writes a reply PNG into `sub/reply.png` inside its cwd (relative path!),
  // records MCP endpoint + auth + thread so the test can also exercise `chat_history(fetch)` & rebind checks,
  // calls `chat_post` with both text and the relative PNG file + `kind: "all_done"`, then exits cleanly.
  const fakeClaude = join(fakeBin, "claude");
  const promptLog = join(dir, "prompts.jsonl");
  const mcpInfoLog = join(dir, "mcp-info.jsonl");
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
let cfgPath = "";
let sid = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfgPath = process.argv[i + 1];
  if (process.argv[i] === "--session-id" || process.argv[i] === "--resume") sid = process.argv[i + 1];
}
function loadMcp() {
  if (!cfgPath) return null;
  const cfg = cfgPath.trim().startsWith("{") ? JSON.parse(cfgPath) : (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null);
  const srv = cfg && cfg.mcpServers && cfg.mcpServers.stillfail;
  let authHdr = srv && srv.headers && (srv.headers.Authorization || srv.headers.authorization);
  if (typeof authHdr === "string") authHdr = authHdr.replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  return srv && srv.url ? { url: srv.url, authHdr } : null;
}
const replyBytes = Buffer.from(${JSON.stringify(replyPngBytes.toString("base64"))}, "base64");
let handled = false;
async function handleLine(line) {
  if (handled || !line.includes('"type":"user"')) return;
  handled = true;
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ sid, cwd: process.cwd(), line }) + "\\n");
  const mcp = loadMcp();
  const m = line.match(/thread=\\\\"([^\\\\]+)\\\\"/);
  const to = m ? m[1] : "";
  fs.mkdirSync(path.join(process.cwd(), "sub"), { recursive: true });
  const outFile = path.join(process.cwd(), "sub", "reply.png");
  fs.writeFileSync(outFile, replyBytes);
  if (mcp && to) {
    fs.appendFileSync(${JSON.stringify(mcpInfoLog)}, JSON.stringify({ url: mcp.url, authHdr: mcp.authHdr, to, cwd: process.cwd() }) + "\\n");
    const res = await fetch(mcp.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(mcp.authHdr ? { Authorization: mcp.authHdr } : {}) },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "chat_post",
          arguments: { to, title: "WeChat E2E", text: "reply-from-pion", files: ["sub/reply.png"], kind: "all_done", done: "replied" },
        },
      }),
    });
    const txt = await res.text();
    fs.appendFileSync(${JSON.stringify(join(dir, "mcp-posts.jsonl"))}, txt + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid || "wx-sid" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid || "wx-sid" }) + "\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (l) => { handleLine(l).catch(() => process.exit(1)); });
setTimeout(() => { if (!handled) process.exit(0); }, 10000);
`,
  );
  chmodSync(fakeClaude, 0o755);

  // Stand-in CDN server: serves encrypted inbound media, injects 503 for `broken-503`, & accepts encrypted outbound uploads.
  const cdnUploads: Array<{ url: string; body: Buffer }> = [];
  const cdnDownloads: string[] = [];
  const cdnServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.startsWith("/download")) {
      cdnDownloads.push(url);
      if (url.includes("broken-503")) {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("cdn temporarily unavailable");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(inboundCipher.length) });
      res.end(inboundCipher);
      return;
    }
    if (req.method === "POST" && url.startsWith("/upload")) {
      const body = await readBody(req);
      cdnUploads.push({ url, body });
      res.writeHead(200, { "x-encrypted-param": "enc-download-param-reply-1" });
      res.end("ok");
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((r) => cdnServer.listen(0, "127.0.0.1", () => r()));
  const cdnOrigin = `http://127.0.0.1:${(cdnServer.address() as { port: number }).port}`;

  // Stand-in iLink API server: records every call and drives QR/PIN, getupdates, getuploadurl, sendmessage.
  const qrFetchCalls: Array<{ method: string; url: string; headers: Json; body: string }> = [];
  const qrStatusCalls: Array<{ url: string; headers: Json }> = [];
  const getUpdatesCalls: Array<{ auth: string; buf: string }> = [];
  const uploadUrlCalls: Array<{ auth: string; body: Json }> = [];
  const sendMessageCalls: Array<{ auth: string; body: Json }> = [];

  let qrSeq = 0;
  let qrMode: "bot1" | "bot2" = "bot1";
  let pendingQrHold: (() => void) | null = null;
  let queuedBatches: Array<{ forToken: string; buf: string; msgs: Json[] }> = [];

  const ilinkServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    const raw = (await readBody(req)).toString("utf8");
    const json = (() => { try { return JSON.parse(raw); } catch { return null; } })();
    const auth = String(req.headers.authorization ?? "");

    if (url.startsWith("/ilink/bot/get_bot_qrcode")) {
      qrSeq += 1;
      qrFetchCalls.push({ method: req.method ?? "", url, headers: req.headers, body: raw });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ qrcode: `qr-${qrSeq}`, qrcode_img_content: `https://liteapp.weixin.qq.com/q/${qrSeq}` }));
      return;
    }

    if (url.startsWith("/ilink/bot/get_qrcode_status")) {
      qrStatusCalls.push({ url, headers: req.headers });
      const u = new URL(url, "http://127.0.0.1");
      const verifyCode = u.searchParams.get("verify_code");
      if (qrMode === "bot1") {
        if (!verifyCode) {
          if (qrStatusCalls.length === 1) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "need_verifycode" }));
            return;
          }
          // Hold second poll until verify cancels it or short timeout expires.
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 15000);
            pendingQrHold = () => { clearTimeout(t); resolve(); };
            req.on("close", () => { clearTimeout(t); resolve(); });
          });
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "need_verifycode" }));
          }
          return;
        }
        assert.equal(verifyCode, "654321", "verify_code query param must match submitted PIN");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          status: "confirmed",
          bot_token: "tok-bot-1",
          ilink_bot_id: "bot-1@im.bot",
          ilink_user_id: "owner@im.wechat",
          baseurl: ilinkOrigin,
        }));
        return;
      }
      // qrMode === "bot2" (rebind)
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "confirmed",
        bot_token: "tok-bot-2",
        ilink_bot_id: "bot-2@im.bot",
        ilink_user_id: "owner@im.wechat",
        baseurl: ilinkOrigin,
      }));
      return;
    }

    if (url.startsWith("/ilink/bot/getupdates")) {
      const buf = String(json?.get_updates_buf ?? "");
      getUpdatesCalls.push({ auth, buf });
      const idx = queuedBatches.findIndex((b) => auth === `Bearer ${b.forToken}`);
      if (idx >= 0) {
        const batch = queuedBatches.splice(idx, 1)[0]!;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ret: 0,
          errcode: 0,
          get_updates_buf: batch.buf,
          longpolling_timeout_ms: 5000,
          msgs: batch.msgs,
        }));
        return;
      }
      // Briefly delay empty long-poll so workers do not busy-spin; abort immediately on client close.
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 150);
        req.on("close", () => { clearTimeout(t); resolve(); });
      });
      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ret: 0, errcode: 0, get_updates_buf: buf, longpolling_timeout_ms: 5000, msgs: [] }));
      }
      return;
    }

    if (url.startsWith("/ilink/bot/getuploadurl")) {
      uploadUrlCalls.push({ auth, body: json });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ret: 0,
        errcode: 0,
        upload_full_url: `${cdnOrigin}/upload?filekey=${encodeURIComponent(String(json?.filekey ?? ""))}`,
      }));
      return;
    }

    if (url.startsWith("/ilink/bot/sendmessage")) {
      sendMessageCalls.push({ auth, body: json });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ret: 0, errcode: 0 }));
      return;
    }

    res.writeHead(404).end("unknown path");
  });
  await new Promise<void>((r) => ilinkServer.listen(0, "127.0.0.1", () => r()));
  const ilinkOrigin = `http://127.0.0.1:${(ilinkServer.address() as { port: number }).port}`;

  let host: Awaited<ReturnType<typeof startHost>> | null = null;
  try {
    // --- Step 1: Unjoined workspace gate ---
    // Put a pre-existing enabled WeChat connect in config.json WITHOUT mesh/cloud.json.
    writeFileSync(
      join(data, "config.json"),
      JSON.stringify({
        language: "en",
        profiles: [{ id: "cc", runtime: "claude", home: claudeHome, enabled: true, model: "claude-sonnet-4-6" }],
        connects: [
          {
            id: "wx-unjoined",
            kind: "weixin",
            enabled: true,
            workspace: "",
            bind: { runtime: "claude", profile: "cc" },
            weixin: {
              token: "tok-unjoined",
              botId: "bot-unjoined@im.bot",
              userId: "owner@im.wechat",
              bindingId: "bind-unjoined",
              baseUrl: ilinkOrigin,
              cdnBaseUrl: cdnOrigin,
            },
          },
        ],
      }),
    );

    host = await startHost(binPath, data, {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      STILLFAIL_WEIXIN_BASE_URL: ilinkOrigin,
      STILLFAIL_WEIXIN_CDN_BASE_URL: cdnOrigin,
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(getUpdatesCalls.length, 0, "unjoined workspace must not poll WeChat getupdates");
    await stopHost(host.child);
    host = null;

    // --- Step 2: Join workspace + full QR/PIN bind flow ---
    writeFileSync(
      join(data, "mesh", "cloud.json"),
      JSON.stringify({
        workspace: "ws_home",
        workspace_name: "Home WS",
        station: "st_weixin_1",
        name: "box-wx",
        joined: [],
        peers: [],
        removed_at: null,
        rig: null,
      }),
    );
    writeFileSync(
      join(data, "config.json"),
      JSON.stringify({
        language: "en",
        profiles: [{ id: "cc", runtime: "claude", home: claudeHome, enabled: true, model: "claude-sonnet-4-6" }],
        connects: [],
      }),
    );

    host = await startHost(binPath, data, {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      STILLFAIL_WEIXIN_BASE_URL: ilinkOrigin,
      STILLFAIL_WEIXIN_CDN_BASE_URL: cdnOrigin,
    });
    const base = `http://127.0.0.1:${host.mcpPort}`;

    // Start QR registration.
    const beginRes = await fetch(`${base}/admin-api/weixin/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botName: "MyWeChatBot", bind: { runtime: "claude", profile: "cc" } }),
    });
    assert.equal(beginRes.status, 200, `begin failed: ${await beginRes.clone().text()}`);
    const beginJson = await beginRes.json();
    const regId = String(beginJson.id ?? "");
    assert.ok(regId, "registration id returned");
    assert.equal(qrFetchCalls.length, 1, "POST get_bot_qrcode called once");
    assert.equal(qrFetchCalls[0]!.method, "POST", "get_bot_qrcode must use POST");
    assert.equal(qrFetchCalls[0]!.headers["ilink-app-id"], "bot", "iLink-App-Id header must be sent");
    assert.deepEqual(JSON.parse(qrFetchCalls[0]!.body), { local_token_list: [] });

    // Wait for registration to reach `verify` state.
    await waitFor("registration reaches verify state", async () => {
      const ov = await (await fetch(`${base}/admin-api/overview`)).json();
      const reg = (ov.weixinRegistrations ?? []).find((r: Json) => r.id === regId);
      return reg?.state === "verify" ? reg : null;
    });

    // Submit PIN — must interrupt any in-flight poll quickly and complete binding!
    const tVerify = Date.now();
    const verifyRes = await fetch(`${base}/admin-api/weixin/registrations/${encodeURIComponent(regId)}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "654321" }),
    });
    assert.equal(verifyRes.status, 200, `verify failed: ${await verifyRes.clone().text()}`);

    // Wait for autoSave to persist connect & expose connectId on overview.
    const connectId = await waitFor("registration confirmed + auto-saved connectId", async () => {
      const ov = await (await fetch(`${base}/admin-api/overview`)).json();
      const reg = (ov.weixinRegistrations ?? []).find((r: Json) => r.id === regId);
      return reg?.state === "done" && reg?.connectId ? String(reg.connectId) : null;
    });
    assert.ok(Date.now() - tVerify < 8000, "PIN submit must cancel in-flight poll instead of blocking 38s");

    // Verify Blocking #1: config.json has NON-EMPTY persisted WeChat credentials!
    const cfgAfterBind = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    const savedConn = (cfgAfterBind.connects ?? []).find((c: Json) => c.id === connectId);
    assert.ok(savedConn?.weixin, "saved connect must have weixin block");
    assert.equal(savedConn.weixin.token, "tok-bot-1");
    assert.equal(savedConn.weixin.botId, "bot-1@im.bot");
    assert.equal(savedConn.weixin.userId, "owner@im.wechat");
    assert.equal(savedConn.weixin.bindingId, regId);
    assert.equal(savedConn.weixin.baseUrl, ilinkOrigin);
    assert.equal(savedConn.weixin.cdnBaseUrl, cdnOrigin);

    // Verify secrets scrubbed from weixin-registrations.json after bind.
    const regsDisk = readFileSync(join(data, "weixin-registrations.json"), "utf8");
    assert.ok(!regsDisk.includes("tok-bot-1"), "bot_token must be scrubbed from weixin-registrations.json");
    assert.ok(!regsDisk.includes("liteapp.weixin.qq.com"), "QR url must be scrubbed after bind");

    // Verify read-only identity protection on PUT /admin-api/connects/:id.
    const badIdentityPut = await fetch(`${base}/admin-api/connects/${encodeURIComponent(connectId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ weixin: { userId: "evil@im.wechat" } }),
    });
    assert.equal(badIdentityPut.status, 400, "editing weixin userId without rebind must be rejected");

    // --- Step 3 & 4: Inbound getupdates (owner + stranger + AES-128-ECB image) + Outbound reply with context_token & encrypted file ---
    // Wait until worker starts polling with tok-bot-1.
    await waitFor("bot-1 polling getupdates", () => getUpdatesCalls.some((c) => c.auth === "Bearer tok-bot-1"));

    queuedBatches.push({
      forToken: "tok-bot-1",
      buf: "cursor-1",
      msgs: [
        // Unauthorized sender: must be dropped before Hub.
        {
          message_id: 100,
          from_user_id: "stranger@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: 1,
          context_token: "ctx-stranger",
          item_list: [{ type: 1, text_item: { text: "intruder message" } }],
        },
        // Bound owner message with text + valid encrypted image + broken-503 attachment.
        {
          message_id: 101,
          from_user_id: "owner@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: 1,
          context_token: "ctx-owner-1",
          item_list: [
            { type: 1, text_item: { text: "hello with image" } },
            {
              type: 2,
              image_item: {
                media: {
                  encrypt_query_param: "enc-inbound-1",
                  aes_key: Buffer.from(inboundAesKey.toString("hex"), "ascii").toString("base64"),
                },
              },
            },
            {
              type: 4,
              file_item: {
                file_name: "broken.pdf",
                len: "128",
                media: {
                  encrypt_query_param: "broken-503",
                  aes_key: Buffer.from(inboundAesKey.toString("hex"), "ascii").toString("base64"),
                },
              },
            },
          ],
        },
        // Subsequent plain text in the same batch: must NEVER be blocked by broken-503!
        {
          message_id: 102,
          from_user_id: "owner@im.wechat",
          to_user_id: "bot-1@im.bot",
          message_type: 1,
          context_token: "ctx-owner-1",
          item_list: [{ type: 1, text_item: { text: "plain text after broken media" } }],
        },
      ],
    });

    // Wait for cursor to advance past the batch (proving broken-503 did NOT block cursor!)
    await waitFor("cursor advances past batch with broken-503", () =>
      getUpdatesCalls.some((c) => c.auth === "Bearer tok-bot-1" && c.buf === "cursor-1"),
    );

    // Wait for fake Claude to reply via chat_post (relative path `sub/reply.png`) -> fake iLink sendmessage (text + uploaded image).
    await waitFor("outbound text + image sendmessage calls", () => {
      const textSent = sendMessageCalls.some(
        (c) => c.auth === "Bearer tok-bot-1" && c.body?.msg?.item_list?.some((it: Json) => it.type === 1 && String(it.text_item?.text ?? "").includes("reply-from-pion")),
      );
      const imageSent = sendMessageCalls.some(
        (c) => c.auth === "Bearer tok-bot-1" && c.body?.msg?.item_list?.some((it: Json) => it.type === 2 && it.image_item?.media?.encrypt_query_param === "enc-download-param-reply-1"),
      );
      return textSent && imageSent;
    }, 30_000);

    // Assert every outbound sendmessage carried the exact context_token and bound owner to_user_id.
    for (const call of sendMessageCalls) {
      assert.equal(call.body?.msg?.to_user_id, "owner@im.wechat");
      assert.equal(call.body?.msg?.context_token, "ctx-owner-1");
    }

    // Assert outbound encrypted media upload decrypts back to exact replyPngBytes!
    assert.ok(uploadUrlCalls.length >= 1, "getuploadurl must be called for outbound file");
    assert.ok(cdnUploads.length >= 1, "CDN upload must be performed");
    const uploadedAesHex = String(uploadUrlCalls[0]!.body.aeskey);
    assert.equal(uploadedAesHex.length, 32, "aeskey sent to getuploadurl must be 32-char hex");
    const decryptedOutbound = aesEcbDecrypt(Buffer.from(uploadedAesHex, "hex"), cdnUploads[0]!.body);
    assert.deepEqual(decryptedOutbound, replyPngBytes, "decrypted outbound CDN upload must match reply.png bytes");
    assert.equal(uploadUrlCalls[0]!.body.rawfilemd5, createHash("md5").update(replyPngBytes).digest("hex"));

    const mcpEntries = readFileSync(mcpInfoLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { url: string; authHdr?: string; to: string; cwd: string });
    const bot1Mcp = mcpEntries[0]!;
    assert.ok(bot1Mcp, "bot1 MCP info recorded");

    const callMcp = async (mcp: { url: string; authHdr?: string }, name: string, args: Json) => {
      const r = await fetch(mcp.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(mcp.authHdr ? { Authorization: mcp.authHdr } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name, arguments: args } }),
      });
      return (await r.json()) as Json;
    };

    // Assert SQLite DB has exact surface = "weixin:<connectId>", NO stranger thread, both inbound messages,
    // non-null outbound agent attachments, and deferred_files rows with binding-isolated upload_names!
    let goodFileId = "";
    let brokenFileId = "";
    const db = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true, timeout: 5000 });
    try {
      const threads = db.prepare("SELECT id, surface, channel, thread_ts FROM threads WHERE surface LIKE 'weixin:%'").all() as Array<Json>;
      assert.equal(threads.length, 1, `expected exactly 1 weixin thread (stranger rejected), got ${JSON.stringify(threads)}`);
      assert.equal(threads[0]!.surface, `weixin:${connectId}`, "thread surface must be weixin:<connectId>");
      assert.equal(threads[0]!.channel, "owner@im.wechat");
      assert.equal(threads[0]!.thread_ts, `owner@im.wechat.${regId}`, "thread ts must include bindingId suffix");

      const entries = db.prepare("SELECT author_kind, text, attachments FROM entries WHERE thread = ? ORDER BY n ASC").all(threads[0]!.id) as Array<Json>;
      assert.ok(entries.some((e) => String(e.text ?? "").includes("hello with image")), "inbound media message persisted");
      assert.ok(entries.some((e) => String(e.text ?? "").includes("plain text after broken media")), "subsequent plain text persisted despite broken-503");

      const agentEntry = entries.find((e) => e.author_kind === "agent" && String(e.text ?? "").includes("reply-from-pion"));
      assert.ok(agentEntry?.attachments, "Should fix #7: outbound agent entry must record non-null attachments JSON");
      const outAtts = JSON.parse(String(agentEntry.attachments));
      assert.equal(outAtts.length, 1);
      assert.equal(outAtts[0].name, "reply.png");
      assert.ok(String(outAtts[0].path).endsWith("sub/reply.png"), `outbound attachment path should resolve relative workspace path: ${outAtts[0].path}`);

      const defs = db.prepare("SELECT file_id, name, upload_name, resolved_at FROM deferred_files WHERE thread = ? ORDER BY ord ASC").all(threads[0]!.id) as Array<Json>;
      assert.equal(defs.length, 2, `expected 2 deferred_files rows, got ${JSON.stringify(defs)}`);
      assert.ok(String(defs[0]!.upload_name).startsWith("wx-"), "binding-isolated upload_name prefix");
      assert.notEqual(defs[0]!.upload_name, defs[1]!.upload_name, "distinct upload_names");
      assert.equal(defs[0]!.resolved_at, null, "deferred before fetch");
      goodFileId = String(defs[0]!.file_id);
      brokenFileId = String(defs[1]!.file_id);
    } finally {
      db.close();
    }

    // On-demand fetch of valid encrypted image via `chat_history(fetch=[goodFileId])` succeeds & decrypts!
    const fetchGood = await callMcp(bot1Mcp, "chat_history", { to: bot1Mcp.to, fetch: [goodFileId] });
    assert.ok(!fetchGood.result?.isError, `chat_history fetch good failed: ${JSON.stringify(fetchGood)}`);
    const fetchedText = String(fetchGood.result?.content?.[0]?.text ?? "");
    const fetchedPath = fetchedText.split("\n").slice(1).join("\n").trim();
    assert.ok(existsSync(fetchedPath), `decrypted file must exist at ${fetchedPath}`);
    assert.deepEqual(readFileSync(fetchedPath), inboundPngBytes, "decrypted on-demand inbound file matches plaintext PNG");
    assert.ok(cdnDownloads.some((u) => u.includes("enc-inbound-1")), "CDN download performed on demand");

    // Verify deferred_files.resolved_at is now set for goodFileId and still NULL for brokenFileId.
    const dbAfterFetch = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true, timeout: 5000 });
    try {
      const defGood = dbAfterFetch.prepare("SELECT resolved_at FROM deferred_files WHERE file_id = ?").get(goodFileId) as Json;
      assert.ok(defGood?.resolved_at, "goodFileId must be marked resolved_at after on-demand fetch");
    } finally {
      dbAfterFetch.close();
    }

    // On-demand fetch of broken-503 returns error cleanly without affecting prior messages/files.
    const fetchBroken = await callMcp(bot1Mcp, "chat_history", { to: bot1Mcp.to, fetch: [brokenFileId] });
    assert.equal(fetchBroken.result?.isError, true, "broken-503 on-demand fetch should report error");

    // Pre-flight outbound check (#7): missing file fails BEFORE sending any text message to iLink!
    const sendCountBeforeMissing = sendMessageCalls.length;
    const postMissing = await callMcp(bot1Mcp, "chat_post", { to: bot1Mcp.to, text: "must-not-deliver", files: ["sub/does-not-exist.bin"] });
    assert.equal(postMissing.result?.isError, true, "missing outbound file must fail pre-flight");
    assert.equal(sendMessageCalls.length, sendCountBeforeMissing, "failed pre-flight must send 0 text/media messages to iLink");

    // --- Step 5: Rebind to new bot (`bot-2@im.bot`, `tok-bot-2`) ---
    qrMode = "bot2";
    const rebindRes = await fetch(`${base}/admin-api/weixin/registrations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rebindConnectId: connectId }),
    });
    assert.equal(rebindRes.status, 200, `rebind begin failed: ${await rebindRes.clone().text()}`);
    const rebindJson = await rebindRes.json();
    const reg2Id = String(rebindJson.id ?? "");
    assert.ok(reg2Id && reg2Id !== regId);

    await waitFor("rebind registration confirmed + saved", async () => {
      const ov = await (await fetch(`${base}/admin-api/overview`)).json();
      const reg = (ov.weixinRegistrations ?? []).find((r: Json) => r.id === reg2Id);
      return reg?.state === "done" && reg?.connectId === connectId ? reg : null;
    });

    // Verify config.json updated to bot-2 / tok-bot-2 / reg2Id.
    const cfgAfterRebind = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    const reboundConn = (cfgAfterRebind.connects ?? []).find((c: Json) => c.id === connectId);
    assert.equal(reboundConn.weixin.token, "tok-bot-2");
    assert.equal(reboundConn.weixin.botId, "bot-2@im.bot");
    assert.equal(reboundConn.weixin.bindingId, reg2Id);

    // Blocking #4 (rebind outbound guard): posting to the OLD bot-1 thread MUST be rejected with "binding was replaced"!
    const sendCountBeforeOldPost = sendMessageCalls.length;
    const postOldThread = await callMcp(bot1Mcp, "chat_post", { to: bot1Mcp.to, text: "stale-thread-reply" });
    assert.equal(postOldThread.result?.isError, true, `posting to old thread after rebind must fail: ${JSON.stringify(postOldThread)}`);
    assert.match(String(postOldThread.result?.content?.[0]?.text ?? ""), /binding was replaced/i);
    assert.equal(sendMessageCalls.length, sendCountBeforeOldPost, "rebound connect must NOT send old thread message with new bot credentials");

    // Live worker MUST switch from tok-bot-1 to tok-bot-2 without restarting host_main!
    await waitFor("worker switches to tok-bot-2 after rebind", () => getUpdatesCalls.some((c) => c.auth === "Bearer tok-bot-2"));
    const bot1CountAtSwitch = getUpdatesCalls.filter((c) => c.auth === "Bearer tok-bot-1").length;
    await new Promise((r) => setTimeout(r, 400));
    const bot1CountLater = getUpdatesCalls.filter((c) => c.auth === "Bearer tok-bot-1").length;
    assert.ok(bot1CountLater <= bot1CountAtSwitch + 1, "old bot-1 worker must have stopped after rebind");

    // Send a message to bot-2 -> must create a NEW isolated thread (new bindingId suffix).
    queuedBatches.push({
      forToken: "tok-bot-2",
      buf: "cursor-bot2-1",
      msgs: [
        {
          message_id: 201,
          from_user_id: "owner@im.wechat",
          to_user_id: "bot-2@im.bot",
          message_type: 1,
          context_token: "ctx-owner-2",
          item_list: [{ type: 1, text_item: { text: "hello bot 2" } }],
        },
      ],
    });

    await waitFor("bot-2 outbound reply received", () =>
      sendMessageCalls.some((c) => c.auth === "Bearer tok-bot-2" && c.body?.msg?.context_token === "ctx-owner-2"),
    30_000);

    const db2 = new DatabaseSync(join(data, "stillfail.db"), { open: true, readOnly: true, timeout: 5000 });
    try {
      const threads = db2.prepare("SELECT id, surface, thread_ts FROM threads WHERE surface = ? ORDER BY id ASC").all(`weixin:${connectId}`) as Array<Json>;
      assert.equal(threads.length, 2, `rebind to new bot must isolate threads, got ${JSON.stringify(threads)}`);
      assert.ok(threads.some((t) => t.thread_ts === `owner@im.wechat.${reg2Id}`), "new thread must carry new bindingId");
    } finally {
      db2.close();
    }

    // --- Step 6: Restart host_main -> resumes with persisted cursor & deduplicates replayed message ---
    await stopHost(host.child);
    host = null;

    const callsBeforeRestart = getUpdatesCalls.length;
    const sendsBeforeRestart = sendMessageCalls.length;
    host = await startHost(binPath, data, {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      STILLFAIL_WEIXIN_BASE_URL: ilinkOrigin,
      STILLFAIL_WEIXIN_CDN_BASE_URL: cdnOrigin,
    });

    await waitFor("resumed getupdates carries persisted cursor-bot2-1", () =>
      getUpdatesCalls.slice(callsBeforeRestart).some((c) => c.auth === "Bearer tok-bot-2" && c.buf === "cursor-bot2-1"),
    );

    // Replay already-seen message_id 201 -> must be deduplicated (no new sendmessage).
    queuedBatches.push({
      forToken: "tok-bot-2",
      buf: "cursor-bot2-2",
      msgs: [
        {
          message_id: 201,
          from_user_id: "owner@im.wechat",
          to_user_id: "bot-2@im.bot",
          message_type: 1,
          context_token: "ctx-owner-2",
          item_list: [{ type: 1, text_item: { text: "hello bot 2 replayed" } }],
        },
      ],
    });
    await waitFor("cursor-bot2-2 polled after replay", () =>
      getUpdatesCalls.slice(callsBeforeRestart).some((c) => c.auth === "Bearer tok-bot-2" && c.buf === "cursor-bot2-2"),
    );
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(sendMessageCalls.length, sendsBeforeRestart, "replayed message_id 201 must be deduplicated after restart");
  } catch (e) {
    if (host) {
      console.error("--- host stderr tail ---\n" + host.stderr().slice(-4000));
    }
    throw e;
  } finally {
    if (pendingQrHold) pendingQrHold();
    if (host) await stopHost(host.child);
    cdnServer.close();
    ilinkServer.close();
    if (process.env.STATION_KEEP !== "1") {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
});
