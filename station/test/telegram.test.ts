// Telegram bot connects: the Bot API client, MarkdownV2, update parsing, admission, the offset kept only once an update
// is kept, 409/401/429 and backoff, cards and their buttons, files, pairing, routes and state. The Bot API is an in-memory
// fake behind an injected fetch (no socket, no timer), time is a TestClock (test/hub-fakes.ts). The vectors in
// fixtures/telegram-vectors.json are the Pion station's too.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duration } from "effect";
import { API_ORIGIN, type FetchLike, MAX_DOWNLOAD_BYTES, TelegramApiError, TelegramClient, retryAfterHeader, tokenRefused } from "../src/telegram/client.ts";
import { escapeV2, fallbackChunks, markdownChunks, toMarkdownV2 } from "../src/telegram/markdown.ts";
import { describeStep, mediaGroupJson, postPlan } from "../src/telegram/plan.ts";
import { type ReactOutcome, type ReactStep, nextWant, reactStep, reactionParams, reactionTarget, shownAfter } from "../src/telegram/reaction.ts";
import { ALBUM_IDLE_MS, ALBUM_MOST_MS, MAX_ALBUM_ITEMS, albumGroup, albumKey, albumRuns, albumStep, mergeAlbum } from "../src/telegram/album.ts";
import { TelegramState } from "../src/telegram/state.ts";
import { MAX_USERS, PASS_AFTER_FAILURES, PASS_AFTER_MS, TelegramSurface, addressOf, answeredEdit, formatCard, forwardName, parseUpdate, pickKeyboard, pickStep, passDue, repliedOf, pollAction, updateFailureTransient } from "../src/telegram/surface.ts";
import { type TelegramParts, makeTelegram, telegramStateKey } from "../src/telegram/index.ts";
import { telegramEntry, telegramRoutes } from "../src/api/routes/telegram.ts";
import { parseThreadAddress } from "../src/agents/instructions.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { PrivateFile } from "../src/ops/files.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import type { ChatEvent, Handler } from "../src/sessions/chat.ts";
import { Hub, Retiring } from "../src/sessions/hub.ts";
import { RemoteSurface, describe as describeConnect } from "../src/connects/remote.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { MessageWriteBusy, Store } from "../src/store/store.ts";
import { FakeDriver, Rig, given, settle, testClock } from "./hub-fakes.ts";

type Json = any;

const vectors = JSON.parse(readFileSync(new URL("./fixtures/telegram-vectors.json", import.meta.url), "utf8"));

const TOKEN = `123456:${"A".repeat(35)}`;
const OTHER_TOKEN = `654321:${"B".repeat(35)}`;
const BOT = { id: 123456, is_bot: true, first_name: "My Bot", username: "my_bot", can_join_groups: true, can_read_all_group_messages: false };
const ALICE = { id: 987654321, is_bot: false, first_name: "Alice", username: "alice" };
const PRIVATE = { id: 987654321, type: "private" };
const GROUP = { id: -1001234567890, type: "supergroup", title: "Team" };
const viewer = { sub: "u1", email: "alice@example.com", name: "Alice", role: "owner", workspace: "", device: "d1" };

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "stillfail-telegram-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Call = { method: string; params: Json; form?: Record<string, unknown>; url: string };

/// The Bot API in memory: methods by name, `getUpdates` held until a batch (or an error) is pushed or the request is
/// aborted, every call recorded. A token not in `bots` is refused as Telegram refuses one (401).
function makeFake() {
  const calls: Call[] = [];
  const bots = new Map<string, Json>([[TOKEN, BOT]]);
  const queue: Array<Json[] | { status: number; description: string; parameters?: Json } | (() => Promise<Json>)> = [];
  let waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach((w) => w());
  let nextId = 500;
  const handlers: Record<string, (params: Json, call: Call) => Json | Promise<Json>> = {};
  const files = new Map<string, Uint8Array | (() => ReadableStream<Uint8Array>)>();
  const json = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fail = (status: number, description: string, parameters?: Json) => json(status, { ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) });
  const fetchLike: FetchLike = async (input, init) => {
    const url = String(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
    assert.ok(url.startsWith(`${API_ORIGIN}/`), `only api.telegram.org is asked: ${url.replace(/bot[^/]+/, "bot<token>")}`);
    const file = /^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (file) {
      calls.push({ method: "file", params: { path: file[2] }, url });
      const got = files.get(file[2]!);
      if (got === undefined || !bots.has(file[1]!)) return new Response("no", { status: 404 });
      return new Response(typeof got === "function" ? got() : new Uint8Array(got), { status: 200 });
    }
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    assert.ok(m, `a Bot API url: ${url}`);
    const [, token, method] = m as RegExpExecArray;
    const body = init?.body;
    let params: Json = {};
    let form: Record<string, unknown> | undefined;
    if (typeof body === "string") params = JSON.parse(body);
    else if (body instanceof FormData) {
      form = Object.fromEntries(body.entries());
      params = Object.fromEntries([...body.entries()].filter(([, v]) => typeof v === "string"));
    }
    const call: Call = { method: method!, params, form, url };
    calls.push(call);
    const bot = bots.get(token!);
    if (bot === undefined) return fail(401, "Unauthorized");
    if (method === "getUpdates") {
      let next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            waiters = waiters.filter((w) => w !== onWake);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          const onWake = () => {
            sig?.removeEventListener("abort", onAbort);
            resolve();
          };
          if (sig?.aborted) return onAbort();
          sig?.addEventListener("abort", onAbort, { once: true });
          waiters.push(onWake);
        });
        next = queue.shift() ?? [];
      }
      if (typeof next === "function") return next().then((v) => json(200, { ok: true, result: v }));
      if (!Array.isArray(next)) return fail(next.status, next.description, next.parameters);
      return json(200, { ok: true, result: next });
    }
    if (handlers[method!]) {
      const out = await handlers[method!]!(params, call);
      if (out instanceof Response) return out;
      return json(200, { ok: true, result: out });
    }
    switch (method) {
      case "getMe":
        return json(200, { ok: true, result: bot });
      case "getWebhookInfo":
        return json(200, { ok: true, result: { url: "" } });
      case "sendMessage":
      case "sendPhoto":
      case "sendDocument":
        return json(200, { ok: true, result: { message_id: nextId++, chat: { id: params.chat_id } } });
      case "sendMediaGroup": {
        // (the real Bot API refuses an album whose items disagree on where the caption goes)
        const items = JSON.parse(params.media) as { show_caption_above_media?: boolean }[];
        if (new Set(items.map((m) => m.show_caption_above_media === true)).size > 1) return fail(400, "Bad Request: parameter show_caption_above_media must be the same for all messages");
        return json(200, { ok: true, result: items.map(() => ({ message_id: nextId++, chat: { id: params.chat_id } })) });
      }
      case "getFile":
        return json(200, { ok: true, result: { file_id: params.file_id, file_path: `docs/${params.file_id}` } });
      default:
        return json(200, { ok: true, result: true });
    }
  };
  const of = (method: string) => calls.filter((c) => c.method === method);
  return {
    calls,
    bots,
    files,
    handlers,
    fetch: fetchLike,
    of,
    fail,
    push: (batch: (typeof queue)[number]) => {
      queue.push(batch);
      wake();
    },
    offsets: () => of("getUpdates").map((c) => c.params.offset ?? null),
  };
}

const message = (id: number, text: string, over: Json = {}, chat: Json = PRIVATE) => ({ message_id: id, from: ALICE, chat, text, ...over });
const update = (id: number, msg: Json, kind = "message") => ({ update_id: id, [kind]: msg });

/// A station's Telegram part over a config.json in a temp directory, the fake Bot API and a TestClock; `received` is
/// what the hub is handed. Connect `mybot` is in the config, with Alice paired.
async function world(opts: { receive?: (connect: string, event: ChatEvent) => Promise<void>; users?: Json[]; connects?: boolean; stateFile?: string; newCode?: () => string; file?: (path: string) => { write(text: string): Promise<void>; written(): Promise<void> } } = {}) {
  const dir = makeTemp();
  if (opts.stateFile !== undefined) writeFileSync(join(dir, "telegram-state.json"), opts.stateFile);
  const time = testClock();
  const fake = makeFake();
  const config = new ConfigFile(dir);
  const users = opts.users ?? [{ id: String(ALICE.id), name: "Alice", by: "alice@example.com", at: 1 }];
  config.update((doc) => {
    doc.profiles = [{ id: "cl", runtime: "claude", home: join(dir, "h") }];
    doc.connects = opts.connects === false ? [] : [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" }, workspace: "ws", telegram: { botToken: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", users } }];
  });
  const store = Store.open(":memory:", null, time.clock);
  const received: ChatEvent[] = [];
  const parts = makeTelegram({
    data: dir,
    store,
    config,
    receive: opts.receive ?? (async (_c, event) => void received.push(event)),
    bound: () => true,
    fetch: fake.fetch,
    clock: time.clock,
    station: () => "Mac",
    ...(opts.file !== undefined ? { stateFile: opts.file(join(dir, "telegram-state.json")) } : {}),
    ...(opts.newCode !== undefined ? { newCode: opts.newCode } : {}),
  });
  await parts.reconcile();
  await settle();
  const key = telegramStateKey({ id: "mybot", botId: "123456", workspace: "ws" });
  return {
    dir,
    time,
    fake,
    config,
    store,
    parts,
    received,
    key,
    surface: () => parts.chat("mybot") as TelegramSurface,
    close: async () => {
      await parts.close();
      store.close();
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;
const withWorld = async (opts: Parameters<typeof world>[0], f: (w: World) => Promise<void>) => {
  const w = await world(opts);
  try {
    await f(w);
  } finally {
    await w.close();
  }
};

describe("telegram client", () => {
  it("reports Telegram's status, never a URL or the token, and asks only api.telegram.org", async () => {
    const fake = makeFake();
    fake.bots.set(OTHER_TOKEN, BOT);
    const client = new TelegramClient({ token: TOKEN, fetch: fake.fetch });
    assert.equal((await client.getMe()).username, "my_bot");
    const bad = new TelegramClient({ token: `999999:${"C".repeat(35)}`, fetch: fake.fetch });
    await assert.rejects(() => bad.getMe(), (e: unknown) => e instanceof TelegramApiError && e.status === 401 && !e.message.includes("C".repeat(35)));
    fake.handlers.getMe = () => fake.fail(404, "Not Found") as unknown as Json;
    await assert.rejects(() => client.getMe(), (e: unknown) => e instanceof TelegramApiError && e.status === 404);
    // a failed fetch names its URL: the token is taken out
    const leaky = new TelegramClient({ token: TOKEN, fetch: async (url) => { throw new Error(`connect ECONNREFUSED ${String(url)}`); } });
    await assert.rejects(() => leaky.getMe(), (e: unknown) => e instanceof TelegramApiError && e.status === 0 && !(e as Error).message.includes(TOKEN) && (e as Error).message.includes("<token>"));
    // an error body that carries its parameters
    fake.handlers.getUpdates = undefined as never;
    const limited = new TelegramClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } }), { status: 429 }) });
    await assert.rejects(() => limited.getMe(), (e: unknown) => e instanceof TelegramApiError && e.retryAfter === 7);
    const moved = new TelegramClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "group chat was upgraded", parameters: { migrate_to_chat_id: -1002 } }), { status: 400 }) });
    await assert.rejects(() => moved.sendMessage({}), (e: unknown) => e instanceof TelegramApiError && e.migrateTo === "-1002");
  });

  it("downloads by getFile and the file url, and stops a stream at the limit", async () => {
    const fake = makeFake();
    const client = new TelegramClient({ token: TOKEN, fetch: fake.fetch });
    fake.files.set("docs/f1", new Uint8Array([1, 2, 3]));
    assert.deepEqual([...(await client.download("f1"))], [1, 2, 3]);
    let pulled = 0;
    fake.files.set("docs/big", () => new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); if (pulled >= 20) c.close(); } }));
    await assert.rejects(() => client.download("big", 2500), /exceeds size limit/);
    assert.ok(pulled <= 4, `aborted early, pulled ${pulled}`);
    assert.equal(MAX_DOWNLOAD_BYTES, 20 * 1024 * 1024);
    fake.handlers.getFile = () => ({ file_path: "../../etc/passwd" });
    await assert.rejects(() => client.download("x"), /no usable file path/);
  });
});

describe("telegram markdown and cards", () => {
  it("escapes as the vectors say (shared with the Pion station)", () => {
    for (const v of vectors.markdown) assert.equal(toMarkdownV2(v.input), v.v2, v.name);
    assert.equal(escapeV2("a.b`c\\d", "code"), "a.b\\`c\\\\d");
    assert.equal(escapeV2("a)b(c\\", "url"), "a\\)b(c\\\\");
  });

  it("plans a post and writes an album's media as the vectors say (shared with the Pion station)", () => {
    for (const v of vectors.posts) assert.deepEqual(postPlan(v.chunks.map((md: string) => ({ md })), v.files, v.asked, v.keyboard).map(describeStep), v.out, v.name);
    for (const v of vectors.mediaGroups) assert.equal(mediaGroupJson(v.count, v.caption, v.plain, v.above), v.out, v.name);
  });

  it("never links to anything but http, https or tg, and never says more than it was given (I1, I2)", () => {
    const parts = ["![", "](", ")", "[", "a", "b.png", "http://x/y", "tg://u", "data:x", "file:///a/b", " ", "\\", "`", "*", "_", "~~", "C:\\d\\e.png", "../", "(", "]", "!", "\n"];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let n = 0; n < 4000; n++) {
      const input = Array.from({ length: 1 + (next() % 12) }, () => parts[next() % parts.length]).join("");
      for (const c of markdownChunks(input)) {
        for (const m of c.v2.matchAll(/(?<!\\)\]\(((?:[^)\\]|\\.)*)\)/g)) assert.match(m[1]!, /^(https?|tg):\/\//i, `${JSON.stringify(input)} => ${JSON.stringify(c.v2)}`);
        const visible = c.v2.replace(/\\(.)/g, "$1").replace(/(?<!\\)[`*_~]/g, "").replace(/\[|\]\([^)]*\)/g, "");
        assert.ok(visible.length <= c.md.length, `${JSON.stringify(input)} => ${JSON.stringify(c.v2)}`);
      }
    }
  });

  it("splits long text, closing and opening a code block at each cut, every piece at most 4096 once converted", () => {
    for (const v of vectors.chunks) assert.deepEqual(markdownChunks(v.input, v.limit), v.out, v.name);
    const long = markdownChunks(`${".".repeat(5000)}\n\n\`\`\`js\n${"x();\n".repeat(1500)}\`\`\``);
    assert.ok(long.length >= 4);
    for (const c of long) assert.ok(c.v2.length <= 4096, `${c.v2.length}`);
    assert.ok(long.at(-1)!.v2.startsWith("```js"));
  });

  it("says a refused keyboard's last message in numbered words as the vectors say", () => {
    for (const v of vectors.fallbacks) assert.deepEqual(fallbackChunks(markdownChunks(v.text, v.limit), v.options, v.hint ?? "", v.limit), v.out, v.name);
  });

  it("makes the card of a question as the vectors say, its callback data within 64 bytes", () => {
    for (const v of vectors.cards) assert.deepEqual(formatCard(v.message, v.card, v.lang), v.out, v.name);
    // (a login card says only what the station attached, in the station's language)
    const login = { type: "login", page: { url: "https://github.com/login/device", code: "ABCD-1234" } };
    assert.equal(formatCard("x", login, "zh").text, "x\n\n登录：https://github.com/login/device\n代码：ABCD-1234");
    assert.equal(formatCard("x", { type: "login" }, "zh").text, "x\n\n请在 still.fail app 里完成登录。");
    assert.equal(formatCard("x", { type: "login" }, "ja").text, "x\n\nstill.fail アプリでサインインを完了してください。");
    const options = Array.from({ length: 12 }, (_, i) => ({ label: `option ${i}`, recommended: i === 3 }));
    const { keyboard } = formatCard("q", { type: "options", options }, "en");
    assert.equal(keyboard.inline_keyboard.at(-1)[0].text, "option 3");
    for (const [row] of keyboard.inline_keyboard) assert.ok(Buffer.byteLength(row.callback_data) <= 64);
    // (every button of a multi-select card is as short: `sf:m:<i>:<b>`, `sf:r:<i>:<b>`, `sf:ok`)
    for (const v of vectors.cards) for (const [row] of v.out.keyboard?.inline_keyboard ?? []) assert.ok(Buffer.byteLength(row.callback_data) <= 64, v.name);
  });

  it("makes the buttons of a multi-select card and what a press of them comes to as the vectors say", () => {
    for (const v of vectors.picks.keyboards) assert.deepEqual(pickKeyboard(v.options, v.mask, v.confirm), v.out, v.name);
    for (const v of vectors.picks.steps) assert.deepEqual(pickStep(v.picks, v.latest), v.out, v.name);
  });
});

describe("telegram updates", () => {
  it("parses each kind of update as the vectors say, and the places of its threads", () => {
    for (const c of vectors.parse.cases) assert.deepEqual(JSON.parse(JSON.stringify(parseUpdate(c.update, vectors.parse.bot, new Set(vectors.parse.users)))), c.parsed, c.name);
    const find = (name: string) => vectors.parse.cases.find((c: Json) => c.name === name).parsed;
    assert.equal(find("private text").event.message.threadTs, "tg_987654321");
    assert.equal(find("group mention").event.message.channel, "tg_-1001234567890");
    assert.equal(find("group mention").event.message.text, "status please");
    assert.equal(find("forum topic").event.message.threadTs, "tg_-1001234567890.t42");
    assert.equal(find("forum topic").event.message.quoted, undefined);
    assert.equal(find("reply to person").event.message.quoted, "5");
    assert.equal(find("largest photo").event.message.files[0].url, "tg-file:b");
    assert.equal(find("big document").event.message.files[0].url, null);
    assert.equal(find("group not addressed").event.message.addressed, false);
    assert.equal(find("group reply to bot").event.message.quoted, "9");
    assert.deepEqual(find("animation and its document").event.message.files.map((f: Json) => f.name), ["animation-40.mp4"]);
    assert.equal(find("big animation").event.message.files[0].url, null);
    assert.equal(find("forward of a file only").event.message.text, "Forwarded from Bob Ray");
    assert.equal(find("stranger forwards a code").type, "ignore");
  });

  it("names the message a reply quotes and the edit of an answered card as the vectors say (shared with the Pion station)", () => {
    for (const v of vectors.replied) assert.deepEqual(JSON.parse(JSON.stringify(repliedOf(v.message, v.bot))), v.out, v.name);
    for (const v of vectors.answeredEdits) assert.deepEqual(answeredEdit(v.text, v.entities, v.line), v.out, v.name);
  });

  it("says the forward's origin in the station's language, once, where the name is", () => {
    const fwd = { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "{name} {name}" } };
    const said = (u: Json, from?: string) => (parseUpdate(u, vectors.parse.bot, new Set(vectors.parse.users), from) as Json).event.message.text;
    assert.equal(said(update(1, message(10, "hi", fwd)), "转发自 {name}"), "转发自 {name} {name}\nhi");
    assert.equal(said(update(1, message(10, "hi", fwd)), "{name} says"), "{name} {name} says\nhi");
    assert.equal(said(update(2, message(11, "hi", {}))), "hi");
    // (an edit of a message is no forward: nothing is added to it)
    assert.equal((parseUpdate(update(3, message(12, "hi", fwd), "edited_message"), vectors.parse.bot, new Set(vectors.parse.users)) as Json).event.text, "hi");
  });

  it("takes a stranger's message for nothing: no event, no answer, and its offset kept all the same", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, message(10, "let me in", { from: { id: 5, is_bot: false, first_name: "Eve" } }, { id: 5, type: "private" })), update(2, message(11, "hello"))]);
      await settle();
      assert.deepEqual(w.received.map((e) => (e.type === "message" ? e.message.text : "")), ["hello"]);
      assert.equal(w.fake.of("sendMessage").length, 0);
      assert.equal(w.parts.telegramState.offset(w.key), 3);
    });
  });
});

