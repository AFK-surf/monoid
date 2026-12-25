import assert from "node:assert/strict";
import { test } from "node:test";
import { modelOf } from "../../shared/preset-records.ts";
import { contextAsked, contextMinFor, contextOfRun, lowContextWarning, windowOf } from "../src/sessions/context-cap.ts";
import { modelWindows } from "../src/api/overview.ts";
import { Said, setStationLang, stationLang } from "../src/ops/i18n.ts";
import { CHAT_CREATE } from "../src/tools/chat.ts";
import { learn } from "../src/accounts/catalog.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { CREATE, CREATE_PRESET, createForPeer } from "../src/sessions/opened.ts";
import { fromPeer } from "../src/sessions/messages.ts";
import { Rig } from "./hub-fakes.ts";

test("a stale context cap falls back to a valid profile default or the whole window", () => {
  for (const bad of [12_000, 0, -1, 100_000.5, 2_147_483_648]) {
    assert.equal(contextOfRun("codex", bad, 120_000), 120_000);
    assert.equal(contextOfRun("codex", bad, null), undefined);
    assert.equal(contextOfRun("codex", null, bad), undefined);
  }
  assert.equal(contextOfRun("claude", 100_000, 120_000), 100_000);
  assert.equal(contextOfRun("pi", 120_000, 120_000), undefined);
});

test("presets keep only whole context caps in range", () => {
  assert.equal(modelOf({ model: "opus", runtime: "claude", context: 99_999 })?.context, undefined);
  assert.equal(modelOf({ model: "opus", runtime: "claude", context: 100_000 })?.context, 100_000);
  for (const context of [12_000, 100_000.5, 2_147_483_648, "120000", true]) {
    assert.equal(modelOf({ model: "example", context })?.context, undefined);
  }
  for (const context of [50_000, 100_000, 20_000_000, 2_147_483_647]) {
    assert.equal(modelOf({ model: "example", context })?.context, context);
  }
});

test("chat_create requires positive tokens and leaves the minimum to the model", () => {
  assert.equal(CHAT_CREATE.inputSchema.properties.context.minimum, 1);
});

test("context bounds use the runtime and catalog window, including small models", () => {
  learn({ example: { context: 200_000 }, small: { context: 64_000 } });
  try {
    assert.equal(contextOfRun("codex", 99_999, null), 99_999);
    assert.equal(contextOfRun("claude", 99_999, null), undefined);
    assert.equal(contextOfRun("codex", 20_000_000, null), 20_000_000);
    assert.equal(contextOfRun("codex", 16_000, null, "small"), 16_000);
    assert.equal(contextOfRun("claude", 50_000, 120_000), 120_000);
    for (const runtime of ["agy", "codex", "mar"]) {
      assert.equal(contextMinFor(runtime), 32_000);
      assert.equal(contextAsked(50_000, "en", runtime, "example"), 50_000);
      assert.throws(() => contextAsked(12_000, "en", runtime, "example"), /example .*200000, 30% is 60000, minimum 32000/);
    }
    assert.throws(() => contextAsked(50_000, "en", "claude", "example"), /example .*200000, 30% is 60000, minimum 100000/);
    assert.match(lowContextWarning("example", 59_999)!, /29% .*<30%/);
    assert.equal(lowContextWarning("example", 60_000), undefined);
    assert.equal(lowContextWarning("missing", 50_000), undefined);
    assert.equal(lowContextWarning("example", 2_147_483_647, 2_147_483_647), undefined);
  } finally {
    learn({});
  }
});

