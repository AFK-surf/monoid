// Real-machine E2E test for `stillfail-station-pion` native hooks/TUI subcommands:
// 1. `repo-rules-hook`: nested AGENTS.md/CLAUDE.md/.claude/CLAUDE.md, dedup state persistence,
//    compaction reset, >128KB stdin payload, invalid/empty JSON, outside-repo path, missing file,
//    STILLFAIL_REPO_RULES=0, Antigravity PostToolUse -> PostInvocation flow, umask, pagination,
//    negative mtime, and legacy `.mjs` argv dispatch.
// 2. `subagent-hook`: speaking tool refusal, main-agent passthrough, slack_api write prefix match
//    vs read-only passthrough, empty writes_csv, invalid/empty JSON, and legacy `.mjs` argv dispatch.
// 3. `claude-tui hook`: SessionStart, UserPromptSubmit (<pasted_content> unwrap + SHA-256 digest),
//    StopFailure 1500-char truncation, subagent/session filtering, and bridge refusal error.
// 4. `claude-tui mcp`: HTTP POST headers/body, tools/list -> ToolsListed hook notify,
//    HTTP 500 -> JSON-RPC -32603 error frame, notifications/cancelled abort, invalid JSON exit 1,
//    no-id notification across stdin EOF, and 17 MiB single-line frame.
// 5. `claude-tui` bridge (`run` mode): --settings & --mcp-config rewriting, full turn over real
//    local HTTP MCP server + fake runner + real `hook`/`mcp` sub-invocations (native & legacy `.mjs`
//    argv), clean exit, and zero orphan processes.
// 6. `agy-stop-hook`: native and legacy `.mjs` argv dispatch, per-conversationId isolation,
//    unset STILLFAIL_AGY_STATE_DIR, and malformed/unsafe payload handling.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const legacyRepoRulesArg = join(root, "station/assets/agents/repo-rules-hook.mjs");
const legacySubagentArg = join(root, "station/assets/agents/subagent-hook.mjs");
const legacyClaudeTuiArg = join(root, "station/assets/agents/claude-tui.mjs");
const legacyAgyStopArg = join(root, "station/assets/agents/agy-stop-hook.mjs");

