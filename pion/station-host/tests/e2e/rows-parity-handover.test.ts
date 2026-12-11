// Node the judge, across hand-overs: a station handed over by its launcher (SIGUSR2) between the engines at three
// moments, beside a Node station handed over to Node at the same moments (rows-parity-stations.ts' Pair), and what each
// did compared after each as rows-parity.test.ts compares it: its database, and what its agent was given next.
//
// The moments, one hand-over each: the chat idle; a turn under way (its agent holding until told to go on); a card
// waiting for the person (the agent ended need_human on an options card, closed by the person's choice under the next
// process, the agent told it with the person's next message). The two
// tests go each way at each: Pion → Node → Pion → Node, and Node → Pion → Node → Pion. Each person's message is held to
// have been given to the agent once, under whichever process (none lost, none given twice), and what the agent was
// given after each hand-over to read as the judge's did (none read wrong).
// ROWS_PARITY_OUT=<dir>: written to <dir>/<form>/ as rows-parity.test.ts writes it.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { mcp, script, settled, skip, until, type Made, type Station } from "./cross-engine-harness.ts";
import { timesGiven } from "./rows-parity-compare.ts";
import { COMPACTED, Pair, cardOf, endedAfter, givenAfter, lastEntry, noticedAfter, promptsOf, turnsOf } from "./rows-parity-stations.ts";

/// The person's messages of the test, each said once, in order.
const SAID = ["do: named first", "do: hi after-idle", "do: held mid-turn", "do: ask card", "do: hi after-card"];

/// How many times the person's message `text` (as its own line) was given to the agent of station `s`'s chat `made`,
/// under every process and runtime session it ran in: each time it comes in a prompt.
function given(s: Station, made: Made, text: string): number {
  return timesGiven(promptsOf(s, made.key), text);
}

async function across(form: string, first: "node" | "pion") {
  const other = first === "pion" ? "node" : "pion";
  // the subject's engine after each hand-over; the judge's is Node's every time
  const hops = { idle: other, turn: first, card: other } as const;
  const pair = new Pair(form);
  try {
    await pair.start(first, false);
    const made = await pair.chat("app", "cc");
    const scripts = pair.twins.scripts;
    // (named first, so no turn asking for a title follows)
    writeFileSync(join(scripts, "named.sh"), script([["post", mcp(1, "chat_post", { to: "$TO", text: "hello", title: "Twin chat", kind: "all_done", done: "said hello" })]]));
    writeFileSync(join(scripts, "hi.sh"), script([["post", mcp(1, "chat_post", { to: "$TO", text: "hi", kind: "all_done", done: "said hi" })]]));
    // (the agent holds its turn until the test says go on, its own file in each station's $FAKE_OUT)
    writeFileSync(join(scripts, "held.sh"), `/bin/echo started > "$FAKE_OUT/started-held"\nwhile [ ! -f "$FAKE_OUT/release-held" ]; do /bin/sleep 0.1; done\n` + script([["post", mcp(1, "chat_post", { to: "$TO", text: "held", kind: "all_done", done: "held done" })]]));
    writeFileSync(join(scripts, "ask.sh"), script([["post", mcp(1, "chat_post", { to: "$TO", text: "go on?", kind: "need_human", need: "say yes or no", card: { type: "options", options: [{ label: "yes", action: "close" }, { label: "no" }] } })]]));
    await pair.say("named", made, SAID[0]!);

    // ① idle
    await pair.each("idle", async (s) => await pair.handOver(s, s === pair.judge ? "node" : hops.idle));
    await pair.say("after-idle", made, SAID[1]!);

    // ② a turn under way
    await pair.each("turn", async (s, i) => {
      const before = turnsOf(s, made[i]!.key);
      const sent = await s.ask("POST", `/threads/${made[i]!.thread}/messages`, { text: SAID[2] });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: the agent holding its turn`, () => existsSync(join(s.out, "started-held")), s.tail, 60_000, s.exited);
      await pair.handOver(s, s === pair.judge ? "node" : hops.turn);
      writeFileSync(join(s.out, "release-held"), "");
      await until(`${s.kind}: the held turn ended with its state`, () => endedAfter(s, made[i]!.key, before), s.tail, 60_000, s.exited);
    });

    // (the chat compacted by its thread's -compact, on the engine the turn's hand-over left it on: the card's hand-over
    // after it hands on a chat whose last turn the compaction may be)
    await pair.each("compact", async (s, i) => await pair.command(s, made[i]!, "-compact", COMPACTED));

    // ③ a card waiting for the person, answered under the next process, and the person's next message
    await pair.each("card", async (s, i) => {
      const before = turnsOf(s, made[i]!.key);
      const sent = await s.ask("POST", `/threads/${made[i]!.thread}/messages`, { text: SAID[3] });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: the turn asking ended need_human`, () => endedAfter(s, made[i]!.key, before), s.tail, 60_000, s.exited);
      await pair.handOver(s, s === pair.judge ? "node" : hops.card);
      const chose = await s.ask("PUT", `/threads/${made[i]!.thread}/closed-card`, { n: cardOf(s, made[i]!), option: "yes" });
      const rows = (() => { const db = s.db(); try { return db.prepare("SELECT n, kind, author_kind, substr(text,1,40) AS text, card IS NOT NULL AS card, options IS NOT NULL AS options FROM entries WHERE thread = ? ORDER BY n").all(made[i]!.thread); } finally { db.close(); } })();
      assert.equal(chose.status, 200, `${s.kind}: ${chose.text} ${JSON.stringify(rows)}`);
    });
    await pair.say("after-card", made, SAID[4]!);
    // (and what the app is given of both, by one reader: each on Node, the subject handed to it where it is not)
    await pair.end(true);
    // none lost, none given twice
    for (const [i, s] of [pair.judge, pair.subject].entries()) {
      assert.deepEqual(SAID.map((text) => [text, given(s, made[i]!, text)]), SAID.map((text) => [text, 1]), `${s.kind}: each message given to the agent once`);
    }
  } finally {
    await pair.close();
  }
  pair.compactionsInOrder();
  pair.hold();
}

