// The corpus the Pion core's scale gate replays (pion-scale-gate.test.mjs): the workspace at each size it measures, made
// by the Pion core alone (scripts/pion-scale-corpus-gen.mjs `--to`, a worker thread a size: test/scale/real-size.ts
// makes its exports of its size as it loads; `core_gate` makes each run's database), kept in a directory of corpora by
// what each is made of (`corpusKey`).
//
//   node pion/client-core/test/pion-scale-corpus.mjs --key          what every size's corpus is made of, one key (CI's cache)
//   node pion/client-core/test/pion-scale-corpus.mjs --make <dir>   each size's made in <dir>, up to four size/run units at a time
//
// `PION_CORE_GATE_BIN`: the `core_gate` that makes them (else built once, `--release`). Needs the root's packages
// (`pnpm install` there: `@noble/*`, as the workspace's records are signed and sealed), no TypeScript core.

import { buildCoreGate } from "./scale-rpc-support.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const CORPUS = new URL("../scripts/pion-scale-corpus-gen.mjs", import.meta.url);

/// How many times each thing the workspace holds is at the larger size: three, ten in the daily run (`SCALE_FACTOR`).
export const FACTOR = Number(process.env.SCALE_FACTOR ?? "3");
/// The sizes measured: the workspace, and each thing it holds `FACTOR` times (topic-work.test.ts `KNOBS`).
export const KNOBS = { chats: { chats: FACTOR }, messages: { messages: FACTOR }, profiles: { profiles: FACTOR }, people: { people: FACTOR }, stations: { stations: FACTOR } };
export const SIZES = [["k = 1", {}], ...Object.entries(KNOBS)];

/// The packages `core_gate` is built of, each a directory of the repository: its own and every one it depends on, as
/// far as their `pion.toml` go (`path` and `workspace = true` dependencies; those of git are pinned by the workspace's
/// `pion.lock`).
function gatePackages() {
  const named = new Map();
  for (const [name, value] of tomlEntries("pion/client-core/pion.toml", "workspace.dependencies")) {
    const at = value.match(/\bpath\s*=\s*"([^"]+)"/)?.[1];
    if (at !== undefined) named.set(name, path.join("pion/client-core", at));
  }
  const seen = new Set();
  const walk = (dir) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    for (const [name, value] of tomlEntries(path.join(dir, "pion.toml"), "dependencies")) {
      const at = value.match(/\bpath\s*=\s*"([^"]+)"/)?.[1];
      if (at !== undefined) walk(path.normalize(path.join(dir, at)));
      else if (/\bworkspace\s*=\s*true\b/.test(value) && named.has(name)) walk(path.normalize(named.get(name)));
    }
  };
  walk("pion/client-core/packages/core_gate");
  return [...seen].sort();
}

/// The `name = value` lines of a `pion.toml`'s table `[table]` (up to the next line that opens a table: a `[` inside a
/// value is no table), each `[name, value]`; a line of it that is none of these, a blank or a comment fails, so no
/// dependency is passed over unread (and the corpus kept by a key that does not follow it).
function tomlEntries(file, table) {
  const toml = fs.readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");
  const at = toml.split(/\n(?=\[)/).find((part) => part.startsWith(`[${table}]`));
  if (at === undefined) return [];
  const out = [];
  for (const line of at.split("\n").slice(1)) {
    const text = line.trim();
    if (text === "" || text.startsWith("#")) continue;
    const m = text.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!m) throw new Error(`${file} [${table}]: ${JSON.stringify(line)} read as no dependency`);
    out.push([m[1], m[2]]);
  }
  return out;
}

/// What every corpus is made of, held to it by pion-scale-corpus.test.mjs (each file the corpus script imports, as far
/// as its imports go, is in one of them): the corpus script and this file (how it is made), the workspace it is made
/// of (`test/scale/`), the replay it is told through, `core_gate` whole (each package it is built of: its sources,
/// natives and manifest; the workspace's manifest and lockfile, the pinned toolchain), the Node it runs on and the
/// root's packages (the records' cryptography).
export const MADE_OF = {
  dirs: [
    "pion/client-core/test/scale",
    ...gatePackages().flatMap((dir) => ["src", "native"].map((sub) => `${dir}/${sub}`).filter((d) => fs.existsSync(path.join(repoRoot, d)))),
  ],
  files: [
    "pion/client-core/scripts/pion-scale-corpus-gen.mjs",
    "pion/client-core/test/pion-scale-corpus.mjs",
    "pion/client-core/test/real-size-replay.mjs",
    "pion/client-core/test/scale-rpc-support.mjs",
    ...gatePackages().map((dir) => `${dir}/pion.toml`),
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/app/TOOLCHAIN",
    ".node-version",
    "package.json",
    "pnpm-lock.yaml",
  ],
};

