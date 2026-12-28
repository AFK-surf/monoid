// Firebase Cloud Messaging, for the Android apps: the HTTP v1 API, as the Firebase project's
// service account (FCM_SERVICE_ACCOUNT, its JSON). The account signs an RS256 JWT, Google's token endpoint trades it
// for an access token (google.ts).
//
// One cloud serves both products' apps (still.fail's and monoid's), each app in a Firebase project of its own, and a
// token is sent to only by its own project's account (another's is answered SENDER_ID_MISMATCH). The other projects'
// accounts are FCM_SERVICE_ACCOUNT_MORE (one, or a list): a token is tried with the project it was last sent by, then
// with the others, and the project that took it is kept with its registration (push.ts).
import { accessToken, dropToken, serviceAccount, type ServiceAccount } from "./google";
import { errorText, failureWorthTelling, type Outcome, type PushFailed } from "./webpush";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

/** Extracts a safe FCM error code (`error.details[].errorCode` or `error.status`, no token/PII) from a JSON error body. */
function fcmErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { status?: unknown; details?: unknown } };
    const err = parsed?.error;
    if (Array.isArray(err?.details)) {
      for (const d of err.details) {
        const code = (d as { errorCode?: unknown } | null)?.errorCode;
        if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
      }
    }
    if (typeof err?.status === "string" && /^[A-Z0-9_]{1,64}$/.test(err.status)) return err.status;
  } catch {}
  return undefined;
}

/** FCM_SERVICE_ACCOUNT, then each of FCM_SERVICE_ACCOUNT_MORE (one account's JSON, or a list of them): those that are one. */
export function serviceAccounts(json: string | undefined, more: string | undefined): ServiceAccount[] {
  const all: (ServiceAccount | null)[] = [serviceAccount(json)];
  if (more) {
    try {
      const value = JSON.parse(more) as unknown;
      for (const one of Array.isArray(value) ? value : [value]) all.push(serviceAccount(JSON.stringify(one)));
    } catch {
      // (not JSON: none more)
    }
  }
  const seen = new Set<string>();
  return all.filter((a): a is ServiceAccount => a !== null && !seen.has(a.project_id) && !!seen.add(a.project_id));
}

/**
 * A high-priority data message to a device's token, every value of `data` a string, as FCM wants (the app replaces a
 * chat's notification itself, by its tag). The token is gone when FCM says so (404, UNREGISTERED); "other" when it is
 * another project's app's (SENDER_ID_MISMATCH).
 */
export async function fcmPush(account: ServiceAccount, token: string, data: Record<string, string>, told?: PushFailed, silent = false): Promise<Outcome | "other"> {
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`;
  // (a dismissal takes notifications off and shows nothing: normal priority, never one of the app's high-priority budget)
  const body = JSON.stringify({ message: { token, data: silent ? { type: "dismiss", tag: data.tag ?? "", urgentTag: data.urgentTag ?? "" } : data, android: { priority: silent ? "NORMAL" : "HIGH" } } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const tokenPromise = accessToken(account, SCOPE);
    const access = await tokenPromise;
    if (!access) {
      told?.({ error: "no access token" });
      return "failed";
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body,
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return "sent";
    }
    const text = await response.text().catch(() => "");
    if (response.status === 401) {
      dropToken(account, SCOPE, tokenPromise);
      if (attempt === 0) continue;
    }
    if (text.includes("SENDER_ID_MISMATCH")) return "other";
    if (response.status === 404 || text.includes("UNREGISTERED")) return "gone";
    console.warn(`fcm push: ${response.status} ${text.slice(0, 200)}`);
    const code = fcmErrorCode(text);
    if (failureWorthTelling(response.status)) told?.({ status: response.status, ...(code ? { error: code } : {}) });
    return "failed";
  }
  return "failed";
}

/**
 * `fcmPush` with each of `accounts` in turn, the project it was last sent by (`known`) first, till one takes it: what
 * came of it, and the project that took it. Gone only when none took it and one said gone; one project's "gone" for a
 * token of another's moves on to the next.
 */
export async function fcmPushAny(accounts: ServiceAccount[], token: string, known: string | undefined, data: Record<string, string>, told?: PushFailed, silent = false): Promise<{ outcome: Outcome; app?: string }> {
  const order = [...accounts.filter((a) => a.project_id === known), ...accounts.filter((a) => a.project_id !== known)];
  let failed = false, gone = false;
  for (const account of order) {
    // A transport failure for one project must still let the token reach its own project.
    const outcome = await fcmPush(account, token, data, told, silent).catch((error) => {
      console.warn(`fcm push: ${error}`);
      told?.({ error: errorText(error) });
      return "failed" as const;
    });
    if (outcome === "sent") return { outcome, app: account.project_id };
    if (outcome === "failed") failed = true;
    if (outcome === "gone") gone = true;
  }
  if (!failed && !gone && order.length) console.warn("fcm push: no project of ours has this token");
  return { outcome: failed ? "failed" : gone ? "gone" : "failed" };
}
