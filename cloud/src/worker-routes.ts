// What an API Worker of this cloud answers before its own routes, shared by every Worker that runs them (index.ts, and a
// downstream cloud's entry): a request on a shorter origin taken as made on the long one, a browser's sign-in sent on to
// PUBLIC_ORIGIN, the installers and the releases they get, and the Android app's link association. Nothing here holds
// state or reaches a Durable Object; each function reads only the bindings it names.
import { installScript, releaseType, sharedRelease, tuiInstallScript } from "./install.ts";
import { TUI_FEED } from "./install-tui.ts";
import { windowsInstallScript } from "./install-windows.ts";
import { verifyTuiFeedResponse } from "./tui-feed-verify.ts";
import { cloudProduct, isLang, requestLang } from "./i18n.ts";
import { cachedRelease, latestDownload, releaseEtag, serveRelease, unavailable, upstreamRelease } from "./releases.ts";
import type { EnvBase } from "./env";

const notFound = () => new Response("Not found", { status: 404 });

/** The same request on PUBLIC_ORIGIN: where a browser's sign-in goes, so its cookie is on the host Google calls back. */
export const toPublic = (env: Pick<EnvBase, "PUBLIC_ORIGIN">, url: URL) =>
  new Response(null, { status: 302, headers: { location: `${env.PUBLIC_ORIGIN}${url.pathname}${url.search}`, "cache-control": "no-store" } });

/** A request that came to the shorter host of one of this cloud's origins (SHORT_ORIGINS), as made on that origin. */
export function onLongOrigin(request: Request, env: Pick<EnvBase, "SHORT_ORIGINS">): Request {
  const url = new URL(request.url);
  const long = Object.entries(env.SHORT_ORIGINS ?? {}).find(([, short]) => short === url.origin)?.[0];
  return long ? new Request(`${long}${url.pathname}${url.search}`, request) : request;
}

/**
 * Installing a station: the installer, and the releases it gets; the apps' builds, for their updaters. The installer
 * gets the test channel's release with ?channel=beta (or STILLFAIL_CHANNEL=beta where it runs), and by default when
 * fetched from the test channel's host; either way the station joins PUBLIC_ORIGIN. Null for any other request, or one
 * on neither the public origins (`onPublic`) nor the test channel's (`onBeta`).
 */
export async function serveInstallOrRelease(
  request: Request,
  env: Pick<EnvBase, "PUBLIC_ORIGIN" | "RELEASES" | "RELEASES_UPSTREAM" | "STILLFAIL_RELEASE_KEYS">,
  ctx: ExecutionContext,
  { onPublic, onBeta }: { onPublic: boolean; onBeta: boolean },
): Promise<Response | null> {
  if (!(onPublic || onBeta) || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const url = new URL(request.url);
  const path = url.pathname;
  const channel = url.searchParams.get("channel") === "beta" || (onBeta && url.searchParams.get("channel") !== "stable") ? "beta" : "stable";
  if (request.method === "GET") {
    if (path === "/install.sh") return new Response(installScript(env.PUBLIC_ORIGIN, channel, requestLang(request)), { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } });
    // The two a person types (api.ts pairCommands): these ask for a code even where a station is already.
    const typed = /^\/(i|ps)(?:\/([\w-]+))?$/.exec(path);
    if (typed) {
      const lang = isLang(typed[2]) ? typed[2] : requestLang(request);
      const text = typed[1] === "i" ? installScript(env.PUBLIC_ORIGIN, channel, lang, true) : windowsInstallScript(env.PUBLIC_ORIGIN, channel, lang, true);
      return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    if (path === "/install-tui.sh") return new Response(tuiInstallScript(env.PUBLIC_ORIGIN, channel, requestLang(request)), { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } });
    if (path === "/install.ps1") return new Response(windowsInstallScript(env.PUBLIC_ORIGIN, channel, requestLang(request)), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  // The beta Android apps built from #1194 (4608) until #1263 ask their feed's beta twice (their feed android/beta,
  // to which a beta's core adds /beta): theirs is the beta feed, for them to update to a build that asks it right.
  const asked = /^\/releases\/(.+)$/.exec(path)?.[1];
  const release = asked === "android/beta/beta/latest.json" ? "android/beta/latest.json" : asked;
  const type = release ? releaseType(release) : null;
  if (release && type) {
    const isTuiFeed = TUI_FEED.test(release);
    let feedRequest = request;
    if (isTuiFeed && (request.headers.has("range") || request.method === "HEAD")) {
      const headers = new Headers(request.headers);
      headers.delete("range");
      feedRequest = new Request(request.url, { method: "GET", headers });
    }
    const loadRelease = async () => {
      let answer = await serveRelease(feedRequest, env.RELEASES, release, type);
      // (a cloud whose bucket holds its own apps' alone: the station's from still.fail's, install.ts sharedRelease)
      if (answer.status === 404 && env.RELEASES_UPSTREAM && sharedRelease(release)) {
        await answer.body?.cancel().catch(() => {});
        answer = await upstreamRelease(feedRequest, env.RELEASES_UPSTREAM, release);
      }
      return answer;
    };
    const etagNow = () => releaseEtag(env.RELEASES, env.RELEASES_UPSTREAM && sharedRelease(release) ? env.RELEASES_UPSTREAM : null, release);
    const answer = await cachedRelease(feedRequest, ctx, release, loadRelease, etagNow);
    if (!isTuiFeed) return answer;
    const verified = await verifyTuiFeedResponse(answer, env.STILLFAIL_RELEASE_KEYS);
    if (request.method === "HEAD") {
      await verified.body?.cancel().catch(() => {});
      return new Response(null, { status: verified.status, headers: verified.headers });
    }
    return verified;
  }
  // The apps' latest builds at links that stay (the site's download buttons; under /releases/, which cloud's routes send here).
  const app = /^\/releases\/latest\/(mac|android|win|mac-beta|android-beta|win-beta|android-mbui|mac-mbui|win-mbui|linux-mbui|linux-arm64-mbui|win-arm64|win-arm64-beta|win-arm64-mbui)$/.exec(path)?.[1];
  if (app) {
    const latest = await latestDownload(env.RELEASES, app);
    if (latest.kind === "unavailable") return unavailable(`latest/${app}`, latest.error);
    if (latest.kind === "missing" || !releaseType(latest.file)) return notFound();
    return new Response(null, { status: 302, headers: { location: `/releases/${latest.file}`, "cache-control": "no-store" } });
  }
  return null;
}

/**
 * Android App Links: the app, signed with this certificate, opens https://<its host>/o/… itself, on every host: its
 * manifest says which hosts it opens. Both still.fail and monoid clouds authorize all four release/beta packages so
 * links work seamlessly across brands during and after switching to monoid.
 */
export const assetLinks = () => {
  const packages = cloudProduct().id === "stillfail" || cloudProduct().id === "monoid"
    ? ["fail.still.android", "fail.still.android.beta", "build.monoid.android", "build.monoid.android.beta"]
    : [`${cloudProduct().reverse}.android`, `${cloudProduct().reverse}.android.beta`];
  return packages.map((package_name) => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name,
      sha256_cert_fingerprints: ["A0:1A:48:B5:E1:A6:D2:AB:FB:EA:34:57:B6:C7:1D:12:57:BC:42:97:93:BD:8B:3E:BE:F6:BE:8E:E1:55:B5:6A"],
    },
  }));
};