let made;
/// The files of `MADE_OF`, each with its bytes' digest, sorted (read once a process).
export function madeOf() {
  if (made) return made;
  const files = [...MADE_OF.files];
  for (const dir of MADE_OF.dirs) {
    for (const f of fs.readdirSync(path.join(repoRoot, dir), { recursive: true })) {
      const rel = path.join(dir, String(f));
      if (fs.statSync(path.join(repoRoot, rel)).isFile()) files.push(rel);
    }
  }
  made = files.sort().map((f) => [f, createHash("sha256").update(fs.readFileSync(path.join(repoRoot, f))).digest("hex")]);
  return made;
}

/// What one size's corpus is made of: its size and every file of `MADE_OF`.
export function corpusKey(realSize, files = madeOf()) {
  const h = createHash("sha256").update(JSON.stringify(realSize));
  for (const [f, d] of files) h.update(f).update(d);
  return h.digest("hex").slice(0, 16);
}

/// Where corpora are kept: `PION_SCALE_CORPUS_DIR` (CI's cache), else the machine's temp directory.
export const corpusDir = () => process.env.PION_SCALE_CORPUS_DIR ?? path.join(os.tmpdir(), "stillfail-scale-corpus");

/// The corpus at `realSize`, made in `dir` where none of the same is there (by `bin`'s `core_gate`); its directory.
export async function corpusIn(dir, realSize, bin = buildCoreGate()) {
  const at = path.join(dir, corpusKey(realSize));
  if (fs.existsSync(path.join(at, "done"))) return at;
  const making = `${at}.${process.pid}.making`;
  fs.rmSync(making, { recursive: true, force: true });
  await new Promise((resolve, reject) => {
    const w = new Worker(CORPUS, { workerData: { realSize }, argv: ["--to", making], env: { ...process.env, PION_CORE_GATE_BIN: bin } });
    w.once("error", reject);
    w.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`the corpus at ${JSON.stringify(realSize)}: its worker exited ${code}`))));
  });
  fs.writeFileSync(path.join(making, "done"), "");
  fs.rmSync(at, { recursive: true, force: true });
  fs.renameSync(making, at);
  return at;
}

/// A value as the corpus keeps it (JSON): a field left `undefined` is none.
const plain = (v) => JSON.parse(JSON.stringify(v));

/// The ways whose first answer is a list (an array); every other way's is an object (`firstFrameFault`).
export const LIST_FIRST = new Set(["stations", "stationPart logins", "stationPart machineLogins", "stationPart profiles", "stationPart updates"]);

/// What is wrong with the first frame the core answers way `name`'s subscription with, asked by `id`: `null` where
/// nothing. It is that way's value (its id, no refusal), of the shape the way answers with: a list for `LIST_FIRST`'s, an
/// object for the rest. A frame of none (`{ value: null }`, counted as `null`'s 4 bytes), another's id or another shape
/// would be measured all the same, the gate following a way that no longer answers what it did.
export function firstFrameFault(frame, id, name) {
  const said = JSON.stringify(frame)?.slice(0, 300);
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return `${name}: first answered ${said}, not a frame`;
  if ("error" in frame) return `${name}: first answered ${said}, a refusal`;
  if (frame.id !== id) return `${name}: first answered by id ${JSON.stringify(frame.id)}, not ${id}`;
  if (!("value" in frame) || frame.value === null || typeof frame.value !== "object") return `${name}: first answered ${said}, not a value`;
  const list = LIST_FIRST.has(name);
  if (Array.isArray(frame.value) !== list) return `${name}: first answered ${list ? "an object" : "a list"} (${said}), not ${list ? "a list" : "an object"}`;
  return null;
}

/// The runs a corpus holds: the chat opened on its last page, and with its six pages loaded (`scale/asked.ts` `LONG`).
export const RUNS = ["first-page", "six-pages"];

