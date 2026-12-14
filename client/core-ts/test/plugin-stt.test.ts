// A speech-to-text session a plugin runs on a station (views/plugin-stt.ts): its calls read and sent to the station's
// door, the session held only once begun here, what the station pushes said on the `sttSession` topic, bounded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { counts } from "../src/core/calls.ts";
import { callAuthTarget } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import { parsePlugin } from "../src/plugin-parse.ts";
import { runPlugin } from "../src/views/plugins.ts";
import { StationAddr } from "../src/station/addr.ts";
import { STT_HELD, STT_TEXT_BYTES, type SttEnv, runStt, sttBegun, sttHeard, sttState, sttValue } from "../src/views/plugin-stt.ts";

const WS = "ws-1";
const SESSION = "stt-0123456789abcdef01234567";

test("stt calls: read by their shape, the session's id spelled as the station spells it", () => {
  const start = parsePlugin("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le", locale: "zh-CN", hints: ["Monoid"] });
  assert.deepEqual(start, { kind: "sttStart", workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le", sampleRate: 16000, channels: 1, locale: "zh-CN", hints: ["Monoid"] });
  assert.deepEqual(parsePlugin("plugin.stt.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 3, audioBase64: "AAAA", durationMs: 20 }), {
    kind: "sttAudio", workspace: WS, station: "st1", session: SESSION, seq: 3, audioBase64: "AAAA", durationMs: 20,
  });
  assert.deepEqual(parsePlugin("plugin.stt.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "commit", mimeType: "audio/ogg" }), {
    kind: "sttEnd", workspace: WS, station: "st1", session: SESSION, reason: "commit", mimeType: "audio/ogg",
  });
  for (const [name, p] of [
    ["plugin.stt.start", { id: "monoid.example.stt-stream" }],
    ["plugin.stt.start", { id: "monoid.example.stt-stream", encoding: "pcm_s16le", sampleRate: 4000 }],
    ["plugin.stt.start", { id: "monoid.example.stt-stream", encoding: "pcm_s16le", hints: [1] }],
    ["plugin.stt.audio", { sessionId: "stt-../x", seq: 0, audioBase64: "AAAA", durationMs: 1 }],
    ["plugin.stt.audio", { sessionId: SESSION, seq: -1, audioBase64: "AAAA", durationMs: 1 }],
    ["plugin.stt.end", { sessionId: SESSION, reason: "stop" }],
  ] as const) {
    assert.throws(() => parsePlugin(name, { workspace: WS, station: "st1", ...p }), `${name} ${JSON.stringify(p)}`);
  }
});

test("stt: only a session begun here is held; partials replaced, finals kept, its end said once", () => {
  const s = sttState();
  const at = `${WS}/st1`;
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "x", final: false }), null, "not begun here: nothing held");
  sttBegun(s, WS, "st1", SESSION, 4);
  const key = sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "你", final: false });
  assert.equal(key, `${at}/${SESSION}`);
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "你好。", final: true });
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "late", final: false }), null, "a final is never taken back");
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 1, text: "世", final: false });
  assert.equal(sttHeard(s, "ws-1/st2", "stt.transcript", { sessionId: SESSION, segment: 2, text: "other station", final: true }), null, "another station's");
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 1.5, text: "x", final: true }), null, "not the station's shape");
  sttHeard(s, at, "stt.ended", { sessionId: SESSION, reason: "commit", code: "", message: "" });
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 3, text: "after", final: true }), null, "nothing after its end");
  assert.deepEqual(sttValue(s.held.get(key!)!), {
    sessionId: SESSION,
    segments: [{ segment: 0, text: "你好。", final: true }, { segment: 1, text: "世", final: false }],
    ended: { reason: "commit", code: "", message: "" },
  });
});