describe("telegram polling", () => {
  it("keeps an update's offset only once it is kept, and asks for it again after a failure", async () => {
    let fail = true;
    await withWorld({ receive: async () => { if (fail) { fail = false; throw new Error("busy"); } } }, async (w) => {
      w.fake.push([update(41, message(10, "one"))]);
      await settle();
      assert.equal(w.parts.telegramState.offset(w.key), null);
      w.fake.push([update(41, message(10, "one"))]);
      await w.time.adjust(1000);
      await settle();
      assert.equal(w.parts.telegramState.offset(w.key), 42);
      assert.deepEqual(w.fake.offsets().slice(0, 3), [null, null, 42]);
    });
  });

  it("leaves one message once in the hub when an update comes again", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    try {
      const same = update(7, message(10, "hello"));
      fake.push([same]);
      fake.push([same]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(state.offset("k"), 8);
      const thread = store.openThread("telegram:mybot", "tg_987654321", "tg_987654321", null, null);
      assert.equal(store.messageCount(thread.id), 1);
      assert.equal(hub.surface("mybot"), "telegram:mybot");
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("a refused chat's notice that Telegram refuses for now keeps the offset; one it can never take is passed", async () => {
    // (an ACP connect that binds no profile: its new chat is refused for good, and its thread is told so)
    const run = async (refuse: Json | null, f: (o: { state: TelegramState; fake: ReturnType<typeof makeFake>; time: ReturnType<typeof testClock>; push: () => void }) => Promise<void>) => {
      const dir = makeTemp();
      const time = testClock();
      const store = Store.open(":memory:", null, time.clock);
      const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "acp" } }] }, dir);
      const fake = makeFake();
      if (refuse !== null) fake.handlers.sendMessage = () => fake.fail(refuse.status, refuse.description) as unknown as Json;
      const state = new TelegramState(join(dir, "telegram-state.json"));
      const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
      const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
      hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
      try {
        fake.push([update(7, message(10, "hello"))]);
        await surface.start((ev) => hub.receive("mybot", ev));
        await settle();
        await f({ state, fake, time, push: () => fake.push([update(7, message(10, "hello"))]) });
      } finally {
        await surface.stop();
        await hub.shutdown();
        store.close();
      }
    };
    // 500: Telegram is failing for now. The update is kept, and comes again, and is passed once the notice went.
    await run({ status: 500, description: "Internal Server Error" }, async ({ state, fake, time, push }) => {
      assert.equal(fake.of("sendMessage").length, 1, "the notice was tried");
      assert.equal(state.offset("k"), null, "not acked: the update comes again");
      fake.handlers.sendMessage = undefined as never;
      push();
      await time.adjust(1000);
      await settle();
      assert.equal(state.offset("k"), 8, "the notice went: acked");
    });
    // 403 (the bot was blocked or kicked) and a chat or topic gone: no notice will ever go, so the update is passed
    for (const never of [{ status: 403, description: "Forbidden: bot was blocked by the user" }, { status: 400, description: "Bad Request: chat not found" }, { status: 400, description: "Bad Request: TOPIC_CLOSED" }, { status: 400, description: "Bad Request: message thread not found" }]) {
      await run(never, async ({ state, fake }) => {
        assert.equal(fake.of("sendMessage").length, 1, never.description);
        assert.equal(state.offset("k"), 8, `${never.description}: passed, so a dead chat blocks no other`);
      });
    }
    // a 400 that is no such thing (the words are wrong) is not passed
    await run({ status: 400, description: "Bad Request: message is too long" }, async ({ state }) => {
      assert.equal(state.offset("k"), null);
    });
  });

  it("classifies update failures and when one is passed as the vectors say (shared with the Pion station)", () => {
    assert.equal(PASS_AFTER_FAILURES, vectors.updateFailures.afterFailures);
    assert.equal(PASS_AFTER_MS, vectors.updateFailures.afterMs);
    for (const v of vectors.updateFailures.errors) assert.equal(updateFailureTransient(new Error(v.error)), v.transient, v.error);
    for (const v of vectors.updateFailures.due) assert.equal(passDue(v.failures, v.elapsedMs), v.due, `${v.failures} failures over ${v.elapsedMs} ms`);
    // (a station's own error by its code, as Node gives it)
    assert.equal(updateFailureTransient(Object.assign(new Error("x"), { errcode: 5 })), true);
    assert.equal(updateFailureTransient(Object.assign(new Error("x"), { errcode: 10 | (2 << 8) })), true);
    assert.equal(updateFailureTransient(Object.assign(new Error("x"), { code: "ENOSPC" })), true);
  });

  // An update the hub keeps failing on is held (as ever) until it has failed PASS_AFTER_FAILURES times over PASS_AFTER_MS,
  // and then passed, so one message never holds back the bot's others: unless its error is the station's, the store takes
  // no write, or the connect has passed its hour's share.
  describe("an update that keeps failing", () => {
    const POISON = "poison";
    async function rig(accept: (message: { text: string; ts: string }) => void, opts: { dir?: string; store?: Store; state?: TelegramState; time?: ReturnType<typeof testClock>; probe?: () => void; runtime?: string; profile?: Json } = {}) {
      const dir = opts.dir ?? makeTemp();
      const time = opts.time ?? testClock();
      const store = opts.store ?? Store.open(":memory:", null, time.clock);
      const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h"), ...(opts.profile ?? {}) }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: opts.runtime ?? "claude" } }] }, dir);
      const fake = makeFake();
      const state = opts.state ?? new TelegramState(join(dir, "telegram-state.json"));
      const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
      const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null, clock: time.clock });
      hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
      const real = hub.accept.bind(hub);
      (hub as any).accept = async (connect: string, m: { text: string; ts: string }) => {
        accept(m);
        return real(connect, m as never);
      };
      if (opts.probe !== undefined) store.probeWrite = opts.probe;
      const batch: Json[] = [];
      // One more try of the held batch, a minute on (the backoff's longest).
      const retry = async (ms = 60_000) => {
        // (as Telegram answers: what is from the offset kept)
        fake.push(batch.filter((u) => u.update_id >= (state.offset("k") ?? 0)).map((u) => ({ ...u })));
        await time.adjust(ms);
        await settle();
      };
      const elapsed = (from: number) => time.clock.currentTimeMillisUnsafe() - from;
      const thread = () => store.openThread("telegram:mybot", "tg_987654321", "tg_987654321", null, null);
      const told = () => fake.of("sendMessage").filter((c) => String(c.params.text).includes(tr("zh", "station.telegram.passed").split("{")[0]!.slice(0, 8)));
      return {
        dir, time, store, state, fake, surface, hub, batch, retry, elapsed, thread, told,
        start: async () => {
          fake.push(batch.map((u) => ({ ...u })));
          await surface.start((ev) => hub.receive("mybot", ev));
          await settle();
        },
        close: async () => {
          await surface.stop();
          await hub.shutdown();
          store.close();
        },
      };
    }
    const poisoned = (m: { text: string }) => { if (m.text === POISON) throw new Error("constraint boom"); };

    it("is passed once it failed enough times for long enough; the next update is taken, the thread told once", async () => {
      const r = await rig(poisoned);
      try {
        r.batch.push(update(41, message(10, POISON)), update(42, message(11, "fine")));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < PASS_AFTER_MS - 120_000) {
          assert.equal(r.state.offset("k"), null, `held at ${r.elapsed(t0)} ms`);
          assert.equal(r.told().length, 0);
          await r.retry();
        }
        for (let i = 0; i < 6 && r.state.offset("k") === null; i++) await r.retry();
        assert.equal(r.state.offset("k"), 43, "both updates passed over");
        assert.equal(r.store.messageCount(r.thread().id), 1, "the fine message is in, the poison one is not");
        assert.equal(r.told().length, 1, "the thread was told, once");
        assert.ok(r.elapsed(t0) >= PASS_AFTER_MS);
      } finally {
        await r.close();
      }
    });

    it("is never passed while the error is the station's, however long (a busy store, a hand-over, a full disk)", async () => {
      for (const make of [() => new MessageWriteBusy(), () => new Retiring(), () => Object.assign(new Error("SQLITE_IOERR"), { errcode: 10 }), () => Object.assign(new Error("full"), { errcode: 13 }), () => new Error("database or disk is full")]) {
        let broken = true;
        const r = await rig((m) => { if (broken) { if (m.text === POISON) throw make(); } });
        try {
          r.batch.push(update(41, message(10, POISON)), update(42, message(11, "fine")));
          const t0 = r.time.clock.currentTimeMillisUnsafe();
          await r.start();
          while (r.elapsed(t0) < 2 * 3_600_000) {
            await r.retry();
            assert.equal(r.state.offset("k"), null);
          }
          assert.equal(r.told().length, 0, "nothing was said");
          broken = false;
          await r.retry();
          await r.retry();
          assert.equal(r.state.offset("k"), 43, "taken once it works again, in order");
          assert.equal(r.store.messageCount(r.thread().id), 2);
        } finally {
          await r.close();
        }
      }
    });

    it("is not passed while the store takes no write, and is once it does", async () => {
      let locked = true;
      const r = await rig(poisoned, { probe: () => { if (locked) throw new MessageWriteBusy(); } });
      try {
        r.batch.push(update(41, message(10, POISON)), update(42, message(11, "fine")));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < PASS_AFTER_MS + 300_000) await r.retry();
        assert.equal(r.state.offset("k"), null, "due, but the store takes no write");
        assert.equal(r.told().length, 0);
        locked = false;
        await r.retry();
        await r.retry();
        assert.equal(r.state.offset("k"), 43);
        assert.equal(r.told().length, 1);
      } finally {
        await r.close();
      }
    });

    it("passes two in a row of one thread, each after its own time, and takes the one after", async () => {
      const r = await rig(poisoned);
      try {
        r.batch.push(update(41, message(10, POISON)), update(42, message(11, POISON)), update(43, message(12, "fine")));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        let first: number | null = null;
        while (r.state.offset("k") !== 44 && r.elapsed(t0) < 40 * 60_000) {
          await r.retry();
          if (first === null && r.state.offset("k") === 42) first = r.elapsed(t0);
        }
        assert.ok(first !== null && first >= PASS_AFTER_MS, "the first passed after its time");
        assert.equal(r.state.offset("k"), 44, "the second passed after its own, and the third taken");
        assert.ok(r.elapsed(t0) >= 2 * PASS_AFTER_MS, "its time ran from its first failure, not the first's");
        assert.equal(r.store.messageCount(r.thread().id), 1);
        assert.equal(r.told().length, 2);
      } finally {
        await r.close();
      }
    });

    it("is passed no more than five an hour for a connect: the sixth waits until the first is an hour old", async () => {
      const r = await rig(poisoned);
      try {
        for (let i = 0; i < 6; i++) r.batch.push(update(41 + i, message(10 + i, POISON)));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < 3_600_000 + 300_000) {
          await r.retry();
          if (r.elapsed(t0) < 3_600_000) assert.ok((r.state.offset("k") ?? 0) <= 46, "no more than five passed within the hour");
        }
        assert.equal(r.told().length, 5);
        assert.equal(r.state.offset("k"), 46, "five passed, the sixth held");
        for (let i = 0; i < 30 && r.state.offset("k") !== 47; i++) await r.retry();
        assert.equal(r.state.offset("k"), 47, "passed once an hour went by since the first");
      } finally {
        await r.close();
      }
    });

    it("is not counted while the station stops, and a restarted station counts anew", async () => {
      const r = await rig(poisoned);
      let again: Awaited<ReturnType<typeof rig>> | null = null;
      try {
        r.batch.push(update(41, message(10, POISON)), update(42, message(11, "fine")));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < PASS_AFTER_MS - 180_000) await r.retry();
        await r.surface.stop();
        // (the stop ends what the hub was doing: nothing is passed, whatever time goes by)
        await r.time.adjust(2 * PASS_AFTER_MS);
        await settle();
        assert.equal(r.state.offset("k"), null);
        assert.equal(r.told().length, 0);
        // a restart: a new hub knows no failure; the same time over again before it passes
        again = await rig(poisoned, { dir: r.dir, store: r.store, state: r.state, time: r.time });
        again.batch.push(...r.batch);
        const t1 = again.time.clock.currentTimeMillisUnsafe();
        await again.start();
        while (again.elapsed(t1) < PASS_AFTER_MS - 180_000) {
          await again.retry();
          assert.equal(r.state.offset("k"), null, `counting anew, held at ${again.elapsed(t1)} ms`);
        }
        for (let i = 0; i < 8 && r.state.offset("k") === null; i++) await again.retry();
        assert.equal(r.state.offset("k"), 43);
      } finally {
        await again?.surface.stop();
        await again?.hub.shutdown();
        await r.surface.stop();
        await r.hub.shutdown();
        r.store.close();
      }
    });

    it("probes the store with a real write: a full or read-only file refuses it, as a locked one does", () => {
      const time = testClock();
      const dir = makeTemp();
      const store = Store.open(join(dir, "probe.db"), null, time.clock);
      try {
        store.probeWrite();
        // (the probe's own pages freed, else it finds room in them)
        store.db.exec("VACUUM");
        const pages = Number(store.db.prepare("PRAGMA page_count").get()!.page_count);
        store.db.exec(`PRAGMA max_page_count=${pages}`);
        assert.throws(() => store.probeWrite(), /full/i, "no page to take");
        store.db.exec("PRAGMA max_page_count=1073741823");
        store.db.exec("PRAGMA query_only=1");
        assert.throws(() => store.probeWrite(), /readonly|read-only/i);
        store.db.exec("PRAGMA query_only=0");
        store.probeWrite();
        // (one free page left over from a table dropped, and no room for more: a table made and dropped alone would pass)
        store.db.exec("VACUUM");
        store.db.exec("CREATE TABLE gone (x); DROP TABLE gone");
        store.db.exec(`PRAGMA max_page_count=${Number(store.db.prepare("PRAGMA page_count").get()!.page_count)}`);
        assert.throws(() => store.probeWrite(), /full/i, "one free page is not room for the probe");
        store.db.exec("PRAGMA max_page_count=1073741823");
        assert.equal(store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'tg_pass_probe'").get()!.n, 0, "left no table");
      } finally {
        store.close();
      }
    });

    it("holds an edit as it holds a message while its workspace is handed on, and never passes it for that", async () => {
      const r = await rig(() => {});
      try {
        (r.hub as any).quieted.add("");
        r.batch.push(update(41, message(10, "edited"), "edited_message"));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < 2 * PASS_AFTER_MS) {
          await r.retry();
          assert.equal(r.state.offset("k"), null);
        }
        assert.equal(r.told().length, 0);
        (r.hub as any).quieted.delete("");
        await r.retry();
        await r.retry();
        assert.equal(r.state.offset("k"), 42);
      } finally {
        await r.close();
      }
    });

    it("is not counted while the notice of a refused chat is refused by Telegram, however long", async () => {
      const r = await rig(() => {}, { runtime: "acp" });
      try {
        r.fake.handlers.sendMessage = () => r.fake.fail(500, "Internal Server Error") as unknown as Json;
        r.batch.push(update(41, message(10, "hello")));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < 2 * PASS_AFTER_MS) {
          await r.retry();
          assert.equal(r.state.offset("k"), null);
        }
        r.fake.handlers.sendMessage = undefined as never;
        await r.retry();
        await r.retry();
        assert.equal(r.state.offset("k"), 42, "told, and taken for what it is");
      } finally {
        await r.close();
      }
    });

    it("never passes a failure of the station's accounts or model policy, which is its configuration's and not the message's", async () => {
      const r = await rig(() => {}, { profile: { modelPolicy: "allowlist" } });
      try {
        r.batch.push(update(41, message(10, "hello")));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < 2 * PASS_AFTER_MS) {
          await r.retry();
          assert.equal(r.state.offset("k"), null);
        }
        assert.equal(r.told().length, 0);
      } finally {
        await r.close();
      }
    });

    it("does not pass an update whose workspace is handed on while it was failing", async () => {
      const r = await rig(poisoned);
      try {
        r.batch.push(update(41, message(10, POISON)));
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < PASS_AFTER_MS - 120_000) await r.retry();
        (r.hub as any).quieted.add("");
        while (r.elapsed(t0) < 2 * PASS_AFTER_MS) {
          await r.retry();
          assert.equal(r.state.offset("k"), null, "due, but its workspace is handed on");
        }
        assert.equal(r.told().length, 0);
      } finally {
        await r.close();
      }
    });

    it("passes a button press that keeps failing without marking its card answered or taking its keyboard", async () => {
      const r = await rig((m) => { if (m.text === "Yes") throw new Error("constraint boom"); });
      try {
        const press = { id: "q1", from: ALICE, data: "sf:0", message: { message_id: 30, date: 1, chat: PRIVATE, text: "Pick", reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "sf:0" }]] } } };
        r.batch.push({ update_id: 41, callback_query: press });
        const t0 = r.time.clock.currentTimeMillisUnsafe();
        await r.start();
        while (r.elapsed(t0) < PASS_AFTER_MS + 300_000 && r.state.offset("k") === null) await r.retry();
        assert.equal(r.state.offset("k"), 42, "passed");
        assert.equal(r.fake.of("editMessageReplyMarkup").length, 0, "the keyboard is left");
        assert.equal(r.fake.of("editMessageText").length, 0, "the card is not said answered");
        assert.ok(r.fake.of("answerCallbackQuery").length >= 1, "the press is answered, so Telegram stops its spinner");
      } finally {
        await r.close();
      }
    });

    it("takes a message that has no chat for nothing, not an error", async () => {
      const r = await rig(() => {});
      try {
        r.batch.push({ update_id: 41, message: { message_id: 10, from: ALICE, text: "hi" } });
        await r.start();
        assert.equal(r.state.offset("k"), 42);
      } finally {
        await r.close();
      }
    });
  });

  it("tells a refused chat's thread once, again only to a message that mentions the bot or after a notice that did not go", async () => {
    // (a single-session connect that takes every message of a group and binds no profile: each is refused for good)
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "single-session", requireMention: false, bind: { runtime: "acp" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    try {
      await surface.start((ev) => hub.receive("mybot", ev));
      const say = async (id: number, text: string) => {
        const over = text.startsWith("@my_bot") ? { entities: [{ type: "mention", offset: 0, length: 7 }] } : {};
        fake.push([update(id, message(id, text, over, GROUP))]);
        await time.adjust(1000);
        await settle();
      };
      await say(1, "one");
      assert.equal(fake.of("sendMessage").length, 1, "the first refusal is told");
      await say(2, "two");
      await say(3, "three");
      assert.equal(fake.of("sendMessage").length, 1, "a thread already told is not told again by a message that does not mention the bot");
      await say(4, "@my_bot four");
      assert.equal(fake.of("sendMessage").length, 2, "a message that mentions the bot is told again");
      assert.equal(state.offset("k"), 5, "every update was passed");
      // a notice Telegram refuses for now leaves the thread untold: the update comes again and is told
      const other = { ...GROUP, id: -1009999999999 };
      fake.handlers.sendMessage = () => fake.fail(500, "Internal Server Error") as unknown as Json;
      fake.push([update(5, message(5, "five", {}, other))]);
      await time.adjust(1000);
      await settle();
      assert.equal(state.offset("k"), 5, "not acked: the update comes again");
      fake.handlers.sendMessage = undefined as never;
      const before = fake.of("sendMessage").length;
      fake.push([update(5, message(5, "five", {}, other))]);
      await time.adjust(1000);
      await settle();
      assert.equal(fake.of("sendMessage").length, before + 1, "told on the delivery after, as the mark of the failed one was undone");
      assert.equal(state.offset("k"), 6);
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("tells a refused chat of a connect that is not Telegram's every time, as before Telegram was added", async () => {
    // (the same refusal for good, on a Slack connect: no thread is marked as told, and a notice that fails still throws)
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "slack", mode: "single-session", requireMention: false, bind: { runtime: "acp" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    try {
      await surface.start((ev) => hub.receive("mybot", ev));
      for (const id of [1, 2, 3]) {
        fake.push([update(id, message(id, `m${id}`, {}, GROUP))]);
        await time.adjust(1000);
        await settle();
      }
      assert.equal(fake.of("sendMessage").length, 3, "each refusal of a thread is told: only a Telegram connect's is told once");
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("keeps a photo's file when its update comes again after the files could not be written", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    const db = (store as unknown as { db: { exec(sql: string): void; prepare(sql: string): { get(): Json } } }).db;
    // (the files cannot be written the first time: a busy database in a handover, as a SQL trigger says it, no sleep)
    db.exec("CREATE TEMP TABLE tg_fail (fail INTEGER); INSERT INTO tg_fail VALUES (1); CREATE TEMP TRIGGER tg_busy BEFORE INSERT ON main.deferred_files WHEN (SELECT fail FROM tg_fail) BEGIN SELECT RAISE(ABORT, 'database is busy'); END");
    try {
      const photo = update(7, message(10, "", { photo: [{ file_id: "f1", file_unique_id: "u1", width: 10, height: 10, file_size: 100 }] }));
      fake.push([photo]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(state.offset("k"), null, "not delivered: its offset is kept");
      assert.equal(Number(db.prepare("SELECT count(*) AS c FROM entries").get().c), 0, "and its message is not kept without its files");
      db.exec("UPDATE tg_fail SET fail = 0");
      fake.push([photo]);
      await time.adjust(1000);
      await settle();
      assert.equal(state.offset("k"), 8);
      const thread = store.openThread("telegram:mybot", "tg_987654321", "tg_987654321", null, null);
      assert.equal(store.messageCount(thread.id), 1);
      assert.equal(Number(db.prepare("SELECT count(*) AS c FROM deferred_files").get().c), 1, "its file is recorded");
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("names its sender to the agent as Telegram calls them, with their @username in the parentheses (`from=\"<name> (@<username>)\"`)", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const claude = new FakeDriver("claude");
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [claude], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    try {
      assert.equal(await surface.userName(String(ALICE.id)), null);
      fake.push([update(7, message(10, "hello"))]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(await surface.userName(String(ALICE.id)), "Alice");
      const prompt = claude.last().prompts[0]!;
      assert.ok(prompt.includes(`<message via="telegram" connect="mybot"`) && prompt.includes(`from="Alice (@alice)" ts="10">\nhello\n</message>`), prompt);
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("names a sender with no username by their numeric id (`from=\"<name> (<id>)\"`)", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const claude = new FakeDriver("claude");
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [claude], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    try {
      assert.equal(await surface.userName(String(ALICE.id)), null);
      fake.push([update(7, message(10, "hello", { from: { id: ALICE.id, is_bot: false, first_name: "Alice" } }))]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(await surface.userName(String(ALICE.id)), "Alice");
      const prompt = claude.last().prompts[0]!;
      assert.ok(prompt.includes(`<message via="telegram" connect="mybot"`) && prompt.includes(`from="Alice (${ALICE.id})" ts="10">\nhello\n</message>`), prompt);
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("asks from the offset it kept after a restart", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    const state = new TelegramState(path);
    state.setOffset("k", 99);
    await state.written();
    const fake = makeFake();
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state: new TelegramState(path), users: () => new Set(), fetch: fake.fetch, clock: testClock().clock });
    await surface.start(async () => {});
    await settle();
    assert.deepEqual(fake.offsets(), [99]);
    await surface.stop();
  });

  it("stops for a conflict, tries nothing by itself, and starts again once reconnected", async () => {
    await withWorld({}, async (w) => {
      w.fake.push({ status: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" });
      await settle();
      assert.deepEqual(w.parts.state("mybot"), { state: "error", error: tr("zh", "station.telegram.conflict") });
      const asked = w.fake.of("getUpdates").length;
      await w.time.adjust(10 * 60_000);
      await settle();
      assert.equal(w.fake.of("getUpdates").length, asked);
      await w.surface().refreshIdentity();
      await settle();
      assert.equal(w.fake.of("getUpdates").length, asked + 1);
      assert.equal((w.parts.state("mybot") as Json).state, "reconnecting");
    });
  });

  it("stops for a refused token, with a word of its own, and for a webhook that is set", async () => {
    await withWorld({}, async (w) => {
      w.fake.push({ status: 401, description: "Unauthorized" });
      await settle();
      assert.deepEqual(w.parts.state("mybot"), { state: "error", error: tr("zh", "station.telegram.badToken") });
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.getWebhookInfo = () => ({ url: "https://hooks.example/x" });
      w.fake.push({ status: 409, description: "Conflict: can't use getUpdates method while webhook is active" });
      await settle();
      assert.equal((w.parts.state("mybot") as Json).error, tr("zh", "station.telegram.webhookSet", { url: "https://hooks.example/x" }));
    });
  });

  it("waits as Telegram's retry_after says, and backs off 1 s to 60 s, telling of it from the third failure", async () => {
    await withWorld({}, async (w) => {
      w.fake.push({ status: 429, description: "Too Many Requests", parameters: { retry_after: 7 } });
      await settle();
      await w.time.begun(1);
      const asked = () => w.fake.of("getUpdates").length;
      assert.equal(asked(), 1);
      await w.time.adjust(6999);
      await settle();
      assert.equal(asked(), 1);
      assert.equal((w.parts.state("mybot") as Json).state, "reconnecting");
      await w.time.adjust(1);
      await settle();
      assert.equal(asked(), 2);
    });
    // the sleeps asked of the clock, one failure after another
    const dir = makeTemp();
    const time = testClock();
    const slept: number[] = [];
    const clock = { ...time.clock, sleep: (d: Duration.Duration) => (slept.push(Duration.toMillis(d)), time.clock.sleep(d)) };
    const fake = makeFake();
    const flaky: FetchLike = async (input, init) => {
      if (String(input).endsWith("/getUpdates")) throw new Error("socket hang up");
      return fake.fetch(input, init);
    };
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state: new TelegramState(join(dir, "s.json")), users: () => new Set(), fetch: flaky, clock });
    const errors: [string | null, number][] = [];
    surface.onChange(() => errors.push([surface.socket().lastError, slept.length]));
    await surface.start(async () => {});
    await settle();
    for (const ms of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      await time.adjust(ms);
      await settle();
    }
    assert.deepEqual(slept.slice(0, 9), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    // (said once, as the third failure came: two sleeps were asked before it, the third after)
    assert.deepEqual(errors, [["Telegram getUpdates: 0 socket hang up", 2]]);
    await surface.stop();
  });

  it("says the station cannot keep messages after three failed batches, and clears it once one is taken", async () => {
    let fail = true;
    await withWorld({ receive: async () => { if (fail) throw new Error("busy"); } }, async (w) => {
      const same = update(41, message(10, "one"));
      w.fake.push([same]);
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: true, lastError: null });
      for (const wait of [1000, 2000]) {
        w.fake.push([same]);
        await w.time.adjust(wait);
        await settle();
        if (wait === 1000) assert.deepEqual(w.surface().socket(), { connected: true, lastError: null });
      }
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: tr("zh", "station.telegram.notKept") });
      assert.equal(w.parts.telegramState.offset(w.key), null);
      // (it stays said while the batch keeps failing, and is cleared by the first one taken)
      w.fake.push([same]);
      await w.time.adjust(4000);
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: tr("zh", "station.telegram.notKept") });
      fail = false;
      w.fake.push([same]);
      await w.time.adjust(8000);
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: true, lastError: null });
      assert.equal(w.parts.telegramState.offset(w.key), 42);
    });
  });

  it("ends a long poll that is out when it stops, asks nothing after, and takes no 409 after", async () => {
    await withWorld({}, async (w) => {
      await w.surface().stop();
      const asked = w.fake.of("getUpdates").length;
      w.fake.push({ status: 409, description: "Conflict: terminated by other getUpdates request" });
      await settle();
      assert.equal(w.fake.of("getUpdates").length, asked);
      assert.notEqual((w.parts.state("mybot") as Json).state, "error");
    });
  });

  it("classifies failures as the vectors say", () => {
    for (const v of vectors.pollActions) assert.deepEqual(pollAction(new TelegramApiError("getUpdates", v.status, v.description, v.retryAfter)), v.action);
  });
});

describe("telegram posting", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };

  it("sends text as MarkdownV2, once more as plain text where Telegram cannot read it", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => {
        if (p.parse_mode !== undefined) return w.fake.fail(400, "Bad Request: can't parse entities: Character '.' is reserved") as unknown as Json;
        return { message_id: 700 };
      };
      const id = await w.surface().post(thread, "Done. **Really** (1.5)", []);
      const sent = w.fake.of("sendMessage");
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.params.parse_mode, "MarkdownV2");
      assert.equal(sent[1]!.params.parse_mode, undefined);
      assert.equal(sent[1]!.params.text, "Done. **Really** (1.5)");
      assert.equal(id, "700");
    });
  });

  it("sends an options question as buttons, a text question without, a refused keyboard as numbered words", async () => {
    await withWorld({}, async (w) => {
      await w.surface().post({ channel: "tg_-1001234567890", threadTs: "tg_-1001234567890.t42", replyTo: "9" }, "Pick", [], { type: "options", options: [{ label: "A", recommended: true }, { label: "B" }] });
      const q = w.fake.of("sendMessage")[0]!.params;
      assert.deepEqual(q.reply_markup.inline_keyboard.map((r: Json) => r[0].callback_data), ["sf:1", "sf:0"]);
      assert.equal(q.message_thread_id, 42);
      assert.deepEqual(q.reply_parameters, { message_id: 9, allow_sending_without_reply: true });
      await w.surface().post(thread, "Key?", [], { type: "text", placeholder: "sk_x" });
      assert.equal(w.fake.of("sendMessage")[1]!.params.reply_markup, undefined);
      assert.match(w.fake.of("sendMessage")[1]!.params.text, /sk\\_x/);
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: 701 });
      await w.surface().post(thread, "Pick", [], { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] });
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.equal(last.parse_mode, "MarkdownV2");
      assert.match(last.text, /1\\\. A\n2\\\. B — why/);
      // ...and it ends on that message, as the numbered words it was sent as, with no keyboard to take off (there is none)
      const asked = await w.surface().post(thread, "Pick", [], { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] });
      await w.surface().cardEnded(thread, asked, "Pick", { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] }, { why: "replaced" });
      const edit = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(edit.message_id, Number(asked));
      assert.equal(edit.parse_mode, "MarkdownV2");
      assert.match(edit.text, /^Pick\n\n1\\\. A\n2\\\. B — why\n\n_/, "the words it was sent as, the ended line under them");
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0, "a refused keyboard is not taken off");
    });
  });

  it("a card sent as plain words is ended in plain words, and one sent as numbered words after a restart too", async () => {
    await withWorld({}, async (w) => {
      const card = { type: "options", options: [{ label: "A" }, { label: "B" }] };
      // (Telegram cannot read the markup: the words go as plain text, the keyboard stays)
      w.fake.handlers.sendMessage = (p) => (p.parse_mode !== undefined ? (w.fake.fail(400, "Bad Request: can't parse entities: Character '.' is reserved") as unknown as Json) : { message_id: 710 });
      const id = await w.surface().post(thread, "Pick a.b", [], card);
      assert.equal(id, "710");
      await w.surface().cardEnded(thread, id, "Pick a.b", card, { why: "replaced" });
      const edit = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(edit.parse_mode, undefined, "plain words are edited as plain words");
      assert.match(edit.text, /^Pick a\.b\n\n[^_\\]+$/, "no markup in the ended line either");
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1, "its keyboard stayed, so it is taken off");
      // the keyboard refused as well and the markup too: numbered plain words, after a restart (a new state on the same file)
      w.fake.handlers.sendMessage = (p) => (p.parse_mode !== undefined || p.reply_markup !== undefined ? (w.fake.fail(400, p.parse_mode !== undefined ? "Bad Request: can't parse entities: x" : "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: 720 });
      const both = await w.surface().post(thread, "Pick a.b", [], card);
      assert.equal(both, "720");
      await w.parts.telegramState.written();
      const state = new TelegramState(join(w.dir, "telegram-state.json"));
      const surface = new TelegramSurface({ connect: "mybot", stateKey: w.key, token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: w.fake.fetch, clock: w.time.clock });
      const before = w.fake.of("editMessageReplyMarkup").length;
      await surface.cardEnded(thread, both, "Pick a.b", card, { why: "replaced" });
      const later = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(later.parse_mode, undefined);
      assert.match(later.text, /^Pick a\.b\n\n1\. A\n2\. B\n\n[^_\\]+$/, "the numbered plain words it was sent as");
      assert.equal(w.fake.of("editMessageReplyMarkup").length, before, "no keyboard was there to take off");
    });
  });

  it("answers under a numeric message only: a button's cb- answer is posted plainly in the thread", async () => {
    await withWorld({}, async (w) => {
      await w.surface().post({ ...thread, replyTo: "cb-9" }, "Thanks", []);
      await w.surface().post({ ...thread, replyTo: "42" }, "Thanks", []);
      await w.surface().post({ ...thread, replyTo: "0" }, "Thanks", []);
      const sent = w.fake.of("sendMessage");
      assert.equal(sent.length, 3);
      assert.equal("reply_parameters" in sent[0]!.params, false);
      assert.deepEqual(sent[1]!.params.reply_parameters, { message_id: 42, allow_sending_without_reply: true });
      assert.equal("reply_parameters" in sent[2]!.params, false);
    });
  });

  it("refuses a file over 50 MB before it sends anything, sends images as photos and the rest as documents", async () => {
    await withWorld({}, async (w) => {
      const big = join(w.dir, "big.bin");
      writeFileSync(big, "");
      truncateSync(big, 51 * 1024 * 1024);
      const png = join(w.dir, "a.png");
      writeFileSync(png, Buffer.from([0x89, 0x50]));
      const txt = join(w.dir, "a.txt");
      writeFileSync(txt, "hi");
      await assert.rejects(() => w.surface().post(thread, "here", [{ name: "big.bin", path: big, size: 1 }]), /50 MB/);
      assert.equal(w.fake.of("sendMessage").length, 0);
      await w.surface().post({ channel: "tg_-1001234567890", threadTs: "tg_-1001234567890.t42" }, "here", [{ name: "a.png", path: png, size: 2 }, { name: "a.txt", path: txt, size: 2 }]);
      assert.equal(w.fake.of("sendPhoto").length, 1);
      assert.equal(w.fake.of("sendDocument").length, 1);
      assert.equal(w.fake.of("sendDocument")[0]!.params.chat_id, "-1001234567890");
      assert.equal(w.fake.of("sendDocument")[0]!.params.message_thread_id, "42");
    });
  });

  const png = (w: { dir: string }, name: string, bytes = 2) => {
    const path = join(w.dir, name);
    writeFileSync(path, Buffer.alloc(bytes, 1));
    return { name, path, size: bytes };
  };

  it("sends short words as the caption of one photo, shown above it and as the answer it is", async () => {
    await withWorld({}, async (w) => {
      const id = await w.surface().post({ ...thread, replyTo: "42" }, "Here is the *shot*.", [png(w, "a.png")]);
      assert.equal(w.fake.of("sendMessage").length, 0);
      const sent = w.fake.of("sendPhoto");
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.params.caption, "Here is the _shot_\\.");
      assert.equal(sent[0]!.params.parse_mode, "MarkdownV2");
      assert.equal(sent[0]!.params.show_caption_above_media, "true");
      assert.deepEqual(JSON.parse(sent[0]!.params.reply_parameters), { message_id: 42, allow_sending_without_reply: true });
      assert.equal(id, "500");
    });
  });

  it("sends short words, three photos and a pdf as one album with the caption on its first photo, then the pdf", async () => {
    await withWorld({}, async (w) => {
      const files = [png(w, "a.png"), png(w, "b.png"), png(w, "c.jpg"), png(w, "d.pdf")];
      const id = await w.surface().post(thread, "Look.", files);
      const albums = w.fake.of("sendMediaGroup");
      assert.equal(albums.length, 1);
      const media = JSON.parse(albums[0]!.params.media);
      assert.equal(media.length, 3);
      assert.equal(media[0].caption, "Look\\.");
      assert.equal(media[0].parse_mode, "MarkdownV2");
      assert.equal(media[1].caption, undefined);
      for (const [i, m] of media.entries()) {
        assert.equal(m.media, `attach://photo${i}`);
        assert.ok(albums[0]!.form![`photo${i}`] instanceof File);
      }
      assert.equal(w.fake.of("sendDocument").length, 1);
      assert.equal(w.fake.of("sendMessage").length, 0);
      assert.equal(id, "500");
    });
  });

  it("sends the caption again as plain words when Telegram cannot read its markup", async () => {
    await withWorld({}, async (w) => {
      let tries = 0;
      w.fake.handlers.sendMediaGroup = (p) => {
        if (++tries === 1) return w.fake.fail(400, "Bad Request: can't parse entities: Can't find end of the entity") as unknown as Json;
        return JSON.parse(p.media).map((_: unknown, i: number) => ({ message_id: 70 + i }));
      };
      assert.equal(await w.surface().post(thread, "a_b.", [png(w, "a.png"), png(w, "b.png")]), "70");
      const calls = w.fake.of("sendMediaGroup");
      assert.equal(calls.length, 2);
      const second = JSON.parse(calls[1]!.params.media);
      assert.equal(second[0].caption, "a_b.");
      assert.equal("parse_mode" in second[0], false);
    });
  });

  it("sends a question as a message with its buttons, then the photos without a caption; the question still ends on its message", async () => {
    await withWorld({}, async (w) => {
      const card = { type: "options", options: [{ label: "A" }, { label: "B" }] };
      const id = await w.surface().post(thread, "Pick", [png(w, "a.png"), png(w, "b.png")], card);
      assert.equal(w.fake.of("sendMessage").length, 1);
      assert.ok(w.fake.of("sendMessage")[0]!.params.reply_markup);
      const media = JSON.parse(w.fake.of("sendMediaGroup")[0]!.params.media);
      assert.equal(media[0].caption, undefined);
      assert.equal(id, "500");
      await w.surface().cardEnded(thread, id, "Pick", card, { why: "replaced" });
      assert.equal(w.fake.of("editMessageText").at(-1)!.params.message_id, 500);
    });
  });

  it("sends long words as messages and the photos after them without a caption", async () => {
    await withWorld({}, async (w) => {
      await w.surface().post(thread, "x".repeat(1500), [png(w, "a.png")]);
      assert.equal(w.fake.of("sendMessage").length, 1);
      assert.equal(w.fake.of("sendPhoto")[0]!.params.caption, undefined);
      assert.equal("reply_parameters" in w.fake.of("sendPhoto")[0]!.params, false);
    });
  });

  it("splits eleven photos into an album of ten and a photo, and by their bytes into albums of at most 50 MB", async () => {
    await withWorld({}, async (w) => {
      await w.surface().post(thread, "Look.", Array.from({ length: 11 }, (_, i) => png(w, `p${i}.png`)));
      assert.equal(JSON.parse(w.fake.of("sendMediaGroup")[0]!.params.media).length, 10);
      assert.equal(w.fake.of("sendPhoto").length, 1);
      assert.equal(w.fake.of("sendPhoto")[0]!.params.caption, undefined);
    });
    await withWorld({}, async (w) => {
      await w.surface().post(thread, "Look.", Array.from({ length: 10 }, (_, i) => png(w, `p${i}.png`, 8 * 1024 * 1024)));
      assert.deepEqual(w.fake.of("sendMediaGroup").map((c) => JSON.parse(c.params.media).length), [6, 4]);
    });
  });

  it("sends an album to the supergroup a group became, and what follows it there", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMediaGroup = (p) => (p.chat_id === "-42" ? (w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: -1009 }) as unknown as Json) : JSON.parse(p.media).map((_: unknown, i: number) => ({ message_id: 80 + i })));
      assert.equal(await w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "Look.", [png(w, "a.png"), png(w, "b.png"), png(w, "c.txt")]), "80");
      assert.deepEqual(w.fake.of("sendMediaGroup").map((c) => c.params.chat_id), ["-42", "-1009"]);
      assert.equal(w.fake.of("sendDocument")[0]!.params.chat_id, "-1009");
    });
  });

  it("sends the photos of an album Telegram refuses one by one, the caption on the first", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMediaGroup = () => w.fake.fail(400, "Bad Request: PHOTO_INVALID_DIMENSIONS") as unknown as Json;
      assert.equal(await w.surface().post(thread, "Look.", [png(w, "a.png"), png(w, "b.png")]), "500");
      const photos = w.fake.of("sendPhoto");
      assert.equal(photos.length, 2);
      assert.equal(photos[0]!.params.caption, "Look\\.");
      assert.equal(photos[1]!.params.caption, undefined);
    });
  });

  it("goes to a supergroup once per post, whatever each refusal says: no back and forth, no chat that is not a number", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: p.chat_id === -42 ? -1009 : -42 }) as unknown as Json;
      await assert.rejects(() => w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "hi", []), /upgraded/);
      assert.deepEqual(w.fake.of("sendMessage").map((c) => c.params.chat_id), [-42, -1009]);
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMediaGroup = (p) => w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: p.chat_id === "-42" ? -1009 : -42 }) as unknown as Json;
      await assert.rejects(() => w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "Look.", [png(w, "a.png"), png(w, "b.png")]), /upgraded/);
      assert.deepEqual(w.fake.of("sendMediaGroup").map((c) => c.params.chat_id), ["-42", "-1009"]);
    });
    for (const bad of ["bad", " -1009", "+1009", 1.5, "", {}]) {
      await withWorld({}, async (w) => {
        w.fake.handlers.sendMessage = () => w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: bad }) as unknown as Json;
        await assert.rejects(() => w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "hi", []), /upgraded/);
        assert.equal(w.fake.of("sendMessage").length, 1, JSON.stringify(bad));
      });
    }
  });

  it("sends a document to the supergroup a group became, and the documents after it there", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendDocument = (p) => (p.chat_id === "-42" ? (w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: -1009 }) as unknown as Json) : { message_id: 90 });
      assert.equal(await w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "", [png(w, "a.txt"), png(w, "b.txt")]), "90");
      assert.deepEqual(w.fake.of("sendDocument").map((c) => c.params.chat_id), ["-42", "-1009", "-1009"]);
    });
  });

  it("follows a group that became a supergroup in the middle of an album's photos one by one", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMediaGroup = () => w.fake.fail(400, "Bad Request: PHOTO_INVALID_DIMENSIONS") as unknown as Json;
      w.fake.handlers.sendPhoto = (p) => (p.chat_id === "-42" ? (w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: -1009 }) as unknown as Json) : { message_id: 60 });
      assert.equal(await w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "Look.", [png(w, "a.png"), png(w, "b.png"), png(w, "c.txt")]), "60");
      assert.deepEqual(w.fake.of("sendPhoto").map((c) => c.params.chat_id), ["-42", "-1009", "-1009"]);
      assert.equal(w.fake.of("sendDocument")[0]!.params.chat_id, "-1009");
    });
  });

  it("does not send an album's photos one by one where its chat is gone, and keeps plain words when it does", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMediaGroup = () => w.fake.fail(400, "Bad Request: chat not found") as unknown as Json;
      await assert.rejects(() => w.surface().post(thread, "Look.", [png(w, "a.png"), png(w, "b.png")]), /chat not found/);
      assert.equal(w.fake.of("sendPhoto").length, 0);
    });
    await withWorld({}, async (w) => {
      let tries = 0;
      w.fake.handlers.sendMediaGroup = () => w.fake.fail(400, ++tries === 1 ? "Bad Request: can't parse entities: x" : "Bad Request: PHOTO_INVALID_DIMENSIONS") as unknown as Json;
      await w.surface().post(thread, "a_b.", [png(w, "a.png"), png(w, "b.png")]);
      const photos = w.fake.of("sendPhoto");
      assert.equal(photos[0]!.params.caption, "a_b.");
      assert.equal("parse_mode" in photos[0]!.params, false);
    });
  });

  it("a stop while an album is sent ends the post at once and asks Telegram nothing more", async () => {
    await withWorld({}, async (w) => {
      let release: (v: Json) => void = () => {};
      w.fake.handlers.sendMediaGroup = () => new Promise<Json>((resolve) => (release = resolve));
      const sending = w.surface().post(thread, "Look.", [png(w, "a.png"), png(w, "b.png")]);
      let error: unknown = null;
      const settled = sending.catch((e) => (error = e));
      await settle();
      assert.equal(w.fake.of("sendMediaGroup").length, 1);
      await w.surface().stop();
      release(w.fake.fail(400, "Bad Request: PHOTO_INVALID_DIMENSIONS") as unknown as Json);
      await settled;
      assert.match((error as Error).message, /Telegram connect stopped; cannot send/);
      assert.equal(w.fake.of("sendMediaGroup").length, 1);
      assert.equal(w.fake.of("sendPhoto").length, 0);
    });
  });

  it("tells a blocked bot's agent why, waits a short retry_after once, and sends to the supergroup a group became", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = () => w.fake.fail(403, "Forbidden: bot was blocked by the user") as unknown as Json;
      await assert.rejects(() => w.surface().post(thread, "hi", []), (e: Error) => e.message.includes("blocked by the user") && !e.message.includes(TOKEN));
      let tries = 0;
      w.fake.handlers.sendMessage = () => (++tries === 1 ? (w.fake.fail(429, "Too Many Requests", { retry_after: 3 }) as unknown as Json) : { message_id: 9 });
      const sending = w.surface().post(thread, "hi", []);
      await w.time.begun(1);
      await w.time.adjust(3000);
      assert.equal(await sending, "9");
      assert.equal(tries, 2);
      w.fake.handlers.sendMessage = (p) => (p.chat_id === -42 ? (w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: -1009 }) as unknown as Json) : { message_id: 11 });
      await w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "hi", []);
      assert.equal(w.fake.of("sendMessage").at(-1)!.params.chat_id, -1009);
    });
  });

  it("a stop ends the wait for Telegram's retry_after at once, and the send is never asked again", async () => {
    await withWorld({}, async (w) => {
      let tries = 0;
      w.fake.handlers.sendMessage = () => {
        tries++;
        return w.fake.fail(429, "Too Many Requests", { retry_after: 30 }) as unknown as Json;
      };
      const sending = w.surface().post(thread, "hi", []);
      const refused = assert.rejects(() => sending, /Telegram connect stopped; cannot send/);
      await w.time.begun(1);
      await w.surface().stop();
      await refused;
      assert.equal(tries, 1);
    });
  });

  it("an answer that comes after a stop is nothing: no second request, never undeliverable", async () => {
    for (const late of [() => [400, "Bad Request: can't parse entities: Unexpected end tag"] as const, () => [403, "Forbidden: bot was blocked by the user"] as const, () => [400, "Bad Request: chat not found"] as const]) {
      await withWorld({}, async (w) => {
        let release: (v: Json) => void = () => {};
        w.fake.handlers.sendMessage = () => new Promise<Json>((resolve) => (release = resolve));
        const sending = w.surface().post(thread, "hi", []);
        let error: unknown = null;
        const settled = sending.catch((e) => (error = e));
        await settle();
        assert.equal(w.fake.of("sendMessage").length, 1);
        await w.surface().stop();
        const [status, description] = late();
        release(w.fake.fail(status, description) as unknown as Json);
        await settled;
        assert.match((error as Error).message, /Telegram connect stopped; cannot send/);
        assert.equal(w.surface().undeliverable(error), false);
        assert.equal(w.fake.of("sendMessage").length, 1);
      });
    }
  });

  it("downloads a file by its id, refuses one Telegram does not give", async () => {
    await withWorld({}, async (w) => {
      w.fake.files.set("docs/f9", new Uint8Array([7]));
      assert.deepEqual([...(await w.surface().download({ id: "u", name: "a", size: 1, url: "tg-file:f9" }))], [7]);
      await assert.rejects(() => w.surface().download({ id: "u", name: "big.zip", size: 1, url: null }), /big\.zip/);
    });
  });
});

