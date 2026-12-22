// What the station posts to its control plane signed with its key:
// the body's sha256 under "<tag>:<origin>:<station>:<ts>:<digest>", in the x-stillfail-* headers. Comma reads the same
// headers (contract §1).
import { nowSecs } from "../ops/files.ts";
import { type StationKey, sha256hex } from "./key.ts";
import type { CloudFetch } from "./transport.ts";
import type { Cloud } from "./state.ts";

const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 120_000;

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const secs = Number(trimmed);
  if (!Number.isFinite(secs)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, secs * 1_000));
}

export async function signedPost(cloud: Cloud, key: StationKey, path: string, tag: string, value: unknown, name = "still.fail cloud", request: CloudFetch = cloud.request): Promise<any> {
  const s = cloud.state;
  if (s === null) throw new Error(`this station is not in ${name}`);
  const body = JSON.stringify(value);
  const ts = nowSecs();
  const signature = key.sign(`${tag}:${s.origin}:${s.station}:${ts}:${sha256hex(body)}`);
  const headers: Record<string, string> = { "content-type": "application/json", "x-stillfail-station": s.station, "x-stillfail-ts": String(ts), "x-stillfail-signature": signature };
  const response = await request(`${s.origin}${path}`, { method: "POST", headers, body, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    throw Object.assign(
      new Error(`${name} answered ${response.status}: ${await response.text().catch(() => "")}`),
      { status: response.status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
    );
  }
  const text = await response.text();
  return text === "" ? null : JSON.parse(text);
}
