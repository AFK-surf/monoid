// Station HTTP routes for third-party password-manager approval requests and signed decisions.
// Kept separate from `station/src/api/routes/vault-requests.ts`.
import type { LockState } from "../../../../shared/lock.ts";
import type { Viewer } from "../../mesh/credential.ts";
import type { PasswordDeny, PasswordGrant } from "../../passwords/crypto.ts";
import type { Refusal } from "../../passwords/keeper.ts";
import type { Passwords } from "../../passwords/passwords.ts";
import type { Route } from "../admin.ts";
import { type NoticeCode, code, genericCode, refusalWords, wordsIn } from "../../ops/notice-code.ts";
import { type Answer, type Request, json } from "../request.ts";

export type PasswordRoutesDeps = {
  passwords: Passwords;
  /// The lock a workspace's grants are verified against (workspace lock in safe mode, or members' personal locks).
  lock(workspace: string, viewer?: Viewer): LockState | null;
};

/// A refusal's answer: `error` and `errorCode`, and the page's own `code` (a client from before reads it).
const refusal = (status: number, message: string, errorCode: NoticeCode, legacy: string): Answer => json(status, JSON.stringify({ error: message, errorCode, code: legacy }));

function body(r: Request): unknown {
  try {
    return JSON.parse(r.body.toString("utf8"));
  } catch {
    return undefined;
  }
}

export const routes = ({ passwords, lock }: PasswordRoutesDeps): Route[] => {
  const locked = (r: Request) => lock(r.viewer.workspace, r.viewer);
  const needsLock = code("station.refused.password.needsLock");
  const NEEDS_LOCK = (r: Request) => refusal(409, refusalWords(needsLock, r.lang), needsLock, "password_needs_lock");
  const decide = (r: Request, f: (o: any) => Refusal | null): Answer => {
    const o = body(r);
    if (o === null || typeof o !== "object") return refusal(400, "a decision, as JSON", genericCode(400), "password_invalid");
    const why = f(o);
    if (why === null) return json(200, JSON.stringify({ ok: true }));
    // (a refusal that is a request's own: its words in the asker's language; the keeper's, its cause under the generic code)
    return typeof why === "string" ? refusal(409, why, genericCode(409), "password_refused") : refusal(409, wordsIn(why, r.lang), why.code, "password_refused");
  };
  return [
    {
      method: "GET",
      pattern: /^\/passwords\/requests$/,
      handle: async (r) =>
        json(
          200,
          JSON.stringify({
            requests: passwords.pending(r.viewer.workspace, r.viewer.email),
            history: passwords.history(r.viewer.workspace, r.viewer.email),
          }),
        ),
    },
    {
      method: "POST",
      pattern: /^\/passwords\/grants$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK(r) : decide(r, (o) => passwords.grant(l, r.viewer.workspace, r.viewer.sub, r.viewer.email, o as PasswordGrant));
      },
    },
    {
      method: "POST",
      pattern: /^\/passwords\/denials$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK(r) : decide(r, (o) => passwords.deny(l, r.viewer.workspace, r.viewer.sub, r.viewer.email, o as PasswordDeny));
      },
    },
  ];
};