describe("telegram refused tokens and Retry-After headers", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  const badToken = tr("zh", "station.telegram.badToken");
  const refuse = (w: World, status: number, description = "Unauthorized") => {
    w.fake.handlers.sendMessage = () => w.fake.fail(status, description) as unknown as Json;
  };
  const html = (status: number, headers: Record<string, string> = {}) => new Response("<html>nope</html>", { status, headers });

  it("a 401 for a send halts the connect at once, ends the long poll, and asks nothing more", async () => {
    await withWorld({}, async (w) => {
      assert.equal(w.fake.of("getUpdates").length, 1);
      refuse(w, 401);
      await assert.rejects(() => w.surface().post(thread, "hi", []), (e: Error) => e.message === badToken && !w.surface().undeliverable(e));
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: badToken, halted: true });
      assert.deepEqual(w.parts.state("mybot"), { state: "error", error: badToken });
      await w.time.adjust(120_000);
      await settle();
      assert.equal(w.fake.of("getUpdates").length, 1);
    });
  });

  it("halts for a getFile that is refused, not for a file's download that is a 404", async () => {
    const fake = makeFake();
    const told: string[] = [];
    const client = new TelegramClient({ token: TOKEN, fetch: fake.fetch, onTokenRefused: (m) => told.push(m) });
    await assert.rejects(() => client.download("gone"), /download refused/);
    assert.deepEqual([...told], []);
    fake.handlers.getFile = () => fake.fail(404, "Not Found") as unknown as Json;
    await assert.rejects(() => client.download("f1"), (e: unknown) => e instanceof TelegramApiError && e.status === 404);
    assert.deepEqual([...told], ["getFile"]);
    // a long poll's own refusal is its caller's to decide
    const polling = new TelegramClient({ token: `999999:${"C".repeat(35)}`, fetch: fake.fetch, onTokenRefused: (m) => told.push(m) });
    await assert.rejects(() => polling.getUpdates(null), (e: unknown) => e instanceof TelegramApiError && e.status === 401);
    assert.deepEqual([...told], ["getFile"]);
    await withWorld({}, async (w) => {
      await assert.rejects(() => w.surface().download({ id: "u", name: "a", size: 1, url: "tg-file:f9" }), /download refused/);
      assert.notEqual(w.surface().socket().halted, true);
      assert.equal(w.fake.of("getUpdates").length, 1);
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.getFile = () => w.fake.fail(404, "Not Found") as unknown as Json;
      await assert.rejects(() => w.surface().download({ id: "u", name: "a", size: 1, url: "tg-file:f9" }), /404/);
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: badToken, halted: true });
    });
  });

  it("halts for no other failure of a send: not a missing chat, a block, a limit, a server error or a lost network", async () => {
    const failures: Array<() => Json> = [];
    await withWorld({}, async (w) => {
      failures.push(() => w.fake.fail(400, "Bad Request: chat not found"), () => w.fake.fail(403, "Forbidden: bot was blocked by the user"), () => w.fake.fail(429, "Too Many Requests", { retry_after: 99 }), () => w.fake.fail(500, "Internal Server Error"), () => { throw new Error("socket hang up"); });
      for (const make of failures) {
        w.fake.handlers.sendMessage = make as never;
        await assert.rejects(() => w.surface().post(thread, "hi", []));
        assert.notEqual(w.surface().socket().halted, true);
      }
      assert.equal(w.fake.of("getUpdates").length, 1);
      assert.notEqual(w.surface().socket().lastError, badToken);
    });
  });

  it("starts polling again when the bot answers after an outbound halt, and stays halted while its token is bad", async () => {
    await withWorld({}, async (w) => {
      refuse(w, 401);
      await assert.rejects(() => w.surface().post(thread, "hi", []));
      await settle();
      assert.equal(w.surface().socket().halted, true);
      w.fake.handlers.getMe = () => w.fake.fail(401, "Unauthorized") as unknown as Json;
      await assert.rejects(() => w.surface().refreshIdentity(), (e: unknown) => e instanceof TelegramApiError && e.status === 401);
      await settle();
      assert.equal(w.surface().socket().halted, true);
      assert.equal(w.fake.of("getUpdates").length, 1);
      w.fake.handlers.getMe = undefined as never;
      await w.surface().refreshIdentity();
      await settle();
      assert.equal(w.fake.of("getUpdates").length, 2);
      assert.notEqual(w.surface().socket().halted, true);
      assert.equal((w.parts.state("mybot") as Json).state, "reconnecting");
    });
  });

  it("a 401 that comes after a stop halts nothing, and one in the middle of a batch is not cleared by the batch's end", async () => {
    await withWorld({}, async (w) => {
      let release: (v: Json) => void = () => {};
      w.fake.handlers.sendMessage = () => new Promise<Json>((resolve) => (release = resolve));
      const sending = w.surface().post(thread, "hi", []).catch(() => {});
      await settle();
      await w.surface().stop();
      release(w.fake.fail(401, "Unauthorized") as unknown as Json);
      await sending;
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: null });
    });
    const ref: { w: World | null } = { w: null };
    await withWorld(
      {
        receive: async () => {
          refuse(ref.w!, 401);
          await ref.w!.surface().post(thread, "x", []).catch(() => {});
        },
      },
      async (w) => {
        ref.w = w;
        w.fake.push([update(41, message(10, "one")), update(42, message(11, "two"))]);
        await settle();
        assert.deepEqual(w.surface().socket(), { connected: false, lastError: badToken, halted: true });
        await w.time.adjust(120_000);
        await settle();
        assert.equal(w.fake.of("getUpdates").length, 1);
        assert.deepEqual(w.surface().socket(), { connected: false, lastError: badToken, halted: true });
      },
    );
  });

  it("reads a Retry-After header only from a 429, after the JSON's retry_after, as plain seconds", async () => {
    const asked = async (res: Response) => {
      const client = new TelegramClient({ token: TOKEN, fetch: async () => res });
      return client.getMe().then(
        () => "ok",
        (e: unknown) => (e instanceof TelegramApiError ? `${e.status} ${e.description} ${e.retryAfter}` : "other"),
      );
    };
    const json = (status: number, parameters: Json | undefined, headers: Record<string, string>) => new Response(JSON.stringify({ ok: false, error_code: status, description: "Too Many Requests", ...(parameters ? { parameters } : {}) }), { status, headers });
    assert.equal(await asked(html(429, { "Retry-After": "7" })), "429 invalid response 7");
    assert.equal(await asked(json(429, undefined, { "Retry-After": "5" })), "429 Too Many Requests 5");
    assert.equal(await asked(json(429, { retry_after: 3 }, { "Retry-After": "9" })), "429 Too Many Requests 3");
    assert.equal(await asked(html(429, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" })), "429 invalid response null");
    assert.equal(await asked(html(503, { "Retry-After": "7" })), "503 invalid response null");
    assert.equal(await asked(json(503, undefined, { "Retry-After": "7" })), "503 Too Many Requests null");
    assert.equal(await asked(html(502)), "502 invalid response null");
  });

  it("waits a Retry-After of a few seconds once, and says a long one", async () => {
    await withWorld({}, async (w) => {
      let tries = 0;
      w.fake.handlers.sendMessage = () => (++tries === 1 ? html(429, { "Retry-After": "3" }) : { message_id: 9 });
      const sending = w.surface().post(thread, "hi", []);
      await w.time.begun(1);
      await w.time.adjust(3000);
      assert.equal(await sending, "9");
      assert.equal(w.fake.of("sendMessage").length, 2);
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = () => html(429, { "Retry-After": "45" });
      await assert.rejects(() => w.surface().post(thread, "hi", []), (e: Error) => e.message === tr("zh", "station.telegram.rateLimited", { seconds: 45 }));
      assert.equal(w.fake.of("sendMessage").length, 1);
    });
  });

  it("a long poll's 429 without JSON waits as its Retry-After says", async () => {
    const time = testClock();
    const slept: number[] = [];
    const clock = { ...time.clock, sleep: (d: Duration.Duration) => (slept.push(Duration.toMillis(d)), time.clock.sleep(d)) };
    const fake = makeFake();
    let first = true;
    const limited: FetchLike = async (input, init) => {
      if (String(input).endsWith("/getUpdates") && first) {
        first = false;
        return html(429, { "Retry-After": "7" });
      }
      return fake.fetch(input, init);
    };
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state: new TelegramState(join(makeTemp(), "s.json")), users: () => new Set(), fetch: limited, clock });
    await surface.start(async () => {});
    await settle();
    assert.deepEqual(slept, [7000]);
    assert.deepEqual(surface.socket(), { connected: false, lastError: tr("zh", "station.telegram.rateLimited", { seconds: 7 }) });
    await time.adjust(7000);
    await settle();
    assert.equal(fake.of("getUpdates").length, 1);
    await surface.stop();
  });

  it("a 401 while the poll waits out a 429 ends the wait at once, and a reconnect then polls without waiting", async () => {
    const time = testClock();
    const fake = makeFake();
    let first = true;
    const limited: FetchLike = async (input, init) => {
      if (String(input).endsWith("/getUpdates") && first) {
        first = false;
        return html(429, { "Retry-After": "300" });
      }
      return fake.fetch(input, init);
    };
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state: new TelegramState(join(makeTemp(), "s.json")), users: () => new Set(), fetch: limited, clock: time.clock });
    await surface.start(async () => {});
    await settle();
    fake.handlers.sendMessage = () => fake.fail(401, "Unauthorized") as unknown as Json;
    await assert.rejects(() => surface.post(thread, "hi", []));
    await settle();
    assert.equal(surface.socket().halted, true);
    // (no time passed: the wait of 300 s was cut, not waited out)
    await surface.refreshIdentity();
    await settle();
    assert.equal(fake.of("getUpdates").length, 1);
    assert.notEqual(surface.socket().halted, true);
    await surface.stop();
  });

  it("reads Retry-After headers and token refusals as the vectors say (shared with the Pion station)", () => {
    for (const v of vectors.retryAfterHeaders) assert.equal(retryAfterHeader(v.input), v.out, v.name);
    assert.equal(retryAfterHeader(null), null);
    for (const v of vectors.tokenRefusals) assert.equal(tokenRefused(v.method, v.status), v.out, `${v.method} ${v.status}`);
  });
});

