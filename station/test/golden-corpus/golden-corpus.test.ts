// G2 Oracle: 100% sanitized 11-runtime golden corpus verification test.
// Runs standalone with `node --test station/test/golden-corpus/golden-corpus.test.ts`
// and also participates in full `station-tests` (including live `--sessions` actor/parser checks when built).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agyOpening, noticeFailure as agyNoticeFailure } from "../../src/agents/agy.ts";
import { piProvider, piSetup } from "../../src/agents/pi.ts";
import { blobId } from "../../src/jobs/dirsync.ts";
import { NOT_POSTED, unheld } from "../../src/sessions/conversations.ts";
import { classifyCodexError, codexEvents, codexToolsLost, LiveFromCodex } from "../codex-reference.ts";
import { IGNORED, linkInside, submoduleUrl } from "../dirsync-reference.ts";
import { AcpReference, CursorReference, DshReference, LiveFromClaude, noticeFailure as refNoticeFailure } from "../reference/live.ts";
import { ALL_11_RUNTIMES, assertSanitized, loadCorpusJsonl, normalizeEvents, type GoldenCase, type Json } from "./schema.ts";

const CORPUS_DIR = dirname(fileURLToPath(import.meta.url));
const NOW = 1_700_000_000_000;

function listJsonlFiles(): string[] {
  return readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => join(CORPUS_DIR, f));
}

function loadAllCases(): GoldenCase[] {
  const all: GoldenCase[] = [];
  for (const file of listJsonlFiles()) {
    all.push(...loadCorpusJsonl(file));
  }
  return all;
}

/// Minimal deterministic Pi RPC live state machine matching `pion/station/packages/parse_pi/src/pi.pion`.
class PiReference {
  open = new Map<string, string>();
  calls = new Map<string, string>();
  message = 0;
  phase: string | null = null;

  private toPhase(next: string, out: Json[]) {
    if (this.phase !== next) {
      this.phase = next;
      out.push({ type: "live", event: { kind: "phase", phase: next } });
    }
  }

  private end(id: string, out: Json[]) {
    if (this.open.delete(id)) out.push({ type: "live", event: { kind: "end", id } });
  }

  prompted(): Json[] {
    const out: Json[] = [];
    this.toPhase("requesting", out);
    return out;
  }

  feed(frame: Json): Json[] {
    const out: Json[] = [];
    const kind = typeof frame?.type === "string" ? frame.type : "";
    const prefix = () => `m${this.message}#`;
    if (kind === "message_start" && frame?.message?.role === "assistant") {
      this.message += 1;
    } else if (kind === "message_update") {
      const ev = frame?.assistantMessageEvent ?? {};
      const evType = typeof ev.type === "string" ? ev.type : "";
      const block = `${prefix()}${typeof ev.contentIndex === "number" ? ev.contentIndex : ""}`;
      if (evType === "text_start" || evType === "thinking_start") {
        const step = evType === "text_start" ? "text" : "thinking";
        this.open.set(block, step);
        out.push({ type: "live", event: { kind: "start", id: block, step } });
      } else if (evType === "text_delta" || evType === "thinking_delta") {
        const delta = typeof ev.delta === "string" ? ev.delta : "";
        if (this.open.has(block) && delta !== "") {
          this.toPhase("responding", out);
          out.push({ type: "live", event: { kind: "delta", id: block, field: "text", text: delta } });
        }
      } else if (evType === "text_end" || evType === "thinking_end") {
        this.end(block, out);
      } else if (evType === "toolcall_start" && typeof ev.id === "string" && ev.id !== "") {
        this.calls.set(block, ev.id);
        this.open.set(ev.id, "tool");
        this.toPhase("responding", out);
        out.push({ type: "live", event: { kind: "start", id: ev.id, step: "tool", tool: String(ev.toolName ?? ""), input: "" } });
      } else if (evType === "toolcall_delta") {
        const callId = this.calls.get(block);
        const delta = typeof ev.delta === "string" ? ev.delta : "";
        if (callId !== undefined && delta !== "") {
          out.push({ type: "live", event: { kind: "delta", id: callId, field: "input", text: delta } });
        }
      }
    } else if (kind === "message_end" && frame?.message?.role === "assistant") {
      const p = prefix();
      for (const [id, step] of [...this.open.entries()]) {
        if (step !== "tool" && id.startsWith(p)) this.end(id, out);
      }
      for (const k of [...this.calls.keys()]) {
        if (k.startsWith(p)) this.calls.delete(k);
      }
    } else if (kind === "tool_execution_start" && typeof frame?.toolCallId === "string" && frame.toolCallId !== "") {
      this.toPhase("working", out);
      if (!this.open.has(frame.toolCallId)) {
        this.open.set(frame.toolCallId, "tool");
        out.push({ type: "live", event: { kind: "start", id: frame.toolCallId, step: "tool", tool: String(frame.toolName ?? ""), input: JSON.stringify(frame.args ?? {}, null, 2) } });
      }
    } else if (kind === "tool_execution_end" && typeof frame?.toolCallId === "string" && this.open.has(frame.toolCallId)) {
      const content = Array.isArray(frame?.result?.content) ? frame.result.content : [];
      const text = content.map((c: Json) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean).join("\n");
      if (text !== "") out.push({ type: "live", event: { kind: "delta", id: frame.toolCallId, field: "output", text } });
      this.end(frame.toolCallId, out);
      if (![...this.open.values()].includes("tool")) this.toPhase("requesting", out);
    } else if (kind === "auto_retry_start") {
      this.toPhase("requesting", out);
    } else if (kind === "compaction_start") {
      this.toPhase("working", out);
    } else if (kind === "compaction_end") {
      this.toPhase("requesting", out);
    } else if (kind === "agent_settled") {
      for (const id of [...this.open.keys()]) this.end(id, out);
      this.calls.clear();
      this.phase = null;
      out.push({ type: "turnEnded", outcome: { kind: "completed" } });
    }
    return out;
  }
}

