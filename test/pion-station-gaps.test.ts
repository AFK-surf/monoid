import assert from "node:assert/strict";
import test from "node:test";
import { findGaps, problems } from "../scripts/pion-station-gaps.ts";

const LEDGER = "pion/station-host/e2e/blackbox-suites.json";
const NODE = {
  "client/i18n/catalog/zh/station.json": JSON.stringify({ "station.notice.late": "x", "station.notice.told": "x" }),
  "station/src/sessions/actor.ts": 'export type SessionDeps = {\n  /// Whether it waits.\n  held(key: string): boolean;\n  late?: string;\n};\ncode("station.notice.late"); code("station.notice.told");\n',
  "station/src/sessions/config.ts": "function connectBindOf(raw) {\n  return raw.keep;\n}\nexport const allModelsDisabled = 1;\n",
  "station/src/agents/claude.ts": 'this.write({ subtype: "set_model" });\n',
};
const HOST = "pion/station-host/host_main/src/main.pion";
const SESSIONS = "pion/station-host/host_sessions/src/actor.pion";
/// A Pion station that does all the Node station above does.
const whole = {
  ...NODE,
  [LEDGER]: JSON.stringify({ hooks: { held: "host_sessions::held", late: "host_sessions::run" }, suites: [{ ts_file: "a.test.ts", status: "ported_new" }] }),
  [HOST]: 'import "host_sessions"\n\nfn main() -> Unit {\n  host_sessions::run()\n}\n',
  [SESSIONS]: [
    'let LATE : String = "station.notice.late"',
    "fn held(cfg : Json) -> Bool {",
    '  if json_get(cfg, "keep") is Some(_) { true } else { false }',
    "}",
    "pub fn run() -> Unit {",
    '  if held(config()) { say(LATE); say("station.notice.told"); send("set_model") }',
    "}",
  ].join("\n"),
};
const gapsOf = (changed: Record<string, string>) => findGaps(new Map(Object.entries({ ...whole, ...changed }))).map((g) => g.key);
const sessions = (from: string, to: string) => {
  assert.ok(whole[SESSIONS]!.includes(from), from);
  return { [SESSIONS]: whole[SESSIONS]!.replace(from, to) };
};

test("a station that does it all has no gap", () => assert.deepEqual(gapsOf({}), []));

test("a setting nothing reads, or that is only carried, checked, or read for one runtime", () => {
  assert.deepEqual(gapsOf(sessions('json_get(cfg, "keep") is Some(_)', "ready(cfg)")), ["setting keep"]);
  assert.deepEqual(gapsOf(sessions("{ true }", '{ out.push(("keep", true)); true }')), ["setting keep"], "a function that writes it too only copies it");
  const none = sessions('json_get(cfg, "keep") is Some(_)', "checked(cfg)");
  assert.deepEqual(gapsOf({ ...none, "pion/station-host/host_sessions/src/config_check.pion": 'fn checked(c : Json) -> Bool { json_get(c, "keep").is_some() }' }), ["setting keep"]);
  assert.deepEqual(gapsOf({ ...none, "pion/station-host/host_sessions/src/mar.pion": 'fn checked(c : Json) -> Bool { json_get(c, "keep").is_some() }' }), ["setting keep only-mar"]);
});

test("a function or constant only tests use, the first of a chain alone", () => {
  const more = "pion/station-host/host_sessions/src/more.pion";
  const source = 'let AGAIN : String = "go on"\nfn wanted(x : Int) -> Bool { inner(x) }\nfn inner(x : Int) -> Bool { x > 1 }\n';
  assert.deepEqual(gapsOf({ [more]: source, "pion/station-host/host_sessions/src/more_test.pion": 'test "it" { assert(wanted(2)); say(AGAIN) }' }), ["uncalled host_sessions::AGAIN", "uncalled host_sessions::wanted"]);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", 'say(LATE); say("\\{wanted(1)}"); say(AGAIN);') }), [], "one called in a string's interpolation is called");
  assert.deepEqual(gapsOf({ [more]: "// wanted(1) is called here\nfn wanted() -> Unit { () }\n", ...sessions("say(LATE);", 'say(LATE); say("wanted");') }), ["uncalled host_sessions::wanted"], "a comment or a string is no call");
});

