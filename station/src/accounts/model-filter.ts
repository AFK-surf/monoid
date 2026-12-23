// Subscription- and availability-based model list filtering for Command Code and OpenCode gateways.
// Mirrored in `pion/station-host/host_sessions/src/profile_model_filter.pion`.

type Json = any;

const isObject = (v: unknown): v is Record<string, Json> => v !== null && typeof v === "object" && !Array.isArray(v);
const finiteNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const sorted = (list: string[]) => list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const normalizePlanId = (raw: string): string => raw.trim().toLowerCase().replace(/_/g, "-");

/// Command Code plan hierarchy, matching `command-code` CLI's `evaluateModelAccess`.
const COMMAND_CODE_PLAN_RANK: readonly string[] = [
  "individual-go",
  "individual-go-v1",
  "individual-goat",
  "individual-pro",
  "individual-pro-v1",
  "individual-provider",
  "individual-max",
  "individual-ultra",
  "teams-pro",
];

const COMMAND_CODE_OPENSOURCE_ONLY = new Set(["individual-go", "individual-go-v1", "individual-goat"]);
const COMMAND_CODE_ACTIVE_STATUSES = new Set(["active", "trialing", "past_due"]);

export const COMMAND_CODE_PLANS: readonly { prefix: string; name: string; monthlyCredits: number }[] = [
  { prefix: "individual-provider", name: "Provider", monthlyCredits: 15 },
  { prefix: "individual-pro-v1", name: "Pro", monthlyCredits: 80 },
  { prefix: "individual-go-v1", name: "Go", monthlyCredits: 10 },
  { prefix: "individual-ultra", name: "Ultra", monthlyCredits: 300 },
  { prefix: "individual-goat", name: "GOAT", monthlyCredits: 70 },
  { prefix: "individual-pro", name: "Pro", monthlyCredits: 30 },
  { prefix: "individual-max", name: "Max", monthlyCredits: 150 },
  { prefix: "individual-go", name: "Go", monthlyCredits: 10 },
  { prefix: "teams-pro", name: "Teams Pro", monthlyCredits: 40 },
];

export function commandCodeApiBase(override: string | undefined): string {
  const raw = (override ?? "https://api.commandcode.ai").trim().replace(/\/+$/, "");
  if (raw.endsWith("/provider/v1")) return raw.slice(0, -"/provider/v1".length);
  if (raw.endsWith("/provider")) return raw.slice(0, -"/provider".length);
  return raw;
}

export function commandCodePlan(planId: string): { name: string; monthlyCredits: number } | null {
  const norm = normalizePlanId(planId);
  for (const p of COMMAND_CODE_PLANS) {
    if (norm.startsWith(p.prefix)) return { name: p.name, monthlyCredits: p.monthlyCredits };
  }
  return null;
}

export type CommandCodeBilling = {
  planId: string | null;
  planName: string | null;
  hasExtraCredits: boolean;
};

/// Parses Command Code `/v1/billing/credits` and `/v1/billing/subscriptions` into the billing context
/// used to evaluate per-model plan eligibility.
export function parseCommandCodeBilling(creditsBody: Json, subBody: Json): CommandCodeBilling {
  const sub = isObject(subBody?.data) ? subBody.data : null;
  const credits = isObject(creditsBody?.credits) ? creditsBody.credits : null;
  let planId: string | null = null;
  if (sub !== null && typeof sub.status === "string" && COMMAND_CODE_ACTIVE_STATUSES.has(sub.status) && typeof sub.planId === "string" && sub.planId.trim() !== "") {
    planId = normalizePlanId(sub.planId);
  }
  const purchased = Math.max(0, finiteNum(credits?.purchasedCredits) ?? 0);
  const free = Math.max(0, finiteNum(credits?.freeCredits) ?? 0);
  const planName = planId !== null ? (commandCodePlan(planId)?.name ?? planId) : null;
  return { planId, planName, hasExtraCredits: purchased > 0 || free > 0 };
}

function modelItems(body: Json): unknown[] {
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.models)) return body.models;
  if (Array.isArray(body?.items)) return body.items;
  return Array.isArray(body) ? body : [];
}

function modelIdOf(m: unknown): string {
  if (typeof m === "string") return m;
  if (!isObject(m)) return "";
  if (typeof m.id === "string" && m.id !== "") return m.id;
  if (typeof m.name === "string" && m.name !== "") return m.name;
  return "";
}

function commandCodeModelAllowed(m: Record<string, Json>, billing: CommandCodeBilling | null): boolean {
  if (m.hidden === true) return false;
  if (billing === null || billing.hasExtraCredits || billing.planId === null) return true;
  const planIdx = COMMAND_CODE_PLAN_RANK.indexOf(billing.planId);
  if (planIdx === -1) return true;
  const category = m.category === "opensource" || m.category === "premium" ? m.category : null;
  if (category === null) return true;
  if (Object.hasOwn(m, "minimumPlan")) {
    if (m.minimumPlan === null) return false;
    if (typeof m.minimumPlan === "string") {
      const minIdx = COMMAND_CODE_PLAN_RANK.indexOf(normalizePlanId(m.minimumPlan));
      if (minIdx !== -1) return planIdx >= minIdx;
    }
  }
  return COMMAND_CODE_OPENSOURCE_ONLY.has(billing.planId) ? category === "opensource" : true;
}

/// Filters Command Code `/provider/v1/models?view=client` (or `/models`) entries by visibility and plan eligibility.
export function filterCommandCodeModels(body: Json, billing: CommandCodeBilling | null): string[] {
  const out: string[] = [];
  for (const item of modelItems(body)) {
    const id = modelIdOf(item);
    if (id === "" || id.endsWith(":batch")) continue;
    if (isObject(item) && !commandCodeModelAllowed(item, billing)) continue;
    out.push(id);
  }
  return sorted(out);
}

/// Extracts an optional normalized OpenCode Go plan name (e.g. `"go"`, `"go-plus"`, `"go-teams"`) from `/v1/usage`.
export function opencodeUsagePlan(body: Json): string | null {
  if (!isObject(body)) return null;
  const sub = isObject(body.subscription) ? body.subscription : null;
  const raw = body.plan ?? body.tier ?? sub?.plan ?? sub?.tier;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return normalizePlanId(raw);
}

/// Filters OpenCode (`/zen/v1/models` and `/zen/go/v1/models`) entries to usable chat models,
/// dropping non-chat modalities (embedding, image, video, decision, audio, realtime), deprecated models,
/// and (when the Go plan is known) models without a positive `go.monthly_usage[plan]` allowance.
export function filterOpenCodeModels(body: Json, plan: string | null): string[] {
  const normPlan = plan !== null && plan.trim() !== "" ? normalizePlanId(plan) : null;
  const out: string[] = [];
  for (const item of modelItems(body)) {
    const id = modelIdOf(item);
    if (id === "" || id.endsWith(":batch")) continue;
    if (isObject(item)) {
      if (typeof item.type === "string" && item.type.trim() !== "" && item.type.trim().toLowerCase() !== "chat") continue;
      if (typeof item.status === "string" && item.status.trim().toLowerCase() === "deprecated") continue;
      if (normPlan !== null && isObject(item.go) && isObject(item.go.monthly_usage)) {
        const cap = finiteNum(item.go.monthly_usage[normPlan]);
        if (cap === null || cap <= 0) continue;
      }
    }
    out.push(id);
  }
  return sorted(out);
}