function runAcpCase(c: GoldenCase): { events: Json[]; resendTriggered: boolean } {
  const { flavor, kept, session, steps } = c.input;
  const ref = new AcpReference(flavor, kept, () => NOW);
  ref.session = session;
  const events: Json[] = [];
  let resendTriggered = false;
  for (const step of steps) {
    if (step.$opened !== undefined) {
      ref.opened(step.$opened?.resumed === true);
    } else if (step.$prompt !== undefined) {
      events.push(...ref.prompted(step.$prompt.owner, step.$prompt.text));
    } else if (step.$resend !== undefined) {
      events.push(...ref.resent(step.$resend.owner));
    } else if (step.$inject !== undefined) {
      events.push(...ref.injected(step.$inject.id, step.$inject.takeOver, step.$inject.text));
    } else if (step.$aborting !== undefined) {
      ref.turn.aborting = true;
    } else {
      const said = ref.line(step);
      events.push(...said.events);
      if (said.events.some((e) => e.type === "loadReplay")) resendTriggered = true;
    }
  }
  return { events: normalizeEvents(events), resendTriggered };
}

test("golden-corpus sanitization gate: zero real emails, tokens, or production IDs", () => {
  const files = readdirSync(CORPUS_DIR).filter((f) => f.endsWith(".jsonl") || f.endsWith(".md"));
  assert.ok(files.length >= 9, `expected at least 9 corpus files, got ${files.length}`);
  for (const name of files) {
    const content = readFileSync(join(CORPUS_DIR, name), "utf8");
    assertSanitized(content, name);
  }
});

test("golden-corpus coverage gate: all 11 runtimes + dirsync + steer-unread are present", () => {
  const cases = loadAllCases();
  const covered = new Set<string>();
  for (const c of cases) {
    if (c.runtime === "multi" && Array.isArray(c.runtimes)) {
      for (const r of c.runtimes) covered.add(r);
    } else {
      covered.add(c.runtime);
    }
  }
  for (const rt of ALL_11_RUNTIMES) {
    assert.ok(covered.has(rt), `missing golden corpus coverage for runtime: ${rt}`);
  }
  assert.ok(covered.has("dirsync"), "missing golden corpus coverage for dirsync");
  assert.ok(cases.some((c) => c.kind === "steer-unread"), "missing steer-unread golden case");
});

