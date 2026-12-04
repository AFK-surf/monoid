import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  ITEM_TYPE,
  MESSAGE_TYPE,
  SESSION_EXPIRED_ERRCODE,
  WeixinClient,
  WeixinSessionExpiredError,
  aesEcbPaddedSize,
  decryptAesEcb,
  encryptAesEcb,
  filterWeixinMarkdown,
  parseAesKey,
} from "../src/weixin/client.ts";
import { WeixinState } from "../src/weixin/state.ts";
import { WeixinRegistrations } from "../src/weixin/register.ts";
import {
  WeixinSurface,
  decodeCdnDescriptor,
  encodeCdnDescriptor,
  formatWeixinCard,
  parseWeixinMessage,
  splitWeixinText,
} from "../src/weixin/surface.ts";
import { makeWeixin } from "../src/weixin/index.ts";
import { weixinEntry, weixinRoutes } from "../src/api/routes/weixin.ts";
import { parseThreadAddress } from "../src/agents/instructions.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { NameBook } from "../src/connects/names.ts";
import type { ChatEvent } from "../src/sessions/chat.ts";

type FakeState = {
  qrCount: number;
  qrStatuses: Array<Record<string, unknown>>;
  verifyCodesSeen: string[];
  updatesQueue: Array<Record<string, unknown>>;
  sentMessages: Array<Record<string, unknown>>;
  typingCalls: Array<Record<string, unknown>>;
  uploadedBlobs: Map<string, Buffer>;
  downloadBlobs: Map<string, Buffer>;
  notifyStartCalls: number;
  notifyStopCalls: number;
};

