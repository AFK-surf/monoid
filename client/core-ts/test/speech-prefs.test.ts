// Where speech typed into the composer is heard on this device (the prefs' `speechMode`, `speechPlugin`,
// `speechStation`, `speechPorts`): kept as said, refused where wrong, none goes back to the system's own dictation.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Core } from "../src/core.ts";
import type { FakeHost } from "../src/testing.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

async function ask(host: FakeHost, core: Core, ui: number, id: number, name: string, params: unknown): Promise<J> {
  call(core, ui, id, name, params);
  await host.settle();
  const i = host.emitted.findIndex(([, m]) => (m as J).id === id && ("ok" in (m as J) || "error" in (m as J)));
  if (i < 0) throw new Error(`${name} not answered`);
  const [[, m]] = host.emitted.splice(i, 1);
  return m as J;
}

test("speech_input_is_kept_on_this_device_refused_where_wrong_and_none_goes_back_to_dictation", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).speechMode, undefined);
  const good = { speechMode: "device", speechPlugin: "whisper-local", speechStation: "ws-1/st-1", speechPorts: "8080,65535" };
  assert.ok("ok" in (await ask(host, core, ui, 2, "prefs.set", good)));
  apply(host, values);
  for (const [k, want] of Object.entries(good)) assert.equal(v(values, 1)[k], want);
  let id = 3;
  for (const bad of [
    { speechMode: "native" },
    { speechMode: true },
    { speechPlugin: "" },
    { speechPlugin: "x".repeat(301) },
    { speechStation: 7 },
    { speechPorts: "0" },
    { speechPorts: "080" },
    { speechPorts: "65536" },
    { speechPorts: "1,2,3,4,5,6,7,8,9" },
    { speechPorts: "8080," },
    { speechPorts: 8080 },
  ] as J[]) {
    assert.equal((await ask(host, core, ui, id++, "prefs.set", bad)).error.code, "invalid_params", JSON.stringify(bad));
  }
  apply(host, values);
  assert.equal(v(values, 1).speechPorts, "8080,65535");
  // (the system's own dictation, turned on in 设置 › 插件)
  assert.ok("ok" in (await ask(host, core, ui, id++, "prefs.set", { speechMode: "system" })));
  apply(host, values);
  assert.equal(v(values, 1).speechMode, "system");
  await ask(host, core, ui, id++, "prefs.set", { speechMode: null, speechPorts: null });
  apply(host, values);
  assert.equal(v(values, 1).speechMode, undefined);
  assert.equal(v(values, 1).speechPorts, undefined);
  assert.equal(v(values, 1).speechPlugin, "whisper-local");
});

test("a speech plugin's choices are kept by plugin and name, merged as said, refused where wrong", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 1).speechConfig, {});
  assert.ok("ok" in (await ask(host, core, ui, 2, "prefs.set", { speechConfig: { "monoid.stt.dashscope.region": "intl" } })));
  assert.ok("ok" in (await ask(host, core, ui, 3, "prefs.set", { speechConfig: { "monoid.stt.dashscope.model": "paraformer-realtime-v2" } })));
  apply(host, values);
  assert.deepEqual(v(values, 1).speechConfig, { "monoid.stt.dashscope.model": "paraformer-realtime-v2", "monoid.stt.dashscope.region": "intl" });
  let id = 4;
  const full = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`p.k${i}`, "v"]));
  for (const bad of [
    { speechConfig: { "Monoid.x": "v" } },
    { speechConfig: { "a b": "v" } },
    { speechConfig: { ["x".repeat(81)]: "v" } },
    { speechConfig: { "p.k": 1 } },
    { speechConfig: { "p.k": true } },
    { speechConfig: { "p.k": "密".repeat(43) } },
    { speechConfig: full },
    { speechConfig: "intl" },
  ] as J[]) {
    assert.equal((await ask(host, core, ui, id++, "prefs.set", bad)).error.code, "invalid_params", JSON.stringify(bad).slice(0, 60));
  }
  assert.ok("ok" in (await ask(host, core, ui, id++, "prefs.set", { speechConfig: { "p.k": "密".repeat(42) } })), "126 bytes fit");
  assert.ok("ok" in (await ask(host, core, ui, id++, "prefs.set", { speechConfig: { "monoid.stt.dashscope.region": null, "p.k": null } })));
  apply(host, values);
  assert.deepEqual(v(values, 1).speechConfig, { "monoid.stt.dashscope.model": "paraformer-realtime-v2" });
});