test("stt: bounded: a long final kept whole, the latest segments within the topic's bytes, the oldest ended session let go first", () => {
  const s = sttState();
  const at = `${WS}/st1`;
  sttBegun(s, WS, "st1", SESSION, 1);
  // (one final of a long batch recording: kept whole up to what a transcript may say)
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "a".repeat(STT_TEXT_BYTES), final: true });
  let v = sttValue(s.held.get(`${at}/${SESSION}`)!) as { segments: { segment: number; text: string }[] };
  assert.equal(v.segments[0].text.length, STT_TEXT_BYTES, "a 16 KiB final whole");
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "a".repeat(STT_TEXT_BYTES + 100), final: true });
  v = sttValue(s.held.get(`${at}/${SESSION}`)!) as { segments: { segment: number; text: string }[] };
  assert.equal(v.segments[0].text.length, STT_TEXT_BYTES, "cut at what a transcript may say");
  for (let i = 1; i <= 21; i++) sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: i, text: "字".repeat(600), final: true });
  v = sttValue(s.held.get(`${at}/${SESSION}`)!) as { segments: { segment: number; text: string }[] };
  assert.deepEqual([v.segments.length, v.segments[0].segment, v.segments[v.segments.length - 1].segment], [13, 9, 21], "the latest within 24 KiB of words");
  assert.ok(Buffer.byteLength(JSON.stringify(v)) <= 32 * 1024, "within a topic's 32 KB");
  for (let i = 0; i < STT_HELD; i++) sttBegun(s, WS, "st1", `stt-${String(i).padStart(24, "0")}`, 1);
  assert.equal(s.held.size, STT_HELD);
  sttHeard(s, at, "stt.ended", { sessionId: "stt-000000000000000000000002", reason: "cancel" });
  sttBegun(s, WS, "st1", "stt-aaaaaaaaaaaaaaaaaaaaaaaa", 1);
  assert.ok(!s.held.has(`${at}/stt-000000000000000000000002`), "the ended one let go first");
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: "", segment: 0, text: "x", final: true }), null, "no session named");
});

