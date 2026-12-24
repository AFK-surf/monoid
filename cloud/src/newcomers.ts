// still.fail and monoid are one product under two names, on one cloud (guests.ts). Someone new begins on monoid, so what
// brings a browser into still.fail, an app's download or a sign-in, first shows this page: on to monoid, or go on
// with still.fail, for those who use it already. Its links run no script (page.ts's CSP): going on is the same address
// with `stay=1`, which the page's own caller answers as before. Nothing is kept of the choice.
//
// Not asked: a program (an updater, curl: it asks for no page), a sign-in that asks which account (someone who signed
// out or adds one, here already), one for another service (login.ts identity clients) and the web's, whose /login asks
// by itself (web/src/login/Login.tsx): an invitation's token is in its fragment, which this page would lose.
import { newcomersGoTo } from "../../client/i18n/newcomers.ts";
import { requestLang, tr } from "./i18n";
import { devicePage, escape } from "./page";

/** The links on the site and its codes to the apps monoid has too (index.ts /releases/latest): the rest are testers'. */
const APPS = /^(?:mac|win|win-arm64|android)(?:-beta)?$/;

/** Whether a sign-in coming back to `redirect` is one of our web pages' (auth.ts validRedirect; an app's is never https),
 *  on whichever origin: the test channel's web signs in on the other (index.ts toPublic), and a console's person is
 *  not new. */
const ofWeb = (redirect: string | null) => redirect !== null && /^https:\/\/[^/?#]+\/auth\/callback$/.test(redirect);

/** Whether `url` says its person goes on with still.fail. */
const stays = (url: URL) => url.searchParams.get("stay") === "1";

function page(request: Request, to: string, go: string, stay: string): Response {
  const lang = requestLang(request);
  const on = new URL(request.url);
  on.searchParams.set("stay", "1");
  return devicePage(
    lang,
    tr(lang, "cloud.newcomer.title"),
    `<p>${tr(lang, "cloud.newcomer.body")}</p><div class="ways"><a class="button" href="${escape(to)}">${tr(lang, go)}</a><a class="button secondary" href="${escape(on.pathname + on.search)}">${tr(lang, stay)}</a></div>`,
  );
}

/** The page before the download of `app` (/releases/latest/<app>), or null where it goes on as it is. */
export function beforeDownload(request: Request, app: string): Response | null {
  const url = new URL(request.url);
  const next = newcomersGoTo(url.origin);
  if (!next || request.method !== "GET" || !APPS.test(app) || stays(url) || !(request.headers.get("accept") ?? "").includes("text/html")) return null;
  return page(request, `${next}/releases/latest/${app}`, "cloud.newcomer.download", "cloud.newcomer.stayDownload");
}

/** The page before a sign-in's own (/v1/auth/<provider>/start, or a device's), or null where it goes on as it is. It
 *  goes to monoid's site, where its app is. */
export function beforeSignIn(request: Request): Response | null {
  const url = new URL(request.url);
  const next = newcomersGoTo(url.origin);
  if (!next || request.method !== "GET" || stays(url) || url.searchParams.has("client_id") || url.searchParams.get("prompt") === "select_account") return null;
  if (ofWeb(url.searchParams.get("redirect_uri"))) return null;
  return page(request, `${next.replace("://app.", "://")}/`, "cloud.newcomer.open", "cloud.newcomer.staySignIn");
}