test("golden-corpus normalization gate: coalesces adjacent deltas and zeroes volatile timestamps while preserving causal order", () => {
  const raw = [
    { type: "turnStarted", turn: 17 },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "hel" } },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "lo" } },
    { type: "kept", line: { kind: "tool", startedAt: 1795969008051 } },
    { type: "turnEnded", turn: 17, outcome: { kind: "completed" } },
  ];
  assert.deepEqual(normalizeEvents(raw), [
    { type: "turnStarted" },
    { type: "live", event: { kind: "delta", id: "m1", field: "text", text: "hello" } },
    { type: "kept", line: { kind: "tool", startedAt: 0 } },
    { type: "turnEnded", outcome: { kind: "completed" } },
  ]);
});

test("golden-corpus agy ACP: oauth2 token expired noticeFailure, open _meta + set_model, session/load ghost replay, bg tool steer", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "agy-acp.jsonl"));
  for (const c of cases) {
    if (c.kind === "agy-open-meta") {
      assert.deepEqual(agyOpening(c.input.instructions), c.expected.openingMeta, c.id);
      assert.deepEqual(agyOpening(c.input.emptyInstructions), c.expected.emptyOpeningMeta, c.id);
      // Verify set_model dispatch contract when target !== currentModelId vs equal
      const makeSetModel = (current: string, target: string, sessionId: string) =>
        target !== current ? { method: "session/set_model", params: { sessionId, modelId: target } } : null;
      assert.deepEqual(
        makeSetModel(c.input.currentModelId, c.input.targetModelId, c.input.sessionId),
        c.expected.setModelWhenDifferent,
        `${c.id}: set_model when different`,
      );
      assert.deepEqual(
        makeSetModel(c.input.currentModelId, c.input.sameModelId, c.input.sessionId),
        c.expected.setModelWhenSame,
        `${c.id}: set_model when same`,
      );
      continue;
    }

    // Verify both reference noticeFailure and production agy.ts noticeFailure agree on oauth2 executor error
    if (c.id.startsWith("agy-oauth2-token-expired")) {
      const chunkStep = c.input.steps.find((s: Json) => s?.params?.update?.sessionUpdate === "agent_message_chunk");
      const text = chunkStep.params.update.content.text as string;
      assert.equal(refNoticeFailure(text), "auth", `${c.id}: ref noticeFailure`);
      assert.equal(agyNoticeFailure(text), "auth", `${c.id}: agy.ts noticeFailure`);
    }

    const { events, resendTriggered } = runAcpCase(c);
    const ended = events.filter((e) => e.type === "turnEnded").map((e) => e.outcome);

    if (c.expected.notCompleted) {
      assert.ok(ended.length > 0, `${c.id}: expected turnEnded`);
      const last = ended.at(-1)!;
      assert.notEqual(last.kind, "completed", `${c.id}: must not misclassify as completed`);
      assert.equal(last.kind, c.expected.turnEnded.kind, c.id);
      assert.equal(last.reason, c.expected.turnEnded.reason, c.id);
      assert.ok(String(last.message).includes(c.expected.turnEnded.messageIncludes), `${c.id}: message=${last.message}`);
    }
    if (c.expected.outcomes) {
      assert.deepEqual(
        ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
        c.expected.outcomes,
        c.id,
      );
    }
    if (c.expected.resendTriggered) {
      assert.equal(resendTriggered, true, `${c.id}: ghost replay must trigger loadReplay resend`);
      const keptUsers = events.filter((e) => e.type === "kept" && e.line?.type === "user");
      assert.equal(keptUsers.length, c.expected.keptUserCount, `${c.id}: no duplicate user line on resend`);
      const keptAssistant = events
        .filter((e) => e.type === "kept" && e.line?.type === "assistant")
        .map((e) => e.line.text);
      assert.deepEqual(keptAssistant, c.expected.keptAssistantTexts, c.id);
      assert.equal(ended.at(-1)?.kind, c.expected.turnEnded.kind, c.id);
    }
    if (c.expected.hasPhaseRequestingAfterSteer) {
      const requestingPhases = events.filter((e) => e.type === "live" && e.event?.kind === "phase" && e.event?.phase === "requesting");
      assert.ok(requestingPhases.length >= 2, `${c.id}: expected requesting phase after steer + foreground tool completion`);
      assert.equal(ended.at(-1)?.kind, c.expected.turnEnded.kind, c.id);
    }
  }
});

