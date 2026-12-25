import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { full, lessBusy, weight } from "../../shared/station-busy.ts";

describe("station-busy core-normalized load", () => {
  it("ties idle 4-core 7.5% and 18-core 15.2% CPU via 25% floor bucketing", () => {
    const small = { agents: 0, cpu: 0.075, loadPerCore: 0.2, cores: 4 };
    const big = { agents: 0, cpu: 0.152, loadPerCore: 0.2, cores: 18 };
    assert.equal(weight(small), 0);
    assert.equal(weight(big), 0);
    assert.equal(lessBusy(small, big), 0);
    assert.equal(lessBusy(big, small), 0);
  });

  it("normalizes agent counts by core count and falls back safely for older stations", () => {
    const small = { agents: 1, cpu: 0.075, cores: 4 };
    const big = { agents: 1, cpu: 0.152, cores: 18 };
    assert.ok(weight(big) < weight(small));
    assert.ok(lessBusy(big, small) < 0);

    const legacy = { agents: 1, cpu: 0 };
    assert.equal(weight(legacy), 1);
  });

  it("distinguishes 0 vs 1 turn on 18-core stations and multiplies before dividing", () => {
    const idle18 = { agents: 0, cpu: 0.15, cores: 18 };
    const one18 = { agents: 1, cpu: 0.15, cores: 18 };
    assert.equal(weight(idle18), 0);
    assert.ok(weight(one18) > 0);
    assert.ok(lessBusy(idle18, one18) < 0);

    const four18 = { agents: 4, cpu: 0.1, cores: 18 };
    const five18 = { agents: 5, cpu: 0.1, cores: 18 };
    const one4 = { agents: 1, cpu: 0.1, cores: 4 };
    assert.ok(lessBusy(four18, one4) < 0);
    assert.ok(lessBusy(one4, five18) < 0);

    // Exact integer results when agents * 4 is divisible by cores (no ULP drift).
    assert.equal(weight({ agents: 9, cpu: 0.1, cores: 18 }), 2);
    assert.equal(weight({ agents: 18, cpu: 0.1, cores: 18 }), 4);
  });

  it("preserves full gating at CPU >= 0.9 or loadPerCore >= 1.5", () => {
    assert.equal(full({ agents: 0, cpu: 0.899, loadPerCore: 1.49, cores: 18 }), false);
    assert.equal(full({ agents: 0, cpu: 0.9, loadPerCore: 0.1, cores: 18 }), true);
    assert.equal(full({ agents: 0, cpu: 0.1, loadPerCore: 1.5, cores: 18 }), true);
    assert.ok(lessBusy({ agents: 20, cpu: 0.8, cores: 4 }, { agents: 0, cpu: 0.9, cores: 18 }) < 0);
  });
});
