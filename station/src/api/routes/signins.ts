// A sign-in asked of a person on its card (vault/signin.ts 登录态 "Signing in from a card"), answered from
// their app: POST browser/sign-ins/<id>/fill `{username?, password?, code?, keep?}` (what their password manager gave,
// or the code the page asks; typed into the chat's tab by the station, never kept), POST browser/sign-ins/<id>/fill-for
// `{…, site, rule: {uri, match: 0 | 1}}` (a password manager's login for the card's site, with its single matched URI
// rule: the page it is typed into decided by it just before typing; refused on Farview), POST browser/sign-ins/<id>/self
// `{done?}` (they sign in themselves on the tab's screen, or say they did), POST browser/sign-ins/<id>/deny. Only the
// person the chat's agent works for, in its workspace; how it goes is said on the card.
import type { SignIns } from "../../vault/signin.ts";
import { wordsIn } from "../../ops/notice-code.ts";
import { type Why, cause } from "../../vault/why.ts";
import { loginRuleOf } from "../../browser/login-match.ts";
import type { Route } from "../admin.ts";
import { type Answer, type Request, json } from "../request.ts";

function body(r: Request): any {
  try {
    const o = JSON.parse(r.body.toString("utf8") || "{}");
    return o !== null && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}

/// The sign-in's answer: done, or why not (its code beside its words in the requester's language; the route's own `code`
/// is what the app takes).
const answered = (r: Request, why: Why | null): Answer =>
  why === null
    ? json(200, JSON.stringify({ ok: true }))
    : json(409, JSON.stringify({ error: wordsIn(why, r.lang), errorCode: why.code, code: why.code.key === "station.refused.signin.farviewUnsupported" ? "signin_farview_unsupported" : "signin_refused" }));

export const routes = (signIns: SignIns): Route[] => {
  const id = (r: Request) => decodeURIComponent(r.path.split("/")[3] ?? "");
  return [
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/fill$/,
      handle: async (r) => {
        const o = body(r);
        const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
        return answered(r, signIns.fillWhy(r.viewer.email, r.viewer.workspace, id(r), {
          ...(str("username") !== undefined ? { username: str("username")! } : {}),
          ...(str("password") !== undefined ? { password: str("password")! } : {}),
          ...(str("code") !== undefined ? { code: str("code")! } : {}),
          ...(typeof o.keep === "boolean" ? { keep: o.keep } : {}),
        }));
      },
    },
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/fill-for$/,
      handle: async (r) => {
        const o = body(r);
        const rule = loginRuleOf(o.rule);
        if (rule === null || typeof o.site !== "string") return answered(r, cause("give site and rule: {uri, match: 0 or 1}"));
        const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
        return answered(r, signIns.fillWhy(r.viewer.email, r.viewer.workspace, id(r), {
          ...(str("username") !== undefined ? { username: str("username")! } : {}),
          ...(str("password") !== undefined ? { password: str("password")! } : {}),
          ...(str("code") !== undefined ? { code: str("code")! } : {}),
          ...(typeof o.keep === "boolean" ? { keep: o.keep } : {}),
        }, { site: o.site, rule }));
      },
    },
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/self$/,
      handle: async (r) => answered(r, signIns.selfWhy(r.viewer.email, r.viewer.workspace, id(r), body(r).done === true)),
    },
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/deny$/,
      handle: async (r) => answered(r, signIns.denyWhy(r.viewer.email, r.viewer.workspace, id(r))),
    },
  ];
};
