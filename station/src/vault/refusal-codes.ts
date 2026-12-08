// What a vault, request, password or sign-in refusal is told as: the code of the words the station already wrote (the
// refusals are returned as plain text through `secrets.ts`, `keeper.ts`, `passwords.ts`, `signin.ts` and the lock rules,
// so the one place that writes them out as a body, the route's `refuse` / `answered`, finds the code here).
// Each table is the main-line words exactly (a template by an anchored pattern): words not in it, or changed, say text
// alone, never a made-up code. The Pion twin is `pion/station-host/host_vault/src/refusal_codes.pion`.
import { type NoticeCode, code } from "../ops/notice-code.ts";
import { FARVIEW_UNSUPPORTED } from "./signin.ts";

const K = (name: string) => code(`station.refused.${name}`);

const REQUEST_TEXTS: [string[], string][] = [
  [
    [
      "no such request",
      "no such request to rename an item of a vault",
      "no such request to rename an item of the plain library",
      "no such request to delete an item of a vault",
      "no such request to delete an item of the plain library",
      "no such cross-workspace browse request",
      "no such request to keep a secret in a vault",
      "no such request to keep a secret",
      "no such request of the plain library",
      "no such password request",
    ],
    "request.gone",
  ],
  [["the request changed; try again"], "request.changed"],
  [
    [
      "this station no longer holds the request's box (it restarted): ask again",
      "the secret is gone (the station restarted): the agent asks again",
    ],
    "request.lostOnRestart",
  ],
  [
    [
      "only the vault's members decide its requests",
      "only the item's owner decides its requests",
      "only the person it is kept for decides it",
      "only the owner decides cross-workspace secret requests",
      "only the requested person can approve this password request",
      "only the requested person can deny this password request",
    ],
    "request.notYours",
  ],
];
const REQUEST_BY_TEXT = new Map(REQUEST_TEXTS.flatMap(([texts, key]) => texts.map((t) => [t, key] as const)));
const REQUEST_STATUS = /^the request is (granted|denied|expired|withdrawn)$/;

/// The code of a request's refusal text (`pending` has none), or none.
export function requestRefusalCode(text: string): NoticeCode | undefined {
  const key = REQUEST_BY_TEXT.get(text);
  if (key !== undefined) return K(key);
  const status = REQUEST_STATUS.exec(text)?.[1];
  return status === undefined ? undefined : K(`request.${status}`);
}

const VAULT_TEXTS: [string[], string][] = [
  [
    [
      "the item does not say so here: bring its copy first",
      "the item is not deleted here: bring its copy first",
      "the item is not in that vault here: bring its copy first",
    ],
    "vault.copyFirst",
  ],
  [["the cross-workspace secret is no longer listed for this chat"], "vault.crossGone"],
  [["the item changed; try again", "the request's vault or item changed; try again"], "vault.itemChanged"],
  [["the item is there already"], "vault.itemExists"],
  [
    [
      "the item is gone, or not one agents may ask for",
      "the item is gone already",
      "the request's vault or item is gone",
      "the item is not one agents may ask for",
    ],
    "vault.itemGone",
  ],
  [
    [
      "secrets now go into the encrypted vault",
      "the item is in the encrypted vault, changed by the app",
      "plain-library secrets are moved into the encrypted vault, not given out",
    ],
    "vault.nowEncrypted",
  ],
];
const VAULT_BY_TEXT = new Map(VAULT_TEXTS.flatMap(([texts, key]) => texts.map((t) => [t, key] as const)));

/// Words the lock rules and the vault checks (vault/crypto.ts, the rules package) give a write, by `vault_invalid`.
const INVALID_TEXTS = new Map<string, string>([
  ["the box certificate's device is not an app device in the lock", "vault.keyDeviceGone"],
  ["a vault is signed by one of its owner's devices in the lock", "vault.signerGone"],
  ["the key ask's device is not an app device in the lock", "vault.deviceNotAdmitted"],
  ["the join ask's device is not an app device of that member in the lock", "vault.deviceNotAdmitted"],
  ["only a managing member of the vault may dismiss join requests", "vault.notAdmin"],
  ["only a workspace owner or admin may dismiss join requests", "workspace.managersOnly"],
]);
const NEEDS_LOCK_TEXT = "the vault needs the workspace's security mode (its lock) pinned on this station";
const MEMBER_NOT_IN_LOCK = /^member .+ is not in the lock$/;

