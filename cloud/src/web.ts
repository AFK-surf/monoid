// The web app's Worker (stillfail-web, wrangler.web.jsonc): its static files, and on its old host (ember.3720.org, from
// before the rename) the pages moved to the new one — the same path and query on PUBLIC_ORIGIN, so links already sent
// (Slack's, invitations, bookmarks) open the app where it now lives. Only the pages: the API's and the relay's paths
// on the old host are routes of their own (wrangler.jsonc), which stations and apps from before the rename keep
// calling, and never reach this Worker. 302, not 301, which browsers would remember for good.
// The same code and the same files are the test channel's Worker too (stillfail-web-beta, wrangler.web-beta.jsonc, on
// BETA_ORIGIN): a build tried there is promoted to stillfail-web byte for byte (deploy.py promote-web). On that host every
// answer says not to index it, /robots.txt disallows everything, and each page gets
// <meta name="stillfail-beta" content="<PUBLIC_ORIGIN>">, by which the page knows it is the test channel and where the
// stable one is (web/src/cloud/beta.tsx); what the files call the product before any script runs (the title, the
// link previews' tags, the manifest's names) says the test channel's name instead, and its icons are the beta apps'
// (s. on night; design/brand/icon-beta.svg) under the same paths.
import { hasBrotliCopy } from "./web-assets.ts";
import { betaOrigin, publicOrigins } from "./compat.ts";
import { productOf, type Product } from "../../client/i18n/brand.ts";
import { strictTransport } from "./hsts.ts";

/** `CONNECT_CONSOLES`: the consoles a station is connected for (`/connect/station`, below), their origins comma-separated.
 * `CONNECT_COMMA_ORIGINS`: the Comma for Teams origins allowed to open `/connect/comma`, comma-separated. */
export type WebEnv = {
  ASSETS: Fetcher; PUBLIC_ORIGIN: string; PUBLIC_ORIGIN_ALIASES?: string; BETA_ORIGIN?: string;
  CONNECT_CONSOLES?: string; CONNECT_COMMA_ORIGINS?: string;
};

/** Where a page asked for on an old host has moved to, or null when it is served here. */
export function moved(request: Request, env: Omit<WebEnv, "ASSETS">): Response | null {
  const url = new URL(request.url);
  if (url.origin === env.PUBLIC_ORIGIN || !publicOrigins(env).includes(url.origin)) return null;
  // The notifications' service worker stays: a browser checking it for an update follows no redirect, and pushes
  // subscribed on the old host keep coming through it.
  if (url.pathname === "/sw.js") return null;
  // (and so does the words it says a push in, which it fetches from the host it was registered on: no redirect to follow)
  if (url.pathname.startsWith("/push-words/")) return null;
  return Response.redirect(`${env.PUBLIC_ORIGIN}${url.pathname}${url.search}`, 302);
}

const NOINDEX = "noindex, nofollow";

/** The icons the test channel serves at the stable one's paths (web/public): the beta apps'. */
export const BETA_ICONS: Record<string, string> = {
  "/favicon.svg": "/favicon-beta.svg",
  "/favicon-32.png": "/favicon-beta-32.png",
  "/apple-touch-icon.png": "/apple-touch-icon-beta.png",
  "/icon-192.png": "/icon-beta-192.png",
  "/icon-512.png": "/icon-beta-512.png",
};

/** `text` with `product`'s name its test channel's (still.fail's youdid.wtf, monoid's monoid.zone, as web/src/channel.ts
 * names them): the word, not a host, an address or a URL (app.still.fail, app.monoid.build stay). The files say the
 * name of the cloud they were deployed for (deploy.py rebrand_static: monoid's say monoid), so the product is the
 * host's that asked. */
export function betaNamed(text: string, product: Product): string {
  const name = new RegExp(`(?<![\\w./@-])${product.name.replaceAll(".", "\\.")}(?![\\w-]|\\.\\w)`, "g");
  return text.replace(name, product.test);
}

