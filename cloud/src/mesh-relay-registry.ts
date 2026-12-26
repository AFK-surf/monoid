// Global mesh registration is bootstrap metadata only. No workspace scope,
// member directory, live links, routes, or link quality are stored here.
import { validKeyHex } from "./grants";
import { relayUrl } from "./relays";
export const MESH_RELAY_TABLES = `CREATE TABLE IF NOT EXISTS mesh_relays (
  node TEXT PRIMARY KEY, name TEXT NOT NULL, generation INTEGER NOT NULL,
  revision INTEGER NOT NULL, address TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL, added_by TEXT NOT NULL
);`;
export type MeshAddress = { id: string; addrs: ({ Ip: string } | { Relay: string })[] };
export type MeshRelay = { node: string; name: string; generation: number; revision: number; address: MeshAddress };
export type MeshRegistration = { node: string; revision: number; address: MeshAddress; token?: string; generation?: number };
export const meshRelayMessage = (origin: string, body: string) => `mesh-global-registration/v1\0${origin.replace(/\/+$/, "")}\0${body}`;
const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const IPV4_STRICT = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const IPV6_BRACKETED = /^\[[0-9a-fA-F:]+\]$/;
const PORT_STRICT = /^[1-9]\d{0,4}$/;
const TOKEN_PRINTABLE = /^[!-~]{16,256}$/;

function canonicalSocketAddr(raw: string): string | null {
  if (raw.length > 128) return null;
  const colon = raw.lastIndexOf(":");
  if (colon <= 0) return null;
  const host = raw.slice(0, colon);
  const portText = raw.slice(colon + 1);
  if (!PORT_STRICT.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  if (host.startsWith("[")) {
    if (!IPV6_BRACKETED.test(host)) return null;
    try {
      const url = new URL(`http://${host}:${port}`);
      if (!url.hostname.startsWith("[") || !url.hostname.endsWith("]")) return null;
      return `${url.hostname}:${port}`;
    } catch { return null; }
  }
  if (!IPV4_STRICT.test(host) || host.split(".").some((part) => Number(part) > 255)) return null;
  return `${host}:${port}`;
}

export function meshRegistration(body: unknown, enroll: boolean, insecure: boolean): MeshRegistration | null {
  if (typeof body !== "string" || new TextEncoder().encode(body).length > 8192) return null;
  let value: unknown;
  try { value = JSON.parse(body); } catch { return null; }
  if (!isPlainObject(value) || !validKeyHex(value.node) || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1) return null;
  if (enroll ? typeof value.token !== "string" || !TOKEN_PRINTABLE.test(value.token)
    : !Number.isSafeInteger(value.generation) || (value.generation as number) < 1) return null;
  const address = value.address;
  if (!isPlainObject(address) || address.id !== value.node || !Array.isArray(address.addrs) || address.addrs.length > 8) return null;
  const addrs: MeshAddress["addrs"] = [];
  const seen = new Set<string>();
  for (const addr of address.addrs) {
    if (!isPlainObject(addr) || Object.keys(addr).length !== 1) return null;
    if (typeof addr.Relay === "string") {
      const relay = relayUrl(addr.Relay, insecure);
      if (!relay) return null;
      const key = `R:${relay}`;
      if (!seen.has(key)) {
        seen.add(key);
        addrs.push({ Relay: relay });
      }
    } else if (typeof addr.Ip === "string") {
      // Numeric socket addresses only; no DNS name, octal IPv4, leading-zero port, or recursive custom transport.
      const ip = canonicalSocketAddr(addr.Ip);
      if (!ip) return null;
      const key = `I:${ip}`;
      if (!seen.has(key)) {
        seen.add(key);
        addrs.push({ Ip: ip });
      }
    } else return null;
  }
  const node = value.node as string;
  const revision = value.revision as number;
  return { node, revision, address: { id: node, addrs },
    ...(enroll ? { token: value.token as string } : { generation: value.generation as number }) };
}