/// The code of a vault route's refusal: its legacy `code` and its words (both must be the main line's).
export function vaultRefusalCode(legacyCode: string, text: string): NoticeCode | undefined {
  switch (legacyCode) {
    case "vault_needs_lock":
      return text === NEEDS_LOCK_TEXT ? K("vault.needsLock") : undefined;
    case "vault_box_missing":
      return text === "publish this device's box certificate before requesting to join" ? K("vault.boxMissing") : undefined;
    case "join_cancelled":
      return text === "that join request was cancelled or superseded before approval" ? K("vault.joinCancelled") : undefined;
    case "lock_changed":
      return text === "the workspace's security mode changed while the requests were prepared; try again" ? K("vault.lockChanged") : undefined;
    case "lock_unconfirmed":
      return text === "this device is no longer admitted to the workspace" ? K("vault.deviceNotAdmitted") : undefined;
    case "vault_not_admin":
      return text === "only an existing managing admin of this workspace vault may update it" ? K("vault.notAdmin") : undefined;
    case "vault_locked":
      return text === "secrets now go into the encrypted vault" ? K("vault.nowEncrypted") : undefined;
    case "vault_invalid": {
      if (MEMBER_NOT_IN_LOCK.test(text)) return K("vault.memberNotInLock");
      const key = INVALID_TEXTS.get(text);
      return key === undefined ? undefined : K(key);
    }
    case "vault_refused": {
      const key = VAULT_BY_TEXT.get(text);
      return key !== undefined ? K(key) : requestRefusalCode(text);
    }
    default:
      return undefined;
  }
}

const PASSWORD_NEEDS_LOCK_TEXT = "password grants require a lock pinned on this station; enable safe mode or set up your personal lock in Settings > Security";

/// The code of a password decision's refusal.
export function passwordRefusalCode(legacyCode: string, text: string): NoticeCode | undefined {
  if (legacyCode === "password_needs_lock") return text === PASSWORD_NEEDS_LOCK_TEXT ? K("password.needsLock") : undefined;
  return legacyCode === "password_refused" ? requestRefusalCode(text) : undefined;
}

const SIGNIN_TEXTS = new Map<string, string>([
  ["no such sign-in", "signin.gone"],
  ["only the person the chat's agent works for signs it in", "signin.notYours"],
  ["the sign-in was let go (a day undecided)", "signin.letGo"],
  ["the sign-in is being filled", "signin.filling"],
  ["nothing to fill: give username, password or code", "signin.nothing"],
  ["the password manager's login is no longer held: pick it again on the card", "signin.loginGone"],
]);
const SIGNIN_ENDED = /^the sign-in is (?:done|denied|withdrawn|expired|ended) already$/;

/// The code of a sign-in refusal's text.
export function signinRefusalCode(text: string): NoticeCode | undefined {
  if (text === FARVIEW_UNSUPPORTED) return K("signin.farviewUnsupported");
  const key = SIGNIN_TEXTS.get(text);
  if (key !== undefined) return K(key);
  return SIGNIN_ENDED.test(text) ? K("signin.ended") : undefined;
}

/// Every sentence the tables above take as main's own (the legacy-code branches' and the sign-in ones too), for the test
/// that finds each in the station's source: a sentence reworded there must be reworded here, or it loses its code.
export const CLASSIFIED_TEXTS: string[] = [
  ...REQUEST_BY_TEXT.keys(),
  ...VAULT_BY_TEXT.keys(),
  ...INVALID_TEXTS.keys(),
  ...SIGNIN_TEXTS.keys(),
  NEEDS_LOCK_TEXT,
  PASSWORD_NEEDS_LOCK_TEXT,
  "publish this device's box certificate before requesting to join",
  "that join request was cancelled or superseded before approval",
  "the workspace's security mode changed while the requests were prepared; try again",
  "this device is no longer admitted to the workspace",
  "only an existing managing admin of this workspace vault may update it",
];
