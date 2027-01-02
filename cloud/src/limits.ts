// Re-export the shared relay budget from cloud/relay/limits.ts.
export { LIMITS } from "../relay/limits.ts";

/** Per-IP burst and auth-failure limits for Provisioning (`sfpk_`) API keys (login-limiter.ts `LoginLimiter`). */
export const API_KEY_RATE = {
  windowSec: 60,
  maxReq: 120,
  failWindowSec: 60,
  maxFail: 10,
} as const;
