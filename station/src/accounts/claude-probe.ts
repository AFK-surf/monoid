// What a Claude subscription signed in with a `claude setup-token` token is told of its allowance before any chat runs on
// it: such a token cannot read /api/oauth/usage (claude-token.ts), but Claude Code itself says the account's windows
// in a `rate_limit_event` as a turn runs. So a turn as short as one can be (a few hundred tokens of Haiku, no tools, no
// settings, nothing of any workspace) is run with the token by Claude Code's own `claude -p`, and that event is what
// it tells (accounts/index.ts `#tokenQuota` decides when).
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../agents/machine-logins.ts";
import { providerAccountRestricted } from "../agents/runtime.ts";
import { platform } from "../platform/index.ts";
import { childEgressEnv, wrapCgroupSpawn } from "../ops/agent-env.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { resolveCommandOrDesktop } from "../agents/desktop-apps.ts";

type Json = any;

/// What one probe came to: the frame's `rate_limit_info`; an explicit provider account restriction (`restricted`);
/// Claude Code ran and said none (`silent`); it did not end in time (`timeout`); or it failed (`failed`: not started,
/// or ended in an error, which may be its login refused).
export type ClaudeProbe = { told: Json } | { restricted: string } | { silent: true } | { timeout: true } | { failed: true };

/// The model it asks: the cheapest one every Claude subscription runs.
export const PROBE_MODEL = "claude-haiku-4-5-20251001";

const PROBE_TIMEOUT_MS = 60_000;
/// Tighter timeout for host self-verification probes triggered by outside pool `share.status` (stays well under 30 s mesh `ANSWER_MS`).
export const OUTSIDE_RESTRICTED_PROBE_TIMEOUT_MS = 18_000;

/// Inherited variables that would let it authenticate as something other than the token it is given (as the Claude
/// driver's own `SCRUBBED`, agents/claude.ts), and ones that would make it ask more than the probe.
const DROPPED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"];

/// Its arguments: one turn, its own short system prompt, no tools, MCP servers, settings, slash commands or session kept.
export const PROBE_ARGS = [
  "-p",
  "ok",
  "--model",
  PROBE_MODEL,
  "--effort",
  "low",
  "--system-prompt",
  "Reply only with ok.",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--tools",
  "",
  "--setting-sources",
  "",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--no-chrome",
  "--max-turns",
  "1",
];

/// The first `rate_limit_event`'s `rate_limit_info` of a run's stream-json lines; null where none says one.
export function probeTold(stdout: string): Json | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    try {
      const frame = JSON.parse(line);
      if (frame?.type === "rate_limit_event" && frame.rate_limit_info !== null && typeof frame.rate_limit_info === "object") return frame.rate_limit_info;
    } catch {
      // (a line cut short, or not a frame)
    }
  }
  return null;
}

/// Cleans a provider restriction message for storage/display (single line, <= 200 code points).
function cleanProbeReason(raw: string): string {
  const cleaned = raw.replace(/^\s*API Error:\s*/i, "").replace(/\s+/g, " ").trim();
  return [...cleaned].slice(0, 200).join("");
}

/// Scans `stdout` for an explicit provider account-restriction error in stream-json error frames
/// (`type === "result" && is_error === true` or `type === "error"`). Never inspects exit-0 normal replies.
export function probeFrameRestricted(stdout: string): string | null {
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let frame: Json;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame?.type === "result" && frame?.is_error === true) {
      const candidates = [
        typeof frame.result === "string" ? frame.result : "",
        typeof frame.error === "string" ? frame.error : typeof frame.error?.message === "string" ? frame.error.message : "",
      ];
      for (const msg of candidates) {
        if (msg.trim() !== "" && providerAccountRestricted(msg)) {
          const cleaned = cleanProbeReason(msg);
          if (cleaned !== "") return cleaned;
        }
      }
    } else if (frame?.type === "error") {
      const candidates = [
        typeof frame.error?.message === "string" ? frame.error.message : typeof frame.error === "string" ? frame.error : "",
        typeof frame.message === "string" ? frame.message : "",
      ];
      for (const msg of candidates) {
        if (msg.trim() !== "" && providerAccountRestricted(msg)) {
          const cleaned = cleanProbeReason(msg);
          if (cleaned !== "") return cleaned;
        }
      }
    }
  }
  return null;
}

