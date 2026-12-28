export const HEALTHY_SAMPLE_RATE = 0.1;
const SLOW_NOTIFY_MS = 1_000;

/** Only a slow notification explains a slow HTTP request. A fast sample can still have a slow caller. */
export function pushSampling(failed: number, presenceTimedOut: boolean, notifyMs: number, sample: () => boolean) {
  const slow = notifyMs >= SLOW_NOTIFY_MS;
  const reason = failed > 0 ? "failed" : presenceTimedOut ? "presence_timeout" : slow ? "slow" : sample() ? "sampled" : null;
  if (!reason) return null;
  return {
    attributes: { "stillfail.sampled_reason": reason, "stillfail.sample_rate": reason === "sampled" ? HEALTHY_SAMPLE_RATE : 1 },
    notes: slow ? { "stillfail.push.traced": 1 } : undefined,
  };
}
