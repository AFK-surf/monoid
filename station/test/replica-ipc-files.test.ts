// The export's process says a head's `files` once (`--ipc-reuse-files`, replica/runner.ts `ProgramRunner`): a pass whose
// workspace's files are the very ones it said the pass before answers `"filesSame": true` in their place, and the runner
// gives that head back the object it kept, so a station's tens of thousands of names are neither sent nor parsed at
// every pass. Said whole again as they change, after the process started again, and for a workspace away for a pass;
// one said the same that the runner holds nothing of refuses the pass and ends the process.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { MbProcess, pionBinary } from "../src/read/mb-reader.ts";
import { ProgramRunner, exportThread, type RunnerOptions } from "../src/replica/runner.ts";
import { nothingTold } from "./reference/replica-export.ts";
import { HOME, ORIGIN, OTHER, attach, station } from "./replica-fakes.ts";
import { readerSkip } from "./prereq.ts";

type Json = any;
const binary = pionBinary();
const skip = readerSkip(binary, "stillfail-pion is not built here (pion/station/scripts/build.sh)");
const places = { home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }, { workspace: OTHER, name: "laptop there" }] };
const started = new Set<{ terminate?(): Promise<number> }>();
after(() => Promise.all([...started].map((p) => p.terminate?.())));

/// `exportThread`, each answer's heads written down as the process said them (before the runner gives anything back).
function recorded() {
  const said: { ws: string; files: boolean; same: boolean; keys: string[] }[][] = [];
  let threads = 0;
  let last: ReturnType<typeof exportThread> | null = null;
  const start = (o: RunnerOptions) => {
    const t = exportThread(o, binary!);
    started.add(t);
    threads++;
    last = t;
    return {
      on(event: string, f: (...a: any[]) => void) {
        if (event !== "message") return t.on(event as "error", f);
        return t.on("message", (m: Json) => {
          const heads = m?.answer?.heads;
          if (heads !== undefined) {
            said.push(Object.entries(heads as Record<string, Json>).map(([ws, h]) => ({ ws, files: "files" in h, same: h.filesSame === true, keys: Object.keys(h) })));
          }
          f(m);
        });
      },
      postMessage: (m: unknown) => t.postMessage(m),
      kill: () => t.kill?.(),
      terminate: () => t.terminate!(),
    };
  };
  return { said, start, threads: () => threads, last: () => last! };
}

async function drained(runner: ProgramRunner) {
  let p = await runner.pass(nothingTold());
  while (p.more) p = await runner.pass(nothingTold());
  return p;
}

test("--ipc-reuse-files: files said once, given back the very object while unchanged, said whole as they change, after a restart and for a workspace back", { skip }, async () => {
  const made = station();
  const rec = recorded();
  const runner = new ProgramRunner({ db: made.db, replica: join(made.data, "replica"), dataDir: made.data, origin: ORIGIN }, rec.start);
  await runner.places(places);
  const first = await drained(runner);
  const head1 = first.heads[HOME]!;
  assert.ok(Object.keys(head1.files).length > 0, "the home workspace has files");
  assert.equal((head1 as Json).filesSame, undefined);
  const keys1 = Object.keys(head1);

  // Nothing new: the process says the files are the same, the runner gives back the very object, in its place.
  const said = rec.said.length;
  const second = await runner.pass(nothingTold());
  const head2 = second.heads[HOME]!;
  assert.equal(rec.said[said]!.find((h) => h.ws === HOME)!.same, true, "the process said filesSame");
  assert.equal(rec.said[said]!.find((h) => h.ws === HOME)!.files, false, "and not the files");
  assert.equal(rec.said[said]!.find((h) => h.ws === HOME)!.keys.indexOf("filesSame"), keys1.indexOf("files"), "where the files were");
  assert.equal(head2.files, head1.files, "the very object kept");
  assert.equal((head2 as Json).filesSame, undefined, "filesSame never reaches the runner's caller");
  assert.deepEqual(Object.keys(head2), keys1, "the head's keys in their order");
  assert.deepEqual(head2, head1);

  // A new file: said whole, a new object holding it.
  const thread = made.store.sessionThreads("chat:a")[0]!.thread.id;
  const doc = attach(made.data, "chat:a", "doc.txt", "a new document");
  made.store.insertMessage({ thread, ts: "a.doc", authorKind: "person", author: "p@x", text: "and this", attachments: [doc] });
  const third = await drained(runner);
  const head3 = third.heads[HOME]!;
  assert.notEqual(head3.files, head1.files);
  assert.ok(Object.keys(head3.files).length === Object.keys(head1.files).length + 1, "one file more");
  for (const [k, v] of Object.entries(head1.files)) assert.equal(head3.files[k], v);
  const fourth = await runner.pass(nothingTold());
  assert.equal(fourth.heads[HOME]!.files, head3.files, "the new files kept in turn");

  // The process ends: the next says every head whole.
  rec.last().kill?.();
  await new Promise<void>((resolve) => rec.last().on("exit", () => resolve()));
  const n = rec.said.length;
  const fifth = await drained(runner);
  assert.equal(rec.threads(), 2, "started again");
  assert.ok(rec.said.slice(n).every((heads) => heads.every((h) => !h.same)), "a process started again says the files whole");
  assert.deepEqual(fifth.heads[HOME]!.files, head3.files);
  const sixth = await runner.pass(nothingTold());
  assert.equal(sixth.heads[HOME]!.files, fifth.heads[HOME]!.files);

  // A workspace away for a pass is said whole as it comes back.
  const other = sixth.heads[OTHER]!;
  assert.ok(other !== undefined);
  await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }] });
  const away = await drained(runner);
  assert.equal(away.heads[OTHER], undefined);
  await runner.places(places);
  const m = rec.said.length;
  const back = await drained(runner);
  const saidBack = rec.said.slice(m).flat().filter((h) => h.ws === OTHER);
  assert.ok(saidBack.length > 0 && !saidBack[0]!.same && saidBack[0]!.files, "the workspace back is said whole");
  assert.deepEqual(back.heads[OTHER]!.files, other.files);
  await runner.close();
  made.store.close();
});

