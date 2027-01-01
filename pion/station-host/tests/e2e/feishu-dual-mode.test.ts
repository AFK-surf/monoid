// Dual-mode whole-station end-to-end regressions for the built-in Feishu plugin
// (`STILLFAIL_FEISHU_PLUGIN=0` and unset default native worker vs `STILLFAIL_FEISHU_PLUGIN=1` opt-in plugin).
// Covers: gapmany, gapdrop, gapstop, gaphang (token endpoint held 12s without blocking live ACKs),
// 12s slow inbound download without blocking other groups, 40 MiB inbound download via native
// `feishu_download_resource`, 140 KB short-word text/post push (no disconnect + truncation notice),
// and `@Bot\n新会话` fresh-session command.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FakeFeishu, RawAnswer } from "../../../../station/test/feishu-fake.ts";
import { binOf, closers, cloudJson, fresh, given, launch, plane, rows, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const waitForTrue = async (what: string, look: () => boolean, detail: () => string, ms: number): Promise<number | null> => {
  const t0 = Date.now();
  try {
    await given(what, look, detail, ms);
    return Date.now() - t0;
  } catch {
    return null;
  }
};

type PluginMode = "default" | "on" | "off";

function makeFakeClaude(): string {
  const dir = binOf("unused");
  const claude = String.raw`#!/bin/sh
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
[ -n "$sid" ] && printf '%s\n' "$sid" >> "$FAKE_OUT/started"
if [ -n "$CLAUDE_CONFIG_DIR" ]; then /bin/mkdir -p "$CLAUDE_CONFIG_DIR/projects/fake" && printf '{"sessionId":"%s"}\n' "$sid" >> "$CLAUDE_CONFIG_DIR/projects/fake/$sid.jsonl"; fi
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\([^"]*\)".*/\1/p')
say() { printf '%s\n' "$1"; }
post() {
  printf '%s' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"A chat",'"$1"'}}}' > "$FAKE_OUT/ask-$sid-$n$2.json"
  if /usr/bin/curl -sS -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" --data-binary @"$FAKE_OUT/ask-$sid-$n$2.json" > "$FAKE_OUT/post-$sid-$n$2.json.tmp" 2>> "$FAKE_OUT/curl-err"; then
    /bin/mv "$FAKE_OUT/post-$sid-$n$2.json.tmp" "$FAKE_OUT/post-$sid-$n$2.json"
  fi
}
fetch_file() {
  fid="$1"
  t0=$(/bin/date +%s)
  printf '%s' '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"chat_history","arguments":{"to":"'"$to"'","fetch":["'"$fid"'"]}}}' > "$FAKE_OUT/askhist-$fid.json"
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" --data-binary @"$FAKE_OUT/askhist-$fid.json" > "$FAKE_OUT/hist-$fid.json.tmp"
  /bin/mv "$FAKE_OUT/hist-$fid.json.tmp" "$FAKE_OUT/hist-$fid.json"
  printf '%s' "$(( $(/bin/date +%s) - t0 ))" > "$FAKE_OUT/histsec-$fid"
}
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  n=$(( $(/bin/cat "$FAKE_OUT/n-$sid" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/n-$sid"
  printf '%s\n' "$line" > "$FAKE_OUT/prompt-$sid-$n.json"
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/grep -o 'oc_[a-z]*/om_[A-Za-z0-9_]*' | /usr/bin/head -n 1)
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null); fi
  fin='"kind":"all_done","done":"replied turn '"$n"'"'
  if [ -n "$to" ]; then
    case "$line" in
      *om_live_reply*) printf '%s\n' "$sid-$n" > "$FAKE_OUT/asked-live.tmp" && /bin/mv "$FAKE_OUT/asked-live.tmp" "$FAKE_OUT/asked-live" ;;
    esac
    case "$line" in
      *FETCH_SLOW*)
        fetch_file "file_v3_slow"
        post '"text":"slow done",'"$fin" "" ;;
      *FETCH_40MB*)
        fetch_file "file_v3_40mb"
        post '"text":"40mb done",'"$fin" "" ;;
      *)
        post '"text":"ok reply",'"$fin" "" ;;
    esac
  fi
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;
  writeFileSync(join(dir, "claude"), claude);
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

function makeStation(mode: PluginMode, feishuBase: string) {
  const connect = {
    id: "f1",
    kind: "feishu",
    enabled: true,
    bind: { runtime: "claude", profile: "p" },
    feishu: { appId: "cli_test", appSecret: "secret-fixture-0001", domain: "feishu" },
  };
  const st = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [connect],
  });
  const out = fresh("out");
  const env: Record<string, string> = {
    PATH: makeFakeClaude(),
    FAKE_OUT: out,
    FAKE_STATION: "a",
    STILLFAIL_FEISHU_API: feishuBase,
    ...(mode === "on" ? { STILLFAIL_FEISHU_PLUGIN: "1" } : mode === "off" ? { STILLFAIL_FEISHU_PLUGIN: "0" } : {}),
  };
  return { st, out, env };
}

async function runGapCase(mode: PluginMode, kase: "gapmany" | "gapdrop" | "gapstop" | "gaphang") {
  const on = mode === "on";
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  if (on) {
    feishu.answer("POST /callback/ws/endpoint", () => ({
      code: 0,
      data: { URL: "wss://open.feishu.cn/ws?device_id=d1&service_id=7", ClientConfig: { PingInterval: 120 } },
    }));
  }
  let tokenN = 0;
  let refuse: (() => boolean) | null = null;
  let holdToken = false;
  let holdReply = false;
  let hangStarted = false;
  let hangResolved = false;
  let hangAfterAskedLive = false;
  let activeHeld = 0;
  let replyHeld = 0;
  let replyResolved = false;
  let outDir = "";
  const hangReleases: (() => void)[] = [];
  const replyReleases: (() => void)[] = [];
  const releaseHangs = () => {
    holdToken = false;
    while (hangReleases.length > 0) hangReleases.pop()!();
  };
  const releaseReplies = () => {
    holdReply = false;
    while (replyReleases.length > 0) replyReleases.pop()!();
  };
  let tokenExpire = () => (kase === "gapmany" || kase === "gapdrop" || kase === "gapstop" || kase === "gaphang" ? 1 : 7200);
  const wsBootTokens = new Set<string>();
  const live = () => feishu.sockets.filter((x) => x.readyState === 1).length;
  feishu.answer("POST /open-apis/auth/v3/tenant_access_token/internal", async (_seen, _req, res) => {
    tokenN++;
    const mine = tokenN;
    const no = refuse !== null && refuse();
    if (no && holdToken) {
      hangStarted = true;
      if (outDir !== "" && existsSync(join(outDir, "asked-live"))) {
        hangAfterAskedLive = true;
      }
      let closed = false;
      activeHeld++;
      const decHeld = () => {
        if (!closed) {
          closed = true;
          activeHeld--;
        }
      };
      res?.on("close", () => {
        if (!res.writableEnded) decHeld();
      });
      await new Promise<void>((r) => {
        hangReleases.push(r);
      });
      decHeld();
      hangResolved = true;
      return { code: 0, tenant_access_token: `t-${mine}`, expire: 7200 };
    }
    if (no) return { code: 99991400, msg: "request trigger frequency limit" };
    const tok = `t-${mine}`;
    if (refuse !== null && live() < 1) wsBootTokens.add(tok);
    return { code: 0, tenant_access_token: tok, expire: tokenExpire() };
  });
  feishu.answer("GET /open-apis/im/v1/chats", () => ({ code: 0, data: { items: [{ chat_id: "oc_flat", name: "Flat Room", chat_mode: "group" }], has_more: false } }));
  if (kase === "gaphang") {
    const holdOutbound = async (seen: any, _req: any, res: any) => {
      const isReply = seen.body?.receive_id === "oc_reply" || seen.path.includes("/om_live_reply/reply");
      if (holdReply && isReply) {
        let closed = false;
        replyHeld++;
        const decReply = () => {
          if (!closed) {
            closed = true;
            replyHeld--;
          }
        };
        res?.on("close", () => {
          if (!res.writableEnded) decReply();
        });
        await new Promise<void>((r) => {
          replyReleases.push(r);
        });
        decReply();
        replyResolved = true;
      }
      return { code: 0, data: { message_id: `om_bot_hold_${Date.now()}` } };
    };
    feishu.answer("POST /open-apis/im/v1/messages", holdOutbound);
    feishu.answer("POST /open-apis/im/v1/messages/om_live_reply/reply", holdOutbound);
  }
  const { st, out, env } = makeStation(mode, feishu.base);
  outDir = out;
  const peers = [{ id: st.id, name: "mac" }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "mac", peers }));
  cloudJson(st.data, { origin: p.origin, id: st.id, name: "mac", peers });
  let s = await launch(st.data, st.app, env);
  const entries = () =>
    rows<any>(st.data, "SELECT e.ts AS ts, t.channel AS channel, t.thread_ts AS thread FROM entries e JOIN threads t ON t.id=e.thread ORDER BY e.thread, e.n");
  const answers = () => readdirSync(out).filter((f) => f.startsWith("post-") && !f.endsWith(".tmp"));
  let n = 0;
  const push = (id: string, chat: string, text: string) =>
    feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada", user_id: "u_ada", union_id: "on_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: id,
          chat_id: chat,
          chat_type: "group",
          message_type: "text",
          create_time: String(1700000000000 + 1000 * ++n),
          content: JSON.stringify({ text: `@_user_1 ${text}` }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", tenant_key: "tk1" }],
        },
      },
      `ev-${id}`,
    );
  const earlier: string[] = [];
  try {
    await given("a long connection", () => live() >= 1, s.err, 25_000);
    const a1 = push("om_a1", "oc_g", "hello");
    assert.ok((await waitForTrue("initial message acked and replied", () => feishu.ack(a1) !== undefined && answers().length >= 1, s.err, 30_000)) !== null, "initial message acked and replied");
    const sec = (ms: number) => (ms - 1700000000000) / 1000;
    const seen = (): number | null => {
      try {
        const v = JSON.parse(readFileSync(join(st.data, "feishu-threads.json"), "utf8")).f1?.seen?.oc_g;
        return typeof v === "number" ? sec(v) : null;
      } catch {
        return null;
      }
    };
    await given("initial seen position persisted", () => seen() !== null, s.err, 5000);
    earlier.push(...s.said().split("\n"));
    await s.stop();
    const item = (id: string, at: number, text: string) => ({
      message_id: id,
      msg_type: "text",
      chat_id: "oc_g",
      create_time: String(1700000000000 + 1000 * at),
      sender: { id: "ou_ada", id_type: "open_id", sender_type: "user", tenant_key: "tk1" },
      body: { content: JSON.stringify({ text: `@_user_1 ${text}` }) },
      mentions: [{ key: "@_user_1", id: "ou_bot", id_type: "open_id", name: "Bot" }],
    });
    const history = [item("om_gap", 50, "said while the station was away")];
    feishu.answer("GET /open-apis/im/v1/messages", (q: any) => {
      if (on && refuse !== null && wsBootTokens.has(q.auth)) {
        wsBootTokens.delete(q.auth);
        return { code: 99991663, msg: "tenant_access_token expired" };
      }
      const since = Number(q.query.start_time ?? 0) * 1000;
      return { code: 0, data: { has_more: false, items: q.query.container_id === "oc_g" ? history.filter((m) => Number(m.create_time) >= since) : [] } };
    });
    const has = (id: string) => entries().some((e) => e.ts === id);
    const count = (id: string) => entries().filter((e) => e.ts === id).length;
    const live_ = (id: string, chat: string, at: number, text: string) => {
      n = at - 1;
      if (chat === "oc_g") history.push(item(id, at, text));
      const t0 = Date.now();
      return { f: push(id, chat, text), t0 };
    };
    const acked = async (x: { f: string; t0: number }, ms: number) => {
      await waitForTrue("message acked", () => feishu.ack(x.f) !== undefined, s.err, ms);
      return feishu.ack(x.f) === undefined ? null : Date.now() - x.t0;
    };

    let was = feishu.sockets.length;
    let refusedN = 0;
    let firstNo = 0;
    refuse = on
      ? () => {
          if (live() < 1) return false;
          firstNo ||= Date.now();
          return kase === "gapmany" && Date.now() - firstNo > 5000 ? false : (refusedN++, true);
        }
      : () => refusedN < 3 && (refusedN++, true);
    if (kase === "gaphang") {
      holdToken = true;
      if (!on) refuse = () => live() >= 1 && (refusedN++, true);
    }

    s = await launch(st.data, st.app, env);
    await given("a long connection again", () => feishu.sockets.length > was, s.err, 40_000);
    assert.ok((await waitForTrue("token request refused or held", () => refusedN >= 1, s.err, 5000)) !== null, `${mode}/${kase}: token request must be refused or held`);

    const l1 = live_("om_live", "oc_g", 60, "said once it was back");
    const ackLive = await acked(l1, 25_000);
    assert.ok(ackLive !== null, `${mode}/${kase}: om_live acked`);
    if (kase === "gaphang") {
      assert.ok(ackLive < 3000, `${mode}/${kase}: om_live blocked by hanging token refresh (${ackLive}ms >= 3000ms)`);
      // Send a message in a fresh chat (`oc_reply`) so Station #2 spawns a new fake claude with Station #2's live MCP URL
      // (the pre-restart warm agent for `oc_g` still holds Station #1's dead ephemeral MCP port).
      const lr = live_("om_live_reply", "oc_reply", 60, "said once it was back");
      const ackReply = await acked(lr, 25_000);
      assert.ok(ackReply !== null && ackReply < 3000, `${mode}/${kase}: om_live_reply acked quickly (${ackReply}ms)`);
      assert.ok((await waitForTrue("fake claude asked-live", () => existsSync(join(out, "asked-live")), s.err, 15_000)) !== null, `${mode}/${kase}: fake claude must emit asked-live`);
      const liveKey = readFileSync(join(out, "asked-live"), "utf8").trim();
      const liveAskPath = join(out, `ask-${liveKey}.json`);
      const livePostPath = join(out, `post-${liveKey}.json`);
      assert.ok(liveKey.length > 0, `${mode}/${kase}: asked-live must record key`);
      assert.ok((await waitForTrue("fake claude chat_post request emitted", () => existsSync(liveAskPath), s.err, 15_000)) !== null, `${mode}/${kase}: ask-${liveKey}.json must exist`);
      assert.ok((await waitForTrue("reply token request held", () => hangAfterAskedLive && activeHeld >= 1, s.err, 15_000)) !== null, `${mode}/${kase}: reply token request must actually be held`);
      const sentBefore = feishu.calls("POST", /^\/open-apis\/im\/v1\/messages(\/[^/]+\/reply)?$/).length;
      // Release token holds while holding `oc_reply`'s actual outbound message request so we prove
      // `oc_reply` outbound itself is held open without blocking `om_other`'s inbound ACK.
      holdReply = true;
      refuse = null;
      releaseHangs();
      assert.ok((await waitForTrue("oc_reply outbound message held", () => replyHeld >= 1, () => `${s.err()} seen=${JSON.stringify(feishu.calls("POST", /^\/open-apis\/im\/v1\/messages/).map((x) => ({ path: x.path, rid: x.body?.receive_id })))}`, 15_000)) !== null, `${mode}/${kase}: oc_reply outbound message must be held`);
      const replyHeldBeforeOther = replyHeld;
      assert.equal(existsSync(livePostPath), false, `${mode}/${kase}: om_live_reply chat_post must still be pending before release`);
      const o = live_("om_other", "oc_other", 61, "another group meanwhile");
      const ackOther = await acked(o, 25_000);
      assert.ok(ackOther !== null && ackOther < 3000, `${mode}/${kase}: oc_other blocked by hanging outbound reply (${ackOther}ms >= 3000ms)`);
      assert.equal(hangStarted, true, `${mode}/${kase}: token request must actually be held`);
      assert.equal(existsSync(livePostPath), false, `${mode}/${kase}: om_live_reply chat_post must still be pending during om_other ACK`);
      assert.ok(replyHeld >= replyHeldBeforeOther && replyHeldBeforeOther >= 1, `${mode}/${kase}: oc_reply outbound must remain held during om_other ACK (before=${replyHeldBeforeOther} now=${replyHeld})`);
      assert.equal(replyResolved, false, `${mode}/${kase}: ACKs completed while oc_reply outbound remained held`);
      releaseReplies();
      assert.ok((await waitForTrue("live reply delivered after release", () => existsSync(livePostPath), s.err, 20_000)) !== null, `${mode}/${kase}: live reply must complete after releasing held outbound reply`);
      const livePost = JSON.parse(readFileSync(livePostPath, "utf8"));
      assert.equal(livePost?.error, undefined, `${mode}/${kase}: live reply MCP error: ${JSON.stringify(livePost?.error)}`);
      assert.equal(Boolean(livePost?.result?.isError), false, `${mode}/${kase}: live reply tool error: ${JSON.stringify(livePost?.result)}`);
      assert.ok(
        (await waitForTrue(
          "fake feishu received oc_reply outbound reply",
          () => feishu.calls("POST", /^\/open-apis\/im\/v1\/messages(\/[^/]+\/reply)?$/).slice(sentBefore).some((c) => c.body?.receive_id === "oc_reply" || c.path.includes("/om_live_reply/reply")),
          s.err,
          10_000,
        )) !== null,
        `${mode}/${kase}: FakeFeishu must receive outbound reply for oc_reply`,
      );
    }
    assert.ok((await waitForTrue("om_live stored", () => has("om_live"), s.err, 5000)) !== null, `${mode}/${kase}: om_live stored`);

    if (kase === "gapdrop") {
      was = feishu.sockets.length;
      const before = refusedN;
      feishu.sockets.at(-1)!.terminate();
      await given("redialled", () => feishu.sockets.length > was && live() >= 1, s.err, 40_000);
      const l2 = live_("om_live2", "oc_g", 62, "said after the drop");
      const ack2 = await acked(l2, 15_000);
      assert.ok(ack2 !== null, `${mode}/${kase}: om_live2 acked`);
      assert.ok((await waitForTrue("post-drop token retries", () => !on || refusedN >= before + 1, s.err, 15_000)) !== null, `${mode}/${kase}: post-drop token retry observed`);
      refuse = null;
    }
    if (kase === "gapstop") {
      earlier.push(...s.said().split("\n"));
      await s.stop();
      refuse = null;
      was = feishu.sockets.length;
      s = await launch(st.data, st.app, env);
      await given("a long connection a third time", () => feishu.sockets.length > was, s.err, 40_000);
    }

    assert.ok((await waitForTrue("om_gap caught up", () => has("om_gap"), s.err, 40_000)) !== null, `${mode}/${kase}: om_gap caught up`);
    assert.equal(count("om_gap"), 1, `${mode}/${kase}: om_gap stored exactly once`);
    assert.equal(count("om_live"), 1, `${mode}/${kase}: om_live stored exactly once`);
    const l3 = live_("om_last", "oc_g", 70, "and one more");
    assert.ok((await acked(l3, 15_000)) !== null, `${mode}/${kase}: om_last acked`);
    assert.ok((await waitForTrue("seen position advanced to 70", () => seen() === 70, s.err, 5000)) !== null, `${mode}/${kase}: seen position advanced to 70`);

    const logText = [...earlier, ...s.said().split("\n")].join("\n");
    if (mode === "on") {
      assert.match(logText, /feishu: built-in plugin mode active/, `${mode}: expected built-in plugin startup log`);
    } else {
      assert.match(logText, /feishu: built-in plugin mode disabled/, `${mode}: expected native startup log`);
    }
    assert.doesNotMatch(logText, /memory grew past the manifest|panic|quarantin/i, `${mode}/${kase}: unexpected trap/panic`);
  } finally {
    releaseHangs();
    releaseReplies();
    await s.stop().catch(() => s.kill());
  }
}

async function runDownloadCase(mode: PluginMode) {
  const on = mode === "on";
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  if (on) {
    feishu.answer("POST /callback/ws/endpoint", () => ({
      code: 0,
      data: { URL: "wss://open.feishu.cn/ws?device_id=d1&service_id=7", ClientConfig: { PingInterval: 120 } },
    }));
  }
  const slowBytes = Buffer.alloc(16 * 1024, 42);
  const bigBytes = Buffer.alloc(40 * 1024 * 1024, 65);
  let slowStarted = false;
  let slowResolved = false;
  const slowReleases: (() => void)[] = [];
  const releaseSlow = () => {
    while (slowReleases.length > 0) slowReleases.pop()!();
  };
  feishu.answer("GET /open-apis/im/v1/messages/om_slow/resources/file_v3_slow", async () => {
    slowStarted = true;
    await new Promise<void>((r) => {
      slowReleases.push(r);
    });
    slowResolved = true;
    return new RawAnswer(slowBytes, { "content-type": "application/octet-stream", "content-length": String(slowBytes.length) });
  });
  feishu.answer("GET /open-apis/im/v1/messages/om_40mb/resources/file_v3_40mb", () => {
    return new RawAnswer(bigBytes, { "content-type": "application/octet-stream", "content-length": String(bigBytes.length) });
  });
  const { st, out, env } = makeStation(mode, feishu.base);
  const peers = [{ id: st.id, name: "mac" }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "mac", peers }));
  cloudJson(st.data, { origin: p.origin, id: st.id, name: "mac", peers });
  const s = await launch(st.data, st.app, env);
  const live = () => feishu.sockets.filter((x) => x.readyState === 1).length;
  try {
    await given("a long connection", () => live() >= 1, s.err, 25_000);
    const fSlow = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_slow",
          chat_id: "oc_dl",
          chat_type: "p2p",
          message_type: "file",
          create_time: "1700000001000",
          content: JSON.stringify({ file_key: "file_v3_slow", file_name: "FETCH_SLOW.bin" }),
          mentions: [],
        },
      },
      "ev-om_slow",
    );
    assert.ok((await waitForTrue("slow file message acked", () => feishu.ack(fSlow) !== undefined, s.err, 15_000)) !== null, `${mode}: slow file message acked`);
    assert.ok((await waitForTrue("slow download started", () => slowStarted, s.err, 20_000)) !== null, `${mode}: slow download started`);

    // While the slow download is held open, another group must ACK in < 3000 ms.
    const t0 = Date.now();
    const fFast = feishu.message({ id: "om_fast", chat: "oc_other", text: "quick check", at: true });
    assert.ok((await waitForTrue("fast message acked", () => feishu.ack(fFast) !== undefined, s.err, 15_000)) !== null, `${mode}: fast message acked`);
    const fastMs = Date.now() - t0;
    assert.ok(fastMs < 3000, `${mode}: oc_other ACK blocked by held download (${fastMs}ms >= 3000ms)`);
    assert.equal(slowResolved, false, `${mode}: oc_other ACK completed while slow download remained held`);
    releaseSlow();

    assert.ok((await waitForTrue("slow download finished", () => existsSync(join(out, "hist-file_v3_slow.json")), s.err, 30_000)) !== null, `${mode}: slow download finished`);
    const slowResp = readFileSync(join(out, "hist-file_v3_slow.json"), "utf8");
    assert.doesNotMatch(slowResp, /"isError":true/, `${mode}: slow download succeeded: ${slowResp.slice(0, 300)}`);

    // 40 MiB download succeeds via native feishu_download_resource (above old 30 MiB plugin cap).
    const f40 = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_40mb",
          chat_id: "oc_big",
          chat_type: "p2p",
          message_type: "file",
          create_time: "1700000005000",
          content: JSON.stringify({ file_key: "file_v3_40mb", file_name: "FETCH_40MB.bin" }),
          mentions: [],
        },
      },
      "ev-om_40mb",
    );
    assert.ok((await waitForTrue("40MB message acked", () => feishu.ack(f40) !== undefined, s.err, 15_000)) !== null, `${mode}: 40MB message acked`);
    assert.ok((await waitForTrue("40MB download finished", () => existsSync(join(out, "hist-file_v3_40mb.json")), s.err, 45_000)) !== null, `${mode}: 40MB download finished`);
    const bigResp = readFileSync(join(out, "hist-file_v3_40mb.json"), "utf8");
    assert.doesNotMatch(bigResp, /"isError":true/, `${mode}: 40MB download failed: ${bigResp.slice(0, 300)}`);
    const pathMatch = bigResp.match(/\/[^"\\\s]+FETCH_40MB\.bin/);
    assert.ok(pathMatch, `${mode}: 40MB response missing saved file path: ${bigResp.slice(0, 300)}`);
    assert.equal(statSync(pathMatch[0]).size, bigBytes.length, `${mode}: 40MB file size mismatch`);
  } finally {
    releaseSlow();
    await s.stop().catch(() => s.kill());
  }
}

async function runLongAndFreshCase(mode: PluginMode) {
  const on = mode === "on";
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  if (on) {
    feishu.answer("POST /callback/ws/endpoint", () => ({
      code: 0,
      data: { URL: "wss://open.feishu.cn/ws?device_id=d1&service_id=7", ClientConfig: { PingInterval: 120 } },
    }));
  }
  const { st, env } = makeStation(mode, feishu.base);
  const peers = [{ id: st.id, name: "mac" }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "mac", peers }));
  cloudJson(st.data, { origin: p.origin, id: st.id, name: "mac", peers });
  const s = await launch(st.data, st.app, env);
  const live = () => feishu.sockets.filter((x) => x.readyState === 1).length;
  const entries = () =>
    rows<any>(st.data, "SELECT e.ts AS ts, e.text AS text, t.id AS tid, t.channel AS channel FROM entries e JOIN threads t ON t.id=e.thread ORDER BY e.thread, e.n");
  try {
    await given("a long connection", () => live() >= 1, s.err, 25_000);
    const socketsBefore = feishu.sockets.length;

    // 1. 140 KB short-word text and post pushes (must not trap, disconnect, or quarantine).
    const words140 = "a ".repeat(70000);
    const fText = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_140text",
          chat_id: "oc_long",
          chat_type: "p2p",
          message_type: "text",
          create_time: "1700000001000",
          content: JSON.stringify({ text: words140 }),
        },
      },
      "ev-140text",
    );
    const fPost = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_140post",
          chat_id: "oc_long",
          chat_type: "p2p",
          message_type: "post",
          create_time: "1700000002000",
          content: JSON.stringify({ title: "", content: [[{ tag: "text", text: words140 }]] }),
        },
      },
      "ev-140post",
    );
    assert.ok((await waitForTrue("140KB text+post acked", () => feishu.ack(fText) !== undefined && feishu.ack(fPost) !== undefined, s.err, 25_000)) !== null, `${mode}: 140KB text+post acked`);
    assert.ok((await waitForTrue("140KB entries stored", () => entries().some((e) => e.ts === "om_140text") && entries().some((e) => e.ts === "om_140post"), s.err, 10_000)) !== null, `${mode}: 140KB entries stored`);
    assert.equal(feishu.sockets.length, socketsBefore, `${mode}: WS stayed open across 140KB short-word pushes`);
    if (on) {
      const eText = entries().find((e) => e.ts === "om_140text")!;
      const ePost = entries().find((e) => e.ts === "om_140post")!;
      assert.ok(Buffer.byteLength(eText.text, "utf8") <= 65472, `${mode}: 140KB text bounded <= 65472 B`);
      assert.match(eText.text, /\[truncated: 140000 bytes total, limit 65472 bytes\]/, `${mode}: 140KB text carries truncation notice`);
      assert.ok(Buffer.byteLength(ePost.text, "utf8") <= 65472, `${mode}: 140KB post bounded <= 65472 B`);
      assert.match(ePost.text, /\[truncated:/, `${mode}: 140KB post carries truncation notice`);
    }

    // 2. @Bot\n新会话 creates a fresh thread distinct from the previous message.
    const fPrev = feishu.message({ id: "om_prev", chat: "oc_fresh", text: "first turn", at: true });
    assert.ok((await waitForTrue("om_prev delivered", () => feishu.ack(fPrev) !== undefined && entries().some((e) => e.ts === "om_prev"), s.err, 15_000)) !== null, `${mode}: om_prev delivered`);
    const fNew = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_fresh_nl",
          chat_id: "oc_fresh",
          chat_type: "group",
          message_type: "text",
          create_time: "1700000004000",
          content: JSON.stringify({ text: "@_user_1\n新会话" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", tenant_key: "tk1" }],
        },
      },
      "ev-fresh-nl",
    );
    assert.ok((await waitForTrue("@Bot\\n新会话 delivered", () => feishu.ack(fNew) !== undefined && entries().some((e) => e.ts === "om_fresh_nl"), s.err, 15_000)) !== null, `${mode}: @Bot\\n新会话 delivered`);
    const tPrev = entries().find((e) => e.ts === "om_prev")!.tid;
    const tNew = entries().find((e) => e.ts === "om_fresh_nl")!.tid;
    assert.notEqual(tNew, tPrev, `${mode}: @Bot\\n新会话 must start a new thread`);

    // 3. Rich-text post `@Bot\n新会话` also creates a fresh thread distinct from tNew.
    const fPostFresh = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_fresh_post",
          chat_id: "oc_fresh",
          chat_type: "group",
          message_type: "post",
          create_time: "1700000005000",
          content: JSON.stringify({
            title: "",
            content: [
              [{ tag: "at", user_id: "@_user_1", user_name: "Bot" }],
              [{ tag: "text", text: "新会话" }],
            ],
          }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", tenant_key: "tk1" }],
        },
      },
      "ev-fresh-post",
    );
    assert.ok((await waitForTrue("post @Bot\\n新会话 delivered", () => feishu.ack(fPostFresh) !== undefined && entries().some((e) => e.ts === "om_fresh_post"), s.err, 15_000)) !== null, `${mode}: post @Bot\\n新会话 delivered`);
    const tPostFresh = entries().find((e) => e.ts === "om_fresh_post")!.tid;
    assert.notEqual(tPostFresh, tNew, `${mode}: post @Bot\\n新会话 must start a new thread`);

    // 4. R3 P1-2: 140 KB group text with 1 mention + `\n新会话` + 139,960 spaces + `只是例句`
    // must NOT exhaust fuel, reconnect WS, or start a fresh thread.
    const longMentionText = "@_user_1\n新会话" + " ".repeat(139_960) + "只是例句";
    const fMention140 = feishu.event(
      "im.message.receive_v1",
      {
        sender: { sender_id: { open_id: "ou_ada" }, sender_type: "user", tenant_key: "tk1" },
        message: {
          message_id: "om_140mention",
          chat_id: "oc_fresh",
          chat_type: "group",
          message_type: "text",
          create_time: "1700000006000",
          content: JSON.stringify({ text: longMentionText }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", tenant_key: "tk1" }],
        },
      },
      "ev-140mention",
    );
    assert.ok((await waitForTrue("140KB mention text acked", () => feishu.ack(fMention140) !== undefined, s.err, 25_000)) !== null, `${mode}: 140KB mention text acked`);
    assert.ok((await waitForTrue("140KB mention text stored", () => entries().some((e) => e.ts === "om_140mention"), s.err, 10_000)) !== null, `${mode}: 140KB mention text stored`);
    assert.equal(feishu.sockets.length, socketsBefore, `${mode}: WS stayed open across 140KB mention text`);
    const tMention140 = entries().find((e) => e.ts === "om_140mention")!.tid;
    assert.equal(tMention140, tPostFresh, `${mode}: 140KB mention text must NOT start a fresh thread`);
    if (on) {
      const eMention140 = entries().find((e) => e.ts === "om_140mention")!;
      assert.ok(Buffer.byteLength(eMention140.text, "utf8") <= 65472, `${mode}: 140KB mention text bounded <= 65472 B`);
      assert.match(eMention140.text, /\[truncated:/, `${mode}: 140KB mention text carries truncation notice`);
    }
    assert.doesNotMatch(s.said(), /memory grew past the manifest|panic|quarantin/i, `${mode}: no trap/panic/quarantine`);
  } finally {
    await s.stop().catch(() => s.kill());
  }
}

test("feishu dual-mode (default unset): gapmany", { skip, timeout: 170_000 }, () => runGapCase("default", "gapmany"));
test("feishu dual-mode (on): gapmany", { skip, timeout: 170_000 }, () => runGapCase("on", "gapmany"));
test("feishu dual-mode (off): gapmany", { skip, timeout: 170_000 }, () => runGapCase("off", "gapmany"));
test("feishu dual-mode (on): gapdrop", { skip, timeout: 170_000 }, () => runGapCase("on", "gapdrop"));
test("feishu dual-mode (on): gapstop", { skip, timeout: 170_000 }, () => runGapCase("on", "gapstop"));
test("feishu dual-mode (on): gaphang", { skip, timeout: 170_000 }, () => runGapCase("on", "gaphang"));
test("feishu dual-mode (off): gaphang", { skip, timeout: 170_000 }, () => runGapCase("off", "gaphang"));
test("feishu dual-mode (on): slow 12s and 40MB download", { skip, timeout: 170_000 }, () => runDownloadCase("on"));
test("feishu dual-mode (off): slow 12s and 40MB download", { skip, timeout: 170_000 }, () => runDownloadCase("off"));
test("feishu dual-mode (on): 140KB short-word and @Bot newline fresh", { skip, timeout: 170_000 }, () => runLongAndFreshCase("on"));
test("feishu dual-mode (off): 140KB short-word and @Bot newline fresh", { skip, timeout: 170_000 }, () => runLongAndFreshCase("off"));