const isHtml = (headers: Headers): boolean => /^text\/html(?:$|[\s;])/i.test(headers.get("content-type") ?? "");

/**
 * The app's pages (index.html, at whichever of its routes, and web.html) are not kept: not by the browser's cache, and not in its
 * back/forward cache, where a page keeps its core worker too, frozen holding the lock the core runs under
 * (web/src/core/worker.ts) while the next page waits on it (an iOS home-screen app coming back from Google's sign-in
 * stuck at 正在登录…, 2026-10-09). WebKit never keeps a page sent as no-store there.
 */
function unkept(file: Response): Response {
  if (!isHtml(file.headers)) return file;
  const answer = new Response(file.body, file);
  answer.headers.set("cache-control", "no-store");
  return answer;
}

/**
 * The web's pages of their own, apart from the app (index.html: the app's, web/vite.config.ts), which web.html answers
 * (web/src/main.tsx): signing in (/login, and /auth/callback it comes back to), Slack sending back an app a station
 * made, L4ES sending back a manager who connected a workspace's compute, a service sending back a person who signed in to it for their vault, a console asking for a machine's station
 * to be added (/connect/station), Comma for Teams connecting a station (/connect/comma), and a station's web service on a page of its own. Every other page is the app's.
 */
const WEB_PAGES = /^\/(login|auth\/callback|slack\/installed|l4es\/connected|vault\/oauth|connect\/station|connect\/comma|w\/[^/]+\/s\/[^/]+\/services\/[^/]+)\/?$/;

/** The file that answers `request`: web.html (at /web, as Cloudflare serves a page's .html) for one of WEB_PAGES. */
function fileOf(request: Request): Request {
  const url = new URL(request.url);
  if (!WEB_PAGES.test(url.pathname)) return request;
  return new Request(new URL(`/web${url.search}`, url), request);
}

/** The web app's answer to `request`, its files got by `files`: as above, on the test channel's host or the others; over HTTPS saying HSTS (hsts.ts), a redirect too. */
export async function serveWeb(request: Request, env: Omit<WebEnv, "ASSETS">, assets: (request: Request) => Promise<Response> | Response): Promise<Response> {
  return strictTransport(request, await webAnswer(request, env, assets));
}

async function webAnswer(request: Request, env: Omit<WebEnv, "ASSETS">, assets: (request: Request) => Promise<Response> | Response): Promise<Response> {
  const redirect = moved(request, env) ?? connectRefused(request, env);
  if (redirect) return redirect;
  const url = new URL(request.url);
  const compressible = hasBrotliCopy(url.pathname);
  const copy = compressible && acceptsBrotli(request) ? await packed(url, assets) : null;
  // (the words a push is said in are a file or none: never through `page`, whose test channel rewrites the app's page that the single-page fallback answers with)
  const words = url.pathname.startsWith("/push-words/");
  const answer = hardened(copy ?? (words ? unkept(await assets(fileOf(request))) : await page(request, env, assets)), connectConsole(request, env), copy !== null);
  if (compressible) answer.headers.append("vary", "accept-encoding");
  if (words) return pushWords(answer, url.origin === betaOrigin(env), request.method === "HEAD");
  await built(url, answer, assets);
  if (copy) {
    answer.headers.append("cache-control", "no-transform");
    if (url.origin === betaOrigin(env)) answer.headers.set("x-robots-tag", NOINDEX);
  }
  return answer;
}

/**
 * The words a service worker says a push in (web/vite.config.ts: /push-words/<lang>.json): checked against the build on
 * each use, so a notification never says what an older build's words say. A file that is not there is a 404, never the
 * app's page (the single-page fallback), which the worker would take for words.
 */