describe("telegram described to another station", () => {
  it("describes a Telegram connect to another station as its surface is", async () => {
    // (the Pion station's `connect_peer_test.pion` holds its own describing to this one literal)
    const dir = makeTemp();
    const time = testClock();
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const described = describeConnect(cfg.connects.find((c) => c.id === "mybot")!, "ws", surface);
    assert.deepEqual(described, {
      kind: "telegram",
      workspace: "ws",
      mode: "multi-session",
      requireMention: true,
      bind: { runtime: "claude" },
      botUserId: "123456",
      botId: "123456",
      botName: "My Bot",
      identity: { team: "", teamId: "", url: "https://t.me/my_bot", botUserId: "123456", botName: "My Bot", botImage: null, botId: "123456" },
      platform: "telegram",
      team: "123456",
      cards: true,
      loginCards: false,
      mention: ["[", "](tg://user?id=\u0001)"],
      link: "[\u0002](\u0001)",
      has: ["cardEnded", "download", "userName", "working"],
    });
    // a station that runs the chat says a person as Telegram does: the id is in the link once the person is known
    const remote = new RemoteSurface("mybot@st", { id: "mybot", origin: "st" } as never, "st", described, (async () => null) as never, null);
    assert.equal(remote.mention("555"), "[555](tg://user?id=555)");
  });
});

