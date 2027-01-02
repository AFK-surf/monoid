// A static site of a self-hosted cloud (config.ts: web, preview), as Cloudflare serves a Worker's assets: its
// files (FILES, a directory on disk), a page's .html at its address without it, a directory's index.html, the headers
// its _headers says, and what is not there as its wrangler file's not_found_handling says (HANDLING). The web app's
// answers go through src/web.ts as stillfail-web's do, and its pages say where this cloud's preview host is
// (<meta name="stillfail-preview">, web/src/previewOrigin.ts), which a build made for any cloud cannot know. A site of
// another name is served by the handler `staticSites` was given for it, over the same files.
import { serveWeb } from "../src/web.ts";

export type StaticEnv = {
  FILES: Fetcher;
  /** Which site: "web" and "preview" are this cloud's; another is one `staticSites` was given. */
  SITE: string;
  HANDLING: { html: string; notFound: string };
  PUBLIC_ORIGIN: string;
  PUBLIC_ORIGIN_ALIASES?: string | null;
  BETA_ORIGIN?: string | null;
  PREVIEW_ORIGIN?: string | null;
};

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  json: "application/json", webmanifest: "application/manifest+json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon", wasm: "application/wasm", woff2: "font/woff2",
  ttf: "font/ttf", txt: "text/plain; charset=utf-8", xml: "application/xml", pdf: "application/pdf", mp4: "video/mp4", gz: "application/gzip",
};

/** A path's type by its extension (application/octet-stream for one not known). */
export const typeOf = (path: string) => TYPES[/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** _headers as Cloudflare reads it: a path (its * matching the rest), then its headers, indented. */
export function parseHeaders(text: string): { path: string; headers: [string, string][] }[] {
  const rules: { path: string; headers: [string, string][] }[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) rules.push({ path: line.trim(), headers: [] });
    else {
      const colon = line.indexOf(":");
      if (colon > 0 && rules.length) rules.at(-1)!.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

const matches = (rule: string, path: string) => (rule.endsWith("*") ? path.startsWith(rule.slice(0, -1)) : rule === path);

type HeaderRule = { path: string; headers: [string, string][] };
const headerRulesCache = new WeakMap<Fetcher, HeaderRule[]>();

const isTransientStatus = (status: number) => status >= 500 || status === 408 || status === 429;

/** A file of the site, by its path; null where there is none (a directory is none); non-ok Response on transient errors. */
async function file(env: StaticEnv, path: string, method: string): Promise<Response | null> {
  if (path.endsWith("/") || path.split("/").some((part) => part === ".." || part.startsWith("."))) return null;
  const answer = await env.FILES.fetch(new Request(`http://files${path}`, { method: method === "HEAD" ? "HEAD" : "GET" }));
  if (!answer.ok) {
    void answer.body?.cancel();
    return isTransientStatus(answer.status) ? new Response(method === "HEAD" ? null : "Upstream error", { status: answer.status }) : null;
  }
  // (the disk service lists a directory as JSON: not a file)
  if (answer.headers.get("content-type")?.startsWith("application/json") && !path.endsWith(".json")) {
    void answer.body?.cancel();
    return null;
  }
  return answer;
}

async function headerRulesOf(env: StaticEnv): Promise<HeaderRule[]> {
  const cached = headerRulesCache.get(env.FILES);
  if (cached) return cached;
  try {
    const r = await file(env, "/_headers", "GET");
    if (r && !r.ok) {
      void r.body?.cancel();
      return [];
    }
    const rules = r ? parseHeaders(await r.text()) : [];
    headerRulesCache.set(env.FILES, rules);
    return rules;
  } catch {
    return [];
  }
}

/** The site's answer to `request` from its files, as Cloudflare's assets would give it. */
export async function serveFiles(request: Request, env: StaticEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return new Response(request.method === "HEAD" ? null : "Bad request", { status: 400 });
  }
  const tried = path.endsWith("/") ? [`${path}index.html`] : /\.\w+$/.test(path) ? [path] : env.HANDLING.html === "none" ? [path] : [path, `${path}.html`, `${path}/index.html`];
  let found: Response | null = null, at = path, status = 200;
  for (const candidate of tried) {
    const got = await file(env, candidate, request.method);
    if (got) {
      if (!got.ok) return got;
      found = got;
      at = candidate;
      break;
    }
  }
  if (!found && env.HANDLING.notFound === "single-page-application") {
    const got = await file(env, (at = "/index.html"), request.method);
    if (got && !got.ok) return got;
    found = got;
  }
  if (!found && env.HANDLING.notFound === "404-page") {
    const got = await file(env, (at = "/404.html"), request.method);
    if (got && !got.ok) return got;
    found = got;
    status = 404;
  }
  if (!found) return new Response(request.method === "HEAD" ? null : "Not found", { status: 404 });
  const headers = new Headers({ "content-type": typeOf(at) });
  for (const name of ["content-length", "last-modified"]) if (found.headers.has(name)) headers.set(name, found.headers.get(name)!);
  // (HSTS only over HTTPS: a cloud served over plain HTTP must not pin its host to a TLS it does not have)
  const secure = new URL(request.url).protocol === "https:";
  for (const rule of await headerRulesOf(env)) if (matches(rule.path, path)) for (const [name, value] of rule.headers) if (secure || name.toLowerCase() !== "strict-transport-security") headers.set(name, value);
  if (request.method === "HEAD") void found.body?.cancel().catch(() => {});
  return new Response(request.method === "HEAD" ? null : found.body, { status, headers });
}

/** A page of the web app saying where this cloud's preview host is. */
function withPreview(answer: Response, preview: string, head: boolean): Response {
  if (!(answer.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")) return answer;
  const headers = new Headers(answer.headers);
  headers.delete("etag");
  if (head) {
    headers.delete("content-length");
    void answer.body?.cancel().catch(() => {});
    return new Response(null, { status: answer.status, statusText: answer.statusText, headers });
  }
  if (answer.status === 304) return new Response(null, { status: answer.status, statusText: answer.statusText, headers });
  headers.delete("content-length");
  const meta = `<meta name="stillfail-preview" content="${preview.replace(/[&"<>]/g, "")}">`;
  return new HTMLRewriter()
    .on("head", { element: (el) => void el.prepend(meta, { html: true }) })
    .transform(new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers }));
}

/** A site served by a handler of its own, given the request and the site's files as `serveFiles` answers them. */
export type StaticSite = (request: Request, files: (request: Request) => Promise<Response>) => Promise<Response>;

/** The static sites' Worker: this cloud's web and preview, and each of `sites` by its SITE name, ahead of them. */
export function staticSites(sites: Readonly<Record<string, StaticSite>> = {}): { fetch(request: Request, env: StaticEnv): Promise<Response> } {
  return {
    async fetch(request: Request, env: StaticEnv): Promise<Response> {
      const site = Object.hasOwn(sites, env.SITE) ? sites[env.SITE] : undefined;
      if (site) return site(request, (r) => serveFiles(r, env));
      if (env.SITE !== "web") return serveFiles(request, env);
      const answer = await serveWeb(request, { PUBLIC_ORIGIN: env.PUBLIC_ORIGIN, PUBLIC_ORIGIN_ALIASES: env.PUBLIC_ORIGIN_ALIASES ?? undefined, BETA_ORIGIN: env.BETA_ORIGIN ?? undefined }, (r) => serveFiles(r, env));
      return env.PREVIEW_ORIGIN ? withPreview(answer, env.PREVIEW_ORIGIN, request.method === "HEAD") : answer;
    },
  };
}

export default staticSites();
