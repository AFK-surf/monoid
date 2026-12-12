import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { run, type Env } from "../updates/runtimes.ts";

const bundled = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../assets/agents/agent-runtime" : "./agent-runtime", import.meta.url));

export const MAR_SCRUBBED = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME",
  "DEEPSEEK_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "AI_GATEWAY_API_KEY", "CURSOR_API_KEY",
  "STILLFAIL_API_KEY", "STILLFAIL_DSH_KEY", "STILLFAIL_MCP_TOKEN", "STILLFAIL_COPILOT_TOKEN",
  "STILLFAIL_PI_SETUP", "STILLFAIL_CURSOR_HOME",
];

export function marEnv(env: Env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !MAR_SCRUBBED.includes(e[0])));
}

export function marVersion(output: string) {
  return /^agent-runtime (\d+\.\d+\.\d+(?:[-+][\w.+-]+)?) \(protocol=monoid-rpc\/1\)$/.exec(output.trim())?.[1] ?? null;
}

// Explicit overrides are authoritative. Never run a different executable
// after a configured one failed the protocol check.
export async function probeMar(env: Env = process.env) {
  const program = env.STILLFAIL_MAR_BIN || env.STILLFAIL_AGENT_RUNTIME_BIN ||
    ((await stat(bundled).catch(() => null))?.isFile() ? bundled : "agent-runtime");
  try {
    const [ok, output] = await run(program, ["--version"], marEnv(env), 5000);
    const version = ok ? marVersion(output) : null;
    return version ? { program, version } : null;
  } catch {
    return null;
  }
}
