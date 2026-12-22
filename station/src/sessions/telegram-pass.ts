// What a Telegram connect's failing update is judged by in the hub: kept under `sessions/`, which imports nothing of `telegram/` but its types.

/// How many times one update must fail in the hub, and for how long, before it is passed (`passDue`; the Pion station's
/// `TG_PASS_AFTER_FAILURES` and `TG_PASS_AFTER_MS`): a message that fails for ever must not hold the bot's others back.
export const PASS_AFTER_FAILURES = 5;
export const PASS_AFTER_MS = 10 * 60_000;

const TRANSIENT_MARKERS = [
  "database is locked", "database table is locked", "sqlite_busy", "sqlite_locked", "sqlite_ioerr", "sqlite_full", "sqlite_readonly", "sqlite_cantopen",
  "i/o error", "database or disk is full", "readonly database", "unable to open database file",
  "ebusy:", "eagain:", "enospc:", "eio:", "erofs:", "emfile:", "enfile:",
  "no space left on device", "too many open files", "read-only file system", "resource temporarily unavailable",
  "handing its chats of this workspace to another station",
  "no account that may run it has a session free", "every account that may run it has its circuit open",
  "telegram connect stopped",
  "could not create connect workspace", "legacy edits preparation failed", "station stopping", "interrupted", "preempted:",
  "database disk image is malformed", "database is busy",
  "out of memory", "sqlite_nomem", "enomem", "file is not a database", "sqlite_notadb", "locking protocol", "sqlite_protocol", "database schema is locked", "eacces:", "eperm:", "connect.event refused:", "no profile to run on", "no profile has ",
];

/// Whether a failed update's error is the station's, not the message's (a store busy or full, a hand-over, a full or
/// stopped station): such an update is held for as long as it takes and never counted toward being passed. Read from
/// the text, as the Pion station can only do: the vectors fix both.
export function updateFailureTransient(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  if (typeof errcode === "number" && [5, 6, 8, 10, 13, 14].includes(errcode & 255)) return true;
  if (typeof code === "string" && ["EBUSY", "EAGAIN", "ENOSPC", "EIO", "EROFS", "EMFILE", "ENFILE"].includes(code)) return true;
  const text = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return TRANSIENT_MARKERS.some((m) => text.includes(m));
}

/// Whether an update that keeps failing has failed enough, for long enough, to be passed.
export const passDue = (failures: number, elapsedMs: number): boolean => failures >= PASS_AFTER_FAILURES && elapsedMs >= PASS_AFTER_MS;