describe("telegram cards", () => {
  const card = (data: string, extra: Json = {}) => ({
    id: "q1",
    from: ALICE,
    data,
    message: { message_id: 30, date: 1, chat: PRIVATE, text: "Pick", reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "sf:0" }], [{ text: "No", callback_data: "sf:1" }]] }, ...extra },
  });

  it("answers a button once, from the card as it stands, a second press and a stranger's apart", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, card("sf:1"), "callback_query")]);
      await settle();
      const said = w.received[0] as Json;
      assert.deepEqual([said.message.ts, said.message.text, said.message.threadTs, said.message.user], ["cb-q1", "No", "tg_987654321", String(ALICE.id)]);
      assert.equal(w.fake.of("answerCallbackQuery").length, 1);
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
      assert.deepEqual(w.fake.of("editMessageReplyMarkup")[0]!.params.reply_markup, { inline_keyboard: [] });
      w.fake.push([update(2, { ...card("sf:0"), id: "q2" }, "callback_query")]);
      await settle();
      assert.equal(w.received.length, 1);
      assert.equal(w.fake.of("answerCallbackQuery")[1]!.params.text, tr("zh", "station.telegram.answeredBefore"));
      w.fake.push([update(3, { ...card("sf:0", { message_id: 31 }), id: "q3", from: { id: 5, is_bot: false, first_name: "Eve" } }, "callback_query")]);
      await settle();
      assert.equal(w.received.length, 1);
      assert.equal(w.fake.of("answerCallbackQuery")[2]!.params.text, undefined);
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
    });
  });

  it("answers a card from before a restart: its words are on the card", async () => {
    await withWorld({}, async (w) => {
      assert.equal(w.surface().identity()!.botName, "My Bot");
      w.fake.push([update(9, card("sf:0", { message_id: 77 }), "callback_query")]);
      await settle();
      assert.equal((w.received[0] as Json).message.text, "Yes");
    });
  });

  it("takes the buttons off a question that ended some other way", async () => {
    await withWorld({}, async (w) => {
      await w.surface().cardEnded({ channel: "tg_987654321", threadTs: "tg_987654321" }, "30", "Pick", { type: "options", options: [{ label: "Yes" }] }, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
      assert.equal(w.fake.of("editMessageText").length, 1);
      await w.surface().cardEnded({ channel: "tg_987654321", threadTs: "tg_987654321" }, "30", "Pick", { type: "options", options: [] }, { why: "message", by: "u", byTs: "cb-1" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
    });
  });
});

describe("telegram multi-select cards", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  const card = { type: "options", multiple: true, options: [{ label: "A", recommended: true }, { label: "B" }, { label: "C" }] };
  /// The keyboard of `card` as a message shows it with the options of `bits` checked.
  const keyboard = (bits: number[]) => [
    ...["A ⭐", "B", "C"].map((t, i) => [{ text: `${bits[i] ? "☑" : "☐"} ${t}`, callback_data: `sf:${i === 0 ? "r" : "m"}:${i}:${bits[i] ? 1 : 0}` }]),
    [{ text: tr("zh", "station.slack.confirm"), callback_data: "sf:ok" }],
  ];
  /// A press of `data` on message `mid`, whose keyboard shows `bits`.
  const press = (id: string, data: string, bits: number[], over: Json = {}, mid = 30) => ({
    id,
    from: ALICE,
    data,
    message: { message_id: mid, date: 1, chat: PRIVATE, text: "Pick any", reply_markup: { inline_keyboard: keyboard(bits) } },
    ...over,
  });
  const marks = (call: { params: Json }) => call.params.reply_markup.inline_keyboard.map((r: Json) => `${r[0].text}|${r[0].callback_data}`);

  it("checks and unchecks a multi-select card's options in place, and sends the checked ones once on Submit", async () => {
    await withWorld({}, async (w) => {
      let n = 1;
      const send = async (p: Json) => {
        w.fake.push([update(n++, p, "callback_query")]);
        await settle();
      };
      await send(press("q1", "sf:r:0:0", [0, 0, 0]));
      assert.equal(w.received.length, 0, "a toggle is no answer");
      assert.deepEqual(marks(w.fake.of("editMessageReplyMarkup")[0]!), ["☑ A ⭐|sf:r:0:1", "☐ B|sf:m:1:0", "☐ C|sf:m:2:0", `${tr("zh", "station.slack.confirm")}|sf:ok`]);
      assert.equal(w.fake.of("answerCallbackQuery")[0]!.params.text, undefined);
      // (a press that carries the keyboard from before the last edit shows builds on it all the same)
      await send(press("q2", "sf:m:2:0", [0, 0, 0]));
      assert.deepEqual(marks(w.fake.of("editMessageReplyMarkup")[1]!).slice(0, 3), ["☑ A ⭐|sf:r:0:1", "☐ B|sf:m:1:0", "☑ C|sf:m:2:1"]);
      // (a stranger changes nothing)
      await send(press("q3", "sf:m:1:0", [0, 0, 0], { from: { id: 5, is_bot: false, first_name: "Eve" } }));
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 2);
      assert.equal(w.fake.of("answerCallbackQuery")[2]!.params.text, undefined);
      await send(press("q4", "sf:ok", [0, 0, 0]));
      assert.equal(w.received.length, 1);
      const said = (w.received[0] as Json).message;
      assert.deepEqual([said.ts, said.text, said.addressed], ["cb-q4", "- A\n- C", true]);
      assert.equal(w.fake.of("answerCallbackQuery")[3]!.params.text, tr("zh", "station.telegram.sent"));
      assert.deepEqual(w.fake.of("editMessageReplyMarkup").at(-1)!.params.reply_markup, { inline_keyboard: [] });
      const done = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(done.text, `Pick any\n\n${tr("zh", "station.telegram.answeredBy", { name: "Alice", answer: "- A\n- C" })}`);
      assert.equal(done.entities.at(-1).type, "italic");
      await send(press("q5", "sf:ok", [0, 0, 0]));
      assert.equal(w.received.length, 1, "Submit is taken once");
      assert.equal(w.fake.of("answerCallbackQuery")[4]!.params.text, tr("zh", "station.telegram.answeredBefore"));
    });
  });

  it("asks for a choice before Submit, and keeps the keyboard", async () => {
    await withWorld({ users: [{ id: String(ALICE.id), name: "Alice", by: "alice@example.com", at: 1 }, { id: "77", name: "Bob", by: "alice@example.com", at: 1 }] }, async (w) => {
      let n = 1;
      const send = async (p: Json) => {
        w.fake.push([update(n++, p, "callback_query")]);
        await settle();
      };
      await send(press("q1", "sf:ok", [0, 0, 0]));
      assert.equal(w.fake.of("answerCallbackQuery")[0]!.params.text, tr("zh", "station.slack.chooseFirst"));
      assert.equal(w.received.length, 0);
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0);
      await send(press("q2", "sf:m:1:0", [0, 0, 0]));
      // (what Alice ticked is not on the keyboard Bob sees: his Submit is no choice of his)
      await send(press("q2b", "sf:ok", [0, 0, 0], { from: { id: 77, is_bot: false, first_name: "Bob" } }));
      assert.equal(w.fake.of("answerCallbackQuery").at(-1)!.params.text, tr("zh", "station.slack.chooseFirst"));
      assert.equal(w.received.length, 0);
      // (nor does his toggle build on it: Alice's B, not rendered on his keyboard, is not his to send)
      const bob = { from: { id: 77, is_bot: false, first_name: "Bob" } };
      await send(press("q2c", "sf:m:0:0", [0, 0, 0], bob));
      assert.deepEqual(marks(w.fake.of("editMessageReplyMarkup").at(-1)!).slice(0, 3), ["☑ A ⭐|sf:r:0:1", "☐ B|sf:m:1:0", "☐ C|sf:m:2:0"]);
      assert.equal(w.received.length, 0);
      await send(press("q3", "sf:ok", [1, 0, 0], bob));
      assert.equal((w.received[0] as Json).message.text, "A", "one option is sent as its label, and only what he chose");
    });
  });

  it("reads a multi-select card's state from its keyboard after a restart, and a replayed press sets what it showed", async () => {
    await withWorld({}, async (w) => {
      let n = 1;
      const send = async (p: Json) => {
        w.fake.push([update(n++, p, "callback_query")]);
        await settle();
      };
      // (nothing is known of the card: the keyboard of the press is its state)
      await send(press("q1", "sf:m:1:0", [1, 0, 1]));
      assert.deepEqual(marks(w.fake.of("editMessageReplyMarkup")[0]!).slice(0, 3), ["☑ A ⭐|sf:r:0:1", "☑ B|sf:m:1:1", "☑ C|sf:m:2:1"]);
      // (the same update again, Telegram saying it changed nothing)
      w.fake.handlers.editMessageReplyMarkup = () => w.fake.fail(400, "Bad Request: message is not modified") as unknown as Json;
      await send(press("q1", "sf:m:1:0", [1, 0, 1]));
      assert.equal(w.fake.of("answerCallbackQuery")[1]!.params.text, undefined);
      delete w.fake.handlers.editMessageReplyMarkup;
      await send(press("q2", "sf:ok", [1, 0, 1], {}, 31));
      assert.equal((w.received[0] as Json).message.text, "- A\n- C", "Submit reads the bits of its own keyboard");
    });
  });

  it("leaves an ended multi-select card ended: a press is told it was answered, and a keyboard a press put back is taken off", async () => {
    await withWorld({}, async (w) => {
      const id = await w.surface().post(thread, "Pick any", [], card);
      await w.surface().cardEnded(thread, id, "Pick any", card, { why: "replaced" });
      const edits = w.fake.of("editMessageReplyMarkup").length;
      w.fake.push([update(1, press("q1", "sf:m:1:0", [0, 0, 0], {}, Number(id)), "callback_query")]);
      await settle();
      assert.equal(w.fake.of("editMessageReplyMarkup").length, edits, "no keyboard is put back");
      assert.equal(w.fake.of("answerCallbackQuery").at(-1)!.params.text, tr("zh", "station.telegram.answeredBefore"));
      // (the card ends while the edit of a press is on its way)
      const id2 = await w.surface().post(thread, "Pick any", [], card);
      w.fake.handlers.editMessageReplyMarkup = async (p) => {
        if (p.reply_markup.inline_keyboard.length > 0) await w.surface().cardEnded(thread, id2, "Pick any", card, { why: "replaced" });
        return true as unknown as Json;
      };
      w.fake.push([update(2, press("q2", "sf:m:1:0", [0, 0, 0], {}, Number(id2)), "callback_query")]);
      await settle();
      assert.deepEqual(w.fake.of("editMessageReplyMarkup").at(-1)!.params.reply_markup, { inline_keyboard: [] });
      assert.equal(w.received.length, 0);
    });
    // (the card ends while Submit's message is on its way to the hub: its closed words are never written over)
    let ending: (() => Promise<void>) | null = null;
    await withWorld({ receive: async () => void (await ending?.()) }, async (w) => {
      const id = await w.surface().post(thread, "Pick any", [], card);
      ending = () => w.surface().cardEnded(thread, id, "Pick any", card, { why: "replaced" });
      w.fake.push([update(3, press("q3", "sf:ok", [1, 0, 0], {}, Number(id)), "callback_query")]);
      await settle();
      assert.equal(w.fake.of("editMessageText").length, 1, "only the end's words, no answered line over them");
      assert.equal(w.fake.of("answerCallbackQuery").at(-1)!.params.text, tr("zh", "station.telegram.answeredBefore"));
    });
    // (a card of 7 options has no keyboard: its end takes none off)
    await withWorld({}, async (w) => {
      const wide = { type: "options", multiple: true, options: Array.from({ length: 7 }, (_, i) => ({ label: `o${i}` })) };
      const id = await w.surface().post(thread, "Pick any", [], wide);
      await w.surface().cardEnded(thread, id, "Pick any", wide, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0);
      assert.equal(w.fake.of("editMessageText").length, 1);
    });
  });

  it("says a refused toggle's rate limit, and changes nothing else when Telegram refuses the edit", async () => {
    await withWorld({}, async (w) => {
      let n = 1;
      const send = async (p: Json) => {
        w.fake.push([update(n++, p, "callback_query")]);
        await settle();
      };
      w.fake.handlers.editMessageReplyMarkup = () => w.fake.fail(429, "Too Many Requests: retry after 7", { retry_after: 7 }) as unknown as Json;
      await send(press("q1", "sf:r:0:0", [0, 0, 0]));
      assert.equal(w.fake.of("answerCallbackQuery")[0]!.params.text, tr("zh", "station.telegram.rateLimited", { seconds: 7 }));
      w.fake.handlers.editMessageReplyMarkup = () => w.fake.fail(400, "Bad Request: chat not found") as unknown as Json;
      await send(press("q2", "sf:r:0:0", [0, 0, 0]));
      assert.equal(w.fake.of("answerCallbackQuery")[1]!.params.text, undefined);
      delete w.fake.handlers.editMessageReplyMarkup;
      // (neither refused press was kept: the next one starts from its own keyboard)
      await send(press("q3", "sf:m:1:0", [0, 0, 0]));
      assert.deepEqual(marks(w.fake.of("editMessageReplyMarkup").at(-1)!).slice(0, 3), ["☐ A ⭐|sf:r:0:0", "☑ B|sf:m:1:1", "☐ C|sf:m:2:0"]);
      assert.equal(w.received.length, 0);
      // (an edit whose outcome is not known leaves nothing kept: Submit then trusts the keyboard it is pressed on, not the
      // B that was kept before)
      w.fake.handlers.editMessageReplyMarkup = () => w.fake.fail(500, "Internal Server Error") as unknown as Json;
      await send(press("q4", "sf:m:2:0", [0, 1, 0]));
      delete w.fake.handlers.editMessageReplyMarkup;
      await send(press("q5", "sf:ok", [0, 0, 1]));
      assert.equal((w.received[0] as Json).message.text, "C");
    });
  });

  it("sends a multi-select card whose keyboard is refused as numbered words with the multi hint, and ends it so", async () => {
    await withWorld({}, async (w) => {
      const buttons = { type: "options", multiple: true, options: [{ label: "A", recommended: true }, { label: "B", detail: "why" }] };
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: 720 });
      const id = await w.surface().post(thread, "Pick any", [], buttons);
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.match(last.text, /^Pick any\n\n1\\\. A ⭐\n2\\\. B — why\n\n/);
      assert.ok(last.text.includes(tr("zh", "station.telegram.replyMultiHint").slice(0, 4)));
      await w.surface().cardEnded(thread, id, "Pick any", buttons, { why: "replaced" });
      const edit = w.fake.of("editMessageText").at(-1)!.params;
      assert.match(edit.text, /^Pick any\n\n1\\\. A ⭐\n2\\\. B — why\n\n/);
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0, "no keyboard is there to take off");
    });
  });
});

describe("telegram posting fallbacks", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  const card = { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] };
  const parseError = (w: { fake: Json }) => w.fake.fail(400, "Bad Request: can't parse entities: Character '.' is reserved") as unknown as Json;
  const buttonError = (w: { fake: Json }) => w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json;

  it("says the numbered words as plain words when the keyboard is refused first and then the markup", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? buttonError(w) : p.parse_mode !== undefined ? parseError(w) : { message_id: 702 });
      await w.surface().post(thread, "Pick", [], card);
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.equal(last.parse_mode, undefined);
      assert.match(last.text, /1\. A\n2\. B — why/);
      assert.doesNotMatch(last.text, /\\/);
    });
  });

  it("says the numbered words as plain words when the markup is refused first and then the keyboard", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => (p.parse_mode !== undefined ? parseError(w) : p.reply_markup !== undefined ? buttonError(w) : { message_id: 703 });
      await w.surface().post(thread, "Pick", [], card);
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.equal(last.parse_mode, undefined);
      assert.match(last.text, /1\. A\n2\. B — why/);
      assert.doesNotMatch(last.text, /\\/);
    });
  });
});

describe("telegram long cards", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  // (paragraphs of 1,000 characters: four of them are two messages)
  const long = Array.from({ length: 4 }, (_, i) => `${String.fromCharCode(65 + i).repeat(1000)}`).join("\n\n");

  it("a long options card whose keyboard is refused ends with every option numbered, never its first part again", async () => {
    await withWorld({}, async (w) => {
      let next = 800;
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: next++ });
      const id = await w.surface().post(thread, long, [], { type: "options", options: [{ label: "Yes" }, { label: "No", detail: "safer" }] });
      const texts = w.fake.of("sendMessage").filter((c) => c.params.reply_markup === undefined).map((c) => String(c.params.text));
      assert.equal(new Set(texts.map((t) => t.replace(/\\/g, ""))).size, texts.length, "no text is sent twice");
      assert.match(texts.at(-1)!.replace(/\\/g, ""), /1\. Yes\n2\. No — safer/);
      assert.equal(texts.filter((t) => t.includes("A".repeat(50))).length, 1, "the first part is sent once");
      assert.equal(id, String(next - 1), "the message that has the options is the last");
    });
  });

  it("a keyboard refused on a card whose printed lines run over several messages sends no earlier part again", async () => {
    await withWorld({}, async (w) => {
      let next = 1000;
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: next++ });
      // (the detail is longer than a message: the lines the text prints are cut in more than one)
      const detail = Array.from({ length: 5 }, (_, i) => String.fromCharCode(97 + i).repeat(1000)).join("\n\n");
      await w.surface().post(thread, "Pick", [], { type: "options", options: [{ label: "Yes" }, { label: "No", detail }] });
      const texts = w.fake.of("sendMessage").filter((c) => c.params.reply_markup === undefined).map((c) => String(c.params.text));
      for (const ch of ["a", "b", "c", "d", "e"]) assert.equal(texts.filter((t) => t.includes(ch.repeat(50))).length, 1, `${ch} is sent once`);
      assert.match(texts.at(-1)!.replace(/\\/g, ""), /1\. Yes/, "the option the text did not print is numbered at the end");
    });
  });

  it("a long text card is ended on its last message", async () => {
    await withWorld({}, async (w) => {
      let next = 900;
      w.fake.handlers.sendMessage = () => ({ message_id: next++ });
      const id = await w.surface().post(thread, long, [], { type: "text" });
      assert.equal(w.fake.of("sendMessage").length >= 2, true, "more than one message");
      assert.equal(id, String(next - 1));
      await w.surface().cardEnded(thread, id, long, { type: "text" }, { why: "replaced" });
      assert.deepEqual(w.fake.of("editMessageText").map((c) => c.params.message_id), [Number(id)]);
    });
  });
});

describe("telegram cards ended", () => {
  it("takes no keyboard off a text card (it has none): Telegram refuses that, and the words still say why it ended", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.editMessageReplyMarkup = () => w.fake.fail(400, "Bad Request: message is not modified") as unknown as Json;
      const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
      await w.surface().cardEnded(thread, "30", "Key?", { type: "text" }, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0);
      assert.equal(w.fake.of("editMessageText").length, 1);
      // a keyboard Telegram will not take off does not keep the words from being said either
      await w.surface().cardEnded(thread, "31", "Pick", { type: "options", options: [{ label: "Yes" }] }, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
      assert.equal(w.fake.of("editMessageText").length, 2);
    });
  });
});

describe("telegram pairing", () => {
  const start = (id: number, text: string, from: Json = { id: 5, is_bot: false, first_name: "Eve", username: "eve" }) => update(id, message(id, text, { from }, { id: from.id, type: "private" }));

  it("binds a user by a code, once, only in a private chat and only while it lasts", async () => {
    await withWorld({ users: [] }, async (w) => {
      // no code made: a stranger's /start is not answered
      w.fake.push([start(1, "/start ABCDEFGH")]);
      await settle();
      assert.equal(w.fake.of("sendMessage").length, 0);
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      assert.match(made.code, /^[23456789A-HJ-NP-Z]{8}$/);
      assert.equal(made.link, `https://t.me/my_bot?start=${made.code}`);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null).map((p) => p.code), [made.code]);
      assert.deepEqual(w.parts.pairings.of("bob@example.com", null), []);
      // a group does not pair
      w.fake.push([update(2, message(20, `/start ${made.code}`, { from: { id: 5, is_bot: false, first_name: "Eve" } }, GROUP))]);
      await settle();
      assert.equal(w.fake.of("sendMessage").length, 0);
      w.fake.push([start(3, `/start ${made.code}`)]);
      await settle();
      assert.deepEqual(w.parts.connects().find((c) => c.id === "mybot")!.users.map((u) => [u.id, u.name, u.by]), [["5", "Eve", "alice@example.com"]]);
      assert.equal(w.fake.of("sendMessage")[0]!.params.text, tr("zh", "station.telegram.paired", { station: "Mac" }));
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
      // used: the same code again is wrong (for a code made after), and Eve is heard now
      const again = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      w.fake.push([start(4, `/start ${made.code}`, { id: 6, is_bot: false, first_name: "Mallory" })]);
      await settle();
      assert.equal(w.fake.of("sendMessage")[1]!.params.text, tr("zh", "station.telegram.pairInvalid"));
      assert.equal(w.parts.connects()[0]!.users.length, 1);
      w.fake.push([start(5, "hello")]);
      await settle();
      assert.equal(w.received.length, 1);
      assert.ok(again.code !== made.code);
    });
  });

  it("refuses a code after ten minutes, and goes quiet after five wrong ones", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      await w.time.adjust(10 * 60_000 + 1);
      w.fake.push([start(1, `/start ${made.code}`)]);
      await settle();
      // (expired: no code to guess, so no word either)
      assert.equal(w.fake.of("sendMessage").length, 0);
      assert.equal(w.parts.connects()[0]!.users.length, 0);
      await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      for (let i = 0; i < 6; i++) {
        w.fake.push([start(10 + i, "/start WRONGCOD")]);
        await settle();
      }
      assert.equal(w.fake.of("sendMessage").length, 5);
    });
  });

  it("answers a code with letters outside ASCII as wrong, moves on, and still pairs the next stranger", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      w.fake.push([start(1, "/start \u00c9BCDEFGH")]);
      await settle();
      assert.equal(w.fake.of("sendMessage")[0]!.params.text, tr("zh", "station.telegram.pairInvalid"));
      assert.equal(w.parts.connects()[0]!.users.length, 0);
      w.fake.push([start(2, `/start ${made.code}`, { id: 6, is_bot: false, first_name: "Frank" })]);
      await settle();
      assert.deepEqual(w.parts.connects()[0]!.users.map((u) => u.id), ["6"]);
      // the update was taken: the offset moved past both
      assert.equal(w.fake.offsets().at(-1), 3);
    });
  });

  it("answers wrong, not paired, when the connect went between the check and the write", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      const write = w.config.updateDurable.bind(w.config);
      // (another writer removes the connect after redeem looked, before its write)
      w.config.updateDurable = (f: (raw: Json) => void) =>
        write((raw: Json) => {
          raw.connects = [];
          f(raw);
        });
      w.fake.push([start(1, `/start ${made.code}`)]);
      await settle();
      assert.equal(w.fake.of("sendMessage")[0]!.params.text, tr("zh", "station.telegram.pairInvalid"));
      assert.equal(w.parts.connects().length, 0);
    });
  });

  it("refuses a 21st user, and never gives a user the pairing of another connect", async () => {
    const full = Array.from({ length: 20 }, (_, i) => ({ id: String(1000 + i), name: `u${i}` }));
    await withWorld({ users: full }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      w.fake.push([start(1, `/start ${made.code}`)]);
      await settle();
      assert.equal(w.parts.connects()[0]!.users.length, 20);
    });
  });
});

