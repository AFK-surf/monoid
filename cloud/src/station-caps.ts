/** Capabilities describe the current station binary. They never grant a workspace access. */
export function stationCaps(input: unknown): string {
  if (Array.isArray(input)) {
    if (input.length > 257 || !input.every((s) => typeof s === "string" && s.length <= 256)) return "";
    input = input.join(",");
  }
  if (typeof input !== "string" || input.length > 256 || new TextEncoder().encode(input).length > 256) return "";
  return input.split(",").some((s) => s.trim() === "org-oneway") ? "org-oneway" : "";
}

/** An enrollment or a second connection can change the active binary while an old socket still exists. */
export function requiresOneway(frame: string): boolean {
  if (!frame.includes('"oneway"')) return false;
  const state: { access?: unknown; workspaces?: { access?: unknown }[] } = JSON.parse(frame);
  return state.access === "oneway" || !!state.workspaces?.some((w) => w.access === "oneway");
}
