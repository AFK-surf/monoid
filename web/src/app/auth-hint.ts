// Only a boot shortcut. The worker still checks the accounts and their sessions.
const KEY = "stillfail.authHint";
type Hint = { s: "0" | "1"; t: number; seq: number; signedOut?: boolean };
export type AccountsFrame = { accountsAt: [number, number]; value: unknown[]; signedOut: boolean };

function read(): Hint | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === "0" || raw === "1") return { s: raw, t: 0, seq: 0 };
    if (!raw) return null;
    const hint = JSON.parse(raw) as Hint;
    if ((hint.s === "0" || hint.s === "1") && Number.isSafeInteger(hint.t) && hint.t >= 0
        && Number.isSafeInteger(hint.seq) && hint.seq >= 0) return hint;
  } catch { /* missing, unreadable or malformed */ }
  return null;
}

export function authHint(): Hint["s"] | null {
  return read()?.s ?? null;
}

function write(hint: Hint): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(hint));
  } catch {
    // A stale zero must not hide an account after the core takes the handover.
    if (hint.s === "1") {
      try { localStorage.removeItem(KEY); } catch { /* storage refused */ }
    }
  }
}

// A handover has no worker sequence. Prefer loading the app to redirecting on
// a tie, even if a previous leader has more frames in flight in this millisecond.
function signedIn(t: number): void {
  write({ s: "1", t, seq: Number.MAX_SAFE_INTEGER });
}

export function handedIn(): void {
  signedIn(Math.max(Date.now(), read()?.t ?? 0));
}

// Apply the leader's version before Invar sees the list. Return whether to
// suppress automatic sign-in for this empty list, even if storage is unavailable.
export function setAuthHint(frame: AccountsFrame, readHanded: () => readonly unknown[] | null): boolean {
  const [t, seq] = frame.accountsAt;
  const empty = frame.value.length === 0;
  if (empty && (readHanded()?.length ?? 0) > 0) return true;
  const prev = read();
  if (prev && (t < prev.t || (t === prev.t && seq <= prev.seq))) {
    // A replacement leader starts at sequence zero. A signed-in tie wins.
    if (!empty && prev.s === "0" && t === prev.t) signedIn(t);
    return empty && (prev.s === "1" || prev.signedOut === true || frame.signedOut);
  }
  // A new leader can report the same empty list without the completed call.
  const signedOut = empty && (frame.signedOut || prev?.signedOut === true);
  write({ s: empty ? "0" : "1", t, seq, ...(signedOut ? { signedOut } : {}) });
  return signedOut;
}
