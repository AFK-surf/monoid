// What a builder's answer says of the thread CPU it took (`cpuMs`, for the station's `engine summary`): checked here
// as a finite number not below 0, then taken out, so contract and golden checks compare what the answer says else.
import assert from "node:assert/strict";

export function withoutCpuMs<T>(answer: T, what = "a builder's answer"): T {
  assert.ok(answer !== null && typeof answer === "object" && !Array.isArray(answer), `${what} is an object`);
  const { cpuMs, ...rest } = answer as Record<string, unknown>;
  assert.equal(typeof cpuMs, "number", `${what} says cpuMs: ${JSON.stringify(answer)}`);
  assert.ok(Number.isFinite(cpuMs) && (cpuMs as number) >= 0, `${what}'s cpuMs is finite and not below 0: ${String(cpuMs)}`);
  return rest as T;
}
