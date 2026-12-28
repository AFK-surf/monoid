// A station updates its earliest deadline over the existing presence socket.
export const STATION_DUE_GRACE_MS = 120_000;

export function stationDueFrom(value: unknown): number | null | undefined {
  if (!value || typeof value !== "object" || !("type" in value)
    || value.type !== "schedule_due" || !("next_due_at" in value)) return undefined;
  const next = value.next_due_at;
  if (next === null) return null;
  if (typeof next === "number" && Number.isSafeInteger(next) && next > 0
    && next <= Number.MAX_SAFE_INTEGER - STATION_DUE_GRACE_MS) return next;
  return undefined;
}
