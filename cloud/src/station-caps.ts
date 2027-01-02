export const CAP_ORG_ONEWAY = "org-oneway";
export const CAP_ORG_RPC = "org-rpc";
export const CAP_ORG_ONEWAY_CTRL = "org-oneway-ctrl";
/** Advertises org-only `agent_limits` guardrail support; optional `agent_limits` is emitted only by enterprise `stationFrameData` (`NO_ENTERPRISE` never emits it). */
export const CAP_ORG_AGENT_LIMITS = "org-agent-limits";
/** Advertises org-only `agent_limits.no_claude_artifacts` enforcement support on the station. */
export const CAP_ORG_NO_CLAUDE_ARTIFACTS = "org-no-claude-artifacts";
/** Advertises complete `agent_limits.no_claude_artifacts` support, including terminal takeover and Windows env precedence. */
export const CAP_ORG_NO_CLAUDE_ARTIFACTS_V2 = "org-no-claude-artifacts-v2";
/** Advertises org-only `agent_limits.no_claude_subagents` enforcement support on the station. */
export const CAP_ORG_NO_CLAUDE_SUBAGENTS = "org-no-claude-subagents";
/** Advertises org-only device policy support (including JWT `no_dl` hard enforcement on the station). */
export const CAP_ORG_DEVICE_POLICY = "org-device-policy";
export const CAP_SCHEDULE_DUE = "schedule-due";
const KNOWN_CAPS = new Set([CAP_ORG_ONEWAY, CAP_ORG_RPC, CAP_ORG_ONEWAY_CTRL, CAP_ORG_AGENT_LIMITS, CAP_ORG_NO_CLAUDE_ARTIFACTS, CAP_ORG_NO_CLAUDE_ARTIFACTS_V2, CAP_ORG_NO_CLAUDE_SUBAGENTS, CAP_ORG_DEVICE_POLICY, CAP_SCHEDULE_DUE]);

/** Capabilities describe the current station binary. They never grant a workspace access. */
export function stationCaps(input: unknown): string {
  if (Array.isArray(input)) {
    if (input.length > 257 || !input.every((s) => typeof s === "string" && s.length <= 256)) return "";
    input = input.join(",");
  }
  if (typeof input !== "string" || input.length > 256 || new TextEncoder().encode(input).length > 256) return "";
  const kept = new Set<string>();
  for (const part of input.split(",")) {
    const cap = part.trim();
    if (KNOWN_CAPS.has(cap)) kept.add(cap);
  }
  return [...kept].sort().join(",");
}

export function hasCap(caps: string | null | undefined, cap: string): boolean {
  return typeof caps === "string" && caps.length > 0 && caps.split(",").some((s) => s.trim() === cap);
}

/** An enrollment or a second connection can change the active binary while an old socket still exists. */
export function requiresOneway(frame: string): boolean {
  if (!frame.includes('"oneway"')) return false;
  const state: { access?: unknown; workspaces?: { access?: unknown }[] } = JSON.parse(frame);
  return state.access === "oneway" || !!state.workspaces?.some((w) => w.access === "oneway");
}

/** Only stations advertising `org-oneway-ctrl` may receive asymmetric one-way control rosters. */
export function requiresOnewayCtrl(frame: string): boolean {
  if (!frame.includes('"controlled_workspaces"') && !frame.includes('"inbound_controllers"')) return false;
  const state: { controlled_workspaces?: unknown; inbound_controllers?: unknown } = JSON.parse(frame);
  return (Array.isArray(state.controlled_workspaces) && state.controlled_workspaces.length > 0) ||
    (Array.isArray(state.inbound_controllers) && state.inbound_controllers.length > 0);
}
