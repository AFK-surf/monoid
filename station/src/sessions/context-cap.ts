// The most context a session runs with (sessions.context), chosen where its model is: its runtime compacts on its own
// once its context holds that much, so a model with a long window (Opus 5.5's 1M) is kept to less of it. Claude Code
// takes it as its autoCompactWindow setting, Codex as model_auto_compact_token_limit, the Antigravity CLI as its
// AGY_CLI_AUTO_COMPACT_OVERRIDE; the other runtimes have no such setting and are not offered it.
// A chat that chose none runs with its station's default (config.json `contextDefault`, routes/context.ts), none: the
// model's whole window. A chat keeps its whole window under a default by choosing that window itself.
import { tr, type Lang } from "../ops/i18n.ts";

/// The runtimes that take a cap.
export const CONTEXT_RUNTIMES: readonly string[] = ["claude", "codex", "agy"];
/// The least a cap can be: Claude Code's autoCompactWindow takes 100,000 tokens and up.
export const CONTEXT_LEAST = 100_000;
/// The most: past any model's window (one past its own is its whole window anyway).
const CONTEXT_MOST = 10_000_000;

/// A cap as asked (`v`): undefined when not asked, null for the model's whole window. Throws, in `lang`, for one that
/// is not whole tokens from CONTEXT_LEAST up.
export function contextAsked(v: unknown, lang: Lang): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < CONTEXT_LEAST || v > CONTEXT_MOST) throw new Error(tr(lang, "station.session.badContext", { least: CONTEXT_LEAST }));
  return v;
}

/// Whether `runtime` takes a cap; throws, in `lang`, when one is asked of a runtime that does not.
export function checkContext(runtime: string, context: number | null | undefined, lang: Lang): void {
  if (context !== undefined && context !== null && !CONTEXT_RUNTIMES.includes(runtime)) throw new Error(tr(lang, "station.session.contextRuntimes"));
}

/// The station's default most context (config.json `contextDefault`): whole tokens from CONTEXT_LEAST up, else none.
export function contextDefaultOf(raw: unknown): number | null {
  const v = (raw as { contextDefault?: unknown } | null)?.contextDefault;
  return typeof v === "number" && Number.isInteger(v) && v >= CONTEXT_LEAST && v <= CONTEXT_MOST ? v : null;
}

/// The most context session `row` runs with on `runtime`: its chat's, else its station's default (`fallback`), on a
/// runtime that takes one; undefined, the model's whole window.
export function contextOfRun(runtime: string, own: number | null | undefined, fallback: number | null): number | undefined {
  if (!CONTEXT_RUNTIMES.includes(runtime)) return undefined;
  return typeof own === "number" ? own : (fallback ?? undefined);
}
