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

/** Whether this sign-in asks which account, the mark let go of. */
export function takeSelectAccount(): boolean {
  let marked = false;
  try {
    marked = sessionStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
  try {
    sessionStorage.removeItem(KEY);
  } catch { /* storage refused removal: keep the read result */ }
  return marked;
}

/** Whether the core's sign-in address `url` asks which account (`auth.begin` with `prompt=select_account`). */
export function asksSelectAccount(url: string): boolean {
  try {
    return new URL(url, "https://sign-in.invalid").searchParams
      .getAll("prompt")
      .some((value) => value.split(/\s+/).includes("select_account"));
  } catch {
    return false;
  }
}

/** The sign-in page's address for signing in as another account from a page at `at` (a console's 切换账号), the
 * next sign-in marked to ask which account: else the provider signs the one it remembers in again. */
export function signInAnother(at: { pathname: string; search: string; hash: string }): string {
  markSelectAccount();
  return signInFrom(at);
}
