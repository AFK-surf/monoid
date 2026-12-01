// Configured default subagent model (`{ model, runtime?, effort? }`) shared by station, client core, and presets.
// Pure and Hermes-safe (no Node APIs, no `Intl`, no `toSorted`).

export type SubagentModel = {
  model: string;
  runtime?: string;
  effort?: string;
};

const MODEL_MAX = 200;
const FIELD_MAX = 40;

const trimmed = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/// Lenient normalization: returns `{ model, runtime?, effort? }` when `v` has a non-empty `model`, else `null`.
export function subagentModelOf(v: unknown): SubagentModel | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const model = trimmed(o.model);
  if (model === "" || model.length > MODEL_MAX) return null;
  const out: SubagentModel = { model };
  const runtime = trimmed(o.runtime);
  if (runtime !== "" && runtime.length <= FIELD_MAX) out.runtime = runtime;
  const effort = trimmed(o.effort);
  if (effort !== "" && effort.length <= FIELD_MAX) out.effort = effort;
  return out;
}

/// Strict validation for station HTTP/MCP inputs: `null`/`undefined` clears; invalid payloads throw an `Error`.
export function parseSubagentModel(v: unknown, allowedRuntimes?: readonly string[]): SubagentModel | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) {
    throw new Error("subagent must be an object with model (or null)");
  }
  const o = v as Record<string, unknown>;
  const model = trimmed(o.model);
  if (model === "") throw new Error("subagent.model must be a non-empty string");
  if (model.length > MODEL_MAX) throw new Error(`subagent.model must be at most ${MODEL_MAX} characters`);
  const out: SubagentModel = { model };
  if (o.runtime !== undefined && o.runtime !== null) {
    if (typeof o.runtime !== "string") throw new Error("subagent.runtime must be a string");
    const runtime = o.runtime.trim();
    if (runtime !== "") {
      if (runtime.length > FIELD_MAX) throw new Error(`subagent.runtime must be at most ${FIELD_MAX} characters`);
      if (allowedRuntimes !== undefined && !allowedRuntimes.includes(runtime)) {
        throw new Error(`subagent.runtime must be one of ${allowedRuntimes.join(", ")}`);
      }
      out.runtime = runtime;
    }
  }
  if (o.effort !== undefined && o.effort !== null) {
    if (typeof o.effort !== "string") throw new Error("subagent.effort must be a string");
    const effort = o.effort.trim();
    if (effort !== "") {
      if (effort.length > FIELD_MAX) throw new Error(`subagent.effort must be at most ${FIELD_MAX} characters`);
      out.effort = effort;
    }
  }
  return out;
}

/// Structural equality for two optional `SubagentModel` values.
export function sameSubagentModel(a: SubagentModel | null | undefined, b: SubagentModel | null | undefined): boolean {
  const x = subagentModelOf(a);
  const y = subagentModelOf(b);
  if (x === null && y === null) return true;
  if (x === null || y === null) return false;
  return x.model === y.model && (x.runtime ?? null) === (y.runtime ?? null) && (x.effort ?? null) === (y.effort ?? null);
}

/// Serializes a `SubagentModel` for SQLite `sessions.subagent` TEXT storage (or `null` when unset).
export function subagentJson(v: SubagentModel | null | undefined): string | null {
  const s = subagentModelOf(v);
  return s === null ? null : JSON.stringify(s);
}

/// Parses a SQLite `sessions.subagent` TEXT cell back to `SubagentModel | null`.
export function parseSubagentJson(raw: unknown): SubagentModel | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    return subagentModelOf(JSON.parse(raw));
  } catch {
    return null;
  }
}
