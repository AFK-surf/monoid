// What a vault request's refusal is told as: the key of the words the station wrote. Each is the main-line words exactly
// (a template by an anchored pattern); words not in it have no key.

export const REQUEST_TEXTS: [string[], string][] = [
  [["this station no longer holds the request's box (the station process restarted cold): ask again", "the secret is gone (the station process restarted cold): the agent asks again"], "station.refused.request.lostOnColdStart"],
  [["this station no longer holds the request's box (the host machine rebooted): ask again", "the secret is gone (the host machine rebooted): the agent asks again"], "station.refused.request.lostOnReboot"],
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
    "station.refused.request.gone",
  ],
  [["the request changed; try again"], "station.refused.request.changed"],
  [
    [
      "this station no longer holds the request's box (it restarted): ask again",
      "the secret is gone (the station restarted): the agent asks again",
    ],
    "station.refused.request.lostOnRestart",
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
    "station.refused.request.notYours",
  ],
];
const REQUEST_BY_TEXT = new Map(REQUEST_TEXTS.flatMap(([texts, key]) => texts.map((t) => [t, key] as const)));
const REQUEST_STATUS = /^the request is (granted|denied|expired|withdrawn)$/;

const REQUEST_STATUS_KEYS: Record<string, string> = {
  granted: "station.refused.request.granted",
  denied: "station.refused.request.denied",
  expired: "station.refused.request.expired",
  withdrawn: "station.refused.request.withdrawn",
};

/// The key of a request's refusal text (`pending` has none), or none.
export function requestRefusalKey(text: string): string | undefined {
  const status = REQUEST_STATUS.exec(text)?.[1];
  return REQUEST_BY_TEXT.get(text) ?? (status === undefined ? undefined : REQUEST_STATUS_KEYS[status]);
}