describe("telegram routes", () => {
  const route = (parts: TelegramParts, w: World, over: Json = {}) =>
    telegramRoutes({ telegram: parts, config: w.config, data: w.dir, hub: () => undefined, overview: async () => ({ ok: true }), place: () => null, heldBy: async () => null, ...over });
  const call = async (routes: ReturnType<typeof route>, method: string, path: string, body: Json = {}, as: typeof viewer = viewer, lang: "en" | "zh" = "en") => {
    for (const r of routes) {
      const m = r.pattern.exec(path);
      if (r.method === method && m) {
        const res = await r.handle({ method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: as, lang }, m.slice(1));
        return { status: res.status, body: JSON.parse(res.body.toString("utf8")) };
      }
    }
    throw new Error(`no route ${method} ${path}`);
  };

  it("tells a person whose pairing code the station cannot keep what to do next, and a connect just made stays without one", async () => {
    await withWorld({ connects: false, stateFile: "{garbage" }, async (w) => {
      const routes = route(w.parts, w);
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      const made = await call(routes, "POST", "/telegram/connects", body);
      assert.equal(made.status, 503);
      assert.equal(made.body.error, tr("en", "station.telegram.pairingNotKept"));
      assert.match(made.body.error, /New code/);
      assert.equal(w.config.raw().connects.length, 1, "the connect was made");
      const id = w.config.raw().connects[0].id;
      const again = await call(routes, "POST", `/telegram/connects/${id}/pairings`);
      assert.equal(again.status, 503, "a code asked for from the connect's page is refused the same way");
      assert.equal(again.body.error, tr("en", "station.telegram.pairingNotKept"));
      // the file put right: New code works
      writeFileSync(join(w.dir, "telegram-state.json"), '{"v":1,"bots":{},"pairings":[]}');
      const fresh = await call(routes, "POST", `/telegram/connects/${id}/pairings`);
      assert.equal(fresh.status, 200);
      assert.match(fresh.body.code, /^[A-Z2-9]{8}$/);
    });
  });

  it("a pairing code whose write fails is answered 503 pairingNotKept, kept nowhere and not told; the next one is kept", async () => {
    let failing = true;
    const real = (path: string) => new PrivateFile(path);
    await withWorld(
      {
        file: (path) => {
          const file = real(path);
          return { write: (text) => (failing ? Promise.reject(new Error("EIO: i/o error")) : file.write(text)), written: () => file.written() };
        },
      },
      async (w) => {
        const routes = route(w.parts, w);
        let told = 0;
        w.parts.onChange(() => told++);
        const before = told;
        const refused = await call(routes, "POST", "/telegram/connects/mybot/pairings");
        assert.equal(refused.status, 503);
        assert.equal(refused.body.error, tr("en", "station.telegram.pairingNotKept"));
        assert.deepEqual(w.parts.pairings.of("alice@example.com", null), [], "the code is kept nowhere");
        assert.equal(told, before, "no change is told for a code that was not kept");
        failing = false;
        const next = await call(routes, "POST", "/telegram/connects/mybot/pairings");
        assert.equal(next.status, 200);
        assert.equal(JSON.parse(readFileSync(join(w.dir, "telegram-state.json"), "utf8")).pairings[0].code, next.body.code, "the next one is on disk");
        assert.ok(told > before, "and told");
      },
    );
  });

  it("a token change for a connect deleted while Telegram was asked is 404 and writes nothing", async () => {
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      // (the connect is deleted while the fake getMe is pending)
      w.fake.handlers.getMe = () => {
        w.config.update((doc) => void (doc.connects = []));
        return BOT;
      };
      const put = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: TOKEN });
      assert.equal(put.status, 404);
      assert.equal(put.body.error, "unknown connect mybot");
      assert.deepEqual(w.config.raw().connects, [], "nothing was written back");
    });
  });

  it("a token change for a connect whose bot was another meanwhile is refused where it is written", async () => {
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      w.fake.handlers.getMe = () => {
        w.config.update((doc) => void (doc.connects[0].telegram.botId = "999"));
        return BOT;
      };
      const put = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: TOKEN });
      assert.equal(put.status, 400);
      assert.match(put.body.error, /my_bot/);
      assert.equal(w.config.raw().connects[0].telegram.botId, "999");
      assert.equal(w.config.raw().connects[0].telegram.botToken, TOKEN, "the token is as it was");
    });
  });

  it("a pairing for a connect deleted during the recheck is 404, not 500, and one that began moving or filled up there is refused", async () => {
    await withWorld({}, async (w) => {
      let moving = false;
      const routes = route(w.parts, w, { busy: () => moving });
      const recheck = w.parts.telegramState.recheck.bind(w.parts.telegramState);
      const during = (f: () => void) => {
        w.parts.telegramState.recheck = async () => {
          f();
          await recheck();
        };
      };
      during(() => w.config.update((doc) => void (doc.connects = [])));
      const gone = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(gone.status, 404);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
    });
    await withWorld({}, async (w) => {
      let moving = false;
      const routes = route(w.parts, w, { busy: () => moving });
      w.parts.telegramState.recheck = async () => void (moving = true);
      const busy = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(busy.status, 409);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
    });
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      w.parts.telegramState.recheck = async () => w.config.update((doc) => void (doc.connects[0].telegram.users = Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: null }))));
      const full = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(full.status, 400);
      assert.equal(full.body.error, tr("en", "station.telegram.tooManyUsers"));
    });
  });

  it("a connect added while another station claimed it meanwhile is refused where it is written", async () => {
    await withWorld({ connects: false }, async (w) => {
      let claimed = false;
      let asked = 0;
      // (the claim appears while `putConnect` asks who else holds the bot, after its first look at the directory: only the
      // check where the connect is written sees it. The route asks once before, the put asks the second time)
      const routes = route(w.parts, w, {
        heldBy: async () => {
          if (++asked === 2) claimed = true;
          return null;
        },
        claimedElsewhere: () => (claimed ? "desktop" : null),
      });
      const made = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } });
      assert.equal(made.status, 409);
      assert.deepEqual(made.body, {
        error: tr("en", "station.connect.heldElsewhere", { station: "desktop" }),
        errorCode: { key: "station.connect.heldElsewhere", args: { station: "desktop" } },
      });
      assert.equal(w.config.raw().connects.length, 0, "nothing was written");
    });
  });

  it("verifies a token, makes a connect once per bot with a code for its maker, and refuses what is not right", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w);
      const bad = await call(routes, "POST", "/telegram/verify", { botToken: "nope" });
      assert.deepEqual(bad.body.errors, [tr("en", "station.telegram.badToken")]);
      const refused = await call(routes, "POST", "/telegram/verify", { botToken: `999999:${"Z".repeat(35)}` });
      assert.deepEqual(refused.body.errors, [tr("en", "station.telegram.badToken")]);
      const good = await call(routes, "POST", "/telegram/verify", { botToken: TOKEN });
      assert.deepEqual(good.body, { identity: { botId: "123456", username: "my_bot", botName: "My Bot", canJoinGroups: true, readsAllGroupMessages: false }, webhook: null, errors: [] });
      // a webhook set: refused until the person agrees to its removal
      w.fake.handlers.getWebhookInfo = () => ({ url: "https://hooks.example/x" });
      const verified = await call(routes, "POST", "/telegram/verify", { botToken: TOKEN });
      assert.equal(verified.body.webhook, "https://hooks.example/x");
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      assert.equal((await call(routes, "POST", "/telegram/connects", body)).status, 409);
      assert.equal(w.fake.of("deleteWebhook").length, 0);
      const made = await call(routes, "POST", "/telegram/connects", { ...body, telegram: { botToken: TOKEN, takeOverWebhook: true } });
      assert.equal(made.status, 200);
      assert.deepEqual(w.fake.of("deleteWebhook").map((c) => c.params), [{ drop_pending_updates: false }]);
      assert.equal(made.body.id, "my-bot");
      assert.match(made.body.pairing.code, /^[2-9A-Z]{8}$/);
      const entry = w.config.raw().connects.find((c: Json) => c.id === "my-bot");
      assert.deepEqual([entry.kind, entry.telegram.botId, entry.telegram.username, entry.telegram.users], ["telegram", "123456", "my_bot", []]);
      // the same bot again: the connect it has, with a new code
      const again = await call(routes, "POST", "/telegram/connects", body);
      assert.equal(again.body.id, "my-bot");
      assert.equal(w.config.raw().connects.length, 1);
      assert.equal(w.fake.of("deleteWebhook").length, 1);
      // overview: no token anywhere
      const shown = w.parts.shown(entry);
      assert.equal(JSON.stringify(shown).includes(TOKEN), false);
      assert.equal((shown.telegram as Json).hasToken, true);
    });
  });

  it("gives a bot's connect that is full of people no new code when it is made again, as asking its code does", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w);
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      assert.equal((await call(routes, "POST", "/telegram/connects", body)).status, 200);
      w.config.update((doc) => {
        doc.connects[0].telegram.users = Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: null }));
      });
      const before = w.parts.pairings.of("alice@example.com", null).length;
      const again = await call(routes, "POST", "/telegram/connects", body);
      assert.equal(again.status, 400);
      assert.equal(again.body.error, tr("en", "station.telegram.tooManyUsers"));
      assert.equal(w.parts.pairings.of("alice@example.com", null).length, before, "no code was made");
    });
  });

  it("refuses a bot another station of the workspace holds, and the editing of a bot's identity and users", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w, { heldBy: async (_ws: unknown, kind: string, own: Json) => (kind === "telegram" && own.botId === "123456" ? "desktop" : null) });
      const held = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } });
      assert.equal(held.status, 409);
      assert.match(held.body.error ?? JSON.stringify(held.body), /desktop/);
      assert.equal(w.config.raw().connects.length, 0);
    });
    const had = { botToken: TOKEN, botId: "123456", username: "my_bot", users: [{ id: "1", name: "A" }] };
    for (const bad of [{ botToken: OTHER_TOKEN }, { botId: "9" }, { username: "x_bot" }, { users: [{ id: "2" }] }]) assert.throws(() => telegramEntry(bad, had), /cannot be edited directly/);
    assert.deepEqual(telegramEntry({ botId: "123456", users: [{ id: "1", name: "A", by: null }] }, had), had);
    assert.throws(() => telegramEntry({ botToken: TOKEN }, null), /Telegram setup/);
  });

  it("refuses to change a moving connect's token, even when the move starts while Telegram is asked", async () => {
    await withWorld({}, async (w) => {
      let moving = false;
      const routes = route(w.parts, w, { busy: () => moving });
      // (the move begins while the fake getMe is pending: Telegram is asked after the first look at `busy`)
      w.fake.handlers.getMe = () => {
        moving = true;
        return { id: 123456, is_bot: true, first_name: "My Bot", username: "my_bot", can_join_groups: true, can_read_all_group_messages: false };
      };
      const put = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: TOKEN });
      assert.equal(put.status, 409);
      assert.equal(w.config.raw().connects[0].telegram.botToken, TOKEN, "the token is as it was");
      // a connect that was moving before is refused at once
      assert.equal((await call(routes, "POST", "/telegram/connects/mybot/pairings")).status, 409);
    });
  });

  it("refuses a create whose id another station of the workspace already holds", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w, { claimedElsewhere: (_ws: unknown, id: string) => (id === "my-bot" ? "desktop" : null) });
      const made = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } });
      assert.equal(made.status, 409);
      assert.deepEqual(made.body, {
        error: tr("en", "station.connect.heldElsewhere", { station: "desktop" }),
        errorCode: { key: "station.connect.heldElsewhere", args: { station: "desktop" } },
      });
      assert.equal(w.config.raw().connects.length, 0);
    });
  });

  it("refuses a bot another workspace of this station connected, naming nothing of it, and stays idempotent in its own", async () => {
    const codes = ["AAAA2222", "BBBB3333"];
    await withWorld({ connects: false, newCode: () => codes.shift()! }, async (w) => {
      const routes = route(w.parts, w, { place: () => ({ origin: "https://cloud.example", workspace: "wsHome", station: "Mac" }) });
      const a = { ...viewer, workspace: "wsA" };
      const b = { ...viewer, email: "bob@example.com", sub: "u2", workspace: "wsB" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      const first = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(first.status, 200);
      const other = await call(routes, "POST", "/telegram/connects", body, b);
      assert.equal(other.status, 409);
      assert.equal(other.body.error, tr("en", "station.telegram.botInUse"));
      const said = JSON.stringify(other.body);
      assert.equal(said.includes("wsA") || said.includes(first.body.id), false, "nothing of the other connect is named");
      assert.equal(w.config.raw().connects.length, 1);
      // its own workspace: the same connect, with a new code
      const again = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(again.status, 200);
      assert.equal(again.body.id, first.body.id);
      assert.deepEqual([first.body.pairing.code, again.body.pairing.code], ["AAAA2222", "BBBB3333"], "the later request's code replaced the first");
    });
  });

  it("refuses a create of a bot another workspace connects while this one is being made, where it writes", async () => {
    await withWorld({ connects: false }, async (w) => {
      const b = { ...viewer, email: "bob@example.com", sub: "u2", workspace: "wsB" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      // (wsA's connect appears after the first look at the bot's holders, while the station asks who else holds it: only the
      // check where the connect is written can see it)
      const heldBy = async () => {
        w.config.update((doc) => {
          doc.connects = [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" }, workspace: "wsA", telegram: { botToken: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", users: [] } }];
        });
        return null;
      };
      const routes = route(w.parts, w, { heldBy, place: () => ({ origin: "https://cloud.example", workspace: "wsHome", station: "Mac" }) });
      assert.equal(w.config.raw().connects.length, 0);
      const racing = await call(routes, "POST", "/telegram/connects", body, b);
      assert.equal(racing.status, 409);
      assert.equal(racing.body.error, tr("en", "station.telegram.botInUse"));
      assert.deepEqual(w.config.raw().connects.map((c: Json) => c.workspace), ["wsA"], "wsB's connect was not written beside it");
    });
  });

  it("a create whose id another connect of the workspace took while the station asked who holds the bot is 409 and overwrites nothing", async () => {
    await withWorld({ connects: false }, async (w) => {
      const a = { ...viewer, workspace: "wsA" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      const slack = { id: "my-bot", kind: "slack", mode: "multi-session", bind: { runtime: "claude" }, workspace: "wsA", slack: { botToken: "xoxb-1" } };
      // (the first look at who holds the bot picks the id; the second, as the connect is put, runs after another connect took it)
      let asked = 0;
      const heldBy = async () => {
        if (asked++ === 1) w.config.update((doc) => void (doc.connects = [slack]));
        return null;
      };
      const routes = route(w.parts, w, { heldBy });
      const made = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(made.status, 409);
      assert.equal(made.body.error, "connect my-bot is there already");
      assert.deepEqual(w.config.raw().connects, [slack], "the other connect was not overwritten");
    });
  });

  it("two creates of one bot in one workspace at once give one connect and the same id", async () => {
    const codes = ["CCCC4444", "DDDD5555"];
    await withWorld({ connects: false, newCode: () => codes.shift()! }, async (w) => {
      const a = { ...viewer, workspace: "wsA" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      // (the first request waits while the station asks who else holds the bot; the second runs to the end meanwhile)
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => (release = resolve));
      let asked = 0;
      const heldBy = async () => {
        if (asked++ === 0) await waiting;
        return null;
      };
      const routes = route(w.parts, w, { heldBy });
      const first = call(routes, "POST", "/telegram/connects", body, a);
      await settle();
      const second = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(second.status, 200);
      release();
      const done = await first;
      assert.equal(done.status, 200);
      assert.equal(done.body.id, second.body.id);
      assert.equal(w.config.raw().connects.length, 1, "one connect, not a second slug");
      assert.deepEqual([second.body.pairing.code, done.body.pairing.code], ["CCCC4444", "DDDD5555"], "each request got a code, in the order they asked, the later one replacing the first");
      assert.deepEqual(w.parts.pairings.of("alice@example.com", "wsA").map((p) => p.connect), [second.body.id]);
    });
  });

  it("a reused connect that is full or moving at write time is refused as the first look refuses it", async () => {
    for (const how of ["full", "moving"] as const) {
      await withWorld({ connects: false }, async (w) => {
        const a = { ...viewer, workspace: "wsA" };
        const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
        let moving = false;
        // (the same workspace connected the bot while the station asked who else holds it)
        const heldBy = async () => {
          const users = how === "full" ? Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: null })) : [];
          w.config.update((doc) => {
            doc.connects = [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" }, workspace: "wsA", telegram: { botToken: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", users } }];
          });
          moving = how === "moving";
          return null;
        };
        const routes = route(w.parts, w, { heldBy, busy: () => moving });
        const made = await call(routes, "POST", "/telegram/connects", body, a);
        if (how === "full") {
          assert.equal(made.status, 400);
          assert.equal(made.body.error, tr("en", "station.telegram.tooManyUsers"));
        } else assert.equal(made.status, 409);
        assert.equal(w.config.raw().connects.length, 1);
        assert.equal(w.parts.pairings.of("alice@example.com", "wsA").length, 0, "no code was made");
      });
    }
  });

  it("makes codes and unbinds users for those who may, and keeps a bot's offset when its token changes, refusing another bot's", async () => {
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      w.parts.telegramState.setOffset(w.key, 55);
      const made = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(made.status, 200);
      assert.equal(made.body.link, `https://t.me/my_bot?start=${made.body.code}`);
      assert.equal((await call(routes, "DELETE", "/telegram/connects/mybot/pairings")).status, 200);
      assert.equal((await call(routes, "DELETE", "/telegram/connects/mybot/pairings")).status, 404);
      assert.equal((await call(routes, "POST", "/telegram/connects/nope/pairings")).status, 404);
      // another bot's token
      w.fake.bots.set(OTHER_TOKEN, { ...BOT, id: 654321, username: "other_bot" });
      const other = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: OTHER_TOKEN });
      assert.equal(other.status, 400);
      assert.match(JSON.stringify(other.body), /other_bot/);
      // the same bot's new token
      const fresh = `123456:${"Q".repeat(35)}`;
      w.fake.bots.set(fresh, BOT);
      assert.equal((await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: fresh })).status, 200);
      assert.equal(w.config.raw().connects[0].telegram.botToken, fresh);
      assert.equal(w.parts.telegramState.offset(w.key), 55);
      await w.parts.reconcile();
      await settle();
      assert.equal(w.fake.of("getUpdates").at(-1)!.url.includes(fresh), true);
      // unbind
      assert.equal((await call(routes, "DELETE", `/telegram/connects/mybot/users/${ALICE.id}`)).status, 200);
      assert.deepEqual(w.config.raw().connects[0].telegram.users, []);
      assert.equal((await call(routes, "DELETE", `/telegram/connects/mybot/users/${ALICE.id}`)).status, 404);
      // (a user taken away is heard no more)
      w.fake.push([update(1, message(10, "still here?"))]);
      await settle();
      assert.equal(w.received.length, 0);
    });
  });

  it("keeps no token in the overview and drops a deleted connect's state and codes", async () => {
    await withWorld({}, async (w) => {
      w.parts.telegramState.setOffset(w.key, 5);
      await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      assert.equal(JSON.stringify([w.parts.shown(w.config.raw().connects[0]), w.parts.pairings.of("alice@example.com", null)]).includes(TOKEN), false);
      w.config.update((doc) => {
        doc.connects = [];
      });
      await w.parts.reconcile();
      assert.equal(w.parts.telegramState.offset(w.key), null);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
    });
  });

  it("returns localized error and structured errorCode for telegram refusals in en and zh, keeping /verify shape", async () => {
    for (const lang of ["en", "zh"] as const) {
      // badToken (400 on /telegram/connects) & /telegram/verify 200 shape unchanged
      await withWorld({ connects: false }, async (w) => {
        const routes = route(w.parts, w);
        const verify = await call(routes, "POST", "/telegram/verify", { botToken: "nope" }, viewer, lang);
        assert.equal(verify.status, 200);
        assert.deepEqual(verify.body, { identity: null, webhook: null, errors: [tr(lang, "station.telegram.badToken")] });
        const bad = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: "nope" }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(bad.status, 400);
        assert.deepEqual(bad.body, { error: tr(lang, "station.telegram.badToken"), errorCode: { key: "station.telegram.badToken" } });
        // Telegram 401/404 -> badToken
        const badAuth = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: `999999:${"Z".repeat(35)}` }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(badAuth.status, 400);
        assert.deepEqual(badAuth.body, { error: tr(lang, "station.telegram.badToken"), errorCode: { key: "station.telegram.badToken" } });
      });

      // tooManyUsers (400) & pairingNotFound (404) & otherBot (400)
      await withWorld(
        { users: Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: "alice@example.com", at: 1 })) },
        async (w) => {
          const routes = route(w.parts, w);
          const full = await call(routes, "POST", "/telegram/connects/mybot/pairings", {}, viewer, lang);
          assert.equal(full.status, 400);
          assert.deepEqual(full.body, { error: tr(lang, "station.telegram.tooManyUsers"), errorCode: { key: "station.telegram.tooManyUsers" } });
          const missing = await call(routes, "DELETE", "/telegram/connects/mybot/pairings", {}, viewer, lang);
          assert.equal(missing.status, 404);
          assert.deepEqual(missing.body, { error: tr(lang, "station.telegram.pairingNotFound"), errorCode: { key: "station.telegram.pairingNotFound" } });
          w.fake.bots.set(OTHER_TOKEN, { ...BOT, id: 654321, username: "other_bot" });
          const other = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: OTHER_TOKEN }, viewer, lang);
          assert.equal(other.status, 400);
          assert.deepEqual(other.body, {
            error: tr(lang, "station.telegram.otherBot", { username: "other_bot" }),
            errorCode: { key: "station.telegram.otherBot", args: { username: "other_bot" } },
          });
        },
      );

      // botInUse (409)
      await withWorld({ connects: false }, async (w) => {
        const routes = route(w.parts, w, { place: () => ({ origin: "https://cloud.example", workspace: "wsHome", station: "Mac" }) });
        const a = { ...viewer, workspace: "wsA" };
        const b = { ...viewer, email: "bob@example.com", sub: "u2", workspace: "wsB" };
        const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
        assert.equal((await call(routes, "POST", "/telegram/connects", body, a, lang)).status, 200);
        const inUse = await call(routes, "POST", "/telegram/connects", body, b, lang);
        assert.equal(inUse.status, 409);
        assert.deepEqual(inUse.body, { error: tr(lang, "station.telegram.botInUse"), errorCode: { key: "station.telegram.botInUse" } });
      });

      // heldElsewhere (409): route-level heldBy, connects.ts pre-check claimedElsewhere, connects.ts heldBy, and connects.ts write-lock claimedElsewhere
      await withWorld({ connects: false }, async (w) => {
        const routes = route(w.parts, w, { heldBy: async () => "desktop" });
        const held = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(held.status, 409);
        assert.deepEqual(held.body, {
          error: tr(lang, "station.connect.heldElsewhere", { station: "desktop" }),
          errorCode: { key: "station.connect.heldElsewhere", args: { station: "desktop" } },
        });
      });
      await withWorld({ connects: false }, async (w) => {
        let asked = 0;
        const routes = route(w.parts, w, {
          claimedElsewhere: (_ws: unknown, id: string) => (id === "my-bot" ? "desktop" : null),
          heldBy: async () => null,
        });
        const preClaimed = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(preClaimed.status, 409);
        assert.deepEqual(preClaimed.body, {
          error: tr(lang, "station.connect.heldElsewhere", { station: "desktop" }),
          errorCode: { key: "station.connect.heldElsewhere", args: { station: "desktop" } },
        });
        const heldRoutes = route(w.parts, w, {
          heldBy: async () => (++asked === 2 ? "desktop" : null),
        });
        const putHeld = await call(heldRoutes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(putHeld.status, 409);
        assert.deepEqual(putHeld.body, {
          error: tr(lang, "station.connect.heldElsewhere", { station: "desktop" }),
          errorCode: { key: "station.connect.heldElsewhere", args: { station: "desktop" } },
        });
        let raceClaimed = false;
        let raceAsked = 0;
        const raceRoutes = route(w.parts, w, {
          heldBy: async () => {
            if (++raceAsked === 2) raceClaimed = true;
            return null;
          },
          claimedElsewhere: () => (raceClaimed ? "desktop" : null),
        });
        const raceHeld = await call(raceRoutes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(raceHeld.status, 409);
        assert.deepEqual(raceHeld.body, {
          error: tr(lang, "station.connect.heldElsewhere", { station: "desktop" }),
          errorCode: { key: "station.connect.heldElsewhere", args: { station: "desktop" } },
        });
      });

      // webhookSet (409)
      await withWorld({ connects: false }, async (w) => {
        w.fake.handlers.getWebhookInfo = () => ({ url: "https://hooks.example/x" });
        const routes = route(w.parts, w);
        const hook = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } }, viewer, lang);
        assert.equal(hook.status, 409);
        assert.deepEqual(hook.body, {
          error: tr(lang, "station.telegram.webhookSet", { url: "https://hooks.example/x" }),
          errorCode: { key: "station.telegram.webhookSet", args: { url: "https://hooks.example/x" } },
        });
      });

      // pairingNotKept (503)
      await withWorld({ stateFile: "{garbage" }, async (w) => {
        const routes = route(w.parts, w);
        const unkept = await call(routes, "POST", "/telegram/connects/mybot/pairings", {}, viewer, lang);
        assert.equal(unkept.status, 503);
        assert.deepEqual(unkept.body, { error: tr(lang, "station.telegram.pairingNotKept"), errorCode: { key: "station.telegram.pairingNotKept" } });
      });
    }
  });
});

