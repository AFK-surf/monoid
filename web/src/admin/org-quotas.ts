// An organization's four quotas as the operator sets them: the sizes to start from, the step a − or + takes, what
// the cloud takes (cloud/src/directory/orgs.ts ORG_MAX), and what a dialog sends of them. Plain, so Node tests it.

export const POLICY_MODES = ["deny", "by_workspace", "allow"] as const;
export type OrgPolicyMode = typeof POLICY_MODES[number];
export type Guardrails = { allow_byod_station: boolean; guests_policy: OrgPolicyMode; xshare_policy: OrgPolicyMode };
export const DEFAULT_GUARDRAILS: Guardrails = { allow_byod_station: false, guests_policy: "deny", xshare_policy: "deny" };

export function guardrailsOf(org?: Partial<Guardrails> | null): Guardrails {
  return {
    allow_byod_station: org?.allow_byod_station ?? DEFAULT_GUARDRAILS.allow_byod_station,
    guests_policy: org?.guests_policy ?? DEFAULT_GUARDRAILS.guests_policy,
    xshare_policy: org?.xshare_policy ?? DEFAULT_GUARDRAILS.xshare_policy,
  };
}

export const QUOTAS = ["seats", "workspaces", "stations", "rigs"] as const;
export type Quota = typeof QUOTAS[number];
export type Pool = Record<Quota, number>;

/** The most the cloud takes of each (ORG_MAX). */
export const QUOTA_MAX: Pool = { seats: 100_000, workspaces: 10_000, stations: 10_000, rigs: 10_000 };

export const PRESETS = {
  team: { seats: 50, workspaces: 20, stations: 20, rigs: 20 },
  medium: { seats: 200, workspaces: 80, stations: 80, rigs: 50 },
  large: { seats: 1000, workspaces: 300, stations: 300, rigs: 200 },
} as const satisfies Record<string, Pool>;
export type Preset = keyof typeof PRESETS;
export const PRESET_NAMES = Object.keys(PRESETS) as Preset[];

/** What a new organization starts with. */
export const DEFAULT_PRESET: Preset = "team";

/** The four as written in the dialog's fields. */
export type Written = Record<Quota, string>;

export const written = (pool: Pool): Written => ({
  seats: String(pool.seats), workspaces: String(pool.workspaces), stations: String(pool.stations), rigs: String(pool.rigs),
});

/** A field's number, or null where it is not a whole number from 1 to the quota's most. */
export function valid(key: Quota, text: string): number | null {
  if (!/^[1-9]\d*$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n <= QUOTA_MAX[key] ? n : null;
}

/** The size the four make, or "custom" where they match none. */
export function presetOf(values: Written): Preset | "custom" {
  return PRESET_NAMES.find((name) => QUOTAS.every((key) => valid(key, values[key]) === PRESETS[name][key])) ?? "custom";
}

/** How far a − or + goes from `n`: further the larger it is. */
export function stepAt(n: number): number {
  return n < 20 ? 5 : n < 200 ? 10 : n < 1000 ? 50 : 100;
}

/**
 * `n` a step up or down, landing on the step's multiples (12 up is 15, 15 up is 20), within 1 and the quota's most.
 * Down, the step is the one below `n` (20 down is 15, not 10). A field not a number yet starts from the quota's default.
 */
export function stepped(key: Quota, text: string, up: boolean): number {
  const n = valid(key, text) ?? PRESETS[DEFAULT_PRESET][key];
  const step = stepAt(up ? n : n - 1);
  const next = up ? Math.floor(n / step) * step + step : Math.ceil(n / step) * step - step;
  return Math.min(QUOTA_MAX[key], Math.max(1, next));
}

/** An owner's email as the cloud takes it (cloud/src/directory/types.ts `emailsOf`). */
const OWNER = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

/**
 * What a save sends: a new organization its name, owner and all four; an edited one only what changed. Null while
 * something is missing or wrong, or (editing) nothing changed.
 */
export function saveInput(org: Partial<Guardrails> & { name: string; status: "active" | "suspended"; max: Pool } | null,
  form: { name: string; owner: string; active: boolean; values: Written; guardrails?: Guardrails; platformAccessDays?: 0 | 7 | 30 }): Record<string, string | number | boolean> | null {
  const name = form.name.trim();
  if (!name || (!org && !OWNER.test(form.owner.trim().toLowerCase()))) return null;
  if (QUOTAS.some((key) => valid(key, form.values[key]) === null)) return null;
  const input: Record<string, string | number | boolean> = {};
  const previous = guardrailsOf(org);
  if (form.guardrails) {
    for (const key of ["allow_byod_station", "guests_policy", "xshare_policy"] as const) {
      if (form.guardrails[key] !== previous[key]) input[key] = form.guardrails[key];
    }
  }
  if (name !== org?.name) input.name = name;
  if (!org) {
    input.owner_email = form.owner.trim();
    if (form.platformAccessDays) input.platform_access_days = form.platformAccessDays;
  }
  if (org && form.active !== (org.status === "active")) input.status = form.active ? "active" : "suspended";
  for (const key of QUOTAS) {
    const n = valid(key, form.values[key])!;
    if (n !== org?.max[key]) input[`max_${key}`] = n;
  }
  return Object.keys(input).length > 0 ? input : null;
}

export type PopupWindow = {
  readonly closed: boolean;
  opener: unknown;
  location: { replace(url: string): void };
  close(): void;
};

type SupportSession = { url: string; code: string; org: string };

export function supportSessionUrl(res: SupportSession): string {
  return `${res.url.replace(/\/$/, "")}/#support_code=${encodeURIComponent(res.code)}&org=${encodeURIComponent(res.org)}`;
}

// Reserve a tab during the click. A blocked popup must not consume a single-use code.
export async function openSupportSession(
  open: (url: string, target: string) => PopupWindow | null,
  start: () => Promise<SupportSession>,
  blockedError: () => Error,
): Promise<void> {
  const w = open("about:blank", "_blank");
  if (!w) throw blockedError();
  try {
    const res = await start();
    if (w.closed) return;
    try { w.opener = null; } catch { /* The browser may restrict opener access. */ }
    w.location.replace(supportSessionUrl(res));
  } catch (error) {
    try { w.close(); } catch { /* Keep the original error. */ }
    throw error;
  }
}