test("a type nothing makes is one gap, and a method of a type in use is its own", () => {
  const more = "pion/station-host/host_sessions/src/more.pion";
  const source = "struct Box { n : Int }\nfn Box::new() -> Box { Box::{ n: 1 } }\nfn Box::size(self : Box) -> Int { self.n }\n";
  assert.deepEqual(gapsOf({ [more]: source }), ["uncalled host_sessions::Box"]);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", "say(LATE); keep(Box::new());") }), ["uncalled host_sessions::Box::size"]);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", "say(LATE); keep(Box::new().size());") }), []);
});

test("a message nothing makes, only taken", () => {
  const more = "pion/station-host/host_sessions/src/more.pion";
  const source = "enum Ask {\n  Stop\n  Say(String)\n}\nfn take(a : Ask) -> Unit {\n  match a {\n    Stop => ()\n    Say(t) => say(t)\n  }\n}\n";
  const asked = (what: string) => gapsOf({ [more]: source, ...sessions("say(LATE);", `say(LATE); ${what}`) });
  assert.deepEqual(asked('take(Say("x"));'), ["unmade host_sessions::Ask::Stop"], "a pattern makes none");
  assert.deepEqual(asked('take(Ask::Say("x")); take(Ask::Stop);'), []);
  assert.deepEqual(gapsOf({ [more]: source, ...sessions("say(LATE);", 'say(LATE); take(Say("x"));'), "pion/station-host/host_sessions/src/more_test.pion": 'test "it" { take(Stop) }' }), ["unmade host_sessions::Ask::Stop"], "nor does a test");
});

test("words, a runtime's request and a hook with no place", () => {
  assert.deepEqual(gapsOf(sessions("say(LATE);", "")), ["uncalled host_sessions::LATE", "words station.notice.late"]);
  assert.deepEqual(gapsOf(sessions('send("set_model")', "()")), ["request set_model"]);
  const ledger = (hooks: Record<string, string>) => ({ [LEDGER]: JSON.stringify({ hooks }) });
  assert.deepEqual(gapsOf(ledger({ held: "host_sessions::held" })), ["hook late"]);
  assert.deepEqual(gapsOf(ledger({ held: "host_sessions::gone", late: "host_sessions::run" })), ["hook held"], "a place the station does not reach is none");
  assert.deepEqual(gapsOf(ledger({ held: "host_sessions::held", late: "host_sessions::run", old: "host_sessions::run" })), ["hook old"], "nor is one of a hook that is gone kept");
});

test("a partial suite says how many assertions it misses, so one more is a new gap", () => {
  const suites = (missing: string[]) => ({ [LEDGER]: JSON.stringify({ hooks: { held: "host_sessions::held", late: "host_sessions::run" }, suites: [{ ts_file: "a.test.ts", status: "partial", missing_assertions: missing }] }) });
  assert.deepEqual(gapsOf(suites(["one"])), ["suite a.test.ts 1"]);
  assert.deepEqual(gapsOf(suites(["one", "two"])), ["suite a.test.ts 2"]);
});

test("the list names every gap, once, in order, with a date and a reason, and none that is over", () => {
  const gaps = [{ key: "setting keep", at: "a.ts:1" }, { key: "uncalled p::f", at: "b.pion:2" }];
  const named = "# head\nsetting keep | 2026-12-24 | kept for the app alone, with no effect\n";
  const both = named + "uncalled p::f | 2026-12-24 | the clock a test gives\n";
  const wrong = (allowed: string) => problems(gaps, allowed).join("\n");
  assert.equal(wrong(both), "");
  assert.match(wrong(named), /^b\.pion:2: uncalled p::f: /);
  assert.match(wrong(both + "uncalled p::gone | 2026-12-24 | the clock a test gives\n"), /no gap any more.*p::gone$/);
  assert.match(wrong("setting keep\n"), /a line is `<gap> \| <date> \| <why it stands>`/);
  assert.match(wrong("setting keep | 2026-12-24 | \n"), /a line is/);
  for (const why of ["not followed yet: said otherwise, or not at all", "a gap of the audit, being closed"]) assert.match(wrong(`setting keep | 2026-12-24 | ${why}\n`), /no reason: mend the gap, or name the file and function/);
  assert.match(wrong(named + named.slice(7)), /named twice/);
  assert.match(problems([...gaps, { key: "words a", at: "c" }], "words a | 2026-12-24 | said by another key\n" + both).join("\n"), /out of order: setting keep/);
});