/// What is wrong with a corpus of the workspace at `realSize` (`corpus`, `corpus.json.br`; `seeds`, each run's database
/// as `[sql, …params] => rows` reads it, where they are at hand), as against what it is made to hold, `[]` where nothing:
/// every way the app asks, each in its run alone; the warm restart's first steps; what the knobs make many of, as many
/// times as they say; and in each run's database, the history of the stations down, the chats' words and the Markdown
/// read. A corpus that lost any of it would be measured all the same, its gate never failing for what it no longer asks.
export async function corpusFaults(corpus, realSize, seeds = {}) {
  const { ASKED, LONG, WINDOWS } = await import("./scale/asked.ts");
  const { CHAT } = await import("./scale/real-size.ts");
  const k = (knob) => realSize[knob] ?? 1;
  const faults = [];
  const want = (what, got, wanted) => {
    if (JSON.stringify(got) !== JSON.stringify(wanted)) faults.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
  };
  want("runs", Object.keys(corpus.runs ?? {}), RUNS);
  const names = Object.keys(ASKED);
  let downs = [];
  let ups = [];
  for (const run of RUNS) {
    const r = corpus.runs?.[run];
    if (!r) continue;
    const asked = r.asked ?? [];
    want(`${run}: the ways asked`, asked.map((a) => a.name).sort(), names.filter((n) => LONG.has(n) === (run === "six-pages")).sort());
    want(`${run}: each asked by an id of its own`, new Set(asked.map((a) => a.id)).size, asked.length);
    const steps = (r.steps ?? []).map(({ op, args, ref }) => ({ op, args: args ?? corpus.said?.[ref] }));
    // (each way asked whole, as the app asks it: its every parameter, the core told it so before the pages are measured,
    // and a chats list's window told before it; a way asked with one parameter less or another is another way)
    const wired = steps.flatMap((s, at) => (s.op === "core.wire" ? [{ at, msg: s.args?.msg }] : []));
    const wiredAt = (msg) => wired.find((w) => isDeepStrictEqual(w.msg, plain(msg)))?.at ?? -1;
    for (const a of asked) {
      if (a.subscribe?.topic !== ASKED[a.name]?.topic) {
        faults.push(`${run} ${a.name}: asks ${a.subscribe?.topic}, not ${ASKED[a.name]?.topic}`);
        continue;
      }
      if (!isDeepStrictEqual(a.subscribe, plain(ASKED[a.name]))) faults.push(`${run} ${a.name}: asks ${JSON.stringify(a.subscribe)}, not ${JSON.stringify(ASKED[a.name])}`);
      const subscribed = wiredAt({ id: a.id, subscribe: ASKED[a.name], keyed: true });
      if (subscribed < 0) faults.push(`${run} ${a.name}: never subscribed in its steps as ${JSON.stringify(ASKED[a.name])}`);
      if (WINDOWS[a.name]) {
        const { topic, ...params } = ASKED[a.name];
        const windowed = wiredAt({ id: 1000 + a.id, call: "chats.window", params: { ...params, rows: WINDOWS[a.name] } });
        if (windowed < 0 || windowed > subscribed) faults.push(`${run} ${a.name}: its window of ${WINDOWS[a.name]} rows not told before it is asked`);
      }
    }
    // (six pages: the chat's station's screens shown beside it, and the chat gone back five pages, `chat.older` each;
    // the first page goes back none)
    const long = run === "six-pages";
    const screens = wired.filter((w) => w.msg?.subscribe?.topic === "screens" && !asked.some((a) => a.id === w.msg.id));
    want(`${run}: the screens shown beside the chat`, screens.map((w) => w.msg.subscribe), long ? [{ topic: "screens", station: CHAT.station }] : []);
    const older = wired.filter((w) => w.msg?.call === "chat.older");
    want(`${run}: the chat's pages gone back`, older.map((w) => w.msg.params), long ? Array(5).fill({ station: CHAT.station, thread: CHAT.thread }) : []);
    // (a warm restart: where the chat's station's stream was heard last, then the account opened)
    want(`${run}: its first step`, [steps[0]?.op, String(steps[0]?.args?.params?.[1]).startsWith("heard:")], ["sql.run", true]);
    want(`${run}: its second step`, steps[1]?.op, "budget.open");
    const online = steps[1]?.args?.online ?? [];
    const replied = steps.filter((s) => s.op === "budget.stationReplies").map((s) => s.args);
    want(`${run}: the stations up`, online.length, 4 * k("stations"));
    ups = online;
    want(`${run}: the stations answering`, replied.map((a) => a.station), online);
    want(`${run}: the streams resumed`, replied.filter((a) => a.stream?.headers?.some((h) => h.name === "stillfail-resumed" && h.value === "1")).length, 1);
    const down = steps.filter((s) => s.op === "budget.link" && s.args?.state === "offline").map((s) => s.args.station);
    want(`${run}: the stations down`, down.length, k("stations"));
    downs = down;
    // (what the knobs make many of: the chats each station lists, the chat's messages, the workspace's people)
    const said = (p) => replied.flatMap((a) => a.replies.filter((x) => x.path === p).map((x) => x.body));
    want(`${run}: the chats listed`, said("/chats?shared=1").reduce((n, b) => n + b.length, 0), 400 * k("chats") * k("stations"));
    const chat = replied.find((a) => a.stream)?.threads?.find((t) => t.entries.length === t.last && t.last % 300 === 0);
    want(`${run}: the chat's messages`, chat?.entries.length, 300 * k("messages"));
    want(`${run}: the workspace's members`, steps.find((s) => s.op === "budget.cloudWorkspace")?.args?.value?.members?.length, 12 * k("people"));
    want(`${run}: when asked`, typeof r.at, "number");
  }
  for (const [run, rows] of Object.entries(seeds)) {
    const n = (sql, ...params) => Number(rows(sql, ...params)[0]?.[0] ?? 0);
    const at = downs.map(() => "?").join(", ");
    // (the stations down as they last were: their chats, threads and agents, nothing of them said again as the run starts)
    want(`${run}: the chats of the stations down`, n(`SELECT count(*) FROM chat WHERE station IN (${at})`, ...downs), 80 * k("chats") * downs.length);
    want(`${run}: the threads of the stations down`, n(`SELECT count(*) FROM thread WHERE station IN (${at})`, ...downs), 20 * k("chats") * downs.length);
    want(`${run}: the overviews of the stations down`, n(`SELECT count(*) FROM station WHERE kind = 'overview' AND address IN (${at})`, ...downs), downs.length);
    // (the chat of four weeks and the chat opened, held whole; the profiles; the words found and the Markdown read)
    want(`${run}: the entries held`, n("SELECT count(*) FROM entry"), 1900 * k("messages"));
    want(`${run}: the profiles`, n("SELECT count(*) FROM pc_profile"), 40 * k("profiles") * k("stations"));
    if (n("SELECT count(*) FROM chat_find_gram") === 0) faults.push(`${run}: no chat words found (chat_find_gram)`);
    if (n("SELECT count(*) FROM md_kept") === 0) faults.push(`${run}: no Markdown read (md_kept)`);
    // (each station up last reached as the pages asked: its link's memory)
    want(`${run}: the stations up last reached`, n(`SELECT count(*) FROM station WHERE kind = 'memory\nlastSeen' AND address IN (${ups.map(() => "?").join(", ")})`, ...ups), ups.length);
  }
  return faults;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, dir] = process.argv.slice(2);
  if (mode === "--key") {
    const h = createHash("sha256");
    for (const [, size] of SIZES) h.update(corpusKey(size));
    console.log(h.digest("hex").slice(0, 24));
  } else if (mode === "--make" && dir) {
    // (each size and run as a unit, the costliest first: one shared pool of 2..4 workers, each `core_gate` its own process)
    const bin = buildCoreGate();
    const t0 = Date.now();
    const queue = [];
    const states = [];
    for (const [label, realSize] of [...SIZES].reverse()) {
      const at = path.join(dir, corpusKey(realSize));
      if (fs.existsSync(path.join(at, "done"))) continue;
      const making = `${at}.${process.pid}.making`;
      fs.rmSync(making, { recursive: true, force: true });
      fs.mkdirSync(making, { recursive: true });
      const state = { label, at, making, left: RUNS.length, begun: 0, finished: false };
      states.push(state);
      for (const [i, run] of RUNS.entries()) queue.push({ state, realSize, run, withCorpus: i === 0 });
    }
    if (queue.length > 0) {
      const workers = Math.max(2, Math.min(4, os.availableParallelism()));
      const active = new Set();
      let failed = null;
      const runUnit = ({ state, realSize, run, withCorpus }) =>
        new Promise((resolve, reject) => {
          if (state.begun === 0) state.begun = Date.now();
          const argv = ["--to", state.making, "--run", run, ...(withCorpus ? [] : ["--no-corpus"])];
          const w = new Worker(CORPUS, { workerData: { realSize }, argv, env: { ...process.env, PION_CORE_GATE_BIN: bin } });
          active.add(w);
          const leave = () => active.delete(w);
          w.once("error", (err) => { leave(); reject(err); });
          w.once("exit", (code) => {
            leave();
            if (code === 0) resolve();
            else reject(new Error(`the corpus at ${JSON.stringify(realSize)} (${run}): its worker exited ${code}`));
          });
        });
      const one = async () => {
        while (!failed) {
          const unit = queue.shift();
          if (!unit) return;
          try {
            await runUnit(unit);
            if (failed) return;
            unit.state.left--;
            if (unit.state.left === 0) {
              fs.writeFileSync(path.join(unit.state.making, "done"), "");
              fs.rmSync(unit.state.at, { recursive: true, force: true });
              fs.renameSync(unit.state.making, unit.state.at);
              unit.state.finished = true;
              console.log(`[timing] corpus ${unit.state.label}: ${Date.now() - unit.state.begun} ms`);
            }
          } catch (err) {
            if (!failed) {
              failed = err;
              queue.length = 0;
              await Promise.allSettled([...active].map((w) => w.terminate()));
            }
            return;
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, () => one()));
        if (failed) throw failed;
      } finally {
        for (const state of states) {
          if (!state.finished) fs.rmSync(state.making, { recursive: true, force: true });
        }
      }
    }
    console.log(`[timing] corpus: ${Date.now() - t0} ms`);
  } else {
    console.error("usage: pion-scale-corpus.mjs --key | --make <dir>");
    process.exit(2);
  }
}
