import assert from "node:assert/strict";
import test from "node:test";
import { ClientErrors, ErrorGate, errorSummary, fatalText, isNoise, thrownText, WEB_FATAL } from "../web/src/app/client-error.ts";

test("an error's summary leaves out addresses' queries, fragments and its stack", () => {
  assert.equal(
    errorSummary("TypeError: failed https://app.example/o/1/chat?token=secret#frag and http://x.example/a?b=c\n    at f (https://app.example/mbui/app.js:1:2)"),
    "TypeError: failed https://app.example/o/1/chat and http://x.example/a",
  );
  assert.equal([...errorSummary("x".repeat(500))].length, 300);
  assert.equal(errorSummary("  \n  at stack"), "");
});

test("the same error goes once a minute, and only the latest 64 are kept", () => {
  const gate = new ErrorGate();
  assert.equal(gate.pass("web_error", "Error: boom", 0), "Error: boom");
  assert.equal(gate.pass("web_error", "Error: boom", 59_999), null);
  assert.equal(gate.pass("core_fault", "Error: boom", 1), "Error: boom");
  assert.equal(gate.pass("web_error", "Error: boom", 60_000), "Error: boom");
  // (an address's query differing is the same error)
  assert.equal(gate.pass("web_error", "Error: at https://a.example/?q=1", 0), "Error: at https://a.example/");
  assert.equal(gate.pass("web_error", "Error: at https://a.example/?q=2", 1), null);
  assert.equal(gate.pass("web_error", "", 0), null);
  for (let i = 0; i < 200; i++) gate.pass("web_error", `Error: ${i}`, 0);
  assert.equal(gate.size, 64);
});

test("what was thrown is said as name and message, and the browser's noise is told apart", () => {
  assert.equal(thrownText(new TypeError("bad")), "TypeError: bad");
  assert.equal(thrownText("plain"), "plain");
  assert.equal(thrownText(undefined), "");
  assert.equal(isNoise("ResizeObserver loop completed with undelivered notifications."), true);
  assert.equal(isNoise("Script error."), true);
  assert.equal(isNoise("TypeError: bad"), false);
});

/** What `invar:fatal` hands the page: the error that ended the app's Wasm instance. */
const fatal = (error: unknown) => new CustomEvent("invar:fatal", { detail: { error }, cancelable: true });

test("the app's end (invar:fatal) is said as what was thrown, the browser's noise and nothing left out", () => {
  assert.equal(fatalText(fatal(new Error("pion panic at sfbase/src/a.pion:9: unwrap on None"))), "Error: pion panic at sfbase/src/a.pion:9: unwrap on None");
  assert.equal(fatalText(fatal(new WebAssembly.RuntimeError("unreachable"))), "RuntimeError: unreachable");
  assert.equal(fatalText(fatal("halted")), "halted");
  assert.equal(fatalText(fatal(undefined)), null);
  assert.equal(fatalText(new CustomEvent("invar:fatal")), null);
  assert.equal(fatalText(fatal(new Error("Script error."))), "Error: Script error.");
  assert.equal(fatalText(fatal("Script error.")), null);
});

test("the app's end goes up as web_fatal: its first line, no address's query or fragment, 300 characters at most, once a minute", () => {
  let now = 0;
  const errors = new ClientErrors(new ErrorGate(), () => now);
  const sent: [string, string][] = [];
  const post = (source: string, summary: string) => { sent.push([source, summary]); };
  const text = fatalText(fatal(new Error(`pion panic at https://app.example/o/1?token=secret#frag ${"x".repeat(400)}\n    at main (stillfail_web.wasm:1)`)))!;
  errors.report(post, WEB_FATAL, text);
  assert.equal(sent.length, 1);
  const [source, summary] = sent[0]!;
  assert.equal(source, "web_fatal");
  assert.ok(summary.startsWith("Error: pion panic at https://app.example/o/1 xxx"));
  assert.ok(!summary.includes("token") && !summary.includes("frag") && !summary.includes("stillfail_web.wasm"));
  assert.equal([...summary].length, 300);
  // (the same end again, as the boot that failed with it says it too: within the minute, not again)
  now = 59_999;
  errors.report(post, WEB_FATAL, text);
  assert.equal(sent.length, 1);
  now = 60_000;
  errors.report(post, WEB_FATAL, text);
  assert.equal(sent.length, 2);
});

test("an end before the core's worker runs is kept, the latest alone, and sent once one does", () => {
  const errors = new ClientErrors(new ErrorGate(), () => 0);
  const sent: [string, string][] = [];
  const post = (source: string, summary: string) => { sent.push([source, summary]); };
  errors.report(null, WEB_FATAL, "RuntimeError: unreachable");
  errors.report(null, WEB_FATAL, "Error: pion panic at a.pion:1: boom");
  // (any other error with no worker is let go of)
  errors.report(null, "web_error", "TypeError: x");
  assert.equal(errors.pending, true);
  errors.flush(null);
  assert.equal(errors.pending, true);
  errors.flush(post);
  assert.deepEqual(sent, [["web_fatal", "Error: pion panic at a.pion:1: boom"]]);
  assert.equal(errors.pending, false);
  errors.flush(post);
  assert.equal(sent.length, 1);
  // (the same end said again as the worker runs, by the failed boot: the gate's once a minute)
  errors.report(post, WEB_FATAL, "Error: pion panic at a.pion:1: boom");
  assert.equal(sent.length, 1);
});