test("golden-corpus other ACP runtimes (grok, devin, hermes)", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "acp-other.jsonl"));
  for (const c of cases) {
    const { events } = runAcpCase(c);
    const ended = events.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    if (c.expected.outcomes) {
      assert.deepEqual(
        ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
        c.expected.outcomes,
        c.id,
      );
    }
    if (c.expected.turnEnded) {
      assert.equal(ended.at(-1)?.kind, c.expected.turnEnded.kind, c.id);
    }
    if (c.expected.hasSubagentEvent) {
      assert.ok(events.some((e) => e.type === "live" && e.event?.subagent === true), `${c.id}: expected subagent event`);
    }
    if (c.expected.toolsLost) {
      assert.ok(events.some((e) => e.type === "toolsLost"), `${c.id}: expected toolsLost event`);
    }
    if (c.expected.hasPlan) {
      assert.ok(events.some((e) => e.type === "live" && e.event?.kind === "plan"), `${c.id}: expected plan event`);
    }
  }
});

test("golden-corpus codex: gpt-6.2-astra model rejection, full turn lifecycle, and error classification matrix", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "codex.jsonl"));
  for (const c of cases) {
    if (c.kind === "codex-errors") {
      const actual = c.input.cases.map(([info, msg]: [Json, string]) => classifyCodexError(info, msg));
      assert.deepEqual(actual, c.expected.reasons, c.id);
      continue;
    }
    const live = new LiveFromCodex();
    const events: Json[] = [];
    for (const [method, params] of c.input.notices) {
      events.push(...codexEvents(live, method, params));
    }
    const norm = normalizeEvents(events);
    const ended = norm.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    assert.ok(ended.length > 0, `${c.id}: expected turnEnded`);
    const last = ended.at(-1)!;
    assert.equal(last.kind, c.expected.turnEnded.kind, c.id);
    if (c.expected.turnEnded.reason) assert.equal(last.reason, c.expected.turnEnded.reason, c.id);
    if (c.expected.turnEnded.message) assert.equal(last.message, c.expected.turnEnded.message, c.id);
    if (c.expected.toolsLost) {
      assert.ok(norm.some((e) => e.type === "toolsLost"), `${c.id}: expected toolsLost`);
      // Also cross-check standalone codexToolsLost helper
      const lostNotice = c.input.notices.find(([m, p]: [string, Json]) => codexToolsLost(m, p) !== null);
      assert.ok(lostNotice !== undefined, `${c.id}: expected codexToolsLost match`);
    }
    if (c.expected.compacted) {
      assert.ok(norm.some((e) => e.type === "compacted"), `${c.id}: expected compacted`);
    }
    if (c.expected.stepTools) {
      const tools = norm
        .filter((e) => e.type === "live" && e.event?.kind === "start" && e.event?.step === "tool")
        .map((e) => e.event.tool);
      assert.deepEqual(tools, c.expected.stepTools, c.id);
    }
  }
});

test("golden-corpus claude & claude-tui: stream-json lifecycle and TUI hook contract", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "claude.jsonl"));
  for (const c of cases) {
    if (c.kind === "claude-stream") {
      const live = new LiveFromClaude();
      const events: Json[] = [];
      for (const frame of c.input.frames) {
        for (const ev of live.feed(frame)) events.push({ type: "live", event: ev });
      }
      const norm = normalizeEvents(events);
      const phases = norm.filter((e) => e.event?.kind === "phase").map((e) => e.event.phase);
      assert.deepEqual(phases, c.expected.phases, c.id);
      const tokDelta = norm.find((e) => e.event?.kind === "delta" && typeof e.event?.tokens === "number");
      assert.equal(tokDelta?.event?.tokens, c.expected.thinkingTokens, c.id);
      assert.ok(norm.some((e) => e.event?.kind === "end" && e.event?.id === c.expected.toolEnded), c.id);
      assert.equal(
        norm.some((e) => e.event?.kind === "start" && e.event?.subagent === true),
        c.expected.hasSubagentStep,
        c.id,
      );
    } else if (c.kind === "claude-tui-lifecycle") {
      assert.equal(c.runtime, c.expected.runtime);
      assert.equal(c.input.declared, c.expected.settledState);
      assert.ok(c.input.user.endsWith("@example.com"));
    }
  }
});

