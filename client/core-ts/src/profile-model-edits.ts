// A queued model edit carries the last intent per model on each of the two independent axes.
import { key as modelKey } from "./shapes/model-key.ts";
import { get } from "./util.ts";

const MODEL_AXES = [
  { add: "addModels", remove: "removeModels", replace: "models", base: "named" },
  { add: "disableModels", remove: "enableModels", replace: "disabledModels", base: "disabledModels" },
] as const;
export const MODEL_DELTA_FIELDS = MODEL_AXES.flatMap(({ add, remove }) => [add, remove]);
export const MODEL_EDIT_FIELDS = ["models", "disabledModels", "modelPolicy", "expectedPolicy", "allowedModels", ...MODEL_DELTA_FIELDS];
export const exactModelKey = (id: string): string => id.trim().toLowerCase();
export const exactModelPatch = (input: unknown): boolean =>
  (get(input, "modelPolicy") ?? get(input, "expectedPolicy")) === "allowlist";
export type ModelPatch = Record<string, unknown>;

export function modelNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((m): m is string => typeof m === "string") : [];
}

export function modelDeltaValid(input: unknown): boolean {
  for (const field of MODEL_DELTA_FIELDS) {
    const value = get(input, field);
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 4096 ||
      value.some((m) => typeof m !== "string" || m.trim().length === 0 || m.trim().length > 200)) return false;
  }
  for (const field of ["modelPolicy", "expectedPolicy"]) {
    const value = get(input, field);
    if (value !== undefined && value !== "allowlist" && value !== "blocklist") return false;
  }
  const list = get(input, "allowedModels");
  if (list !== undefined && (!Array.isArray(list) || list.length > 4096 ||
    list.some((m) => typeof m !== "string" || m.trim().length === 0 || m.trim().length > 200))) return false;
  const keyOf = exactModelPatch(input) ? exactModelKey : modelKey;
  const enabled = new Set(modelNames(get(input, "enableModels")).map(keyOf));
  return !modelNames(get(input, "disableModels")).some((m) => enabled.has(keyOf(m)));
}

function removeByKey(items: readonly string[], removed: ReadonlySet<string>): string[] {
  return items.filter((m) => !removed.has(modelKey(m)));
}

/// Coalesce only writes that have never been sent. Each field retains the spelling of the latest instruction.
export function mergeModelPatches(earlier: ModelPatch, later: ModelPatch): ModelPatch {
  const merged = { ...earlier, ...later };
  const keyOf = exactModelPatch(merged) ? exactModelKey : modelKey;
  for (const { add, remove, replace } of MODEL_AXES) {
    const entries = new Map<string, { field: string; model: string }>();
    const take = (patch: ModelPatch) => {
      if (replace === "disabledModels") {
        if (!exactModelPatch(merged)) for (const m of modelNames(patch.removeModels)) entries.set(keyOf(m), { field: remove, model: m });
      }
      for (const field of [add, remove]) {
        for (const m of modelNames(patch[field])) entries.set(keyOf(m), { field, model: m.trim() });
      }
    };
    if (later[replace] === undefined) take(earlier);
    take(later);
    for (const field of [add, remove]) {
      const items = [...entries.values()].filter((e) => e.field === field).map((e) => e.model);
      if (items.length > 0) merged[field] = items;
      else delete merged[field];
    }
  }
  return merged;
}

/// Resolve only the two config lists touched by this patch, using the last confirmed station profile.
export function modelReplacements(profile: unknown, patch: ModelPatch): ModelPatch {
  const result: ModelPatch = {};
  const manualRemoved = modelNames(patch.removeModels);
  for (const { add, remove, replace, base } of MODEL_AXES) {
    const additions = modelNames(patch[add]);
    const removals = modelNames(patch[remove]);
    const removed = new Set((replace === "disabledModels" ? [...removals, ...manualRemoved] : removals).map(modelKey));
    if (patch[replace] === undefined && additions.length === 0 && removed.size === 0) continue;
    const before = patch[replace] === undefined ? get(profile, base) : patch[replace];
    const next = removeByKey(modelNames(before), removed);
    const seen = new Set(next.map(modelKey));
    for (const model of additions) {
      const key = modelKey(model);
      if (seen.has(key) || removed.has(key)) continue;
      seen.add(key);
      next.push(model);
    }
    result[replace] = next;
  }
  return result;
}
