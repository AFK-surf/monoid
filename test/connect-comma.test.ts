import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCommaBind,
  classifyAccounts,
  classifyStations,
  CONNECT_COMMA_CHANNEL,
  generateConnectToken,
  generateRequestId,
  isConnectNotFoundError,
  managedWorkspacesOf,
  overviewSubscriptionTargets,
  parseConnectCommaQuery,
  parseIncomingMessage,
  parseOverview,
  parseStations,
  resolveAutoSelection,
  runtimeLabel,
} from "../web/src/pages/connect-comma-logic.ts";

test("parseConnectCommaQuery prioritizes ?signed=1 without return, and rejects invalid/refused return URLs", () => {
  assert.deepEqual(parseConnectCommaQuery("?signed=1"), { kind: "signed" });
  assert.deepEqual(parseConnectCommaQuery("?signed=1&return=https://evil.example"), { kind: "refused" });
  assert.deepEqual(parseConnectCommaQuery("?refused=1"), { kind: "refused" });
  assert.deepEqual(parseConnectCommaQuery(""), { kind: "refused" });
  assert.deepEqual(parseConnectCommaQuery("?return=http://teams.bridge.surf"), { kind: "refused" });
  assert.deepEqual(parseConnectCommaQuery("?return=https://user:pass@teams.bridge.surf"), { kind: "refused" });
  assert.deepEqual(parseConnectCommaQuery("?return=not-a-url"), { kind: "refused" });

  assert.deepEqual(
    parseConnectCommaQuery(`?return=${encodeURIComponent("https://teams.bridge.surf/onboarding/team")}&name=%20Acme%20`),
    { kind: "valid", returnOrigin: "https://teams.bridge.surf", host: "teams.bridge.surf", team: "Acme" },
  );
  assert.deepEqual(
    parseConnectCommaQuery(`?return=${encodeURIComponent("http://localhost:3000/onboarding")}`),
    { kind: "valid", returnOrigin: "http://localhost:3000", host: "localhost:3000", team: "" },
  );
  // Team name is trimmed and capped at 64 chars
  const longName = "A".repeat(80);
  const parsed = parseConnectCommaQuery(`?return=${encodeURIComponent("https://teams.bridge.surf")}&name=${longName}`);
  assert.equal(parsed.kind, "valid");
  if (parsed.kind === "valid") assert.equal(parsed.team.length, 64);
});

test("parseIncomingMessage strictly enforces origin, source, channel, and payload shape", () => {
  const opener = { id: "opener" };
  const other = { id: "other" };
  const origin = "https://teams.bridge.surf";

  assert.equal(parseIncomingMessage({ origin: "https://evil.example", source: opener, data: { channel: CONNECT_COMMA_CHANNEL, type: "ready" } }, origin, opener), null);
  assert.equal(parseIncomingMessage({ origin, source: other, data: { channel: CONNECT_COMMA_CHANNEL, type: "ready" } }, origin, opener), null);
  assert.equal(parseIncomingMessage({ origin, source: opener, data: { channel: "other", type: "ready" } }, origin, opener), null);
  assert.equal(parseIncomingMessage({ origin, source: opener, data: { channel: CONNECT_COMMA_CHANNEL, type: "registered", server: "", device_id: "d1" } }, origin, opener), null);

  assert.deepEqual(
    parseIncomingMessage({ origin, source: opener, data: { channel: CONNECT_COMMA_CHANNEL, type: "ready", team: "  Acme  " } }, origin, opener),
    { channel: CONNECT_COMMA_CHANNEL, type: "ready", team: "Acme" },
  );
  assert.deepEqual(
    parseIncomingMessage({ origin, source: opener, data: { channel: CONNECT_COMMA_CHANNEL, type: "registered", request_id: "req-1", server: "wss://cft.example/ws", device_id: "dev_1" } }, origin, opener),
    { channel: CONNECT_COMMA_CHANNEL, type: "registered", request_id: "req-1", server: "wss://cft.example/ws", device_id: "dev_1" },
  );
  assert.deepEqual(
    parseIncomingMessage({ origin, source: opener, data: { channel: CONNECT_COMMA_CHANNEL, type: "refused", request_id: "req-2", code: "already_connected" } }, origin, opener),
    { channel: CONNECT_COMMA_CHANNEL, type: "refused", request_id: "req-2", code: "already_connected" },
  );
  const id1 = generateRequestId();
  const id2 = generateRequestId();
  assert.ok(id1.length > 0 && id2.length > 0 && id1 !== id2);
});

