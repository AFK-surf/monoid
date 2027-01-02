// How many sign-ins an address may start, codes an email may be sent, and API-key calls an address may make: one
// LoginLimiter object each (LOGIN_LIMITS), keyed by a salted hash of the address or email, so none of it reaches the
// Directory. Its counters go at the end of their day or window (`alarm`), and it keeps nothing else.
import { DurableObject } from "cloudflare:workers";
import { digest, nowSeconds } from "./auth";
import type { EnvBase } from "./env";
import { API_KEY_RATE } from "./limits";

/** What a limiter reads: how many times the bounds this cloud allows (env.ts `LOGIN_LIMIT_TIMES`). */
export type LimiterEnv = Pick<EnvBase, "LOGIN_LIMIT_TIMES">;
/** What the functions that reach a limiter read. */
type LimitsEnv = Pick<EnvBase, "LOGIN_LIMITS" | "AUTH_SIGNING_KEY">;

/** One address's or email's limiter (its salted hash names it): its counters, each in a bucket of its own. */
export class LoginLimiter extends DurableObject<LimiterEnv> {
  /** One sign-in started from an address: 10 a minute, 100 a day. */
  async consume(): Promise<boolean> {
    return this.consumeBucket("limits", 10, 100);
  }

  /** One more under `key`, whose counts reset each minute and each day: refused at `shortMax` a minute or `dailyMax` a
   * day, each times `LOGIN_LIMIT_TIMES`. A subclass keeps a bucket of its own under another key. */
  protected async consumeBucket(key: string, shortMax: number, dailyMax: number): Promise<boolean> {
    const now = nowSeconds();
    const minute = Math.floor(now / 60);
    const day = Math.floor(now / 86400);
    const old = this.ctx.storage.kv.get<{
      minute: number;
      short: number;
      day: number;
      daily: number;
    }>(key);
    const next = {
      minute,
      day,
      short: old?.minute === minute ? old.short : 0,
      daily: old?.day === day ? old.daily : 0,
    };
    const times = Math.max(1, Math.floor(Number(this.env.LOGIN_LIMIT_TIMES ?? 1)) || 1);
    if (next.short >= shortMax * times || next.daily >= dailyMax * times) return false;
    next.short++;
    next.daily++;
    this.ctx.storage.kv.put(key, next);
    await this.ctx.storage.setAlarm((day + 1) * 86400 * 1000); // timer: drop the bucket's daily count at midnight UTC
    return true;
  }

  /** One code sent to an email, this object keyed by its salted hash: 5 an hour, 10 a day. */
  async consumeMail(): Promise<boolean> {
    const now = nowSeconds();
    const hour = Math.floor(now / 3600);
    const day = Math.floor(now / 86400);
    const old = this.ctx.storage.kv.get<{ hour: number; hourly: number; day: number; daily: number }>("mail");
    const next = { hour, day, hourly: old?.hour === hour ? old.hourly : 0, daily: old?.day === day ? old.daily : 0 };
    if (next.hourly >= 5 || next.daily >= 10) return false;
    next.hourly++;
    next.daily++;
    this.ctx.storage.kv.put("mail", next);
    await this.ctx.storage.setAlarm((day + 1) * 86400 * 1000); // timer: drop the daily email quota at midnight UTC
    return true;
  }

  /**
   * Checks auth-failure and burst quotas for API keys in one RPC before hitting the singleton
   * Directory DO, reusing LOGIN_LIMITS with zero new bindings.
   */
  async checkAndConsumeApi(
    windowSec: number,
    maxReq: number,
    failWindowSec: number,
    maxFail: number,
  ): Promise<{ ok: boolean; retryAfter: number }> {
    const now = nowSeconds();
    const failWin = Math.floor(now / failWindowSec);
    const failOld = this.ctx.storage.kv.get<{ window: number; count: number }>("api_fail");
    const failCount = failOld?.window === failWin ? failOld.count : 0;
    if (failCount >= maxFail) {
      return { ok: false, retryAfter: Math.max(1, (failWin + 1) * failWindowSec - now) };
    }
    const reqWin = Math.floor(now / windowSec);
    const reqOld = this.ctx.storage.kv.get<{ window: number; count: number }>("api_req");
    const reqCount = reqOld?.window === reqWin ? reqOld.count : 0;
    if (reqCount >= maxReq) {
      return { ok: false, retryAfter: Math.max(1, (reqWin + 1) * windowSec - now) };
    }
    this.ctx.storage.kv.put("api_req", { window: reqWin, count: reqCount + 1 });
    const expireMs = Math.max((reqWin + 2) * windowSec, (failWin + 2) * failWindowSec) * 1000;
    await this.ctx.storage.setAlarm(expireMs); // timer: clear the API call counters after the last quota window
    return { ok: true, retryAfter: 0 };
  }

  /** Records a failed API-key authentication (a 401) in the same per-address limiter bucket. */
  async recordApiFailure(failWindowSec: number): Promise<void> {
    const now = nowSeconds();
    const failWin = Math.floor(now / failWindowSec);
    const failOld = this.ctx.storage.kv.get<{ window: number; count: number }>("api_fail");
    const failCount = failOld?.window === failWin ? failOld.count : 0;
    this.ctx.storage.kv.put("api_fail", { window: failWin, count: failCount + 1 });
    await this.ctx.storage.setAlarm((failWin + 2) * failWindowSec * 1000); // timer: expire the failed API key window after its grace period
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

/** The limiter of one kind of API key (`bucket`, the caller's name for it, such as its prefix) at the request's address. */
async function apiKeyLimiter(env: LimitsEnv, request: Request, bucket: string) {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:apikey:${bucket}:${ip}`));
}

export async function checkApiKeyRate(env: LimitsEnv, request: Request, bucket: string): Promise<{ ok: boolean; retryAfter: number }> {
  return (await apiKeyLimiter(env, request, bucket)).checkAndConsumeApi(
    API_KEY_RATE.windowSec,
    API_KEY_RATE.maxReq,
    API_KEY_RATE.failWindowSec,
    API_KEY_RATE.maxFail,
  );
}

export async function recordApiKeyFailure(env: LimitsEnv, request: Request, bucket: string): Promise<void> {
  await (await apiKeyLimiter(env, request, bucket)).recordApiFailure(API_KEY_RATE.failWindowSec);
}

/** One sign-in started from the request's address (LoginLimiter `consume`): false, refused as too many. */
export async function consumeLoginRate(env: LimitsEnv, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return env.LOGIN_LIMITS.getByName(await digest(`${env.AUTH_SIGNING_KEY}:${ip}`)).consume();
}