function pushWords(file: Response, beta: boolean, head = false): Response {
  // (a 304 answers a conditional request for the file there is: it stays one, revalidated again next time)
  const there = file.status === 304 || (file.status === 200 && /^application\/json/i.test(file.headers.get("content-type") ?? ""));
  if (!there) {
    void file.body?.cancel().catch(() => {});
    const missing = hardened(new Response(head ? null : "Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }), null, false);
    if (beta) missing.headers.set("x-robots-tag", NOINDEX);
    return missing;
  }
  file.headers.set("cache-control", "no-cache");
  if (beta) file.headers.set("x-robots-tag", NOINDEX);
  return file;
}

/** Vite names its output with an eight-character hash. The app uses one version for the whole package. */
const VITE_ASSET = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:m?js|css|wasm|woff2?|ttf|png|svg|webp)$/;

type AssetFetcher = (request: Request) => Promise<Response> | Response;

const appVersions = new WeakMap<AssetFetcher, string | null>();

async function deployedAppVersion(url: URL, assets: AssetFetcher): Promise<string | null | undefined> {
  if (appVersions.has(assets)) return appVersions.get(assets)!;
  const version = await readAppVersion(url, assets);
  if (version !== undefined) appVersions.set(assets, version);
  return version;
}

async function readAppVersion(url: URL, assets: AssetFetcher): Promise<string | null | undefined> {
  let file: Response;
  try {
    file = await assets(new Request(new URL("/build.json", url)));
  } catch {
    return undefined;
  }
  if (file.status >= 500 || file.status === 408 || file.status === 429) {
    void file.body?.cancel();
    return undefined;
  }
  if (file.status !== 200 || isHtml(file.headers)) {
    void file.body?.cancel();
    return null;
  }
  let text: string;
  try {
    text = await file.text();
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const version = typeof parsed === "object" && parsed !== null && "appVersion" in parsed ? (parsed as { appVersion?: unknown }).appVersion : null;
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

async function built(url: URL, answer: Response, assets?: AssetFetcher): Promise<void> {
  const version = url.pathname.startsWith("/mbui/") ? url.searchParams.get("b") : null;
  if (!version && !VITE_ASSET.test(url.pathname)) return;
  if (answer.status !== 200 || isHtml(answer.headers)) return;
  if (version && assets) {
    const current = await deployedAppVersion(url, assets);
    if (current === undefined || (current !== null && version !== current)) {
      answer.headers.set("cache-control", "no-store");
      return;
    }
  }
  answer.headers.set("cache-control", "public, max-age=31536000, immutable");
}

function acceptsBrotli(request: Request): boolean {
  if (request.method !== "GET" || ["range", "if-range", "if-match", "if-none-match", "if-modified-since", "if-unmodified-since"].some((name) => request.headers.has(name))) return false;
  // Cloudflare can replace Accept-Encoding before the Worker sees it.
  const original = request.cf?.clientAcceptEncoding;
  const encodings = typeof original === "string" ? original : request.headers.get("accept-encoding") ?? "";
  return encodings.split(",").some((coding) => {
    const match = /^br(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(coding.trim());
    return match !== null && Number(match[1] ?? 1) > 0;
  });
}

/** Read the smaller file first. An older build can return the app page for a missing copy. */
async function packed(url: URL, assets: (request: Request) => Promise<Response> | Response): Promise<Response | null> {
  const file = await assets(new Request(new URL(`${url.pathname}.br`, url)));
  if (file.status !== 200 || file.headers.has("content-encoding") || isHtml(file.headers)) {
    void file.body?.cancel();
    return null;
  }
  const headers = new Headers(file.headers);
  headers.set("content-type", url.pathname.endsWith(".wasm") ? "application/wasm" : url.pathname.endsWith(".txt") ? "text/plain; charset=utf-8" : "text/javascript");
  headers.set("content-encoding", "br");
  headers.delete("content-length");
  return new Response(file.body, { headers });
}

/** The page or file `request` asks for: the app's own, or on the test channel's host, the test channel's. */
async function page(request: Request, env: Omit<WebEnv, "ASSETS">, assets: (request: Request) => Promise<Response> | Response): Promise<Response> {
  const files = (r: Request) => assets(fileOf(r));
  const url = new URL(request.url);
  if (url.origin !== betaOrigin(env)) return unkept(await files(request));
  const head = request.method === "HEAD";
  if (url.pathname === "/robots.txt") {
    return new Response(head ? null : "User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": NOINDEX } });
  }
  const product = productOf(url.origin);
  const icon = BETA_ICONS[url.pathname];
  let assetRequest = icon ? new Request(new URL(icon, request.url), request) : request;
  if (url.pathname === "/site.webmanifest" && (request.method === "GET" || head)) {
    const ifNoneMatch = assetRequest.headers.get("if-none-match");
    if (ifNoneMatch !== null && ifNoneMatch.trim() !== "*") {
      const headers = new Headers(assetRequest.headers);
      headers.delete("if-none-match");
      assetRequest = new Request(assetRequest, { headers });
    }
  }
  const file = await files(assetRequest);
  if (url.pathname === "/site.webmanifest" && file.ok) {
    const headers = new Headers(file.headers);
    headers.delete("content-length");
    headers.delete("etag");
    headers.set("x-robots-tag", NOINDEX);
    if (head) {
      void file.body?.cancel().catch(() => {});
      return new Response(null, { status: file.status, statusText: file.statusText, headers });
    }
    return new Response(betaNamed(await file.text(), product), { status: file.status, statusText: file.statusText, headers });
  }
  const answer = unkept(new Response(file.body, file));
  answer.headers.set("x-robots-tag", NOINDEX);
  if (url.pathname === "/site.webmanifest") answer.headers.delete("etag");
  if (!isHtml(answer.headers)) return answer;
  answer.headers.delete("etag");
  if (head) {
    answer.headers.delete("content-length");
    void answer.body?.cancel().catch(() => {});
    return new Response(null, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
  }
  if (answer.status === 304) return answer;
  const meta = `<meta name="stillfail-beta" content="${env.PUBLIC_ORIGIN.replace(/[&"<>]/g, "")}">`;
  let title = "";
  return new HTMLRewriter()
    .on("head", { element: (el) => void el.prepend(meta, { html: true }) })
    .on("title", {
      element: () => { title = ""; },
      text: (text) => {
        title += text.text;
        if (!text.lastInTextNode) {
          text.remove();
          return;
        }
        const full = title;
        title = "";
        text.replace(betaNamed(full, product), { html: true });
      },
    })
    .on("meta[content]", { element: (tag) => {
      const content = tag.getAttribute("content") ?? "";
      const named = betaNamed(content, product);
      if (named !== content) tag.setAttribute("content", named);
    } })
    .transform(answer);
}

/**
 * What every answer of the app's host says besides its file: it may not be framed (a click in the app reaches a
 * station), it sends no referrer (an address here names a chat or a station), and it is what it says it is. The CSP
 * names no script source: the page's first scripts are inline (index.html), and the agent-written HTML a chat draws in
 * frames of its own runs inline scripts from public CDNs — a script-src that lets those in lets an
 * injected one in just as well. What it does say holds however a script comes to be there: no plugins, no <base>, and
 * forms only to this host or Google's sign-in.
 */
/**
 * A console's request to add a machine's station (web/src/pages/connect.tsx): the page posts the station's command
 * back to `return`, so that console is let in its form-action, and only one CONNECT_CONSOLES lists, at its
 * /connect/station. Null for any other page or console.
 */
export function connectConsole(request: Request, env: Pick<WebEnv, "CONNECT_CONSOLES">): string | null {
  const url = new URL(request.url);
  if (url.pathname.replace(/\/+$/, "") !== "/connect/station") return null;
  const back = url.searchParams.get("return");
  if (back === null) return null;
  let to: URL;
  try {
    to = new URL(back);
  } catch {
    return null;
  }
  const listed = (env.CONNECT_CONSOLES ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  return listed.includes(to.origin) && to.href === `${to.origin}/connect/station` ? to.origin : null;
}

/**
 * A Comma for Teams site's request to connect a workspace's station (`web/src/pages/connect-comma.tsx`): only an origin
 * listed in `CONNECT_COMMA_ORIGINS` (using `https://`, or an explicitly listed `http://localhost:*` / `http://127.0.0.1:*`
 * for local development) is accepted. Null for any other page or origin.
 */
export function connectCommaOrigin(request: Request, env: Pick<WebEnv, "CONNECT_COMMA_ORIGINS">): string | null {
  const url = new URL(request.url);
  if (url.pathname.replace(/\/+$/, "") !== "/connect/comma") return null;
  const back = url.searchParams.get("return");
  if (back === null) return null;
  let to: URL;
  try {
    to = new URL(back);
  } catch {
    return null;
  }
  if (to.username || to.password) return null;
  const secure = to.protocol === "https:" || (to.protocol === "http:" && (to.hostname === "localhost" || to.hostname === "127.0.0.1"));
  if (!secure) return null;
  const listed = (env.CONNECT_COMMA_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  return listed.includes(to.origin) ? to.origin : null;
}

/** A request to add a station or connect Comma that names an unlisted origin: the page again with `?refused=1`, which says so and sends nothing. */
function connectRefused(request: Request, env: Pick<WebEnv, "CONNECT_CONSOLES" | "CONNECT_COMMA_ORIGINS">): Response | null {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/connect/station") {
    if (!url.searchParams.has("return") || connectConsole(request, env) !== null) return null;
    return Response.redirect(`${url.origin}/connect/station?refused=1`, 302);
  }
  if (path === "/connect/comma") {
    if ((url.searchParams.get("signed") === "1" || url.searchParams.has("refused")) && !url.searchParams.has("return")) return null;
    if (connectCommaOrigin(request, env) !== null) return null;
    return Response.redirect(`${url.origin}/connect/comma?refused=1`, 302);
  }
  return null;
}

const APP_CSP = ["object-src 'none'", "base-uri 'none'", "form-action 'self' https://accounts.google.com", "frame-ancestors 'none'"].join("; ");

function hardened(answer: Response, formTo: string | null, packed: boolean): Response {
  const headers = new Headers(answer.headers);
  headers.set("content-security-policy", formTo === null ? APP_CSP : APP_CSP.replace("form-action 'self'", `form-action 'self' ${formTo}`));
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers, encodeBody: packed ? "manual" : "automatic" });
}

/**
 * The operator's console's answer (stillfail-admin: src/admin-web.ts, wrangler.admin.jsonc), from its files (`assets`,
 * the console's routes falling back to its page): a hashed file kept for good (`built`), the page never (`unkept`),
 * both as hardened as the app's. A file of /assets/ that is not there (one of a build since replaced, asked by a page
 * still open) is a 404 kept nowhere, never the page: kept for good under that name, it would stand in for the file
 * again once a rollback brings the build back.
 */
export async function serveAdmin(request: Request, assets: (request: Request) => Promise<Response> | Response): Promise<Response> {
  return strictTransport(request, await adminAnswer(request, assets));
}

async function adminAnswer(request: Request, assets: (request: Request) => Promise<Response> | Response): Promise<Response> {
  const url = new URL(request.url);
  const file = await assets(request);
  if (url.pathname.startsWith("/assets/") && isHtml(file.headers)) {
    void file.body?.cancel().catch(() => {});
    return hardened(new Response(request.method === "HEAD" ? null : "Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }), null, false);
  }
  const answer = hardened(unkept(file), null, false);
  await built(url, answer);
  return answer;
}

const boundAssets = new WeakMap<Fetcher, AssetFetcher>();

function assetsOf(fetcher: Fetcher): AssetFetcher {
  let fn = boundAssets.get(fetcher);
  if (!fn) {
    fn = (r) => fetcher.fetch(r);
    boundAssets.set(fetcher, fn);
  }
  return fn;
}

export default {
  fetch(request: Request, env: WebEnv): Response | Promise<Response> {
    return serveWeb(request, env, assetsOf(env.ASSETS));
  },
};
