// config.json `guestApi`: whether the local guest API listens, and on which port of 127.0.0.1 (0: any free one, told
// in `<data>/run/guest.json`). It never names an address: the API listens on the loopback alone, so a `host`, `bind`
// or `address` here is refused rather than ignored (AGENTS.md: no way into a station from outside).
export type GuestApiConfig = { enabled: boolean; port: number };

const KNOWN = ["enabled", "port"];

/// Throws what is wrong with `guestApi` as config.json has it (accounts/check.ts `checkConfig`).
export function checkGuestApi(v: unknown): void {
  if (v === undefined || v === null) return;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("guestApi must be an object");
  const o = v as Record<string, unknown>;
  for (const k of ["host", "bind", "address"]) {
    if (k in o) throw new Error(`guestApi.${k}: the guest API listens on 127.0.0.1 only and takes no address`);
  }
  for (const k of Object.keys(o)) if (!KNOWN.includes(k)) throw new Error(`guestApi.${k}: unknown field`);
  if (o.enabled !== undefined && typeof o.enabled !== "boolean") throw new Error("guestApi.enabled must be a boolean");
  if (o.port !== undefined) {
    const p = o.port;
    if (typeof p !== "number" || !Number.isInteger(p) || (p !== 0 && (p < 1024 || p > 65535))) throw new Error("guestApi.port is 0 or 1024..65535");
  }
}

/// What config.json says, as it is taken: off unless `enabled` is true; an unchecked or bad value: off.
export function guestApiOf(raw: any): GuestApiConfig {
  const v = raw?.guestApi;
  try {
    checkGuestApi(v);
  } catch {
    return { enabled: false, port: 0 };
  }
  return { enabled: v?.enabled === true, port: typeof v?.port === "number" ? v.port : 0 };
}