describe("telegram state and addresses", () => {
  it("writes the state file as the Pion station does", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    const state = new TelegramState(path);
    const v = vectors.state.value;
    state.setOffset("ws|123456|mybot", v.bots["ws|123456|mybot"].offset);
    await state.addPairing(v.pairings[0], 0);
    await state.written();
    assert.equal(readFileSync(path, "utf8"), vectors.state.bytes);
    assert.equal(new TelegramState(path).offset("ws|123456|mybot"), 731000042);
    // a card's way of sending is kept after the pairings, as the Pion station writes it, and left out when there is none
    const tails = vectors.stateTails;
    const kept = new TelegramState(join(makeTemp(), "telegram-state.json"));
    for (const t of tails.value.tails) kept.addTail(t.connect, t.message, t.how);
    await kept.written();
    assert.equal(readFileSync(kept.path, "utf8"), '{"v":1,"bots":{},"pairings":[],"tails":' + JSON.stringify(tails.value.tails) + "}");
    assert.equal(kept.tail("mybot", "987654321:710"), "plain");
    assert.equal(new TelegramState(kept.path).tail("mybot", "987654321:720"), "fallback-plain", "read again from the file");
    // (the vector's bytes are the Pion station's: it reads them and writes them again as they are)
    const theirs = join(makeTemp(), "telegram-state.json");
    writeFileSync(theirs, tails.bytes);
    const again = new TelegramState(theirs);
    again.setOffset("ws|123456|mybot", 731000043);
    await again.written();
    assert.deepEqual(JSON.parse(readFileSync(theirs, "utf8")).tails, tails.value.tails, "the tails stay through another write");
  });

  it("keeps at most 200 ways of sending, the oldest let go, and drops those of a connect that left", async () => {
    const dir = makeTemp();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    for (let i = 0; i < 205; i++) state.addTail(i % 2 === 0 ? "mybot" : "other", `1:${i}`, "plain");
    assert.equal(state.tail("mybot", "1:0"), null, "the oldest went");
    assert.equal(state.tail("other", "1:3"), null);
    assert.equal(state.tail("other", "1:5"), "plain", "the fifth added is the oldest kept");
    await state.written();
    assert.equal(JSON.parse(readFileSync(state.path, "utf8")).tails.length, 200);
    state.prune(new Set(), new Set(["mybot"]));
    await state.written();
    assert.deepEqual([...new Set(JSON.parse(readFileSync(state.path, "utf8")).tails.map((t: Json) => t.connect))], ["mybot"], "the connect that left takes its ways with it");
    state.prune(new Set(), new Set());
    await state.written();
    assert.equal("tails" in JSON.parse(readFileSync(state.path, "utf8")), false, "none: left out of the file");
  });

  it("a code whose write failed brings back the one it replaced only where its member has no live code since", async () => {
    const dir = makeTemp();
    const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    let hold = false;
    const real = new PrivateFile(join(dir, "telegram-state.json"));
    const file = {
      write: (text: string) => (hold ? new Promise<void>((resolve, reject) => pending.push({ resolve, reject })) : real.write(text)),
      written: () => real.written(),
    };
    const state = new TelegramState(join(dir, "telegram-state.json"), () => 0, file);
    const code = (c: string) => ({ connect: "mybot", workspace: null, code: c, by: "u", byName: "U", expiresAt: 100 });
    await state.addPairing(code("AAAA2222"), 0);
    // (two codes asked for by one member at once: both writes are under way, the first fails, the second is kept)
    hold = true;
    const first = state.addPairing(code("BBBB3333"), 0);
    const second = state.addPairing(code("CCCC4444"), 0);
    pending[0]!.reject(new Error("EIO: i/o error"));
    await assert.rejects(first, /could not be kept/);
    assert.deepEqual(
      state.pairings(0).map((p) => p.code),
      ["CCCC4444"],
      "the later code stands alone: the first one's replaced code is not brought back beside it",
    );
    pending[1]!.resolve();
    await second;
    // (and where nothing replaced it meanwhile, the failed code's own replaced one is back)
    const third = state.addPairing(code("DDDD5555"), 0);
    pending[2]!.reject(new Error("EIO: i/o error"));
    await assert.rejects(third, /could not be kept/);
    assert.deepEqual(state.pairings(0).map((p) => p.code), ["CCCC4444"], "the code it replaced is back");
  });

  it("never writes over a state file it cannot read, keeps offsets in memory, refuses codes, and says so", async () => {
    for (const bad of ["{garbage", '{"v":2}']) {
      const dir = makeTemp();
      const path = join(dir, "telegram-state.json");
      writeFileSync(path, bad);
      const time = testClock();
      const fake = makeFake();
      const state = new TelegramState(path);
      const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
      fake.push([update(100, message(1, "hi"))]);
      await surface.start(async () => {});
      await settle();
      await state.written();
      assert.equal(readFileSync(path, "utf8"), bad, bad);
      assert.equal(state.offset("k"), 101);
      assert.deepEqual(fake.offsets(), [null, 101]);
      await assert.rejects(() => state.addPairing({ connect: "mybot", workspace: null, code: "ABCD2345", by: "u", byName: "U", expiresAt: 10 }, 0), /could not be kept/);
      state.prune(new Set(), new Set());
      assert.equal(state.removePairings("mybot"), false);
      await state.written();
      assert.equal(readFileSync(path, "utf8"), bad, bad);
      assert.equal(state.unwritable(), true);
      assert.deepEqual(surface.socket(), { connected: false, lastError: tr("zh", "station.telegram.stateUnwritable") });
      await surface.stop();
    }
    // a file that is not there is empty and writable, and a write that fails is said until one is kept
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    mkdirSync(path);
    const state = new TelegramState(path);
    assert.equal(state.unwritable(), true, "a directory where the file should be cannot be read");
    rmSync(path, { recursive: true });
    const fresh = new TelegramState(path);
    assert.equal(fresh.unwritable(), false);
    mkdirSync(path);
    fresh.setOffset("k", 5);
    await fresh.written();
    assert.equal(fresh.unwritable(), true);
    assert.equal(fresh.offset("k"), 5);
    rmSync(path, { recursive: true });
    fresh.setOffset("k", 6);
    await fresh.written();
    assert.equal(fresh.unwritable(), false);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).bots.k.offset, 6);
  });

  it("writes again, as the Pion station does, once a file it could not read is mended", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    writeFileSync(path, "{garbage");
    const state = new TelegramState(path);
    state.setOffset("k", 5);
    await state.written();
    assert.equal(state.unwritable(), true);
    assert.equal(readFileSync(path, "utf8"), "{garbage", "never written over");
    // the file is put right: the next write reads it again and keeps what was held in memory beside what it says
    writeFileSync(path, '{"v":1,"bots":{"other":{"offset":9}},"pairings":[]}');
    state.setOffset("k", 6);
    await state.written();
    assert.equal(state.unwritable(), false, "mended: no longer said unwritable");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { v: 1, bots: { other: { offset: 9 }, k: { offset: 6 } }, pairings: [] });
    // and a pairing code is taken again, not refused for ever
    await state.addPairing({ connect: "mybot", workspace: null, code: "ABCD2345", by: "u", byName: "U", expiresAt: 10 }, 0);
    await state.written();
    assert.equal(JSON.parse(readFileSync(path, "utf8")).pairings.length, 1);
  });

  it("a state file mended with a later offset than the one held is asked from the later one, and an earlier one never takes it back", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    writeFileSync(path, "{garbage");
    const state = new TelegramState(path);
    state.setOffset("k", 50);
    await state.written();
    assert.equal(state.unwritable(), true);
    // the file is put right, and says a later offset (another reader took its updates meanwhile)
    writeFileSync(path, '{"v":1,"bots":{"k":{"offset":80},"j":{"offset":7}},"pairings":[]}');
    state.setOffset("other", 1);
    await state.written();
    assert.equal(state.offset("k"), 80, "asked from the later offset, as the Pion station does");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).bots.k.offset, 80);
    // and where the file's is the earlier, the one held stays
    state.setOffset("j", 9);
    await state.written();
    assert.equal(state.offset("j"), 9);
  });

  it("leaves no pairing code past its time in the file, whatever writes it", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    const dead = { connect: "mybot", workspace: null, code: "DEAD2345", by: "a", byName: "A", expiresAt: 1000 };
    const live = { connect: "mybot", workspace: null, code: "LIVE2345", by: "b", byName: "B", expiresAt: 9000 };
    writeFileSync(path, JSON.stringify({ v: 1, bots: {}, pairings: [dead, live] }));
    let now = 5000;
    const state = new TelegramState(path, () => now);
    state.setOffset("k", 1);
    await state.written();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pairings, [live], "an offset written drops the dead code");
    // a prune that changes nothing else still drops one that has run out since
    now = 10000;
    state.prune(new Set(["k"]), new Set(["mybot"]));
    await state.written();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pairings, [], "prune drops it");
  });

  it("names threads: chats, supergroups, forum topics, and not what is no address", () => {
    for (const a of vectors.addresses) assert.deepEqual(parseThreadAddress(a.address), a.parsed, a.address);
    assert.deepEqual(addressOf("tg_-1001234567890", "tg_-1001234567890.t42"), { chat: -1001234567890, topic: 42 });
    assert.equal(addressOf("tg_1", "tg_2"), null);
    assert.equal(parseThreadAddress("tg_abc/tg_abc"), null);
    assert.equal(parseThreadAddress("tg_1/tg_2"), null);
  });
});

describe("telegram answered cards and quoted replies", () => {
  const press = (over: Json = {}) => ({
    id: "q1",
    from: ALICE,
    data: "sf:0",
    message: { message_id: 30, date: 1, chat: PRIVATE, text: "Pick bold 😀 one", entities: [{ type: "bold", offset: 5, length: 4 }, { type: "custom_emoji", offset: 10, length: 2, custom_emoji_id: "1" }], reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "sf:0" }]] }, ...over },
  });

  it("edits an answered card with its entities and the answer in italics, and no parse mode", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, press(), "callback_query")]);
      await settle();
      const edits = w.fake.of("editMessageText");
      assert.equal(edits.length, 1);
      const line = tr("zh", "station.telegram.answeredBy", { name: "Alice", answer: "Yes" });
      assert.deepEqual(edits[0]!.params, { chat_id: PRIVATE.id, message_id: 30, text: `Pick bold 😀 one\n\n${line}`, entities: [{ type: "bold", offset: 5, length: 4 }, { type: "italic", offset: 18, length: line.length }] });
    });
  });

  it("tries a refused edit once more as plain words, and not where the card is as it was or the connect stopped", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.editMessageText = (p) => ("entities" in p ? (w.fake.fail(400, "Bad Request: can't parse entities") as unknown as Json) : true);
      w.fake.push([update(1, press(), "callback_query")]);
      await settle();
      const edits = w.fake.of("editMessageText");
      assert.equal(edits.length, 2);
      assert.deepEqual(Object.keys(edits[1]!.params).sort(), ["chat_id", "message_id", "text"]);
      assert.ok(edits[1]!.params.text.startsWith("Pick bold 😀 one\n\n"));
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.editMessageText = () => w.fake.fail(400, "Bad Request: message is not modified") as unknown as Json;
      w.fake.push([update(1, press(), "callback_query")]);
      await settle();
      assert.equal(w.fake.of("editMessageText").length, 1);
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.editMessageText = () => w.fake.fail(500, "Internal Server Error") as unknown as Json;
      w.fake.push([update(1, press(), "callback_query")]);
      await settle();
      assert.equal(w.fake.of("editMessageText").length, 1, "only a refusal (400) is tried again");
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.editMessageText = async () => {
        await w.surface().stop();
        return w.fake.fail(400, "Bad Request: can't parse entities") as unknown as Json;
      };
      w.fake.push([update(1, press(), "callback_query")]);
      await settle();
      assert.equal(w.fake.of("editMessageText").length, 1, "a stopped connect sends no more");
    });
  });

  it("keeps what a reply quotes, for the hub to ask, and the bot's own without its files", async () => {
    await withWorld({}, async (w) => {
      const reply = (id: number, to: Json) => update(id, message(id, "and?", { reply_to_message: to }, GROUP));
      w.fake.push([
        reply(1, { message_id: 5, from: { id: 55, is_bot: false, first_name: "Bob" }, chat: GROUP, text: "the original" }),
        reply(2, { message_id: 6, from: { id: 123456, is_bot: true, first_name: "My Bot" }, chat: GROUP, caption: "chart", document: { file_id: "d", file_unique_id: "ud", file_name: "a.zip", file_size: 5 } }),
      ]);
      await settle();
      const thread = { channel: "tg_-1001234567890", threadTs: "tg_-1001234567890" };
      assert.deepEqual(await w.surface().quoted(thread, "5"), { ts: "5", user: "55", text: "the original", fromBot: false });
      assert.deepEqual(await w.surface().quoted(thread, "6"), { ts: "6", user: "123456", text: "chart", fromBot: true });
      assert.equal(await w.surface().quoted(thread, "7"), null);
      assert.equal(await w.surface().quoted({ channel: "tg_1", threadTs: "tg_1" }, "5"), null);
    });
  });

  it("brings a quoted message the conversation lacks into the agent's text, and not one it has (hub)", async () => {
    const rig = new Rig();
    rig.edit((raw) => raw.connects.push({ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }));
    const w = await world({ receive: async (_c, e) => { if (e.type === "message") await rig.accept(e.message, "mybot"); } });
    try {
      await rig.hub.shutdown();
      rig.hub = rig.newHub({ chats: (id) => (id === "mybot" ? w.surface() : undefined) });
      const said = () => rig.said(rig.store.threadAt("telegram:mybot", "tg_987654321", "tg_987654321")!.id);
      w.fake.push([update(1, message(10, "first", { reply_to_message: { message_id: 5, from: { id: 55, is_bot: false, first_name: "Bob" }, chat: PRIVATE, text: "line one\nline two" } }))]);
      await settle();
      assert.deepEqual(said().map((m) => m.text), ["> line one\n> line two\n\nfirst"]);
      // (once for a conversation: a second reply to it, and a reply to what the conversation has, bring nothing)
      w.fake.push([update(2, message(11, "second", { reply_to_message: { message_id: 5, from: { id: 55, is_bot: false, first_name: "Bob" }, chat: PRIVATE, text: "line one\nline two" } })), update(3, message(12, "third", { reply_to_message: { message_id: 10, from: ALICE, chat: PRIVATE, text: "first" } }))]);
      await settle();
      assert.deepEqual(said().map((m) => m.text), ["> line one\n> line two\n\nfirst", "second", "third"]);
      // a login card to a Telegram thread reaches the surface (without a page: the words say to finish in the app)
      rig.claude.last().reads();
      const answer = await rig.call("mybot:tg_987654321:tg_987654321", "chat_post", { to: "tg_987654321/tg_987654321", text: "Sign in", card: { type: "login", login: "abc" } });
      assert.ok(answer.startsWith("Posted to tg_987654321/tg_987654321"), answer);
      assert.equal(w.fake.of("sendMessage").at(-1)!.params.text, "Sign in\n\n请在 still\\.fail app 里完成登录。");
    } finally {
      await w.close();
      await rig.close();
    }
  });

  it("says a forward in the station's language", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, message(10, "hi", { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Zed" } }))]);
      await settle();
      assert.equal((w.received[0] as Json).message.text, "转发自 Zed\nhi");
    });
  });
});