async function startFakeIlink() {
  const state: FakeState = {
    qrCount: 0,
    qrStatuses: [],
    verifyCodesSeen: [],
    updatesQueue: [],
    sentMessages: [],
    typingCalls: [],
    uploadedBlobs: new Map(),
    downloadBlobs: new Map(),
    notifyStartCalls: 0,
    notifyStopCalls: 0,
  };
  let uploadSeq = 0;

  const readBody = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readBody(req);
    const json = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === "/ilink/bot/get_bot_qrcode" && req.method === "POST") {
      state.qrCount += 1;
      return json(200, {
        qrcode: `qr-code-${state.qrCount}`,
        qrcode_img_content: `https://weixin.qq.com/x/qr-${state.qrCount}`,
      });
    }
    if (url.pathname === "/ilink/bot/get_qrcode_status" && req.method === "GET") {
      const vc = url.searchParams.get("verify_code");
      if (vc !== null) state.verifyCodesSeen.push(vc);
      const next = state.qrStatuses.shift() ?? { status: "wait" };
      return json(200, next);
    }
    if (url.pathname === "/ilink/bot/msg/notifystart") {
      state.notifyStartCalls += 1;
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/msg/notifystop") {
      state.notifyStopCalls += 1;
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/getupdates") {
      const next = state.updatesQueue.shift();
      if (next) return json(200, next);
      await new Promise((r) => setTimeout(r, 30));
      return json(200, { ret: 0, msgs: [] });
    }
    if (url.pathname === "/ilink/bot/sendmessage") {
      state.sentMessages.push(JSON.parse(body.toString("utf8")));
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/getconfig") {
      return json(200, { ret: 0, typing_ticket: "ticket-abc" });
    }
    if (url.pathname === "/ilink/bot/sendtyping") {
      state.typingCalls.push(JSON.parse(body.toString("utf8")));
      return json(200, { ret: 0 });
    }
    if (url.pathname === "/ilink/bot/getuploadurl") {
      uploadSeq += 1;
      const param = `up-param-${uploadSeq}`;
      return json(200, {
        ret: 0,
        upload_param: param,
        upload_full_url: `${baseUrl}/cdn/upload?encrypted_query_param=${param}`,
      });
    }
    if (url.pathname === "/cdn/upload") {
      const key = `dl-param-${uploadSeq}`;
      state.uploadedBlobs.set(key, body);
      res.writeHead(200, { "x-encrypted-param": key });
      res.end();
      return;
    }
    if (url.pathname === "/cdn/download" || url.pathname === "/c2c/download") {
      const p = url.searchParams.get("encrypted_query_param") ?? "";
      const blob = state.downloadBlobs.get(p) ?? state.uploadedBlobs.get(p);
      if (!blob) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(blob);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    cdnBaseUrl: `${baseUrl}/c2c`,
    state,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "stillfail-weixin-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("weixin client crypto & helpers", () => {
  it("encrypts and decrypts AES-128-ECB with PKCS#7 padding and parses all AES key encodings", () => {
    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const plain = Buffer.from("hello 微信 CDN!", "utf8");
    const enc = encryptAesEcb(plain, key);
    assert.equal(enc.length, aesEcbPaddedSize(plain.length));
    assert.deepEqual(decryptAesEcb(enc, key), plain);

    // 32-char hex
    assert.deepEqual(parseAesKey(null, "00112233445566778899aabbccddeeff"), key);
    // base64(16 raw bytes)
    assert.deepEqual(parseAesKey(key.toString("base64"), null), key);
    // base64(32 ASCII hex bytes)
    assert.deepEqual(parseAesKey(Buffer.from("00112233445566778899aabbccddeeff", "ascii").toString("base64"), null), key);
  });

  it("filters markdown, splits long messages, formats cards, and parses WeChat thread addresses", () => {
    assert.equal(
      filterWeixinMarkdown("##### Heading\n\n*中文斜体* ![alt](https://example.com/a.png)\n```ts\nconst x = 1;\n```"),
      "Heading\n\n中文斜体 alt\n```ts\nconst x = 1;\n```",
    );
    const chunks = splitWeixinText("a".repeat(30) + "\n\n" + "b".repeat(30), 40);
    assert.deepEqual(chunks, ["a".repeat(30), "b".repeat(30)]);
    assert.equal(
      formatWeixinCard("Pick one", { type: "options", options: [{ label: "Yes", detail: "Do it" }, { label: "No" }] }),
      "Pick one\n\n1. Yes — Do it\n2. No",
    );
    assert.deepEqual(parseThreadAddress("o9cq80_abc@im.wechat/o9cq80_abc@im.wechat"), [
      "o9cq80_abc@im.wechat",
      "o9cq80_abc@im.wechat",
    ]);
    assert.equal(parseThreadAddress("o9cq80_abc@im.wechat/other@im.wechat"), null);
  });

  it("parses inbound text, quoted ref_msg, image, voice, file, and video items", () => {
    const parsed = parseWeixinMessage({
      message_id: 42,
      from_user_id: "user1@im.wechat",
      item_list: [
        {
          type: ITEM_TYPE.TEXT,
          text_item: { text: "Reply text" },
          ref_msg: { title: "Quoted", message_item: { text_item: { text: "Original msg" } } },
        },
        {
          type: ITEM_TYPE.IMAGE,
          image_item: {
            aeskey: "00112233445566778899aabbccddeeff",
            hd_size: 1234,
            media: { encrypt_query_param: "p-img" },
          },
        },
        {
          type: ITEM_TYPE.VOICE,
          voice_item: { text: "Transcribed voice" },
        },
        {
          type: ITEM_TYPE.FILE,
          file_item: { file_name: "spec.pdf", len: "99", media: { full_url: "https://cdn/spec", aes_key: Buffer.alloc(16, 1).toString("base64") } },
        },
      ],
    });
    assert.equal(parsed.text, "[Quote: Original msg]\nReply text\nTranscribed voice");
    assert.equal(parsed.files.length, 2);
    assert.equal(parsed.files[0]!.name, "image-42-1.jpg");
    assert.deepEqual(decodeCdnDescriptor(parsed.files[0]!.url!), {
      encryptQueryParam: "p-img",
      aesKeyHex: "00112233445566778899aabbccddeeff",
    });
    assert.equal(parsed.files[1]!.name, "spec.pdf");
    assert.equal(parsed.files[1]!.size, 99);
    assert.deepEqual(decodeCdnDescriptor(encodeCdnDescriptor({ fullUrl: "https://x" })), { fullUrl: "https://x" });
  });
});

