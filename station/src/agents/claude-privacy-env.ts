// Zero-import leaf module for Claude Code default privacy and telemetry-suppression
// environment variables. Kept free of imports so account check/login/machine modules
// never pull `agents/claude.ts` (and transitive native addons) into lightweight tests.

/// Default privacy and telemetry-suppression variables for Claude Code invocations (applied without overwriting explicit values).
export const CLAUDE_PRIVACY_ENV: Readonly<Record<string, string>> = Object.freeze({
  DISABLE_ERROR_REPORTING: "1",
  BUN_ENABLE_CRASH_REPORTING: "0",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  DISABLE_BUG_COMMAND: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
  CLAUDE_CODE_DISABLE_VITALS_EMITTER: "1",
  DISABLE_TELEMETRY: "1",
  DO_NOT_TRACK: "1",
});

/// Applies `CLAUDE_PRIVACY_ENV` defaults to `env` without overwriting any explicit value already present.
export function applyClaudePrivacyEnv(env: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(CLAUDE_PRIVACY_ENV)) {
    env[k] ??= v;
  }
}