function probeRawRestricted(stdout: string, stderr: string): string | null {
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith("{")) {
      try {
        const frame = JSON.parse(line);
        if (frame !== null && typeof frame === "object" && (frame.is_error === false || frame.type === "assistant")) continue;
      } catch {
        // non-JSON line; fall through to raw check
      }
    }
    if (providerAccountRestricted(line)) {
      const cleaned = cleanProbeReason(line);
      if (cleaned !== "") return cleaned;
    }
  }
  for (const rawLine of stderr.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (providerAccountRestricted(line)) {
      const cleaned = cleanProbeReason(line);
      if (cleaned !== "") return cleaned;
    }
  }
  return null;
}

/// Scans a probe's output for an explicit provider account-restriction error.
/// Checks error JSON frames (`type === "result" && is_error === true`, `type === "error"`) first; when `failed`
/// (non-zero exit, not timed out/killed), falls back to raw stdout/stderr lines while excluding `is_error: false` and
/// normal assistant frames so exit-0 model replies can never falsely trigger a restriction.
export function probeRestricted(stdout: string, stderr: string, failed: boolean): string | null {
  const fromFrame = probeFrameRestricted(stdout);
  if (fromFrame !== null) return fromFrame;
  return failed ? probeRawRestricted(stdout, stderr) : null;
}

/// Classifies a completed/timed-out probe using the unified 5-step priority shared with Pion `claude_probe`:
/// 1. Error JSON frame restriction (even if the process later timed out / was killed)
/// 2. Timeout/killed: preserve `told` if `rate_limit_event` was already emitted, else `timeout`
/// 3. Non-zero exit raw stdout/stderr fallback restriction
/// 4. `told` (`rate_limit_event`)
/// 5. `failed` on non-zero exit, `silent` on exit 0
export function classifyProbe(stdout: string, stderr: string, failed: boolean, killed: boolean): ClaudeProbe {
  const frameRestricted = probeFrameRestricted(stdout);
  if (frameRestricted !== null) return { restricted: frameRestricted };
  const told = probeTold(stdout);
  if (killed) return told !== null ? { told } : { timeout: true };
  if (failed) {
    const rawRestricted = probeRawRestricted(stdout, stderr);
    if (rawRestricted !== null) return { restricted: rawRestricted };
  }
  if (told !== null) return { told };
  return failed ? { failed: true } : { silent: true };
}

/// Runs the probe for the login in config directory `home` with its `token`, in `env` less what `DROPPED` names, in an
/// empty directory of its own (Claude Code reads a workspace's CLAUDE.md and git state into the turn otherwise). The
/// token is never in its arguments or what it logs.
export async function claudeProbe(
  env: Env,
  home: string,
  token: string,
  timeoutMs = PROBE_TIMEOUT_MS,
  profile?: { id: string; share?: unknown } | string,
): Promise<ClaudeProbe> {
  const base: Env = {};
  for (const [k, v] of Object.entries(env)) if (!DROPPED.includes(k) && v !== undefined) base[k] = v;
  let run: Env = { ...base, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_OAUTH_TOKEN: token, MAX_THINKING_TOKENS: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  try {
    run = await childEgressEnv(run, profile);
  } catch {
    return { failed: true };
  }
  run = await withShellCommand("claude", run);
  const dir = await mkdtemp(join(tmpdir(), "stillfail-claude-probe-"));
  try {
    const r = await platform.runnableSoon(await resolveCommandOrDesktop("claude", run), PROBE_ARGS, run as NodeJS.ProcessEnv);
    const cgroup = wrapCgroupSpawn(r.file, r.args, run);
    return await new Promise<ClaudeProbe>((resolve) => {
      try {
        const child = execFile(
          cgroup.program,
          cgroup.args,
          { cwd: dir, env: cgroup.env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsVerbatimArguments: r.windowsVerbatimArguments },
          (error, stdout, stderr) => {
            resolve(classifyProbe(String(stdout), String(stderr), Boolean(error), Boolean(error && error.killed)));
          },
        );
        // (it reads a prompt from its stdin too while that is open)
        child.stdin?.end();
      } catch {
        // (Node throws at once where the file cannot be run at all, ENOEXEC say)
        resolve({ failed: true });
      }
    });
  } catch {
    return { failed: true };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
