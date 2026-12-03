// Service profile adapters: non-agent-runtime accounts (e.g., compute pools) that share the profile lifecycle
// (config validation, health checks, quota reads, sign-in, single-holder migration) without binding to a coding-agent
// runtime. Passed explicitly via ServiceRegistry (no mutable global singleton).
import type { Env } from "../agents/machine-logins.ts";
import type { Lang } from "../ops/i18n.ts";
import { type NoticeCode, code } from "../ops/notice-code.ts";
import type { Profile } from "../sessions/config.ts";
import { type ColabUrls, makeColabServiceAdapter } from "./colab.ts";
import type { LoginJob, LoginManager } from "./login.ts";
import type { ProfileCheck, ProfileQuota } from "./profiles.ts";

export interface ServiceProfileAdapter {
  readonly id: string;
  readonly name: string;
  capabilities(): readonly string[];
  signInFiles(): string[];
  /// Its own words for why its login cannot be shared (null: it can); absent: the default, a service account stays on its
  /// station (`defaultServiceShareRefusalCode`).
  shareRefusal?(): string | null;
  identity(home: string): Promise<string | null>;
  check(profile: Profile, ctx: { env: Env; lang: Lang }): Promise<ProfileCheck>;
  quota(profile: Profile, ctx: { env: Env; lang: Lang }): Promise<ProfileQuota>;
  login?(
    profile: { id: string; home: string; email?: string | null },
    ctx: { env: Env; lang: Lang; logins: Pick<LoginManager, "startOAuthCode"> },
  ): Promise<LoginJob>;
}

export type ServiceRegistry = ReadonlyMap<string, ServiceProfileAdapter>;

export function builtInServices(urls?: { colab?: ColabUrls }): ServiceRegistry {
  const colab = makeColabServiceAdapter(urls?.colab);
  return new Map([[colab.id, colab]]);
}

export const DEFAULT_SERVICES: ServiceRegistry = builtInServices();

export function serviceOf(p: { access?: unknown; service?: unknown } | null | undefined): string | undefined {
  if (!p || typeof p !== "object") return undefined;
  const a = p.access;
  if (a && typeof a === "object" && !Array.isArray(a)) {
    const rec = a as Record<string, unknown>;
    if (rec.kind === "service" && typeof rec.service === "string" && rec.service !== "") return rec.service;
  }
  return undefined;
}

/// Why a service account is not shared by default, as a code (station.refused.share.service*): it stays on its station.
export const defaultServiceShareRefusalCode = (service?: string): NoticeCode =>
  service ? code("station.refused.share.serviceNamedStays", { service }) : code("station.refused.share.serviceStays");