const dirs: string[] = [];
const stateFiles: string[] = [];
const servers: Array<HttpServer | NetServer> = [];
const children: ChildProcess[] = [];

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pion-hooks-tui-e2e-${tag}-`));
  dirs.push(dir);
  return dir;
}

function trackRuleState(who: string): string {
  const p = join(tmpdir(), "stillfail-repo-rules", `${who}.json`);
  stateFiles.push(p);
  return p;
}

after(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      try { c.kill("SIGKILL"); } catch {}
    }
  }
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const f of stateFiles.splice(0)) {
    rmSync(f, { force: true });
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function resolvePionBinary(): string {
  const envBin = process.env.STILLFAIL_STATION_PION;
  if (envBin && existsSync(envBin)) return envBin;
  const target = process.platform === "darwin" ? "darwin-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const out = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  if (!existsSync(out)) {
    execFileSync("bash", [join(root, "pion/station-host/scripts/build.sh"), target, out], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return out;
}

function runSyncWithInput(
  bin: string,
  args: string[],
  input: string,
  env: Record<string, string | undefined> = {},
  cwd: string = root,
): SpawnSyncReturns<string> {
  return spawnSync(bin, args, {
    cwd,
    input,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
}

interface AsyncRunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runAsyncWithInput(
  bin: string,
  args: string[],
  input: string,
  env: Record<string, string | undefined> = {},
  cwd: string = root,
): Promise<AsyncRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    children.push(child);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`command timed out: ${bin} ${args.join(" ")}`));
    }, 20_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        status: code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    child.stdin?.end(input);
  });
}

async function startHookTcpServer(replyText: string = "ok\n"): Promise<{
  port: number;
  received: string[];
  close: () => Promise<void>;
}> {
  const received: string[] = [];
  const server = createNetServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      if (buf.includes("\n")) {
        received.push(buf.trim());
        socket.end(replyText);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("1. repo-rules-hook: nested rules, dedup, compact, large stdin, errors, agy, umask, pagination, negative mtime, and legacy .mjs dispatch", () => {
  const bin = resolvePionBinary();
  const base = freshDir("repo-rules");
  const repo = join(base, "repo");
  const mid = join(repo, "apps");
  const leaf = join(mid, "web");
  const outside = join(base, "outside");

  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(leaf, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "# Root Rules\nAlways check root rules.\n");
  writeFileSync(join(mid, "CLAUDE.md"), "# Apps Rules\nFollow apps rules.\n");
  writeFileSync(join(leaf, "AGENTS.md"), "# Web Rules\nFollow web rules.\n");
  writeFileSync(join(leaf, "CLAUDE.md"), "@AGENTS.md\n");
  const targetFile = join(leaf, "index.ts");
  writeFileSync(targetFile, "export const x = 1;\n");
  const outsideFile = join(outside, "note.txt");
  writeFileSync(outsideFile, "outside repo\n");

  const stamp = `${process.pid}-${Date.now()}`;
  const sidPion = `e2e-rr-pion-${stamp}`;
  const sidPionMjs = `e2e-rr-pion-mjs-${stamp}`;
  const statePion = trackRuleState(`${sidPion}-main`);
  trackRuleState(`${sidPionMjs}-main`);

  // (a) First trigger on nested file: root AGENTS.md + mid CLAUDE.md + leaf AGENTS.md
  const payload = (sid: string, filePath: string, extra?: Record<string, unknown>) =>
    JSON.stringify({
      hook_event_name: "PostToolUse",
      session_id: sid,
      cwd: repo,
      tool_input: { file_path: filePath },
      ...extra,
    });

  const p1 = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidPion, targetFile), {}, repo);
  const p1Mjs = runSyncWithInput(bin, [legacyRepoRulesArg], payload(sidPionMjs, targetFile), {}, repo);
  assert.equal(p1.status, 0, p1.stderr);
  assert.equal(p1Mjs.status, 0, p1Mjs.stderr);
  assert.equal(p1Mjs.stdout, p1.stdout, ".mjs path invocation must match native subcommand byte-for-byte");
  assert.ok(p1.stdout.includes("Root Rules") && p1.stdout.includes("Apps Rules") && p1.stdout.includes("Web Rules"));
  assert.ok(existsSync(statePion), "Pion state file should exist");

  // (b) Second trigger on same session: deduplicated (empty stdout)
  const p2 = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidPion, targetFile), {}, repo);
  assert.equal(p2.status, 0);
  assert.equal(p2.stdout, "", "second trigger must be deduplicated");

  // (c) SessionStart compact resets state; subsequent trigger re-injects rules
  const compactPayload = (sid: string) =>
    JSON.stringify({ hook_event_name: "SessionStart", source: "compact", session_id: sid, cwd: repo });
  const pc = runSyncWithInput(bin, ["repo-rules-hook"], compactPayload(sidPion), {}, repo);
  assert.equal(pc.status, 0);
  assert.equal(pc.stdout, "");
  assert.ok(!existsSync(statePion), "compact must remove Pion state file");

  const p3 = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidPion, targetFile), {}, repo);
  assert.equal(p3.status, 0);
  assert.equal(p3.stdout, p1.stdout, "post-compact re-injection must match first injection");

  // (d) Large JSON payload (>128 KB) must not be truncated
  const sidLargePion = `e2e-rr-large-p-${stamp}`;
  trackRuleState(`${sidLargePion}-main`);
  const bigBlob = "x".repeat(140_000);
  const pl = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidLargePion, targetFile, { big: bigBlob }), {}, repo);
  assert.equal(pl.status, 0, pl.stderr);
  assert.equal(pl.stdout, p1.stdout, ">128KB stdin payload must inject identical rules");

  // (e) Missing file inside repo climbs to nearest existing dir
  const sidMissPion = `e2e-rr-miss-p-${stamp}`;
  trackRuleState(`${sidMissPion}-main`);
  const missingPath = join(leaf, "does-not-exist", "deep", "file.ts");
  const pm = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidMissPion, missingPath), {}, repo);
  assert.equal(pm.status, 0);
  assert.equal(pm.stdout, p1.stdout, "missing nested file must climb to nearest existing dir");

  // (f) Path outside git repository -> empty stdout
  const sidOutPion = `e2e-rr-out-p-${stamp}`;
  trackRuleState(`${sidOutPion}-main`);
  const po = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidOutPion, outsideFile), {}, outside);
  assert.equal(po.status, 0);
  assert.equal(po.stdout, "");

  // (g) Invalid JSON & empty stdin -> empty stdout, exit 0
  for (const bad of ["", "{not valid json", "   "]) {
    const pb = runSyncWithInput(bin, ["repo-rules-hook"], bad);
    assert.equal(pb.status, 0);
    assert.equal(pb.stdout, "");
  }

  // (h) STILLFAIL_REPO_RULES=0 disables injection
  const pd = runSyncWithInput(bin, ["repo-rules-hook"], payload(sidPion, targetFile), { STILLFAIL_REPO_RULES: "0" }, repo);
  assert.equal(pd.status, 0);
  assert.equal(pd.stdout, "");

  // (i) Antigravity CLI two-phase PostToolUse -> PostInvocation
  const agyPion = `e2e-rr-agy-p-${stamp}`;
  trackRuleState(`agy-${agyPion}-main`);
  const agyPostTool = (cid: string) =>
    JSON.stringify({ hookEventName: "PostToolUse", conversationId: cid, cwd: repo, toolCall: { args: { Path: targetFile } } });
  const agyPostInv = (cid: string) =>
    JSON.stringify({ hookEventName: "PostInvocation", conversationId: cid, cwd: repo });

  const pa1 = runSyncWithInput(bin, ["repo-rules-hook"], agyPostTool(agyPion), {}, repo);
  assert.equal(pa1.status, 0);
  assert.equal(pa1.stdout, "{}");
  const agyMark = (cid: string) => join(tmpdir(), "stillfail-repo-rules", "agy-waiting", `agy-${cid}-main`);
  stateFiles.push(agyMark(agyPion));
  assert.equal(existsSync(agyMark(agyPion)), true);

  const pa2 = runSyncWithInput(bin, ["repo-rules-hook"], agyPostInv(agyPion), {}, repo);
  assert.equal(pa2.status, 0);
  const inv = JSON.parse(pa2.stdout) as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> };
  assert.ok(inv.injectSteps[0]!.systemMessage.systemMessage.includes("Root Rules"));
  assert.equal(existsSync(agyMark(agyPion)), false);

  // (j) State file respects process umask on create (077 -> 0600) and preserves mode on update under umask 022
  if (process.platform !== "win32") {
    const sub2 = join(repo, "sub2");
    mkdirSync(sub2, { recursive: true });
    writeFileSync(join(sub2, "AGENTS.md"), "# Sub2 Rules\nFollow sub2.\n");
    const sub2File = join(sub2, "a.ts");
    writeFileSync(sub2File, "export const y = 2;\n");

    const sidUmaskPion = `e2e-rr-umask-p-${stamp}`;
    const stUmaskPion = trackRuleState(`${sidUmaskPion}-main`);
    const pu = runSyncWithInput("sh", ["-c", 'umask 077 && exec "$@"', "_", bin, "repo-rules-hook"], payload(sidUmaskPion, targetFile), {}, repo);
    assert.equal(pu.status, 0, pu.stderr);
    assert.equal(statSync(stUmaskPion).mode & 0o777, 0o600, "Pion state file under umask 077 must be 0600");

    const pu2 = runSyncWithInput("sh", ["-c", 'umask 022 && exec "$@"', "_", bin, "repo-rules-hook"], payload(sidUmaskPion, sub2File), {}, repo);
    assert.equal(pu2.status, 0, pu2.stderr);
    assert.ok(pu2.stdout.includes("Sub2 Rules"));
    assert.equal(statSync(stUmaskPion).mode & 0o777, 0o600, "Pion update under umask 022 must preserve 0600");

    // Pre-existing symlink at state file path must NOT inherit symlink's 0777 mode
    const sidSymPion = `e2e-rr-sym-p-${stamp}`;
    const stSymPion = trackRuleState(`${sidSymPion}-main`);
    const dummyTarget = join(base, "dummy-state-target.json");
    writeFileSync(dummyTarget, "{}");
    symlinkSync(dummyTarget, stSymPion);
    const psym = runSyncWithInput("sh", ["-c", 'umask 077 && exec "$@"', "_", bin, "repo-rules-hook"], payload(sidSymPion, targetFile), {}, repo);
    assert.equal(psym.status, 0, psym.stderr);
    assert.ok(lstatSync(stSymPion).isFile(), "atomic write must replace pre-existing symlink with a regular file");
    assert.equal(statSync(stSymPion).mode & 0o777, 0o600, "pre-existing symlink state file must honor umask 077 (0600), never 0777");
  }

  // (k) Pagination on a long (>20 KB) AGENTS.md reads all 3 pages to completion
  const longRepo = join(base, "long-repo");
  mkdirSync(join(longRepo, ".git"), { recursive: true });
  const longLines: string[] = [];
  for (let i = 1; i <= 260; i++) {
    longLines.push(`- Rule item ${String(i).padStart(3, "0")}: ${"R".repeat(72)}`);
  }
  writeFileSync(join(longRepo, "AGENTS.md"), `# Long Rules\n\n${longLines.join("\n")}\n`);
  const longTarget = join(longRepo, "main.ts");
  writeFileSync(longTarget, "export const z = 3;\n");

  const sidAlt = `e2e-rr-alt-${stamp}`;
  trackRuleState(`${sidAlt}-main`);
  const altPayload = JSON.stringify({
    hook_event_name: "PostToolUse",
    session_id: sidAlt,
    cwd: longRepo,
    tool_input: { file_path: longTarget },
  });

  const alt1 = runSyncWithInput(bin, ["repo-rules-hook"], altPayload, {}, longRepo);
  const alt2 = runSyncWithInput(bin, ["repo-rules-hook"], altPayload, {}, longRepo);
  const alt3 = runSyncWithInput(bin, ["repo-rules-hook"], altPayload, {}, longRepo);
  const alt4 = runSyncWithInput(bin, ["repo-rules-hook"], altPayload, {}, longRepo);
  assert.equal(alt1.status, 0, alt1.stderr);
  assert.equal(alt2.status, 0, alt2.stderr);
  assert.equal(alt3.status, 0, alt3.stderr);
  assert.equal(alt4.status, 0, alt4.stderr);
  const ctx1 = (JSON.parse(alt1.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  const ctx2 = (JSON.parse(alt2.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  const ctx3 = (JSON.parse(alt3.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.ok(ctx1.includes("lines 1 to "), "page 1 starts at line 1");
  assert.ok(!ctx2.includes("lines 1 to "), "page 2 continues pagination");
  assert.ok(ctx2.includes("[more of this file follows after your next tool call]"), "page 2 has more");
  assert.ok(ctx3.includes("the last of it"), "page 3 finishes the last page");
  assert.equal(alt4.stdout, "", "page 4 sees complete file");

  // (l) Pre-1970 negative mtime (-0.5s = -500ms)
  const negRepo = join(base, "neg-mtime-repo");
  mkdirSync(join(negRepo, ".git"), { recursive: true });
  const negRule = join(negRepo, "AGENTS.md");
  writeFileSync(negRule, "# Pre-1970 Rules\nNegative mtime must still inject.\n");
  utimesSync(negRule, new Date(-500), new Date(-500));
  assert.equal(statSync(negRule).mtimeMs, -500, "utimesSync with Date(-500) must set real pre-1970 mtimeMs = -500");
  const negTarget = join(negRepo, "index.ts");
  writeFileSync(negTarget, "export const neg = true;\n");

  const sidNegPion = `e2e-rr-neg-p-${stamp}`;
  const stNegPion = trackRuleState(`${sidNegPion}-main`);
  const negPayload = (sid: string) =>
    JSON.stringify({
      hook_event_name: "PostToolUse",
      session_id: sid,
      cwd: negRepo,
      tool_input: { file_path: negTarget },
    });

  const pn1 = runSyncWithInput(bin, ["repo-rules-hook"], negPayload(sidNegPion), {}, negRepo);
  assert.equal(pn1.status, 0, pn1.stderr);
  assert.ok(pn1.stdout.includes("Pre-1970 Rules"), "negative pre-1970 mtime rule file must be injected");
  assert.ok(existsSync(stNegPion), "Pion negative-mtime state file should exist");

  const pn2 = runSyncWithInput(bin, ["repo-rules-hook"], negPayload(sidNegPion), {}, negRepo);
  assert.equal(pn2.status, 0, pn2.stderr);
  assert.equal(pn2.stdout, "", "second trigger with negative mtime must be deduplicated");
});

test("2. subagent-hook: speaking tools, slack_api writes/reads, main agent, invalid JSON, and legacy .mjs dispatch", () => {
  const bin = resolvePionBinary();
  const writesCsv = "chat.,reactions.,files.upload,pins.";

  const cases: Array<{ name: string; extraArgs: string[]; input: string; expectDeny: boolean }> = [
    {
      name: "subagent speaking tool refused",
      extraArgs: [writesCsv],
      input: JSON.stringify({ agent_id: "sub-1", tool_name: "mcp__stillfail__chat_post", tool_input: { text: "hi" } }),
      expectDeny: true,
    },
    {
      name: "main agent without agent_id allowed",
      extraArgs: [writesCsv],
      input: JSON.stringify({ tool_name: "mcp__stillfail__chat_post", tool_input: { text: "hi" } }),
      expectDeny: false,
    },
    {
      name: "main agent with empty agent_id allowed",
      extraArgs: [writesCsv],
      input: JSON.stringify({ agent_id: "", tool_name: "mcp__stillfail__chat_post" }),
      expectDeny: false,
    },
    {
      name: "subagent slack_api write refused",
      extraArgs: [writesCsv],
      input: JSON.stringify({
        agent_id: "sub-2",
        tool_name: "mcp__stillfail__slack_api",
        tool_input: { method: "  chat.postMessage  " },
      }),
      expectDeny: true,
    },
    {
      name: "subagent slack_api read-only allowed",
      extraArgs: [writesCsv],
      input: JSON.stringify({
        agent_id: "sub-2",
        tool_name: "mcp__stillfail__slack_api",
        tool_input: { method: "conversations.history" },
      }),
      expectDeny: false,
    },
    {
      name: "subagent slack_api with no writes_csv allowed",
      extraArgs: [],
      input: JSON.stringify({
        agent_id: "sub-3",
        tool_name: "mcp__stillfail__slack_api",
        tool_input: { method: "chat.postMessage" },
      }),
      expectDeny: false,
    },
    {
      name: "invalid JSON allowed",
      extraArgs: [writesCsv],
      input: "{broken",
      expectDeny: false,
    },
    {
      name: "empty stdin allowed",
      extraArgs: [writesCsv],
      input: "",
      expectDeny: false,
    },
  ];

  for (const tc of cases) {
    const pr = runSyncWithInput(bin, ["subagent-hook", ...tc.extraArgs], tc.input);
    const prMjs = runSyncWithInput(bin, [legacySubagentArg, ...tc.extraArgs], tc.input);
    assert.equal(pr.status, 0, `${tc.name}: exit code mismatch`);
    assert.equal(prMjs.status, 0, `${tc.name} (.mjs): exit code mismatch`);
    assert.equal(prMjs.stdout, pr.stdout, `${tc.name} (.mjs): stdout must match native subcommand`);
    if (tc.expectDeny) {
      assert.equal(JSON.parse(pr.stdout).hookSpecificOutput.permissionDecision, "deny", tc.name);
    } else {
      assert.equal(pr.stdout, "", tc.name);
    }
  }
});

test("3. claude-tui hook: SessionStart, UserPromptSubmit digest, StopFailure truncation, filtering, and refusal", async () => {
  const bin = resolvePionBinary();
  const okSrv = await startHookTcpServer("ok\n");
  const env = {
    STILLFAIL_RUNTIME_SESSION_ID: "rt-sess-42",
    STILLFAIL_TUI_KEY: "tui-secret-key",
    STILLFAIL_TUI_PORT: String(okSrv.port),
  };

  const longErr = "E".repeat(1650);
  const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
  const hookPayloads = [
    JSON.stringify({ session_id: "rt-sess-42", hook_event_name: "SessionStart" }),
    JSON.stringify({
      session_id: "rt-sess-42",
      hook_event_name: "UserPromptSubmit",
      prompt: '<pasted_content id="p-1">\nhello from paste\nline 2\n</pasted_content>',
    }),
    // FB-273: Claude Code 2.1.358 wrapper (\n\n + closing id + trailing \n)
    JSON.stringify({
      session_id: "rt-sess-42",
      hook_event_name: "UserPromptSubmit",
      prompt: '\n\n<pasted_content id="92b1">\n<station_message>\nline 1\nline 2\n</station_message>\n</pasted_content id="92b1">\n',
    }),
    // FB-273: 2.1.358 wrapper with extra open attrs + inner escaped <pasted_content> tags + word boundary
    JSON.stringify({
      session_id: "rt-sess-42",
      hook_event_name: "UserPromptSubmit",
      prompt: '\n\n<pasted_content id="92b1" path="/tmp/paste.txt">\n<station_message>\n<\\pasted_content id="dead">\n<\\/pasted_content>\n<\\PASTED_CONTENT>\n<pasted_content_other>\n</station_message>\n</pasted_content id="92b1">\n',
    }),
    // FB-273: Mismatched open/close ids must NOT be stripped
    JSON.stringify({
      session_id: "rt-sess-42",
      hook_event_name: "UserPromptSubmit",
      prompt: '<pasted_content id="92b1">\nhello\n</pasted_content id="other">',
    }),
    JSON.stringify({
      session_id: "rt-sess-42",
      hook_event_name: "StopFailure",
      error_details: longErr,
    }),
    // Filtered out: subagent & mismatched session
    JSON.stringify({ session_id: "rt-sess-42", agent_id: "sub-9", hook_event_name: "Stop" }),
    JSON.stringify({ session_id: "other-sess", hook_event_name: "Stop" }),
  ];

  const pionEvents: string[] = [];
  for (const p of hookPayloads) {
    const before = okSrv.received.length;
    const r = await runAsyncWithInput(bin, ["claude-tui", "hook"], p, env);
    assert.equal(r.status, 0, r.stderr);
    if (okSrv.received.length > before) pionEvents.push(okSrv.received[okSrv.received.length - 1]!);
  }

  assert.equal(pionEvents.length, 6, "expected 6 forwarded hook events");
  assert.equal(
    (JSON.parse(pionEvents[2]!) as { prompt: string }).prompt,
    sha256("<station_message>\nline 1\nline 2\n</station_message>"),
    "2.1.358 pasted_content wrapper must unwrap to exact inner digest",
  );
  assert.equal(
    (JSON.parse(pionEvents[3]!) as { prompt: string }).prompt,
    sha256('<station_message>\n<pasted_content id="dead">\n</pasted_content>\n<PASTED_CONTENT>\n<pasted_content_other>\n</station_message>'),
    "2.1.358 inner escaped pasted_content tags must normalize idempotently while keeping word boundary",
  );
  assert.equal(
    (JSON.parse(pionEvents[4]!) as { prompt: string }).prompt,
    sha256('<pasted_content id="92b1">\nhello\n</pasted_content id="other">'),
    "mismatched open/close pasted_content ids must not be stripped",
  );
  assert.equal((JSON.parse(pionEvents[5]!) as { error: string }).error.length, 1500, "StopFailure truncated to 1500 chars");

  // Bridge refusal -> non-zero exit
  const badSrv = await startHookTcpServer("nope\n");
  const badEnv = { ...env, STILLFAIL_TUI_PORT: String(badSrv.port) };
  const pBad = await runAsyncWithInput(bin, ["claude-tui", "hook"], hookPayloads[0]!, badEnv);
  assert.notEqual(pBad.status, 0);
  assert.ok(pBad.stderr.includes("Claude TUI bridge refused its hook"));
});

test("4. claude-tui mcp: HTTP headers/body, tools/list -> ToolsListed, HTTP 500, cancel, invalid JSON exit 1, no-id notif on EOF, and 17 MiB line", async () => {
  const bin = resolvePionBinary();
  const hookSrv = await startHookTcpServer("ok\n");
  const seenAuth: string[] = [];
  const seenContentType: string[] = [];
  let completedNotifs = 0;

  const mcpSrv = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    seenContentType.push(String(req.headers["content-type"] ?? ""));
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(raw) as { id?: unknown; method?: string; params?: { blob?: string } };
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "chat_post" }] } }));
      } else if (body.method === "tools/fail") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
      } else if (body.method === "tools/slow") {
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
      } else if (body.method === "notifications/initialized") {
        setTimeout(() => {
          completedNotifs += 1;
          res.writeHead(202, { "content-type": "application/json" });
          res.end("");
        }, 40);
      } else if (body.method === "tools/big") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { len: body.params?.blob?.length ?? 0 } }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }));
      }
    });
  });
  servers.push(mcpSrv);
  await new Promise<void>((resolve, reject) => mcpSrv.once("error", reject).listen(0, "127.0.0.1", resolve));
  const mcpUrl = `http://127.0.0.1:${(mcpSrv.address() as AddressInfo).port}/mcp`;

  const env = {
    STILLFAIL_MCP_TOKEN: "tok-mcp-secret",
    STILLFAIL_TUI_KEY: "tui-mcp-key",
    STILLFAIL_TUI_PORT: String(hookSrv.port),
  };

  const stdinLines = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/fail" }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/slow" }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }),
  ].join("\n") + "\n";

  // Keep stdin open until expected reply count arrives, since stdin EOF aborts in-flight id requests.
  function runMcpSession(cmd: string, args: string[], payload: string, expectLines: number): Promise<AsyncRunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...env },
      });
      children.push(child);
      let stdout = "";
      let stderr = "";
      let ended = false;
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error(`mcp session timed out: ${cmd} ${args.join(" ")} (stdout_len=${stdout.length})`));
      }, 30_000);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
        const lines = stdout.split("\n").filter((l) => l.length > 0);
        if (!ended && lines.length >= expectLines) {
          ended = true;
          child.stdin?.end();
        }
      });
      child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ status: code, signal, stdout, stderr });
      });
      if (expectLines === 0) {
        child.stdin?.end(payload);
      } else {
        child.stdin?.write(payload);
      }
    });
  }

  const hooksBeforePion = hookSrv.received.length;
  const pRes = await runMcpSession(bin, ["claude-tui", "mcp", mcpUrl], stdinLines, 2);
  const pionHookNotify = hookSrv.received.slice(hooksBeforePion);

  assert.equal(pRes.status, 0, pRes.stderr);
  const sortById = (s: string) =>
    s.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result?: unknown; error?: { code: number } }).sort((a, b) => a.id - b.id);
  const frames = sortById(pRes.stdout);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "chat_post" }] } });
  assert.equal(frames[1]!.id, 2);
  assert.equal(frames[1]!.error?.code, -32603);
  assert.equal(pionHookNotify.length, 1);
  assert.deepEqual(JSON.parse(pionHookNotify[0]!), { key: "tui-mcp-key", event: "ToolsListed" });
  assert.ok(seenAuth.every((a) => a === "Bearer tok-mcp-secret"), "every MCP request must send Bearer token");
  assert.ok(seenContentType.every((c) => c === "application/json"), "every MCP request must send application/json");

  // Invalid JSON line -> exits 1 with stderr output
  const pBad = await runAsyncWithInput(bin, ["claude-tui", "mcp", mcpUrl], "{broken\n", env);
  assert.equal(pBad.status, 1, "Pion mcp invalid JSON must exit 1");
  assert.ok(pBad.stderr.length > 0, "Pion mcp invalid JSON must write stderr");

  // No-id notification survives immediate stdin EOF until server responds (202)
  const notifLine = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n";
  const beforeNotifs = completedNotifs;
  const pNotif = await runMcpSession(bin, ["claude-tui", "mcp", mcpUrl], notifLine, 0);
  assert.equal(pNotif.status, 0, pNotif.stderr);
  assert.equal(completedNotifs, beforeNotifs + 1, "Pion must complete no-id notifications across stdin EOF");

  // 17 MiB single-line MCP frame (>16 MiB) passes cleanly
  const bigLen = 17 * 1024 * 1024;
  const bigLine = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/big", params: { blob: "A".repeat(bigLen) } }) + "\n";
  const pBig = await runMcpSession(bin, ["claude-tui", "mcp", mcpUrl], bigLine, 1);
  assert.equal(pBig.status, 0, pBig.stderr);
  assert.deepEqual(JSON.parse(pBig.stdout.trim()), { jsonrpc: "2.0", id: 99, result: { len: bigLen } });
});