test("--ipc-reuse-files: a pass with no places keeps no files on either side; the workspaces back are said whole, the process kept", { skip }, async () => {
  const made = station();
  const rec = recorded();
  const runner = new ProgramRunner({ db: made.db, replica: join(made.data, "replica"), dataDir: made.data, origin: ORIGIN }, rec.start);
  await runner.places(places);
  const head1 = (await drained(runner)).heads[HOME]!;
  assert.equal((await runner.pass(nothingTold())).heads[HOME]!.files, head1.files);
  for (const none of [{ home: null, workspaces: [] }, { home: HOME, workspaces: [] }]) {
    await runner.places(none as any);
    const empty = await runner.pass(nothingTold());
    assert.deepEqual(empty.heads, {});
    await runner.places(places);
    const n = rec.said.length;
    const back = await drained(runner);
    const said = rec.said.slice(n).flat().filter((h) => h.ws === HOME);
    assert.ok(said.length > 0 && said.every((h) => !h.same && h.files), "said whole");
    assert.deepEqual(back.heads[HOME]!.files, head1.files);
    const next = await runner.pass(nothingTold());
    assert.equal(rec.said.at(-1)!.find((h) => h.ws === HOME)!.same, true, "then the same");
    assert.equal(next.heads[HOME]!.files, back.heads[HOME]!.files);
  }
  assert.equal(rec.threads(), 1, "the process kept all along");
  await runner.close();
  made.store.close();
});

test("--ipc-reuse-files is asked for alone: without it a head always carries its files", { skip }, async () => {
  const made = station();
  const p = new MbProcess(binary!, ["--builder", "replica-export", "--db", made.db, "--replica", join(made.data, "replica"), "--data-dir", made.data, "--origin", ORIGIN, "--sep", "/", "--compact-heads"]);
  started.add(p);
  const waiting = new Map<number, (v: Json) => void>();
  p.on("message", (m: Json) => {
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  let id = 0;
  const ask = (m: Json): Promise<Json> => new Promise((resolve) => {
    waiting.set(++id, resolve);
    p.postMessage({ ...m, id, now: 1_700_000_000_000 });
  });
  await ask({ type: "places", places });
  for (let i = 0; i < 4; i++) {
    const m = await ask({ type: "pass", told: nothingTold() });
    assert.equal(m.error, undefined);
    assert.equal(m.answer.heads[HOME].filesSame, undefined);
    assert.equal(typeof m.answer.heads[HOME].files, "object");
  }
  await p.terminate();
  made.store.close();
});

test("--ipc-reuse-files: a head said the same that the runner holds nothing of refuses the pass and ends the process", async () => {
  let threads = 0;
  let killed = 0;
  const start = () => {
    threads++;
    const listeners = new Map<string, ((...a: any[]) => void)[]>();
    const emit = (event: string, ...a: unknown[]) => (listeners.get(event) ?? []).forEach((f) => f(...a));
    return {
      on(event: string, f: (...a: any[]) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), f]);
      },
      postMessage(m: Json) {
        if (m.type !== "pass") return;
        const head = { v: 1, gen: "g", filesSame: true, batches: [] };
        queueMicrotask(() => emit("message", { id: m.id, answer: { heads: { [HOME]: head }, more: false, wrote: 0, read: 0, empty: false } }));
      },
      kill() {
        killed++;
        queueMicrotask(() => emit("exit", 137));
      },
    };
  };
  const runner = new ProgramRunner({ db: "", replica: "", dataDir: "", origin: ORIGIN }, start);
  await assert.rejects(runner.pass(nothingTold()), /were as before, but none were kept/);
  assert.equal(killed, 1, "the process is ended");
  await assert.rejects(runner.pass(nothingTold()), /none were kept/);
  assert.equal(threads, 2, "the next ask starts another");
  await runner.close();
});
