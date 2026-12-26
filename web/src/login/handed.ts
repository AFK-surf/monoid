// The accounts signed in on the web's sign-in page (signin.ts), left in this browser for the next page's core to take
// in (its `migrate`: src/app/handover.ts, src/pages/core.ts) and kept here until it says it has.

/** The accounts signed in here, for the next page's core to take. */
const HANDED = "stillfail.signedIn";

/** An account as the core's `migrate` takes it. */
export type Handed = { sub: string; email: string; name: string; picture: string; access: string; refresh: string; accessExpires: number };

function safeLocal(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

function safeSession(): Storage | null {
  try { return typeof sessionStorage === "undefined" ? null : sessionStorage; } catch { return null; }
}

function writeHanded(storage: Storage | null, account: Handed): boolean {
  if (!storage) return false;
  try {
    const was = taken(storage.getItem(HANDED)).filter((a) => a.sub !== account.sub);
    storage.setItem(HANDED, JSON.stringify([...was, account]));
    return true;
  } catch {
    return false;
  }
}

function clearFrom(storage: Storage | null, list: Handed[]): void {
  if (!storage) return;
  try {
    const now = taken(storage.getItem(HANDED));
    if (now.length === 0) return;
    const left = now.filter((a) => !list.some((k) => k.sub === a.sub && (k.refresh === a.refresh || a.accessExpires < k.accessExpires)));
    if (left.length === now.length) return;
    if (left.length === 0) storage.removeItem(HANDED);
    else storage.setItem(HANDED, JSON.stringify(left));
  } catch {
    // The core already took these accounts. The same records can be handed over again.
  }
}

function isHanded(v: unknown): v is Handed {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const a = v as Record<string, unknown>;
  return typeof a.sub === "string" && a.sub !== ""
    && typeof a.email === "string"
    && typeof a.access === "string"
    && typeof a.refresh === "string"
    && typeof a.accessExpires === "number" && Number.isFinite(a.accessExpires)
    && (a.name === undefined || typeof a.name === "string")
    && (a.picture === undefined || typeof a.picture === "string");
}

function clearSubFrom(storage: Storage | null, sub: string): void {
  if (!storage) return;
  try {
    const now = taken(storage.getItem(HANDED));
    if (now.length === 0) return;
    const left = now.filter((a) => a.sub !== sub);
    if (left.length === now.length) return;
    if (left.length === 0) storage.removeItem(HANDED);
    else storage.setItem(HANDED, JSON.stringify(left));
  } catch {
    // Ignore fallback cleanup errors once primary storage holds the newer record.
  }
}

/** `account` left for the next core (one of the same person before it replaced). Returns false if storage refused access. */
export function hand(account: Handed): boolean {
  if (writeHanded(safeLocal(), account)) {
    clearSubFrom(safeSession(), account.sub);
    return true;
  }
  return writeHanded(safeSession(), account);
}

function taken(raw: string | null): Handed[] {
  try {
    const list = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(list) ? list.filter(isHanded) : [];
  } catch { return []; }
}

/**
 * The accounts signed in here that no core has said it keeps yet: for its `migrate`, left here until it does
 * (`kept`), so a core that fails before it answers leaves them for the next one (`migrate` again with an account it
 * already has changes nothing). Null if the browser refuses access to these records.
 */
export function handedOn(): Handed[] | null {
  let localList: Handed[] | null = null;
  try {
    const storage = safeLocal();
    if (storage) localList = taken(storage.getItem(HANDED));
  } catch {
    localList = null;
  }
  let sessionList: Handed[] = [];
  try {
    const storage = safeSession();
    if (storage) sessionList = taken(storage.getItem(HANDED));
  } catch {
    sessionList = [];
  }
  if (localList === null) return sessionList.length > 0 ? sessionList : null;
  if (sessionList.length === 0) return localList;
  const merged = new Map<string, Handed>();
  for (const a of localList) {
    const prev = merged.get(a.sub);
    if (!prev || a.accessExpires >= prev.accessExpires) merged.set(a.sub, a);
  }
  for (const a of sessionList) {
    const prev = merged.get(a.sub);
    if (!prev || a.accessExpires > prev.accessExpires) merged.set(a.sub, a);
  }
  return [...merged.values()];
}

/**
 * The core kept `list` (its `migrate` answered): gone from here. An account signed in again since (another session)
 * stays for the next core.
 */
export function kept(list: Handed[]): void {
  if (list.length === 0) return;
  clearFrom(safeLocal(), list);
  clearFrom(safeSession(), list);
}