test("5. claude-tui bridge (run mode): real Node argv + empty cwd (native & .mjs), causal Stop & StopFailure, stderr passthrough, zero orphans", async () => {
  const bin = resolvePionBinary();
  const dir = freshDir("tui-bridge");
  const emptyCwd = freshDir("tui-empty-cwd");

  // Real local HTTP MCP server returning tools/list.
  const mcpSrv = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "chat_post" }] } }));
    });
  });
  servers.push(mcpSrv);
  await new Promise<void>((resolve, reject) => mcpSrv.once("error", reject).listen(0, "127.0.0.1", resolve));
  const mcpUrl = `http://127.0.0.1:${(mcpSrv.address() as AddressInfo).port}/mcp`;

  // Fake runner script:
  // - Emits a stderr probe line (verifying relay stderr passthrough)
  // - Calls the rewritten stdio MCP command keeping stdin open until tools/list reply arrives (ensuring ToolsListed)
  // - Calls the rewritten SessionStart hook
  // - Reads the bracketed paste, records exact pasted content, calls UserPromptSubmit + Stop (or StopFailure)
  // - Waits for stdin EOF before exiting 0
  const fakeRunner = join(dir, "fake-runner.mjs");
  writeFileSync(
    fakeRunner,
    `#!${process.execPath}
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

process.stderr.write("relay-stderr-probe\\n");
const args = process.argv.slice(2);
const reportFile = process.env.FAKE_REPORT_FILE;
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
const mcpConfig = JSON.parse(args[args.indexOf("--mcp-config") + 1]);
const hookCmd = settings.hooks.SessionStart[0].hooks[0];
const mcpCmd = mcpConfig.mcpServers.stillfail;
const report = {
  pid: process.pid,
  argv0: args[0],
  argv1: args[1],
  settings,
  mcpConfig,
  pasted: "",
  steps: [],
};
function save() {
  writeFileSync(reportFile, JSON.stringify(report));
}
save();

function runHook(payload) {
  const r = spawnSync(hookCmd.command, hookCmd.args, {
    cwd: process.env.FAKE_CALLBACK_CWD || process.cwd(),
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: process.env,
    timeout: 10000,
  });
  if (r.status !== 0) {
    process.stderr.write("hook failed (" + r.status + "): " + r.stderr + "\\n");
    process.exit(11);
  }
}

function callToolsList() {
  return new Promise((resolve, reject) => {
    const p = spawn(mcpCmd.command, mcpCmd.args, {
      cwd: process.env.FAKE_CALLBACK_CWD || process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let out = "";
    let err = "";
    let closed = false;
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (c) => {
      out += c;
      if (!closed && out.includes("\\n")) {
        closed = true;
        // Wait briefly for ToolsListed local hook write, then close MCP stdin cleanly
        setTimeout(() => p.stdin.end(), 20);
      }
    });
    p.stderr.on("data", (c) => { err += c; });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) reject(new Error("mcp failed (" + code + "): " + err));
      else resolve(out);
    });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\\n");
  });
}

await callToolsList();
report.steps.push("tools_listed");
runHook({ session_id: process.env.STILLFAIL_RUNTIME_SESSION_ID, hook_event_name: "SessionStart" });
report.steps.push("session_start");
save();

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const start = buf.indexOf("\\x1b[200~");
  const end = buf.indexOf("\\x1b[201~\\r");
  if (start >= 0 && end > start) {
    const pasted = buf.slice(start + 6, end);
    buf = buf.slice(end + 7);
    report.pasted = pasted;
    const hookPrompt = process.env.FAKE_PASTE_21358 === "1"
      ? "\\n\\n<pasted_content id=\\"92b1\\">\\n" + pasted.replace(/<(\\/?pasted_content\\b)/gi, "<\\\\$1") + "\\n</pasted_content id=\\"92b1\\">\\n"
      : pasted;
    runHook({ session_id: process.env.STILLFAIL_RUNTIME_SESSION_ID, hook_event_name: "UserPromptSubmit", prompt: hookPrompt });
    report.steps.push("user_prompt_submit");
    if (process.env.FAKE_STOP_FAILURE === "1") {
      runHook({
        session_id: process.env.STILLFAIL_RUNTIME_SESSION_ID,
        hook_event_name: "StopFailure",
        error_details: "simulated API rate limit",
      });
      report.steps.push("stop_failure");
    } else {
      runHook({ session_id: process.env.STILLFAIL_RUNTIME_SESSION_ID, hook_event_name: "Stop" });
      report.steps.push("stop");
    }
    save();
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  chmodSync(fakeRunner, 0o755);

  const initialSettings = JSON.stringify({ hooks: {} });
  const initialMcp = JSON.stringify({ mcpServers: { stillfail: { type: "http", url: mcpUrl } } });
  const baseEnv = {
    STILLFAIL_RUNTIME_SESSION_ID: "tui-e2e-sess-1",
    STILLFAIL_MCP_TOKEN: "tok-bridge-1",
  };
  const turnInput = JSON.stringify({ type: "user", message: { content: [{ text: "hello pion tui" }] } }) + "\n";

  // Keep bridge stdin OPEN until BOTH init AND result frames arrive on stdout (proving result came
  // from Stop / StopFailure hook, never from early stdin EOF close()), then end stdin for clean exit.
  function runBridgeTurn(cmd: string, args: string[], extraEnv: Record<string, string>, spawnCwd: string = emptyCwd, inputLine: string = turnInput): Promise<AsyncRunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: spawnCwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...baseEnv, ...extraEnv },
      });
      children.push(child);
      let stdout = "";
      let stderr = "";
      let ended = false;
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error(`bridge timed out: ${cmd} ${args.join(" ")} (stdout=${stdout}, stderr=${stderr})`));
      }, 20_000);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
        const lines = stdout.split("\n").filter((l) => l.length > 0);
        if (!ended && lines.length >= 2) {
          ended = true;
          child.stdin?.end();
        }
      });
      child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ status: code, signal, stdout, stderr });
      });
      child.stdin?.write(inputLine);
    });
  }

  interface RunnerReport {
    pid: number;
    argv0: string;
    argv1: string;
    pasted: string;
    steps: string[];
    settings: { skipDangerousModePermissionPrompt: boolean; hooks: Record<string, Array<{ hooks: Array<{ command: string; args: string[] }> }>> };
    mcpConfig: { mcpServers: { stillfail: { type: string; command: string; args: string[] } } };
  }

  // (a) Normal Stop turn: Pion native (`claude-tui`) vs Pion legacy `.mjs` path
  const pionNativeReport = join(dir, "pion-native-report.json");
  const pionMjsReport = join(dir, "pion-mjs-report.json");

  const pNativeRes = await runBridgeTurn(
    bin,
    ["claude-tui", bin, fakeRunner, "/usr/bin/fake-claude", "--settings", initialSettings, "--mcp-config", initialMcp],
    { FAKE_REPORT_FILE: pionNativeReport },
  );
  const pMjsRes = await runBridgeTurn(
    bin,
    [legacyClaudeTuiArg, bin, fakeRunner, "/usr/bin/fake-claude", "--settings", initialSettings, "--mcp-config", initialMcp],
    { FAKE_REPORT_FILE: pionMjsReport },
  );

  assert.equal(pNativeRes.status, 0, `Pion native bridge stderr: ${pNativeRes.stderr}`);
  assert.equal(pMjsRes.status, 0, `Pion .mjs bridge stderr: ${pMjsRes.stderr}`);
  assert.equal(pMjsRes.stdout, pNativeRes.stdout, "Pion .mjs TUI bridge stdout must match native");
  assert.equal(
    pNativeRes.stdout,
    '{"type":"system","subtype":"init"}\n{"type":"result","is_error":false,"result":""}\n',
  );
  assert.ok(pNativeRes.stderr.includes("relay-stderr-probe"), "Pion bridge must forward relay stderr");

  const pr = JSON.parse(readFileSync(pionNativeReport, "utf8")) as RunnerReport;
  const pm = JSON.parse(readFileSync(pionMjsReport, "utf8")) as RunnerReport;

  assert.equal(pr.argv0, "--relay-pty");
  assert.equal(pr.argv1, "/usr/bin/fake-claude");
  assert.equal(pr.settings.skipDangerousModePermissionPrompt, true);
  assert.deepEqual(
    Object.keys(pr.settings.hooks).sort(),
    ["PostCompact", "PreCompact", "SessionStart", "Stop", "StopFailure", "UserPromptSubmit"],
  );
  assert.equal(pr.pasted, "<station_message>\nhello pion tui\n</station_message>");
  assert.deepEqual(pr.steps, ["tools_listed", "session_start", "user_prompt_submit", "stop"]);
  assert.deepEqual(pm.steps, ["tools_listed", "session_start", "user_prompt_submit", "stop"]);
  assert.equal(pr.mcpConfig.mcpServers.stillfail.type, "stdio");
  assert.deepEqual(pr.mcpConfig.mcpServers.stillfail.args, ["claude-tui", "mcp", mcpUrl]);
  assert.equal(pm.mcpConfig.mcpServers.stillfail.command, bin);
  assert.deepEqual(pm.mcpConfig.mcpServers.stillfail.args, [legacyClaudeTuiArg, "mcp", mcpUrl]);

  // (b) StopFailure turn emits `is_error: true` result frame
  const pionFailReport = join(dir, "pion-fail-report.json");
  const pFailRes = await runBridgeTurn(
    bin,
    ["claude-tui", bin, fakeRunner, "/usr/bin/fake-claude", "--settings", initialSettings, "--mcp-config", initialMcp],
    { FAKE_REPORT_FILE: pionFailReport, FAKE_STOP_FAILURE: "1" },
  );
  assert.equal(pFailRes.status, 0, pFailRes.stderr);
  assert.equal(
    pFailRes.stdout,
    '{"type":"system","subtype":"init"}\n{"type":"result","is_error":true,"result":"simulated API rate limit"}\n',
  );
  const pfr = JSON.parse(readFileSync(pionFailReport, "utf8")) as RunnerReport;
  assert.deepEqual(pfr.steps, ["tools_listed", "session_start", "user_prompt_submit", "stop_failure"]);

  // (c) Relative `./claude-tui.mjs` entry launched from `station/assets/agents`, with callbacks executed in `emptyCwd`
  const pionRelReport = join(dir, "pion-rel-report.json");
  const agentsDir = join(root, "station/assets/agents");
  const pRelRes = await runBridgeTurn(
    bin,
    ["./claude-tui.mjs", bin, fakeRunner, "/usr/bin/fake-claude", "--settings", initialSettings, "--mcp-config", initialMcp],
    { FAKE_REPORT_FILE: pionRelReport, FAKE_CALLBACK_CWD: emptyCwd },
    agentsDir,
  );
  assert.equal(pRelRes.status, 0, `Pion relative ./claude-tui.mjs stderr: ${pRelRes.stderr}`);
  assert.equal(pRelRes.stdout, pNativeRes.stdout, "relative ./claude-tui.mjs stdout must match native");
  const prel = JSON.parse(readFileSync(pionRelReport, "utf8")) as RunnerReport;
  assert.equal(prel.mcpConfig.mcpServers.stillfail.args[0], legacyClaudeTuiArg, "relative ./claude-tui.mjs must resolve to absolute script path");
  assert.deepEqual(prel.steps, ["tools_listed", "session_start", "user_prompt_submit", "stop"]);

  // (d) Symlinked `./claude-tui.mjs -> real/claude-tui.mjs` entry: mode dispatch keeps original argv[1]
  // while callbacks resolve to realpath (`.../real/claude-tui.mjs`) and execute cleanly from `emptyCwd`
  const symDir = freshDir("tui-symlink-entry");
  const realDir = join(symDir, "real");
  mkdirSync(realDir, { recursive: true });
  const targetV3 = join(realDir, "claude-tui.mjs");
  const linkEntry = join(symDir, "claude-tui.mjs");
  writeFileSync(targetV3, "// legacy placeholder\n");
  symlinkSync(targetV3, linkEntry);
  const pionSymReport = join(dir, "pion-sym-report.json");
  const pSymRes = await runBridgeTurn(
    bin,
    ["./claude-tui.mjs", bin, fakeRunner, "/usr/bin/fake-claude", "--settings", initialSettings, "--mcp-config", initialMcp],
    { FAKE_REPORT_FILE: pionSymReport, FAKE_CALLBACK_CWD: emptyCwd },
    symDir,
  );
  assert.equal(pSymRes.status, 0, `Pion symlink ./claude-tui.mjs -> real/claude-tui.mjs stderr: ${pSymRes.stderr}`);
  assert.equal(pSymRes.stdout, pNativeRes.stdout, "symlinked ./claude-tui.mjs stdout must match native");
  const psym = JSON.parse(readFileSync(pionSymReport, "utf8")) as RunnerReport;
  assert.equal(
    psym.mcpConfig.mcpServers.stillfail.args[0],
    realpathSync(targetV3),
    "symlinked ./claude-tui.mjs must rewrite callbacks to resolved realpath target",
  );
  assert.deepEqual(psym.steps, ["tools_listed", "session_start", "user_prompt_submit", "stop"]);

  // (e) FB-273: Claude Code 2.1.358 pasted_content wrapper + inner tag escape round-trip
  const paste21358Input = JSON.stringify({
    type: "user",
    message: {
      content: [{ text: 'check <pasted_content id="dead">\ninner\n</pasted_content>\n<PASTED_CONTENT>\n<pasted_content_other>' }],
    },
  }) + "\n";
  const pion21358Report = join(dir, "pion-21358-report.json");
  const p21358Res = await runBridgeTurn(
    bin,
    ["claude-tui", bin, fakeRunner, "/usr/bin/fake-claude", "--settings", initialSettings, "--mcp-config", initialMcp],
    { FAKE_REPORT_FILE: pion21358Report, FAKE_PASTE_21358: "1" },
    emptyCwd,
    paste21358Input,
  );
  assert.equal(p21358Res.status, 0, `Pion 2.1.358 bridge stderr: ${p21358Res.stderr}`);
  assert.equal(
    p21358Res.stdout,
    '{"type":"system","subtype":"init"}\n{"type":"result","is_error":false,"result":""}\n',
    "2.1.358 pasted_content round-trip must succeed without premature-stop error",
  );
  const p21358 = JSON.parse(readFileSync(pion21358Report, "utf8")) as RunnerReport;
  assert.deepEqual(p21358.steps, ["tools_listed", "session_start", "user_prompt_submit", "stop"]);

  // Verify zero orphan processes across all Pion runs.
  for (const pid of [pr.pid, pm.pid, pfr.pid, prel.pid, psym.pid, p21358.pid]) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") alive = false;
    }
    assert.equal(alive, false, `fake runner PID ${pid} must not remain as an orphan process`);
  }
});

test("6. agy-stop-hook: native subcommand and legacy .mjs path dispatch, per-conversationId isolation, and invalid payloads", () => {
  const bin = resolvePionBinary();
  const stateDir = freshDir("agy-stop-hook");
  const parent = "11111111-1111-4111-8111-111111111111";
  const child = "22222222-2222-4222-8222-222222222222";

  const r1 = runSyncWithInput(bin, ["agy-stop-hook"], JSON.stringify({ conversationId: parent, hookEventName: "Stop", fullyIdle: false }), { STILLFAIL_AGY_STATE_DIR: stateDir });
  assert.deepEqual([r1.status, r1.stdout, r1.stderr], [0, "{}", ""]);
  const p1 = JSON.parse(readFileSync(join(stateDir, `${parent}.json`), "utf8")) as { fullyIdle: boolean; at: number };
  assert.equal(p1.fullyIdle, false);
  assert.equal(typeof p1.at, "number");

  const r2 = runSyncWithInput(bin, [legacyAgyStopArg], JSON.stringify({ conversationId: child, hookEventName: "Stop", fullyIdle: true }), { STILLFAIL_AGY_STATE_DIR: stateDir });
  assert.deepEqual([r2.status, r2.stdout, r2.stderr], [0, "{}", ""]);
  assert.equal(JSON.parse(readFileSync(join(stateDir, `${parent}.json`), "utf8")).fullyIdle, false);
  assert.equal(JSON.parse(readFileSync(join(stateDir, `${child}.json`), "utf8")).fullyIdle, true);

  const ignoredDir = freshDir("agy-stop-ignored");
  const rUnset = runSyncWithInput(bin, ["agy-stop-hook"], JSON.stringify({ conversationId: "abc", hookEventName: "Stop", fullyIdle: false }), { STILLFAIL_AGY_STATE_DIR: undefined });
  assert.deepEqual([rUnset.status, rUnset.stdout, rUnset.stderr], [0, "{}", ""]);
  for (const bad of [
    "",
    "not-json",
    "null",
    JSON.stringify({ conversationId: "abc", hookEventName: "PostToolUse", fullyIdle: false }),
    JSON.stringify({ conversationId: "abc", hookEventName: "Stop" }),
    JSON.stringify({ conversationId: "abc", hookEventName: "Stop", fullyIdle: "false" }),
    JSON.stringify({ conversationId: "../escape", hookEventName: "Stop", fullyIdle: false }),
    JSON.stringify({ conversationId: "", hookEventName: "Stop", fullyIdle: false }),
  ]) {
    const rb = runSyncWithInput(bin, ["agy-stop-hook"], bad, { STILLFAIL_AGY_STATE_DIR: ignoredDir });
    assert.deepEqual([rb.status, rb.stdout, rb.stderr], [0, "{}", ""], bad);
  }
  assert.equal(readdirSync(ignoredDir).length, 0);
});
