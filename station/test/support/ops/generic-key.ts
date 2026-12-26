/// The key a refusal that says no reason of its own is answered with, by its status (pion/station-main station_ops
/// `notice_code.pion`): none where a core words the status by itself.
export function genericKeyOf(status: number): string | undefined {
  if (status < 400 || status === 401 || status === 403 || status === 501) return undefined;
  const name =
    status === 404 || status === 410 ? "notFound"
    : status === 409 || status === 412 ? "conflict"
    : status === 413 ? "tooLarge"
    : status === 408 || status === 429 || status === 503 ? "busy"
    : status >= 500 ? "failed"
    : "badRequest";
  return `station.refused.${name}`;
}