test("generateConnectToken produces salix_conn_ base64url token and matching 64-char lowercase SHA-256 hex", async () => {
  const { raw, tokenHash } = await generateConnectToken();
  assert.match(raw, /^salix_conn_[A-Za-z0-9_-]{43}$/);
  assert.match(tokenHash, /^[0-9a-f]{64}$/);
  const { createHash } = await import("node:crypto");
  assert.equal(tokenHash, createHash("sha256").update(raw).digest("hex"));
});

test("managedWorkspacesOf waits for all accounts to load and classifies orgManaged and locked workspaces", () => {
  assert.equal(managedWorkspacesOf([{ account: { sub: "a" }, loaded: false, workspaces: [] }]), null);
  const res = managedWorkspacesOf([
    {
      account: { sub: "a", email: "ops@example.com" },
      loaded: true,
      workspaces: [
        { id: "w1", name: "Acme", role: "owner", org: { id: "o1", name: "Acme Inc." } },
        { id: "w2", name: "MemberOnly", role: "member" },
        { id: "w3", name: "OrgOnly", role: "admin", org: { id: "o2", name: "Corp" }, ui_config: { hidden: ["connects"] } },
        { id: "w4", name: "SsoWs", role: "admin", locked: true, sso_required: { label: "Okta" } },
      ],
    },
  ]);
  assert.ok(res);
  assert.equal(res.managed.length, 3);
  assert.equal(res.managed[0]!.orgManaged, false);
  assert.equal(res.managed[1]!.orgManaged, true);
  assert.equal(res.managed[2]!.locked, true);
  assert.equal(res.managed[2]!.ssoLabel, "Okta");
});

test("classifyStations separates available, reconnecting, blocked, offline, and outdated stations", () => {
  const stations = parseStations([
    { station: "w1/s1", id: "s1", name: "studio-1", online: true, reconnecting: false, stateText: "Online", summary: "", host: { identity: "Apple M4 Max · 64 GB" } },
    { station: "w1/s2", id: "s2", name: "studio-2", online: true, reconnecting: true, stateText: "Reconnecting", summary: "" },
    { station: "w1/s3", id: "s3", name: "old-1", online: true, reconnecting: false, stateText: "Online", summary: "" },
    { station: "w1/s4", id: "s4", name: "off-1", online: false, reconnecting: false, stateText: "Offline", summary: "Offline 2h ago" },
    { station: "w1/s5", id: "s5", name: "blk-1", online: true, reconnecting: false, blocked: "Approve in safe mode", stateText: "", summary: "" },
  ]);
  const overviews = {
    "w1/s1": parseOverview({ comma: true, profiles: [], connects: [] })!,
    "w1/s3": parseOverview({ comma: false, profiles: [], connects: [] })!,
  };
  const res = classifyStations(stations, overviews, "Too old");
  assert.deepEqual(res.selectable.map((c) => c.station.id), ["s1"]);
  assert.deepEqual(res.main.map((c) => [c.station.id, c.status]), [["s1", "available"], ["s2", "reconnecting"]]);
  assert.deepEqual(res.unavailable.map((c) => [c.station.id, c.status, c.reason]), [
    ["s3", "outdated", "Too old"],
    ["s4", "offline", "Offline 2h ago"],
    ["s5", "blocked", "Approve in safe mode"],
  ]);
});