// (the two at once: each has its own stations, control plane, ports and directories)
describe("rows parity across hand-overs", { concurrency: 2 }, () => {
  test("rows parity across hand-overs, Pion first: Pion → Node idle, Node → Pion with a turn under way, Pion → Node with a card waiting", { skip, timeout: 600_000 }, async () => {
    await across("pion-node-pion-node", "pion");
  });

  test("rows parity across hand-overs, Node first: Node → Pion idle, Pion → Node with a turn under way, Node → Pion with a card waiting", { skip, timeout: 600_000 }, async () => {
    await across("node-pion-node-pion", "node");
  });
});

// NOTE, held to nothing: a -stop the station took (marked given as it is done) whose turn had not ended yet as it was
// handed to the other engine: a stop carried out, its runner not ended (the baseline's `known`). What the next process
// makes of it is said, so it is seen; nothing here fails on it but a wait that never ends. The judge goes Node → Pion and the subject Pion → Node: each way once.
test("NOTE: a -stop taken and not yet done as the station is handed to the other engine, each way", { skip, timeout: 600_000 }, async () => {
  const pair = new Pair("note-stop-handover", false);
  try {
    await pair.start("pion", false);
    const made = await pair.chat("app", "cc");
    writeFileSync(join(pair.twins.scripts, "hn.sh"), `/bin/echo started > "$FAKE_OUT/started-hn"\nwhile [ ! -f "$FAKE_OUT/release-hn" ]; do /bin/sleep 0.1; done\n`);
    await pair.each("note", async (s, i) => {
      const m = made[i]!;
      const sent = await s.ask("POST", `/threads/${m.thread}/messages`, { text: "do: hn held" });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: the agent holding its turn`, () => existsSync(join(s.out, "started-hn")), s.tail, 60_000, s.exited);
      const after = lastEntry(s, m);
      const stop = await s.ask("POST", `/threads/${m.thread}/messages`, { text: "-stop" });
      assert.ok(stop.status >= 200 && stop.status < 300, `${s.kind}: ${stop.text}`);
      await until(`${s.kind}: -stop taken`, () => givenAfter(s, m, after, "-stop"), s.tail, 60_000, s.exited);
      const to = i === 0 ? "pion" : "node";
      await pair.handOver(s, to);
      writeFileSync(join(s.out, "release-hn"), "");
      const said = () => promptsOf(s, m.key).some((p) => p.includes("\n-stop\n"));
      await until(`${s.kind} → ${to}: the held turn over`, () => noticedAfter(s, m, after, ["station.notice.stopped"]) || settled(s, m.key) || said(), s.tail, 60_000, s.exited);
      const db = s.db();
      try {
        const turns = db.prepare("SELECT kind, outcome, declared, detail FROM turns WHERE session_key = ? ORDER BY started_at, rowid").all(m.key);
        const notices = db.prepare("SELECT n, notice FROM entries WHERE thread = ? AND n > ? AND notice IS NOT NULL").all(m.thread, after);
        pair.told(`NOTE ${s.kind} → ${to}: turns ${JSON.stringify(turns)}; notices since ${JSON.stringify(notices)}; -stop given to the agent as words: ${said()}`);
      } finally {
        db.close();
      }
    });
  } finally {
    await pair.close();
  }
});