test("split faults keep one terminal category per tab and use the same error gate after ready", t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "sessionStorage", prior);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
  const errors = new ClientErrors(new ErrorGate(), () => 1);
  const sent: string[][] = [];
  const post = (source: string, message: string) => { sent.push([source, message]); };
  const idle = "core.cold.idle.http", terminal = "app.cold.demand.slot";
  errors.split(post, idle);
  errors.split(post, idle);
  assert.equal(entries.size, 0);
  errors.split(post, "core.hot.demand.compile");
  errors.split(null, terminal);
  errors.flush(post);
  errors.flushSplit(null);
  assert.deepEqual(sent, [["wasm_split", idle]]);
  const key = [...entries.keys()][0]!;
  assert.deepEqual([...entries.values()], [terminal]);
  for (const invalid of ["core.hot.idle.http", terminal + ".11", terminal + "\nprivate", "core.cold.demand.https://example.com", "user", ""]) {
    errors.split(post, invalid);
    assert.equal(storage.getItem(key), terminal);
  }
  errors.flushSplit(post);
  errors.flushSplit(post);
  errors.split(null, terminal);
  errors.flushSplit(post);
  for (const invalid of [terminal + ".11", terminal + "\nprivate", idle, "app.hot.demand.404", ""]) {
    storage.setItem(key, invalid);
    errors.flushSplit(post);
    assert.equal(entries.size, 0);
  }
  assert.deepEqual(sent, [["wasm_split", idle], ["wasm_split", terminal]]);
  const warn = t.mock.method(console, "warn", () => {});
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("private"); } });
  errors.split(post, "app.hot.demand.digest");
  errors.flushSplit(post);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [["still.fail Wasm:", "app.hot.demand.digest"]]);
  assert.equal(sent.length, 2);
});

test("a mail and a person's paths leave no entry, a source file under them said from its package", () => {
  assert.equal(
    errorSummary("Error: no access for lin@example.com to /Users/lin/Documents/a.txt or C:\\Users\\lin\\b.txt"),
    "Error: no access for <email> to <path>",
  );
  assert.equal(errorSummary("Error: cannot open C:\\Users\\Alex Example\\Documents\\PrivateNotes.txt"), "Error: cannot open <path>");
  assert.equal(errorSummary("Error: cannot open /Users/alex/Documents/PrivateNotes.txt"), "Error: cannot open <path>");
  assert.equal(errorSummary("Error: cannot open D:/work/My Notes.txt (gone)"), "Error: cannot open <path>(gone)");
  assert.equal(errorSummary("Error: cannot open ~/Private Notes.txt"), "Error: cannot open <path>");
  assert.equal(errorSummary("Error: cannot open /home/alex"), "Error: cannot open <path>");
  assert.equal(
    errorSummary("Error: pion panic at /Users/alex/.pion/cas/ab/halt/src/halt.pion:18: style: Space Exact(-2) is below 0"),
    "Error: pion panic at halt/src/halt.pion:18: style: Space Exact(-2) is below 0",
  );
  assert.equal(errorSummary("Error: pion panic at C:\\Users\\Alex Example\\work\\sfbase\\src\\a.pion:3: x"), "Error: pion panic at sfbase/src/a.pion:3: x");
  assert.equal(errorSummary("Error: pion panic at /home/alex/src/a.pion:3: x"), "Error: pion panic at src/a.pion:3: x");
  assert.equal(errorSummary("Error: pion panic at sfbase/src/a.pion:3: x"), "Error: pion panic at sfbase/src/a.pion:3: x");
  // (a person's path before a source file is not taken into it)
  const both = errorSummary("Error: open /Users/alex/Documents/PrivateNotes.txt at sfbase/src/a.pion:2: boom");
  assert.ok(!/alex|Documents|PrivateNotes/.test(both), both);
  assert.equal(errorSummary("Error: open file:///Users/alex/Documents/PrivateNotes.txt"), "Error: open <path>");
  assert.equal(errorSummary("Error: open file:///C:/Users/Alex Example/My Notes.txt"), "Error: open <path>");
  // (an address is not a path: its query and fragment go, its path stays)
  assert.equal(errorSummary("Error: at https://app.example/home/src/a.js?x=lin@example.com"), "Error: at https://app.example/home/src/a.js");
  const sent: [string, string][] = [];
  const errors = new ClientErrors(new ErrorGate(), () => 0);
  const post = (source: string, summary: string) => { sent.push([source, summary]); };
  // (invar:fatal)
  errors.report(post, WEB_FATAL, fatalText(fatal(new Error("pion panic at /Users/alex/.pion/cas/ab/halt/src/halt.pion:18: lin@example.com")))!);
  // (the boot's catch: what was thrown, as core.ts says it)
  errors.report(post, WEB_FATAL, thrownText(new TypeError("cannot read C:\\Users\\Alex Example\\My PrivateNotes.txt")));
  assert.deepEqual(sent, [
    ["web_fatal", "Error: pion panic at halt/src/halt.pion:18: <email>"],
    ["web_fatal", "TypeError: cannot read <path>"],
  ]);
});