describe("telegram working reactions", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  /// The reactions asked, as [message, on].
  const asked = (w: World) => w.fake.of("setMessageReaction").map((c) => [c.params.message_id, c.params.reaction.length === 1]);
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return { opened, open };
  };

  it("marks the message that started the work with 👀 and takes it off when the work ends", async () => {
    await withWorld({}, async (w) => {
      w.surface().working(thread, "42", "thinking");
      await settle();
      assert.deepEqual(asked(w), [[42, true]]);
      assert.deepEqual(w.fake.of("setMessageReaction")[0]!.params, { chat_id: 987654321, message_id: 42, reaction: [{ type: "emoji", emoji: "👀" }] });
      w.surface().working(thread, "42", "");
      await settle();
      assert.deepEqual(asked(w), [[42, true], [42, false]]);
      assert.deepEqual(w.fake.of("setMessageReaction")[1]!.params.reaction, []);
    });
  });

  it("asks for 👀 once for one message, while it still says typing as before", async () => {
    await withWorld({}, async (w) => {
      for (const status of ["thinking", "running a tool", "thinking"]) w.surface().working(thread, "42", status);
      await settle();
      assert.deepEqual(asked(w), [[42, true]]);
      assert.equal(w.fake.of("sendChatAction").length, 3);
      w.surface().working(thread, "42", "");
      await settle();
      assert.equal(w.fake.of("sendChatAction").length, 3);
    });
  });

  it("takes the 👀 off when the work ends while the first request is still out, and asks nothing after", async () => {
    await withWorld({}, async (w) => {
      const g = gate();
      w.fake.handlers.setMessageReaction = (p) => (p.reaction.length === 1 ? g.opened.then(() => true) : true);
      w.surface().working(thread, "42", "thinking");
      await settle();
      w.surface().working(thread, "42", "");
      await settle();
      assert.deepEqual(asked(w), [[42, true]]);
      g.open();
      await settle();
      assert.deepEqual(asked(w), [[42, true], [42, false]]);
      w.surface().working(thread, "42", "");
      await settle();
      assert.equal(asked(w).length, 2);
    });
  });

  it("moves the 👀 to a newer message: off the old one first, then on the new one", async () => {
    await withWorld({}, async (w) => {
      w.surface().working(thread, "42", "thinking");
      await settle();
      w.surface().working(thread, "43", "thinking");
      await settle();
      assert.deepEqual(asked(w), [[42, true], [42, false], [43, true]]);
      // (a newer one while the old one's request is out, then the end: only the old one comes off)
      const g = gate();
      w.fake.handlers.setMessageReaction = (p) => (p.message_id === 43 && p.reaction.length === 0 ? g.opened.then(() => true) : true);
      w.surface().working(thread, "44", "thinking");
      await settle();
      w.surface().working(thread, "45", "thinking");
      w.surface().working(thread, "45", "");
      g.open();
      await settle();
      assert.deepEqual(asked(w).slice(3), [[43, false]]);
    });
  });

  it("puts no 👀 on a button press, a message id that is not a number or one too long, and none outside a Telegram thread", async () => {
    await withWorld({}, async (w) => {
      for (const ts of ["cb-77", null, "abc", "0", "1234567890123456"]) w.surface().working(thread, ts, "thinking");
      w.surface().working({ channel: "C123", threadTs: "1.2" }, "42", "thinking");
      await settle();
      assert.deepEqual(asked(w), []);
      assert.equal(w.fake.of("sendChatAction").length, 5);
      // (a button press keeps the 👀 where it is, and the end still takes it off)
      w.surface().working(thread, "42", "thinking");
      w.surface().working(thread, "cb-1", "thinking");
      await settle();
      w.surface().working(thread, "cb-1", "");
      await settle();
      assert.deepEqual(asked(w), [[42, true], [42, false]]);
    });
  });

  it("keeps typing only where Telegram refuses the reaction, and takes nothing off after a refusal", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.setMessageReaction = () => w.fake.fail(400, "Bad Request: REACTION_INVALID") as unknown as Json;
      w.surface().working(thread, "42", "thinking");
      await settle();
      w.surface().working(thread, "42", "thinking");
      await settle();
      w.surface().working(thread, "42", "");
      await settle();
      assert.deepEqual(asked(w), [[42, true]]);
      assert.equal(w.fake.of("sendChatAction").length, 2);
      assert.notEqual(w.surface().socket().halted, true);
    });
  });

  it("forgets a late refusal once the work ended or moved on, and keeps an old one through a button, a blank id and the same message", async () => {
    await withWorld({}, async (w) => {
      const reactions = (w.surface() as unknown as { reactions: { size: number } }).reactions;
      // a refusal that comes after the end leaves no entry, and the message is asked for again later
      const g = gate();
      w.fake.handlers.setMessageReaction = () => g.opened.then(() => w.fake.fail(429, "Too Many Requests: retry after 5", { retry_after: 5 }) as unknown as Json);
      w.surface().working(thread, "42", "thinking");
      await settle();
      w.surface().working(thread, "42", "");
      g.open();
      await settle();
      assert.equal(reactions.size, 0);
      w.fake.handlers.setMessageReaction = undefined as never;
      w.surface().working(thread, "42", "thinking");
      await settle();
      assert.deepEqual(asked(w), [[42, true], [42, true]]);
      w.surface().working(thread, "42", "");
      await settle();
      // a refused message stays refused through a button, a missing id and itself, but not through another message
      w.fake.handlers.setMessageReaction = (p) => (p.message_id === 7 && p.reaction.length === 1 ? (w.fake.fail(400, "Bad Request: REACTION_INVALID") as unknown as Json) : true);
      const base = asked(w).length;
      for (const ts of ["7", "cb-1", null, "7"]) w.surface().working(thread, ts, "thinking");
      await settle();
      assert.deepEqual(asked(w).slice(base), [[7, true]]);
      w.surface().working(thread, "8", "thinking");
      await settle();
      w.surface().working(thread, "7", "thinking");
      await settle();
      assert.deepEqual(asked(w).slice(base), [[7, true], [8, true], [8, false], [7, true]]);
    });
  });

  it("halts for no failure of a reaction but a refused token: not a refusal, a block, a limit, a server error or a lost network", async () => {
    await withWorld({}, async (w) => {
      const failures: Array<() => Json> = [
        () => w.fake.fail(400, "Bad Request: message to react not found"),
        () => w.fake.fail(403, "Forbidden: bot was blocked by the user"),
        () => w.fake.fail(429, "Too Many Requests: retry after 5", { retry_after: 5 }),
        () => w.fake.fail(500, "Internal Server Error"),
        () => {
          throw new Error("socket hang up");
        },
      ];
      for (const [i, failure] of failures.entries()) {
        w.fake.handlers.setMessageReaction = () => failure();
        const ts = String(100 + i);
        w.surface().working(thread, ts, "thinking");
        await settle();
        w.surface().working(thread, ts, "");
        await settle();
        assert.notEqual(w.surface().socket().halted, true, ts);
      }
      // (a 429 is not waited for or tried again; a request that may have landed is taken off, a refused one is not)
      assert.deepEqual(asked(w), [[100, true], [101, true], [102, true], [103, true], [103, false], [104, true], [104, false]]);
      w.fake.handlers.setMessageReaction = () => w.fake.fail(401, "Unauthorized") as unknown as Json;
      w.surface().working(thread, "200", "thinking");
      await settle();
      assert.equal(w.surface().socket().halted, true);
    });
  });

  it("asks nothing more once the connect stops, even with a reaction out", async () => {
    await withWorld({}, async (w) => {
      const g = gate();
      w.fake.handlers.setMessageReaction = () => g.opened.then(() => true);
      w.surface().working(thread, "42", "thinking");
      await settle();
      const surface = w.surface();
      await surface.stop();
      g.open();
      await settle();
      surface.working(thread, "42", "");
      surface.working(thread, "43", "thinking");
      await settle();
      assert.deepEqual(asked(w), [[42, true]]);
    });
  });

  it("keeps at most 500 threads' reactions, letting the oldest idle one go", async () => {
    await withWorld({}, async (w) => {
      const at = (i: number) => ({ channel: "tg_1", threadTs: `tg_1.t${i}` });
      for (let i = 1; i <= 500; i++) w.surface().working(at(i), String(i), "thinking");
      await settle();
      const reactions = (w.surface() as unknown as { reactions: { size: number } }).reactions;
      assert.equal(reactions.size, 500);
      w.surface().working(at(501), "501", "thinking");
      await settle();
      assert.equal(reactions.size, 500);
      assert.equal(asked(w).length, 501);
      // (the oldest one let go: its end asks nothing; a thread kept is taken off)
      w.surface().working(at(1), "1", "");
      w.surface().working(at(2), "2", "");
      await settle();
      assert.deepEqual(asked(w).slice(501), [[2, false]]);
    });
  });

  it("reacts as the vectors say (shared with the Pion station)", () => {
    const v = vectors.reactions;
    for (const t of v.target) assert.equal(reactionTarget(t.input), t.out, String(t.input));
    for (const t of v.nextWant) assert.equal(nextWant(t.want, t.ts, t.status), t.out, `${t.want} ${t.ts}`);
    for (const t of v.step) assert.deepEqual(reactStep(t.want, t.shown), t.out, `${t.want} ${t.shown}`);
    for (const t of v.shownAfter) assert.equal(shownAfter(t.step as ReactStep, t.outcome as ReactOutcome), t.out, `${t.step.kind} ${t.outcome}`);
    for (const t of v.params) assert.equal(JSON.stringify(reactionParams(t.chat, t.message, t.on)), t.out);
  });
});

describe("telegram albums", () => {
  /// `n` items of one album (update ids from `first`, message ids from `first + 40`), the first with a caption.
  const album = (group: string, first: number, n: number, over: (i: number) => Json = () => ({}), chat: Json = PRIVATE) =>
    Array.from({ length: n }, (_, i) => ({
      update_id: first + i,
      message: { message_id: first + 40 + i, from: ALICE, chat, media_group_id: group, photo: [{ file_id: `p${first + i}`, file_unique_id: `u${first + i}`, width: 800, height: 600, file_size: 100 }], ...(i === 0 ? { caption: `album ${group}` } : {}), ...over(i) },
    }));
  const texts = (w: World) => w.received.map((e) => (e.type === "message" ? `${e.message.ts}:${e.message.files?.length ?? 0}:${e.message.text}` : `${e.type}:${(e as Json).ts}`));

  it("merges an album's photos and its caption into one message on the first photo's id, and keeps no offset past it until then", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, message(10, "a")), ...album("g", 2, 3)]);
      await settle();
      assert.deepEqual(texts(w), ["10:0:a"]);
      assert.equal(w.parts.telegramState.offset(w.key), 2);
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      assert.deepEqual(w.fake.offsets(), [null, 2]);
      w.fake.push(album("g", 2, 3));
      await settle();
      assert.deepEqual(texts(w), ["10:0:a", "42:3:album g"]);
      assert.equal(w.parts.telegramState.offset(w.key), 5);
    });
  });

  it("takes an album of ten at once, with no wait", async () => {
    await withWorld({}, async (w) => {
      w.fake.push(album("g", 2, MAX_ALBUM_ITEMS));
      await settle();
      assert.deepEqual(texts(w), ["42:10:album g"]);
      assert.equal(w.parts.telegramState.offset(w.key), 2 + MAX_ALBUM_ITEMS);
      assert.deepEqual(w.fake.offsets(), [null, 12]);
    });
  });

  it("takes an album whose later items come with the next batch as one message", async () => {
    await withWorld({}, async (w) => {
      w.fake.push(album("g", 2, 1));
      await settle();
      assert.deepEqual(texts(w), []);
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      w.fake.push(album("g", 2, 3));
      await settle();
      assert.deepEqual(texts(w), [], "it grew: held again");
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      w.fake.push(album("g", 2, 3));
      await settle();
      assert.deepEqual(texts(w), ["42:3:album g"]);
      assert.deepEqual(w.fake.offsets(), [null, null, null, 5]);
    });
  });

  it("delivers an album that keeps growing after 1.5 s at most", async () => {
    await withWorld({}, async (w) => {
      w.fake.push(album("g", 2, 1));
      await settle();
      for (let n = 2; n <= 3; n++) {
        await w.time.adjust(ALBUM_IDLE_MS);
        await settle();
        w.fake.push(album("g", 2, n));
        await settle();
        assert.deepEqual(texts(w), [], `${n} items: held`);
      }
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      assert.equal(ALBUM_MOST_MS, 3 * ALBUM_IDLE_MS);
      w.fake.push(album("g", 2, 4));
      await settle();
      assert.deepEqual(texts(w), ["42:4:album g"]);
    });
  });

  it("takes what comes between an album's items in order: the album so far, then the other message", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([...album("g", 2, 2), update(4, message(60, "between"))]);
      await settle();
      assert.deepEqual(texts(w), ["42:2:album g", "60:0:between"]);
      assert.equal(w.parts.telegramState.offset(w.key), 5);
    });
    await withWorld({}, async (w) => {
      w.fake.push([...album("g", 2, 2), ...album("h", 4, 2)]);
      await settle();
      assert.deepEqual(texts(w), ["42:2:album g"]);
      assert.equal(w.parts.telegramState.offset(w.key), 4, "the second album is held, no offset kept past it");
    });
  });

  it("says a forwarded album's origin once, in the station's language", async () => {
    await withWorld({}, async (w) => {
      const origin = { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Zed" } };
      w.fake.push(album("g", 2, MAX_ALBUM_ITEMS, () => origin));
      await settle();
      const said = tr(stationLang(), "station.telegram.forwardedFrom", { name: "Zed" });
      assert.deepEqual(texts(w), [`42:10:${said}\nalbum g`]);
    });
  });

  it("keeps what an album's reply quotes for its one message, and nothing for items not taken", async () => {
    await withWorld({}, async (w) => {
      const to = (id: number) => ({ reply_to_message: { message_id: id, from: { id: 55, is_bot: false, first_name: "Bob" }, chat: PRIVATE, text: `original ${id}` } });
      w.fake.push([...album("g", 2, 2, (i) => (i === 1 ? to(5) : {})), ...album("h", 4, 2, () => to(6))]);
      await settle();
      assert.deepEqual(texts(w), ["42:2:album g"]);
      const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
      assert.deepEqual(await w.surface().quoted(thread, "5"), { ts: "5", user: "55", text: "original 5", fromBot: false });
      assert.equal(await w.surface().quoted(thread, "6"), null, "the held album leaves no record");
      await w.surface().stop();
      assert.equal(await w.surface().quoted(thread, "6"), null);
    });
  });

  it("a stop while an album is held delivers nothing, keeps no offset past it, and asks nothing more", async () => {
    await withWorld({}, async (w) => {
      w.fake.push(album("g", 2, 2));
      await settle();
      await w.surface().stop();
      assert.deepEqual(texts(w), []);
      assert.equal(w.parts.telegramState.offset(w.key), null);
      assert.equal(w.fake.of("getUpdates").length, 1);
      const surface = new TelegramSurface({ connect: "mybot", stateKey: w.key, token: TOKEN, botId: "123456", username: "my_bot", state: w.parts.telegramState, users: () => new Set([String(ALICE.id)]), fetch: w.fake.fetch, clock: w.time.clock });
      try {
        await surface.start(async (event) => void w.received.push(event));
        await settle();
        assert.deepEqual(w.fake.offsets(), [null, null]);
      } finally {
        await surface.stop();
      }
    });
  });

  it("a 409 while an album is held delivers nothing; reconnected, the album comes whole", async () => {
    await withWorld({}, async (w) => {
      w.fake.push(album("g", 2, 2));
      await settle();
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      w.fake.push({ status: 409, description: "Conflict: terminated by other getUpdates request" });
      await settle();
      assert.equal(w.surface().socket().halted, true);
      assert.deepEqual(texts(w), []);
      assert.equal(w.parts.telegramState.offset(w.key), null);
      await w.surface().refreshIdentity();
      await settle();
      w.fake.push(album("g", 2, 2));
      await settle();
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      w.fake.push(album("g", 2, 2));
      await settle();
      assert.deepEqual(texts(w), ["42:2:album g"]);
      assert.equal(w.parts.telegramState.offset(w.key), 4);
    });
  });

  it("an album the hub does not keep comes again whole and is taken once", async () => {
    let fail = true;
    let tries = 0;
    await withWorld({ receive: async () => { tries++; if (fail) { fail = false; throw new Error("busy"); } } }, async (w) => {
      w.fake.push(album("g", 2, 2));
      await settle();
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      w.fake.push(album("g", 2, 2));
      await settle();
      assert.equal(tries, 1, "taken without another wait, and failed");
      assert.equal(w.parts.telegramState.offset(w.key), null);
      await w.time.adjust(1000);
      await settle();
      w.fake.push(album("g", 2, 2));
      await settle();
      assert.equal(tries, 2);
      assert.equal(w.parts.telegramState.offset(w.key), 4);
    });
  });

  it("an edited album caption changes the first item's message", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([...album("g", 2, 2), update(4, { message_id: 42, from: ALICE, chat: PRIVATE, media_group_id: "g", caption: "new caption" }, "edited_message")]);
      await settle();
      assert.deepEqual(texts(w), ["42:2:album g", "changed:42"]);
      assert.equal(w.parts.telegramState.offset(w.key), 5);
    });
  });

  it("cuts a batch as it goes: a person unbound by an earlier item in it has no album delivered", async () => {
    const BOB = { id: 77, is_bot: false, first_name: "Bob" };
    const bobs = (first: number, n: number) => album("g", first, n, () => ({ from: BOB }), { id: 77, type: "private" });
    let w: World | undefined;
    const got: ChatEvent[] = [];
    w = await world({
      users: [{ id: String(ALICE.id), name: "Alice", by: "a", at: 1 }, { id: "77", name: "Bob", by: "a", at: 1 }],
      receive: async (_c, event) => {
        got.push(event);
        w!.config.update((doc) => {
          doc.connects[0].telegram.users = doc.connects[0].telegram.users.filter((u: Json) => u.id !== "77");
        });
      },
    });
    try {
      w.fake.push([update(1, message(10, "unbind Bob")), ...bobs(2, MAX_ALBUM_ITEMS)]);
      await settle();
      assert.deepEqual(got.map((e) => (e.type === "message" ? e.message.text : e.type)), ["unbind Bob"]);
      assert.equal(w.parts.telegramState.offset(w.key), 2 + MAX_ALBUM_ITEMS);
    } finally {
      await w.close();
    }
  });

  it("cuts a batch as it goes: a person who pairs in it and sends an album after is heard as one message", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      const EVE = { id: 5, is_bot: false, first_name: "Eve" };
      const eves = () => album("g", 2, 2, () => ({ from: EVE }), { id: 5, type: "private" });
      w.fake.push([update(1, message(10, `/start ${made.code}`, { from: EVE }, { id: 5, type: "private" })), ...eves()]);
      await settle();
      assert.deepEqual(texts(w), []);
      assert.equal(w.parts.telegramState.offset(w.key), 2);
      await w.time.adjust(ALBUM_IDLE_MS);
      await settle();
      w.fake.push(eves());
      await settle();
      assert.deepEqual(texts(w), ["42:2:album g"]);
      assert.equal(w.parts.telegramState.offset(w.key), 4);
    });
  });

  it("groups, merges and waits for album items as the vectors say (shared with the Pion station)", () => {
    const a = vectors.albums;
    assert.deepEqual(a.constants, { most: MAX_ALBUM_ITEMS, idleMs: ALBUM_IDLE_MS, mostMs: ALBUM_MOST_MS });
    const users = new Set<string>(vectors.parse.users);
    for (const v of a.groups) {
      const parsed = parseUpdate(v.update, vectors.parse.bot, users);
      assert.equal(parsed.type, v.parsed, v.name);
      assert.equal(albumKey(albumGroup(v.update), parsed), v.key, v.name);
    }
    for (const v of a.runs) assert.deepEqual(albumRuns(v.keys), v.out, v.name);
    for (const v of a.merges) {
      const members = v.updates.map((u: Json) => ({ parsed: parseUpdate(u, vectors.parse.bot, users, v.forwardedFrom), origin: forwardName(u.message?.forward_origin) }));
      assert.deepEqual(JSON.parse(JSON.stringify(mergeAlbum(members, v.forwardedFrom))), v.out, v.name);
      // (one item merges to what its own parse says)
      if (members.length === 1) assert.equal(JSON.stringify(mergeAlbum(members, v.forwardedFrom)), JSON.stringify(members[0]!.parsed), v.name);
    }
    for (const v of a.steps) assert.deepEqual(albumStep(v.wait, v.open, v.now), v.out, v.name);
  });
});