test("local and peer chat_create and chat_configure tell the caller about low caps", async () => {
  const lang = stationLang();
  setStationLang("en");
  const near = new Rig({ link: true });
  const far = new Rig({ link: true });
  const model = "gpt-5.4";
  learn({ [model]: { context: 200_000 } });
  try {
    for (const r of [near, far]) {
      r.raw.profiles = [{ id: "cx", runtime: "codex", home: "homes/cx", model, models: [model, "gpt-wide[1m]"] }];
      r.config = hubConfig(r.raw, r.dir);
    }
    near.hub.onPeer(async (_station, request) => {
      if (request.method === "peers") return { workspace: "ws", stations: [{ id: "st", name: "cedar" }, { id: "far", name: "orchard" }], current: true };
      if (request.method === CREATE || request.method === CREATE_PRESET) return createForPeer(far.hub, "near", request);
      return fromPeer(far.hub, "near", request);
    });
    const [caller] = await newSession(near.hub, { runtime: "codex", model, createdBy: "lin@example.com" });
    const tooSmall = /gpt-5\.4 .*200000, 30% is 60000, minimum 32000/;
    assert.match(await near.refused(caller, "chat_create", { for: "me", text: "hello", key: "low", runtime: "codex", model, context: 12_000 }), tooSmall);
    assert.match(await near.refused(caller, "chat_configure", { context: 12_000 }), tooSmall);
    const byProfile = { for: "me", text: "hello", runtime: "codex", profile: "cx" };
    assert.match(await near.refused(caller, "chat_create", { ...byProfile, key: "profile-low", context: 12_000 }), tooSmall);
    for (const station of [undefined, "orchard"]) {
      const args = { ...byProfile, key: `profile-${station}`, station, context: 50_000 };
      assert.match(await near.call(caller, "chat_create", args), /25% .*<30%.*gpt-5\.4.*200000/);
      if (station) assert.match(await near.call(caller, "chat_create", args), /25% .*<30%.*gpt-5\.4.*200000/);
    }
    const preset = "Small budget";
    await near.hub.presets.add(null, { name: preset, dirs: [], instructions: "", model: { runtime: "codex", model, context: 50_000 } }, "local");
    for (const station of [undefined, "orchard"]) {
      const created = await near.call(caller, "chat_create", { for: "me", text: "hello", key: `preset-${station}`, preset, station });
      assert.match(created, /25% .*<30%.*gpt-5\.4.*200000/);
    }
    assert.match(JSON.parse(await near.call(caller, "chat_configure", { preset })).contextWarning, /25% .*<30%/);
    for (const context of [50_000, 60_000, 20_000_000, 0]) {
      const warning = lowContextWarning(model, context);
      if (context !== 0) for (const station of [undefined, "orchard"]) {
        const reply = await near.call(caller, "chat_create", { for: "me", key: `cap-${station}-${context}`, text: "hello", station, runtime: "codex", model, context });
        assert.match(reply, /^Opened /);
        if (warning) assert.ok(reply.endsWith(warning), reply);
        else assert.doesNotMatch(reply, /Warning:/);
      }
      const result = JSON.parse(await near.call(caller, "chat_configure", { context }));
      assert.equal(result.after.context, context || null);
      assert.equal(result.contextWarning, warning);
    }
    await near.call(caller, "chat_configure", { context: 200_000 });
    const switched = JSON.parse(await near.call(caller, "chat_configure", { model: "gpt-wide[1m]" }));
    assert.equal(switched.after.context, null);
    assert.equal(switched.contextWarning, undefined);
    const explicit = JSON.parse(await near.call(caller, "chat_configure", { model: "gpt-wide[1m]", context: 200_000 }));
    assert.equal(explicit.after.context, 200_000);
    assert.match(explicit.contextWarning, /20% .*<30%.*1000000/);
  } finally {
    learn({});
    setStationLang(lang);
    await near.close();
    await far.close();
  }
});

test("model suffixes select the larger window for overview, warnings and coded errors", () => {
  const model = "claude-opus-5-5[1m]";
  learn({ "claude-opus-5-5": { context: 200_000 } });
  try {
    assert.deepEqual(modelWindows([{ models: [model, "custom-model[1m]", "other[500K]", "claude-opus-5-5[64k]"] }]), {
      [model]: 1_000_000, "custom-model[1m]": 1_000_000, "other[500K]": 500_000, "claude-opus-5-5[64k]": 200_000,
    });
    assert.equal(windowOf("custom[2M]"), 2_000_000);
    for (const suffix of ["[0m]", "[1.5m]", "[2148m]", "[99999999999999999999k]", "[1m]x"]) {
      assert.equal(windowOf("custom" + suffix), undefined);
    }
    assert.match(lowContextWarning(model, 250_000)!, /25% .*<30%.*1000000/);
    assert.equal(lowContextWarning(model, 300_000), undefined);
    assert.throws(() => contextAsked(50_000, "en", "claude", model), (e) =>
      e instanceof Said && e.code?.key === "station.session.contextTooSmall" && /1000000, 30% is 300000, minimum 100000/.test(e.message));
    assert.throws(() => contextAsked(12_000, "en", "pi", model), (e) => e instanceof Said && e.code?.key === "station.session.contextRuntimes");
    assert.throws(() => contextAsked(0, "en", "pi", model), (e) =>
      e instanceof Said && e.code?.key === "station.session.badContext" && e.code.args?.least === 32_000 && /whole number/.test(e.message));
  } finally {
    learn({});
  }
});

test("a mixed profile keeps a default usable by Codex alone", () => {
  const raw = { profiles: [{ id: "mixed", home: "homes/mixed", access: { kind: "opencode-go" }, contextDefault: 50_000 }] };
  const p = hubConfig(raw, "/data").profiles[0]!;
  assert.ok(p.runtimes.includes("claude") && p.runtimes.includes("codex"));
  assert.equal(p.contextDefault, 50_000);
  assert.equal(contextOfRun("codex", null, p.contextDefault ?? null), 50_000);
  assert.equal(contextOfRun("claude", null, p.contextDefault ?? null), undefined);
});