describe("weixin surface & fake iLink server", () => {
  it("polls getupdates, persists cursor & context_token, sends replies with CDN upload & downloads encrypted media", async () => {
    const fake = await startFakeIlink();
    const dir = makeTemp();
    try {
      const mediaKey = Buffer.from("ffeeddccbbaa99887766554433221100", "hex");
      const rawImage = Buffer.from("fake-jpeg-bytes-12345");
      fake.state.downloadBlobs.set("img-enc-1", encryptAesEcb(rawImage, mediaKey));
      fake.state.updatesQueue.push({
        ret: 0,
        get_updates_buf: "cursor-1",
        msgs: [
          {
            message_id: 1001,
            from_user_id: "alice@im.wechat",
            message_type: MESSAGE_TYPE.USER,
            context_token: "ctx-alice-1",
            item_list: [
              { type: ITEM_TYPE.TEXT, text_item: { text: "你好" } },
              {
                type: ITEM_TYPE.IMAGE,
                image_item: {
                  aeskey: mediaKey.toString("hex"),
                  hd_size: rawImage.length,
                  media: { encrypt_query_param: "img-enc-1" },
                },
              },
            ],
          },
          // Duplicate should be ignored
          {
            message_id: 1001,
            from_user_id: "alice@im.wechat",
            message_type: MESSAGE_TYPE.USER,
            context_token: "ctx-alice-1",
            item_list: [{ type: ITEM_TYPE.TEXT, text_item: { text: "你好" } }],
          },
        ],
      });

      const state = new WeixinState(join(dir, "weixin-state.json"));
      const book = new NameBook(join(dir, "weixin-names.json"));
      const surface = new WeixinSurface({
        connect: "wx-1",
        token: "bot-tok",
        botId: "bot-1@im.bot",
        baseUrl: fake.baseUrl,
        cdnBaseUrl: fake.cdnBaseUrl,
        state,
        book,
        backoffMs: 20,
      });

      const events: ChatEvent[] = [];
      await surface.start(async (ev) => {
        events.push(ev);
      });

      for (let i = 0; i < 40 && events.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(events.length, 1);
      const ev = events[0]!;
      assert.equal(ev.type, "message");
      assert.equal(ev.message.channel, "alice@im.wechat");
      assert.equal(ev.message.threadTs, "alice@im.wechat");
      assert.equal(ev.message.text, "你好");
      assert.equal(ev.message.files?.length, 1);
      assert.equal(state.cursor("wx-1"), "cursor-1");
      assert.equal(state.contextToken("wx-1", "alice@im.wechat"), "ctx-alice-1");

      // Download encrypted inbound image
      const downloaded = await surface.download(ev.message.files![0]!);
      assert.deepEqual(Buffer.from(downloaded), rawImage);

      // Post reply + file attachment
      const attachPath = join(dir, "note.txt");
      writeFileSync(attachPath, "attachment payload");
      await surface.post(
        { channel: "alice@im.wechat", threadTs: "alice@im.wechat" },
        "收到！",
        [{ name: "note.txt", path: attachPath, size: 18 }],
        { type: "options", options: [{ label: "继续" }] },
      );
      assert.equal(fake.state.sentMessages.length, 2);
      assert.equal((fake.state.sentMessages[0]!.msg as any).context_token, "ctx-alice-1");
      assert.equal((fake.state.sentMessages[0]!.msg as any).item_list[0].text_item.text, "收到！\n\n1. 继续");
      const fileItem = (fake.state.sentMessages[1]!.msg as any).item_list[0].file_item;
      assert.equal(fileItem.file_name, "note.txt");
      const uploadedEnc = fake.state.uploadedBlobs.get(fileItem.media.encrypt_query_param)!;
      const uploadedKey = parseAesKey(fileItem.media.aes_key, null)!;
      assert.equal(decryptAesEcb(uploadedEnc, uploadedKey).toString("utf8"), "attachment payload");

      // Typing indicator
      surface.working({ channel: "alice@im.wechat", threadTs: "alice@im.wechat" }, null, "Thinking");
      for (let i = 0; i < 30 && fake.state.typingCalls.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(fake.state.typingCalls.length, 1);
      assert.equal(fake.state.typingCalls[0]!.typing_ticket, "ticket-abc");
      assert.equal(fake.state.typingCalls[0]!.status, 1);

      await surface.stop();
      await state.written();
      assert.ok(fake.state.notifyStartCalls >= 1);
      assert.ok(fake.state.notifyStopCalls >= 1);

      // Reload state from disk to confirm persistence
      const reloaded = new WeixinState(join(dir, "weixin-state.json"));
      assert.equal(reloaded.cursor("wx-1"), "cursor-1");
      assert.equal(reloaded.contextToken("wx-1", "alice@im.wechat"), "ctx-alice-1");
    } finally {
      await fake.close();
    }
  });

  it("detects -14 session expiration from getupdates", async () => {
    const fake = await startFakeIlink();
    try {
      fake.state.updatesQueue.push({ ret: SESSION_EXPIRED_ERRCODE, errmsg: "session expired" });
      const client = new WeixinClient({ baseUrl: fake.baseUrl, token: "expired-tok" });
      await assert.rejects(() => client.getUpdates(""), WeixinSessionExpiredError);
    } finally {
      await fake.close();
    }
  });
});

describe("weixin QR registration, PIN verification, autoSave & re-bind routes", () => {
  it("completes QR scan -> verify PIN -> confirmed -> autoSave connect and supports re-bind", async () => {
    const fake = await startFakeIlink();
    const dir = makeTemp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ profiles: [{ id: "p1", access: { kind: "env" }, runtimes: ["claude"] }], connects: [] }));
    const config = new ConfigFile(cfgPath);
    const weixin = makeWeixin({
      data: dir,
      config,
      pollGapMs: 15,
      store: { surface: () => "weixin:x" } as any,
      receive: async () => {},
      bound: () => false,
      create: () => ({
        platform: () => "weixin",
        botUserId: () => "bot@im.bot",
        botId: () => "bot@im.bot",
        botName: () => "MyBot",
        workspace: () => "bot@im.bot",
        identity: () => ({ team: "", teamId: "", url: fake.baseUrl, botUserId: "bot@im.bot", botName: "MyBot", botImage: null, botId: "bot@im.bot" }),
        socket: () => ({ connected: true, lastError: null }),
        onChange: () => () => {},
        refreshIdentity: async () => {},
        start: async () => {},
        stop: async () => {},
        post: async () => "m1",
      }),
    });

    try {
      // Simulate: scaned -> need_verifycode -> confirmed
      fake.state.qrStatuses.push(
        { status: "scaned" },
        { status: "need_verifycode" },
        { status: "need_verifycode" },
      );

      const routes = weixinRoutes({
        weixin,
        config,
        data: dir,
        hub: () => undefined,
        overview: async () => ({ ok: true }),
        place: () => null,
        heldBy: async () => null,
      });
      const call = async (method: string, path: string, body?: unknown) => {
        const route = routes.find((rt) => rt.method === method && rt.pattern.test(path));
        assert.ok(route, `no route for ${method} ${path}`);
        const match = route.pattern.exec(path)!;
        return route.handle(
          {
            method,
            path,
            query: [],
            headers: {},
            body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
            viewer: { sub: "u1", email: "alice@example.com", name: "Alice", role: "owner", workspace: "", device: "d1" },
            lang: "en",
          },
          match.slice(1),
        );
      };

      const startRes = await call("POST", "/weixin/registrations", {
        baseUrl: fake.baseUrl,
        botName: "Personal WX",
        bind: { runtime: "claude" },
        mode: "single-session",
      });
      assert.equal(startRes.status, 200);
      const started = JSON.parse(startRes.body.toString("utf8"));
      assert.ok(started.id);
      assert.equal(started.url, "https://weixin.qq.com/x/qr-1");

      // Wait until state reaches "verify"
      for (let i = 0; i < 60; i++) {
        const list = weixin.registrations.of("alice@example.com", "");
        if (list[0]?.state === "verify") break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(weixin.registrations.of("alice@example.com", "")[0]?.state, "verify");

      // Queue confirmation and submit PIN code
      fake.state.qrStatuses.push({
        status: "confirmed",
        bot_token: "fresh-bot-token",
        ilink_bot_id: "wxbot-1@im.bot",
        baseurl: fake.baseUrl,
        ilink_user_id: "owner@im.wechat",
      });
      const verifyRes = await call("POST", `/weixin/registrations/${started.id}/verify`, { code: "123456" });
      assert.equal(verifyRes.status, 200);

      for (let i = 0; i < 80; i++) {
        const list = weixin.registrations.of("alice@example.com", "");
        if (list[0]?.connectId) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const doneReg = weixin.registrations.of("alice@example.com", "")[0]!;
      assert.equal(doneReg.state, "done");
      assert.equal(doneReg.error, null);
      assert.ok(doneReg.connectId);
      assert.ok(fake.state.verifyCodesSeen.includes("123456"));

      // Verify saved connect & shown() does not leak token
      const savedConnect = (config.raw().connects as any[]).find((c) => c.id === doneReg.connectId);
      assert.ok(savedConnect);
      assert.equal(savedConnect.kind, "weixin");
      assert.equal(savedConnect.weixin.token, "fresh-bot-token");
      assert.equal(savedConnect.weixin.botId, "wxbot-1@im.bot");
      const shown = weixin.shown(savedConnect) as any;
      assert.equal(shown.weixin.hasToken, true);
      assert.equal("token" in shown.weixin, false);

      // Verify weixinEntry preserves token when omitted
      const edited = weixinEntry({ botName: "Renamed WX" }, savedConnect.weixin);
      assert.equal(edited.token, "fresh-bot-token");
      assert.equal(edited.botName, "Renamed WX");

      // Re-bind the existing connect with a new bot account (should update token & drop stale state)
      weixin.weixinState.setCursor(doneReg.connectId!, "old-cursor");
      fake.state.qrStatuses.push({
        status: "confirmed",
        bot_token: "rebound-token-2",
        ilink_bot_id: "wxbot-2@im.bot",
        baseurl: fake.baseUrl,
        ilink_user_id: "owner2@im.wechat",
      });
      const rebindRes = await call("POST", "/weixin/registrations", {
        baseUrl: fake.baseUrl,
        rebindConnectId: doneReg.connectId,
      });
      assert.equal(rebindRes.status, 200);
      const rebindId = JSON.parse(rebindRes.body.toString("utf8")).id;
      for (let i = 0; i < 80; i++) {
        const reg = weixin.registrations.of("alice@example.com", "").find((r) => r.id === rebindId);
        if (reg?.connectId === doneReg.connectId) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const updatedConnect = (config.raw().connects as any[]).find((c) => c.id === doneReg.connectId);
      assert.equal(updatedConnect.weixin.token, "rebound-token-2");
      assert.equal(updatedConnect.weixin.botId, "wxbot-2@im.bot");
      assert.equal(weixin.weixinState.cursor(doneReg.connectId!), "");
    } finally {
      await weixin.close();
      await fake.close();
    }
  });

  it("auto-refreshes expired QR codes up to 3 times before marking expired", async () => {
    const fake = await startFakeIlink();
    try {
      fake.state.qrStatuses.push(
        { status: "expired" },
        { status: "expired" },
        { status: "expired" },
        { status: "expired" },
      );
      const regs = new WeixinRegistrations({ pollGapMs: 15 });
      const made = await regs.begin("u1", { baseUrl: fake.baseUrl });
      for (let i = 0; i < 80; i++) {
        if (regs.of("u1", null)[0]?.state === "expired") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(regs.of("u1", null)[0]?.state, "expired");
      assert.equal(fake.state.qrCount, 4); // 1 initial + 3 refreshes
      assert.equal(made.id.length, 24);
      await regs.close();
    } finally {
      await fake.close();
    }
  });
});