test("golden-corpus cursor & copilot: bridge lifecycle, toolsLost, and outcomes", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "cursor-copilot.jsonl"));
  for (const c of cases) {
    const ref = new CursorReference();
    const events: Json[] = [];
    for (const step of c.input.steps) {
      if (step.$prompt !== undefined) events.push(...ref.prompted());
      else if (step.$aborting !== undefined) ref.turn.aborting = true;
      else events.push(...ref.line(step).events);
    }
    const norm = normalizeEvents(events);
    const ended = norm.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    assert.deepEqual(
      ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
      c.expected.outcomes,
      c.id,
    );
    assert.equal(norm.some((e) => e.type === "toolsLost"), c.expected.toolsLost, c.id);
  }
});

test("golden-corpus dsh: stream attempts, toolsLost, and failure classifications", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "dsh.jsonl"));
  for (const c of cases) {
    const ref = new DshReference();
    const events: Json[] = [];
    for (const step of c.input.steps) {
      if (step.$prompt !== undefined) events.push(...ref.prompted());
      else events.push(...ref.line(step).events);
    }
    const norm = normalizeEvents(events);
    const ended = norm.filter((e) => e.type === "turnEnded").map((e) => e.outcome);
    assert.deepEqual(
      ended.map((o) => ({ kind: o.kind, ...(o.reason ? { reason: o.reason } : {}) })),
      c.expected.outcomes,
      c.id,
    );
    assert.equal(norm.some((e) => e.type === "toolsLost"), c.expected.toolsLost, c.id);
  }
});

test("golden-corpus pi: RPC turn lifecycle and piSetup/piProvider contract", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "pi.jsonl"));
  for (const c of cases) {
    if (c.kind === "pi-stream") {
      const ref = new PiReference();
      const events: Json[] = [...ref.prompted()];
      for (const frame of c.input.frames) events.push(...ref.feed(frame));
      const norm = normalizeEvents(events);
      const phases = norm.filter((e) => e.type === "live" && e.event?.kind === "phase").map((e) => e.event.phase);
      assert.deepEqual(phases, c.expected.phases, c.id);
      const tools = norm
        .filter((e) => e.type === "live" && e.event?.kind === "start" && e.event?.step === "tool")
        .map((e) => e.event.id);
      assert.deepEqual(tools, c.expected.toolIds, c.id);
      assert.equal(norm.at(-1)?.type, "turnEnded", c.id);
      assert.equal(ref.open.size, 0, `${c.id}: all open steps closed on agent_settled`);
    } else if (c.kind === "pi-setup") {
      const provider = piProvider(c.input.route, c.input.model, c.input.effort, c.input.sessionRoute);
      assert.equal(provider.compat?.supportsDeveloperRole, c.expected.supportsDeveloperRole, c.id);
      const setup = piSetup(
        c.input.route,
        c.input.model,
        {
          key: "s-pi-01",
          profile: { id: "prof-pi-01", home: "/tmp/synthetic-pi" },
          cwd: "/tmp/synthetic-ws",
          effort: c.input.effort,
          instructions: "synthetic",
          mcpToken: "tok_synthetic_01",
          mcpUrl: c.input.mcpUrl,
          route: c.input.sessionRoute,
        },
        c.input.sessionFile,
        c.input.instructions,
        "/tmp/synthetic-pi/pi-bridge.mjs",
      );
      assert.equal(setup.args.includes("--offline"), c.expected.hasOfflineFlag, c.id);
      assert.equal(setup.args.includes("--no-approve"), c.expected.hasNoApproveFlag, c.id);
      assert.equal(setup.args[setup.args.indexOf("--model") + 1], c.expected.modelArg, c.id);
      assert.equal(setup.args[setup.args.indexOf("--thinking") + 1], c.expected.thinkingArg, c.id);
    }
  }
});

