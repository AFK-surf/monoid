// Best-effort SSRF-safe favicon lookup for custom/hosted API provider endpoints.
// Kept in `accounts/` (not `links/`) so `accounts/` never imports a station part (`test/platform-apart.test.ts`).
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

const UA = { "user-agent": "stillfail-station (provider icon)" };
const TIMEOUT_MS = 6000;
const PAGE_BYTES = 2 * 1024 * 1024;
const ICON_BYTES = 48 * 1024;
const API_HOST_PREFIXES = ["api.", "inference.", "router.", "gateway.", "llm.", "proxy.", "models.", "openai.", "ai."];
const AGENTS = { http: new HttpAgent({ keepAlive: true }), https: new HttpsAgent({ keepAlive: true }) };

function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 0) return false;
  const v6 = kind === 6 ? new URL(`http://[${address.split("%")[0]}]/`).hostname.slice(1, -1) : "";
  const mapped = /^::ffff:([0-9a-f]+):[0-9a-f]+$/.exec(v6);
  if (kind === 4 || mapped) {
    const high = mapped ? parseInt(mapped[1]!, 16) : 0;
    const [a, b] = kind === 4 ? (address.split(".").map(Number) as [number, number]) : [high >> 8, high & 255];
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224);
  }
  return !(v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("ff"));
}

function getAt(url: URL, addresses: string[], accept: string): Promise<Response | null> {
  const all: LookupAddress[] = addresses.map((address) => ({ address, family: isIP(address) }));
  const pinned: LookupFunction = (_host, options, done) =>
    options.all ? (done as (e: null, all: LookupAddress[]) => void)(null, all) : done(null, all[0]!.address, all[0]!.family);
  return new Promise((resolve, reject) => {
    const https = url.protocol === "https:";
    const req = (https ? httpsRequest : httpRequest)(
      url,
      { headers: { ...UA, accept, "accept-encoding": "identity" }, lookup: pinned, agent: https ? AGENTS.https : AGENTS.http, signal: AbortSignal.timeout(TIMEOUT_MS) },
      (res) => {
        const status = res.statusCode ?? 0;
        const encoding = res.headers["content-encoding"]?.trim().toLowerCase();
        if ((encoding && encoding !== "identity") || status < 200 || status > 599) {
          res.destroy();
          return resolve(null);
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) for (const v of [value ?? []].flat()) headers.append(name, v);
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.destroy();
        const response = new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers });
        Object.defineProperty(response, "url", { value: url.toString() });
        resolve(response);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function fetchPublic(start: URL, accept: string): Promise<Response | null> {
  let url = start;
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
    if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) return null;
    const res = await getAt(url, addresses.map((a) => a.address), accept);
    if (res === null) return null;
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next === null) return res;
    await res.body?.cancel();
    url = new URL(next, url);
  }
  return null;
}

async function bodyUpTo(res: Response, max: number, until?: RegExp): Promise<Buffer> {
  const parts: Buffer[] = [];
  let got = 0;
  let tail = "";
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  while (got < max) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    got += value.length;
    if (until) {
      const seen = tail + Buffer.from(value).toString("latin1");
      if (until.test(seen)) break;
      tail = seen.slice(-16);
    }
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(parts).subarray(0, max);
}

function headIconUrl(html: string, base: URL): string | undefined {
  const end = html.search(/<\/head>/i);
  const head = end < 0 ? html : html.slice(0, end);
  const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(2).find((v) => v !== undefined);
  const links = [...head.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const iconTag = links.find((t) => /^(?:shortcut )?icon$/i.test(attr(t, "rel") ?? "")) ?? links.find((t) => /apple-touch-icon/i.test(attr(t, "rel") ?? ""));
  try {
    return new URL(iconTag ? (attr(iconTag, "href") ?? "/favicon.ico") : "/favicon.ico", base).toString();
  } catch {
    return undefined;
  }
}

async function fetchIconDataUrl(href: string): Promise<string | null> {
  try {
    const res = await fetchPublic(new URL(href), "image/*");
    const type = res?.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!res?.ok || !type.startsWith("image/")) {
      await res?.body?.cancel();
      return null;
    }
    const bytes = await bodyUpTo(res, ICON_BYTES + 1);
    return bytes.length > ICON_BYTES || bytes.length === 0 ? null : `data:${type};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

/// Candidate site origins to probe for a provider endpoint's favicon: the endpoint's own origin first, then the apex
/// domain when the host starts with a common API subdomain prefix (e.g. `api.featherless.ai` -> `featherless.ai`).
export function providerFaviconOrigins(endpoint: string): string[] {
  const url = URL.parse(endpoint.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return [];
  const out = [url.origin];
  const host = url.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, "")) === 0) {
    for (const prefix of API_HOST_PREFIXES) {
      if (host.startsWith(prefix)) {
        const apex = host.slice(prefix.length);
        if (apex.includes(".")) {
          const fallback = `${url.protocol}//${apex}`;
          if (!out.includes(fallback)) out.push(fallback);
        }
        break;
      }
    }
  }
  return out;
}

/// Best-effort favicon data URL for a custom/hosted API provider endpoint. Only public addresses are fetched.
export async function providerFavicon(endpoint: string): Promise<string | null> {
  try {
    for (const origin of providerFaviconOrigins(endpoint)) {
      let headIcon: string | undefined;
      try {
        const res = await fetchPublic(new URL(`${origin}/`), "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1");
        if (res?.ok && /html/i.test(res.headers.get("content-type") ?? "")) {
          const html = (await bodyUpTo(res, PAGE_BYTES, /<\/head>/i)).toString("utf8");
          headIcon = headIconUrl(html, new URL(res.url || `${origin}/`));
        } else {
          await res?.body?.cancel();
        }
      } catch {}
      const triedFallback = headIcon === `${origin}/favicon.ico`;
      if (headIcon) {
        const icon = await fetchIconDataUrl(headIcon);
        if (icon) return icon;
      }
      if (!triedFallback) {
        const icon = await fetchIconDataUrl(`${origin}/favicon.ico`);
        if (icon) return icon;
      }
    }
  } catch {}
  return null;
}