test("stt: the calls go to the station's door while the account and authorization stand", async () => {
  const asked: [string, string, unknown][] = [];
  const begun: string[] = [];
  let gen = 7;
  const env: SttEnv = {
    sub: () => "u-lin",
    gen: () => gen,
    call: (_at: StationAddr, method, path, body, guard) =>
      Effect.suspend(() => {
        asked.push([method, path, body]);
        if (!guard()) return Effect.fail(new CoreError("auth_stale", "stale"));
        return Effect.succeed(path === "/plugins/stt/start" ? { sessionId: SESSION, mode: "stream" } : { ok: true });
      }),
    begun: (ws, st, session, g) => begun.push(`${ws}/${st}/${session}@${g}`),
  };
  const start = parsePlugin("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le" })!;
  assert.deepEqual(await Effect.runPromise(runStt(env, start as never)), { sessionId: SESSION, mode: "stream" });
  assert.deepEqual(asked[0], ["POST", "/plugins/stt/start", { plugin: "monoid.example.stt-stream", encoding: "pcm_s16le", sampleRate: 16000, channels: 1, locale: "", hints: [] }]);
  assert.deepEqual(begun, [`${WS}/st1/${SESSION}@7`]);
  const audio = parsePlugin("plugin.stt.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 })!;
  await Effect.runPromise(runStt(env, audio as never));
  assert.deepEqual(asked[1], ["POST", "/plugins/stt/audio", { sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 }]);
  const end = parsePlugin("plugin.stt.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "cancel" })!;
  await Effect.runPromise(runStt(env, end as never));
  assert.deepEqual(asked[2], ["POST", "/plugins/stt/end", { sessionId: SESSION, reason: "cancel" }]);
  // (the workspace's authorization moving while the start is under way: nothing held, the call refused)
  const moving: SttEnv = { ...env, call: (at, m, p, b, guard) => Effect.suspend(() => { gen += 1; return env.call(at, m, p, b, guard); }) };
  const r = await Effect.runPromise(Effect.result(runStt(moving, start as never)));
  assert.equal(r._tag, "Failure");
  assert.equal(begun.length, 1, "nothing held of it");
});

test("stt: a piece of audio is never shown under way on `doing`; its start and end are", () => {
  const of = (name: string, params: Record<string, unknown>) => ({ kind: "plugin" as const, call: parsePlugin(name, params)! });
  assert.equal(counts(of("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le" }) as never, "plugin.stt.start"), true);
  assert.equal(counts(of("plugin.stt.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 }) as never, "plugin.stt.audio"), false);
  assert.equal(counts(of("plugin.stt.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "commit" }) as never, "plugin.stt.end"), true);
});

test("stt: a start answered with an empty session id is a bad answer, nothing held", async () => {
  const begun: string[] = [];
  const env: SttEnv = {
    sub: () => "u-lin",
    gen: () => 1,
    call: () => Effect.succeed({ sessionId: "", mode: "stream" }),
    begun: (ws, st, session, g) => begun.push(`${ws}/${st}/${session}@${g}`),
  };
  const start = parsePlugin("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le" })!;
  const r = await Effect.runPromise(Effect.result(runStt(env, start as never)));
  assert.equal(r._tag === "Failure" && r.failure.code, "bad_response");
  assert.deepEqual(begun, []);
});

test("stt on this device: read as a station session's calls are, refused as unsupported by this core, its audio never on `doing`", async () => {
  const SHA = "3b5c07cf5e9fed3a49660ab37e591f482fe75583f2910eed8e0e22b4e9233b25";
  const start = parsePlugin("plugin.stt.device.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", sha256: SHA, encoding: "pcm_s16le" })!;
  assert.deepEqual(start, { kind: "sttDevice", op: "start", workspace: WS, station: "st1" });
  const audio = parsePlugin("plugin.stt.device.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 })!;
  const end = parsePlugin("plugin.stt.device.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "commit" })!;
  for (const [name, p] of [
    ["plugin.stt.device.start", { id: "monoid.example.stt-stream", sha256: "xyz", encoding: "pcm_s16le" }],
    ["plugin.stt.device.audio", { sessionId: "nope" }],
  ] as [string, Record<string, unknown>][]) {
    assert.throws(() => parsePlugin(name, { workspace: WS, station: "st1", ...p }), name);
  }
  const of = (call: NonNullable<ReturnType<typeof parsePlugin>>) => ({ kind: "plugin" as const, call });
  assert.equal(counts(of(start) as never, "plugin.stt.device.start"), true);
  assert.equal(counts(of(audio) as never, "plugin.stt.device.audio"), false);
  assert.equal(counts(of(end) as never, "plugin.stt.device.end"), true);
  for (const c of [start, audio, end]) {
    const r = await Effect.runPromise(Effect.result(runPlugin({} as never, c)));
    assert.ok(r._tag === "Failure" && r.failure.code === "unsupported", JSON.stringify(c));
  }
});

test("a provider's keys on this device: read as the Pion core reads them, refused as unsupported by this core, never on `doing`", async () => {
  const ID = "monoid.example.stt-stream";
  const status = parsePlugin("plugin.stt.device.secretStatus", { workspace: WS, id: ID, keys: ["api_key", "org"] })!;
  assert.deepEqual(status, { kind: "sttDevice", op: "secretStatus", workspace: WS, station: "" });
  const set = parsePlugin("plugin.stt.device.setSecret", { workspace: WS, id: ID, key: "api_key", value: "sk-test-1234567890" })!;
  const clear = parsePlugin("plugin.stt.device.clearSecret", { workspace: WS, id: ID, key: "api_key" })!;
  for (const [name, p] of [
    ["plugin.stt.device.secretStatus", { id: ID, keys: [] }],
    ["plugin.stt.device.secretStatus", { id: ID, keys: Array.from({ length: 17 }, (_, i) => `k${i}`) }],
    ["plugin.stt.device.secretStatus", { id: ID, keys: ["Api"] }],
    ["plugin.stt.device.secretStatus", { id: "nope", keys: ["api_key"] }],
    ["plugin.stt.device.setSecret", { id: ID, key: "api_key", value: "" }],
    ["plugin.stt.device.setSecret", { id: ID, key: "api_key", value: "密".repeat(2731) }],
    ["plugin.stt.device.setSecret", { id: ID, key: "9key", value: "x" }],
    ["plugin.stt.device.setSecret", { id: ID, key: "api_key", value: "abc" }],
    ["plugin.stt.device.setSecret", { id: ID, key: "api_key", value: "sk-test\n0123" }],
    ["plugin.stt.device.setSecret", { id: ID, key: "api_key", value: "sk-test\r0123" }],
    ["plugin.stt.device.setSecret", { id: ID, key: "api_key", value: "sk-test\u00000123" }],
    ["plugin.stt.device.clearSecret", { id: ID }],
  ] as [string, Record<string, unknown>][]) {
    assert.throws(() => parsePlugin(name, { workspace: WS, ...p }), `${name} ${JSON.stringify(p).slice(0, 60)}`);
  }
  assert.ok(parsePlugin("plugin.stt.device.setSecret", { workspace: WS, id: ID, key: "api_key", value: "密".repeat(2730) }), "8190 bytes fit");
  const of = (call: NonNullable<ReturnType<typeof parsePlugin>>) => ({ kind: "plugin" as const, call });
  // (the status a read, the others writes, each held to the workspace it names, as the Pion core's cc_call_auth)
  assert.deepEqual(callAuthTarget({} as never, 0 as never, of(status) as never, "plugin.stt.device.secretStatus"), { protectedWrite: false, workspace: WS });
  assert.deepEqual(callAuthTarget({} as never, 0 as never, of(set) as never, "plugin.stt.device.setSecret"), { protectedWrite: true, workspace: WS });
  assert.deepEqual(callAuthTarget({} as never, 0 as never, of(clear) as never, "plugin.stt.device.clearSecret"), { protectedWrite: true, workspace: WS });
  for (const [c, name] of [[status, "plugin.stt.device.secretStatus"], [set, "plugin.stt.device.setSecret"], [clear, "plugin.stt.device.clearSecret"]] as const) {
    assert.equal(counts(of(c) as never, name), false, name);
    const r = await Effect.runPromise(Effect.result(runPlugin({} as never, c)));
    assert.ok(r._tag === "Failure" && r.failure.code === "unsupported", name);
  }
});

test("a provider built in: asked of no station, its hash may be left out, its config flat, its keys scoped `builtin`; read as the Pion core reads them", async () => {
  const ID = "monoid.stt.dashscope";
  const SHA = "3b5c07cf5e9fed3a49660ab37e591f482fe75583f2910eed8e0e22b4e9233b25";
  const base = { workspace: WS, station: "builtin", id: ID, encoding: "pcm_s16le" };
  assert.deepEqual(parsePlugin("plugin.stt.device.start", base), { kind: "sttDevice", op: "start", workspace: WS, station: "builtin" });
  assert.ok(parsePlugin("plugin.stt.device.start", { ...base, sha256: SHA, config: { region: "intl", model: "paraformer-realtime-v2", n: 3, on: true } }));
  assert.ok(parsePlugin("plugin.stt.device.start", { ...base, sha256: null, config: null }));
  const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, "v"]));
  assert.ok(parsePlugin("plugin.stt.device.start", { ...base, config: many }), "16 keys fit");
  for (const p of [
    { sha256: "xyz" },
    { station: "st1" },
    { config: [] },
    { config: "region=intl" },
    { config: { region: { nested: true } } },
    { config: { region: 1.5 } },
    { config: { "bad key": "v" } },
    { config: { ...many, k16: "v" } },
    { config: { a: "x".repeat(2050) } },
  ] as Record<string, unknown>[]) {
    assert.throws(() => parsePlugin("plugin.stt.device.start", { ...base, ...p }), JSON.stringify(p).slice(0, 60));
  }
  // (a station's provider still names its module)
  assert.throws(() => parsePlugin("plugin.stt.device.start", { ...base, station: "st1" }), "a station's needs its hash");
  assert.deepEqual(parsePlugin("plugin.stt.device.secretStatus", { workspace: WS, id: ID, keys: ["api_key"], scope: "builtin" }), { kind: "sttDevice", op: "secretStatus", workspace: WS, station: "" });
  assert.ok(parsePlugin("plugin.stt.device.setSecret", { workspace: WS, id: ID, key: "api_key", value: "sk-test-1234567890", scope: null }));
  assert.throws(() => parsePlugin("plugin.stt.device.clearSecret", { workspace: WS, id: ID, key: "api_key", scope: "workspace" }), "another scope");
  for (const c of [parsePlugin("plugin.stt.device.start", base)!, parsePlugin("plugin.stt.device.secretStatus", { workspace: WS, id: ID, keys: ["api_key"], scope: "builtin" })!]) {
    const r = await Effect.runPromise(Effect.result(runPlugin({} as never, c)));
    assert.ok(r._tag === "Failure" && r.failure.code === "unsupported", JSON.stringify(c));
  }
});
