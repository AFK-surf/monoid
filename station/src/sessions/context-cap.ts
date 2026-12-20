// The most context a session runs with (sessions.context), chosen where its model is: its runtime compacts on its own
// once its context holds that much, so a model with a long window (Opus 5.5's 1M) is kept to less of it. Claude Code
// takes it as its autoCompactWindow setting, Codex as model_context_window with model_auto_compact_token_limit at 90%
// of it (Codex holds the limit to 90% of the window), the Antigravity CLI as its
// AGY_CLI_AUTO_COMPACT_OVERRIDE; the other runtimes have no such setting and are not offered it.
// A chat that chose none runs with the default of the profile it runs on (config.json profiles' `contextDefault`, set
// by PUT /profiles/:id), none: the model's whole window. A chat keeps its whole window under a default by choosing that
// window itself.
import { facts } from "../accounts/catalog.ts";
import { code } from "../ops/notice-code.ts";
import { Said, tr, type Lang } from "../ops/i18n.ts";

/// The runtimes that take a cap.
export const CONTEXT_RUNTIMES: readonly string[] = ["claude", "codex", "agy", "mar"];
/// Kept for older clients' contextCaps.least and Claude Code's autoCompactWindow.
export const CONTEXT_LEAST = 100_000;

export function windowOf(model?: string | null): number | undefined {
  if (!model) return undefined;
  const n = facts(model)?.context;
  const catalog = n && n > 0 && n <= 2_147_483_647 && Number.isInteger(n) ? n : 0;
  const suffix = /\[(\d+)([mk])\]$/i.exec(model.trim());
  const size = suffix ? Number(suffix[1]) * (suffix[2]!.toLowerCase() === "m" ? 1_000_000 : 1_000) : 0;
  return Math.max(catalog, size <= 2_147_483_647 ? size : 0) || undefined;
}

// Claude Code requires autoCompactWindow >= 100K. The 67 KB MCP tool budget (~18K tokens)
// plus instructions and memory (~6–10K) can take 24–28K before the first turn. Codex
// compacts at 90% of 32K (28.8K). Lower limits such as 12K risk a compaction loop.
// For windows below 128K, scale the floor to one quarter of the window.
export function contextMinFor(runtime: string, window?: number): number {
  if (runtime === "claude") return CONTEXT_LEAST;
  return window && window > 0 ? Math.max(1, Math.min(32_000, Math.floor(window / 4))) : 32_000;
}

export function lowContextWarning(model: string | null, context: number | null | undefined, window = windowOf(model)): string | undefined {
  if (!model || !window || window <= 0 || !context || context * 10 >= window * 3) return undefined;
  return `Warning: context ${context} is ${Math.floor(context * 100 / window)}% (<30%) of ${model}'s ${window}-token window (30% is ${Math.ceil(window * 3 / 10)}). Frequent compactions are possible. Verify the limit or update it with chat_configure.`;
}

/// Keep the number until the target has chosen a model and can explain its limits.
export function contextInput(v: unknown, lang: Lang): number | null | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return contextAsked(v, lang);
}

export function contextAsked(v: unknown, lang: Lang, runtime = "", model?: string | null): number | null | undefined {
  if (v === undefined || v === null) return v;
  const window = windowOf(model);
  const least = contextMinFor(runtime, window);
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 2_147_483_647) {
    throw new Error(tr(lang, "station.session.badContext", { least }));
  }
  if (runtime && !CONTEXT_RUNTIMES.includes(runtime)) throw new Said(code("station.session.contextRuntimes"), lang);
  if (v < least) {
    if (model && window) throw new Said(code("station.session.contextTooSmall", {
      context: v, model, window, suggested: Math.ceil(window * 3 / 10), least,
    }), lang);
    throw new Error(tr(lang, "station.session.badContext", { least }));
  }
  return v;
}

export function checkContext(runtime: string, context: number | null | undefined, lang: Lang, model?: string | null): void {
  contextAsked(context, lang, runtime, model);
}

export function contextDefaultOf(v: unknown, runtime = "", window?: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= contextMinFor(runtime, window) && v <= 2_147_483_647 ? v : null;
}

export function contextOfRun(runtime: string, own: number | null | undefined, fallback: number | null, model?: string | null): number | undefined {
  if (!CONTEXT_RUNTIMES.includes(runtime)) return undefined;
  return contextDefaultOf(own, runtime, windowOf(model)) ?? contextDefaultOf(fallback, runtime) ?? undefined;
}