test("golden-corpus steer -> unread cleanup -> chat_post held & release contract", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "steer-unread.jsonl"));
  for (const c of cases) {
    assert.equal(NOT_POSTED, c.expected.heldPrefix, c.id);
    // Verify unheld() contract: held post can only be sent with to + send + state keys, and restores original text
    const fakeHub: Json = {
      heldPosts: new Map([
        [
          "s-test-01",
          new Map([
            [
              "held-1",
              { to: "CHAT/1700000000.000001", text: c.input.postText },
            ],
          ]),
        ],
      ]),
    };
    const released = unheld(fakeHub, "s-test-01", {
      to: "CHAT/1700000000.000001",
      send: "held-1",
      kind: c.expected.settledState,
      done: c.input.done,
    });
    assert.equal(released.id, "held-1", c.id);
    assert.equal(released.args.text, c.input.postText, c.id);
    assert.equal(released.args.kind, c.expected.settledState, c.id);
    assert.equal(released.args.done, c.input.done, c.id);
    // Reject extra text on send=<heldId>
    assert.throws(
      () => unheld(fakeHub, "s-test-01", { to: "CHAT/1700000000.000001", send: "held-1", text: "mutated" }),
      /send takes only to, send and the state/,
      `${c.id}: send must reject extra keys`,
    );
  }
});

test("golden-corpus dirsync: linkInside escape guard, submoduleUrl resolution, IGNORED set, and blobId", () => {
  const cases = loadCorpusJsonl(join(CORPUS_DIR, "dirsync.jsonl"));
  for (const c of cases) {
    for (const [path, target, expected] of c.input.links) {
      assert.equal(linkInside(path, target), expected, `${c.id}: linkInside(${path}, ${target})`);
    }
    for (const [url, base, expected] of c.input.submodules) {
      assert.equal(submoduleUrl(url, base), expected, `${c.id}: submoduleUrl(${url}, ${base})`);
    }
    for (const dir of c.input.mustIgnore) {
      assert.ok(IGNORED.has(dir), `${c.id}: IGNORED must include ${dir}`);
    }
    assert.equal(blobId(Buffer.from(c.input.blob.text, "utf8")), c.input.blob.sha1, `${c.id}: blobId`);
  }
});

const hasSessionsProgram =
  (Boolean(process.env.STILLFAIL_PION_READER) && existsSync(process.env.STILLFAIL_PION_READER!)) ||
  (Boolean(process.env.STILLFAIL_MB_READER) && existsSync(process.env.STILLFAIL_MB_READER!));

test(
  "golden-corpus live --sessions parser parity (pion/station or mb) on agy ACP, cursor, and dsh streams",
  { skip: !hasSessionsProgram || process.platform === "win32" ? "STILLFAIL_PION_READER / STILLFAIL_MB_READER not configured in env" : false },
  async () => {
    const { throughProgram } = await import("../runtime-program.ts");
    const agyCases = loadCorpusJsonl(join(CORPUS_DIR, "agy-acp.jsonl")).filter((c) => c.kind === "acp-stream");
    const acpFlat: Json[] = [];
    for (const c of agyCases) {
      acpFlat.push({ $new: { flavor: c.input.flavor, kept: c.input.kept } });
      acpFlat.push({ $session: c.input.session });
      acpFlat.push(...c.input.steps);
    }
    await throughProgram("acp", acpFlat);

    const dshCases = loadCorpusJsonl(join(CORPUS_DIR, "dsh.jsonl"));
    const dshFlat: Json[] = [];
    for (const c of dshCases) {
      dshFlat.push({ $new: {} });
      dshFlat.push(...c.input.steps);
    }
    await throughProgram("dsh", dshFlat);

    const cursorCases = loadCorpusJsonl(join(CORPUS_DIR, "cursor-copilot.jsonl"));
    const cursorFlat: Json[] = [];
    for (const c of cursorCases) {
      cursorFlat.push({ $new: {} });
      cursorFlat.push(...c.input.steps);
    }
    await throughProgram("cursor", cursorFlat);
  },
);

