// Whether the next sign-in begun in this tab asks still.fail cloud's identity provider which account
// (`prompt=select_account`): after a sign-out here, or where the app's core said so (adding an account), so the account
// the provider remembers is not signed in again without asking. A first sign-in asks nothing, no click more. A mark of
// this tab's alone (sessionStorage), taken by the sign-in it is for.
import { signInFrom } from "./return-to.ts";

const KEY = "stillfail.selectAccount";

/** The next sign-in in this tab asks which account. */
export function markSelectAccount(): void {
  try { sessionStorage.setItem(KEY, "1"); } catch { /* storage refused: it asks nothing */ }
}

/** Whether the sign-in begun next asks which account (the mark kept, or the page's own `query` says so): its person is
 *  here already. */
export function willSelectAccount(query: string): boolean {
  if (new URLSearchParams(query).get("prompt") === "select_account") return true;
  try { return sessionStorage.getItem(KEY) === "1"; } catch { return false; }
}

/** Whether this sign-in asks which account, the mark let go of. */
export function takeSelectAccount(): boolean {
  try {
    const marked = sessionStorage.getItem(KEY) === "1";
    sessionStorage.removeItem(KEY);
    return marked;
  } catch {
    return false;
  }
}

/** Whether the core's sign-in address `url` asks which account (`auth.begin` with `prompt=select_account`). */
export function asksSelectAccount(url: string): boolean {
  try { return new URL(url, "https://sign-in.invalid").searchParams.get("prompt") === "select_account"; } catch { return false; }
}

/** The sign-in page's address for signing in as another account from a page at `at` (a console's 切换账号), the
 * next sign-in marked to ask which account: else the provider signs the one it remembers in again. */
export function signInAnother(at: { pathname: string; search: string; hash: string }): string {
  markSelectAccount();
  return signInFrom(at);
}