test("classifyAccounts enforces all eligibility rules, splits multi-runtime profiles, and never pre-selects >=2 accounts", () => {
  const ov = parseOverview({
    comma: true,
    disabledRuntimes: ["codex"],
    profiles: [
      { id: "p1", name: "Team Gemini", email: "ops@example.com", runtimes: ["agy", "codex"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", planText: "Ultra", model: "gemini-4", decisionOnly: false, access: { kind: "subscription" } },
      { id: "p2", name: "Claude Max", email: "ops@example.com", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, checkText: "OK", planText: "Max 20x", decisionOnly: false, access: { kind: "subscription" } },
      { id: "p3", name: "Withheld", runtimes: ["claude"], enabled: true, serves: true, withheld: ["w1"], check: { state: "ok" }, checkText: "Disabled in workspace", access: { kind: "subscription" } },
      { id: "p4", name: "NeedLogin", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "login" }, checkText: "Sign in required", access: { kind: "subscription" } },
      { id: "p5", name: "ServiceOnly", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, access: { kind: "service" } },
      { id: "p6", name: "DecisionOnly", runtimes: ["claude"], enabled: true, serves: true, withheld: [], check: { state: "ok" }, decisionOnly: true, access: { kind: "api-provider" } },
    ],
    connects: [],
  })!;
  const res = classifyAccounts(ov, "w1", "w1/st1");
  const resOtherStation = classifyAccounts(ov, "w1", "w1/st2");
  assert.equal(res.selectable.length, 2);
  assert.notEqual(res.selectable[0]!.key, resOtherStation.selectable[0]!.key);
  assert.equal(res.selectable[0]!.runtimeName, "Antigravity CLI");
  assert.equal(res.selectable[1]!.runtimeName, "Claude Code");
  assert.deepEqual(res.unavailable.map((u) => u.profileId), ["p3", "p4"]);

  // >=2 accounts must NEVER auto-select
  assert.equal(resolveAutoSelection(res.selectable.map((a) => a.key), ""), "");
  // Exactly 1 account auto-selects on initial load (allowAutoPick=true, current="")
  assert.equal(resolveAutoSelection([res.selectable[0]!.key], "", true), res.selectable[0]!.key);
  // Explicit selection that disappeared must NEVER silently switch to another single option
  assert.equal(resolveAutoSelection([res.selectable[0]!.key], "gone\0claude", true), "");
  assert.equal(resolveAutoSelection([res.selectable[0]!.key], "", false), "");
  // Existing valid selection is kept
  assert.equal(resolveAutoSelection(res.selectable.map((a) => a.key), res.selectable[1]!.key), res.selectable[1]!.key);
  // Invalidated selection is cleared
  assert.equal(resolveAutoSelection(res.selectable.map((a) => a.key), "gone\0claude"), "");

  assert.deepEqual(buildCommaBind(res.selectable[0]!), { runtime: "agy", profile: "p1", profiles: ["p1"], model: "gemini-4" });
  assert.deepEqual(buildCommaBind(res.selectable[1]!), { runtime: "claude", profile: "p2", profiles: ["p2"] });
  assert.equal(runtimeLabel("dsh"), "DeepSeek Harness");
  assert.equal(runtimeLabel("mar"), "Monoid Agent Runtime");

  // 9th+ selected station is always included in overview subscription targets (including when stations is null)
  const tenStations = parseStations(Array.from({ length: 10 }, (_, i) => ({
    station: `w1/s${i + 1}`, id: `s${i + 1}`, name: `box-${i + 1}`, online: true, reconnecting: false, stateText: "Online", summary: "",
  })));
  const targets = overviewSubscriptionTargets(tenStations, ["w1/s9"]);
  assert.equal(targets.length, 9);
  assert.ok(targets.includes("w1/s9"));
  assert.deepEqual(overviewSubscriptionTargets(null, ["w1/s9", null, "w1/s9"]), ["w1/s9"]);

  // connect.delete not-found classification (including station 400 `unknown connect <id>`)
  assert.equal(isConnectNotFoundError({ code: "not_found" }, "comma"), true);
  assert.equal(isConnectNotFoundError(new Error("connect 404 not found"), "comma"), true);
  assert.equal(isConnectNotFoundError({ code: "http_400", message: "unknown connect comma" }, "comma"), true);
  assert.equal(isConnectNotFoundError(new Error("unknown connect comma-2"), "comma"), false);
  assert.equal(isConnectNotFoundError(new Error("unknown connect comma"), undefined), true);
  assert.equal(isConnectNotFoundError(new Error("station offline"), "comma"), false);
  assert.equal(isConnectNotFoundError(new Error("station busy deleting"), "comma"), false);
});
