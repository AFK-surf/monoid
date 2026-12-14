// The Pion core's own answers a page's topics and an update's card turn on, asked of `parity_cli`: every topic
// addressed to a session, a new chat's `new:<clientKey>` kept as it was asked, a station's update offered to a manager
// alone (a version dismissed never), an unsigned Linux release refused; and no route or parameter a station never
// serves written anywhere in the core.
//
//   PIONC=<pionc> node --test pion/client-core/test/core-views.test.mjs
//   PION_PARITY_BIN=<parity_cli> node --test ...  (a parity_cli already built, as CI's contract job gives it)

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const PION_PROTOCOL_SRC = path.join(repoRoot, "pion/client-core/packages/protocol/src/protocol.pion");

let dir = "";
let parityBin = "";

before(() => {
  if (process.env.PION_PARITY_BIN) {
    parityBin = process.env.PION_PARITY_BIN;
    return;
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "core-views-"));
  parityBin = path.join(dir, "parity_cli");
  execFileSync(pioncBin, ["build", "--release", "-o", parityBin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/// `requests` answered by one `parity_cli`, each its `ok`.
function runParityBatch(requests) {
  const input = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const proc = spawnSync(parityBin, [], { input, encoding: "utf8" });
  assert.equal(proc.status, 0, `parity_cli exited ${proc.status}: ${proc.stderr}`);
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, requests.length, `expected ${requests.length} replies, got ${lines.length}`);
  return lines.map((line, i) => {
    const msg = JSON.parse(line);
    assert.ok(!("err" in msg), `${requests[i].op} failed: ${msg.err}`);
    return msg.ok;
  });
}

test("every session-addressed topic in protocol.pion is one of the 9 routed session topics", () => {
  const src = fs.readFileSync(PION_PROTOCOL_SRC, "utf8");
  const fnMatch = /fn topic_spec_fields\(name : String\)[\s\S]*?\n\}/.exec(src);
  assert.ok(fnMatch, "topic_spec_fields found in protocol.pion");
  const sessionTopics = new Set();
  for (const block of fnMatch[0].split(/\n  if /)) {
    if (!block.includes('("session",')) continue;
    for (const m of block.matchAll(/name == "([^"]+)"/g)) sessionTopics.add(m[1]);
  }
  assert.deepEqual([...sessionTopics].sort(), ["chat", "chatFeedback", "chatGpus", "chatJobs", "chatPeek", "chatRow", "chatSubchats", "chatWatch", "imageNear"]);
});

test("new:<key> session topics, the station update offered to a manager alone, an unsigned Linux release refused", () => {
  const sessionPayloads = [
    { topic: "chat", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatRow", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatPeek", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatFeedback", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatGpus", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatJobs", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatSubchats", station: "ws/st1", session: "new:mk-1", q: "" },
    { topic: "imageNear", station: "ws/st1", session: "new:mk-1", path: "/a.png" },
  ];
  const ovOffered = {
    updates: [
      { id: "station", installed: true, version: "0.1.100", latest: "0.1.120", newer: true, channel: "stable", auto: false, updatable: true, state: "idle" },
    ],
  };
  const unsignedModernLinux = {
    versionCode: 12680,
    versionName: "0.1.12680",
    file: "desktop/stillfail-0.1.12680-linux.tar.gz",
    sha256: "a".repeat(64),
    size: 10000,
  };
  const batchOut = runParityBatch([
    ...sessionPayloads.map((raw) => ({ op: "protocol.parseTopic", args: { raw } })),
    { op: "looks.stationUpdate", args: { overview: ovOffered, chat: {}, open: true, manager: true, name: "alpha", lang: "en" } },
    { op: "looks.stationUpdate", args: { overview: ovOffered, chat: {}, open: true, manager: false, name: "alpha", lang: "en" } },
    { op: "looks.stationUpdate", args: { overview: ovOffered, chat: {}, dismissed: "stable:0.1.120", open: true, manager: true, name: "alpha", lang: "en" } },
    { op: "ask.update", args: { platform: "linux", version: 12000, raw: unsignedModernLinux, keys: [], time: 1800000000000 } },
  ]);
  const parsedTopics = batchOut.slice(0, sessionPayloads.length);
  for (let i = 0; i < sessionPayloads.length; i++) {
    assert.equal(parsedTopics[i]?.topic, sessionPayloads[i].topic);
    assert.equal(parsedTopics[i]?.session, "new:mk-1");
  }
  const [updManager, updMember, updDismissed, linuxUnsigned] = batchOut.slice(sessionPayloads.length);
  assert.ok(updManager !== null && updManager.to === "0.1.120" && updManager.canUpdate === true, `manager offered update: ${JSON.stringify(updManager)}`);
  assert.ok(updMember !== null && updMember.canUpdate === false && updMember.detail === "Ask an admin to update", `non-manager cannot trigger station update: ${JSON.stringify(updMember)}`);
  assert.equal(updDismissed, null, "dismissed version suppressed");
  assert.deepEqual(linuxUnsigned, { refused: true }, "Linux >=12680 without Ed25519 signature refused");
});

test("no fabricated /messages/.*/edit, /cards/.*/answer, or /events?after= anywhere in pion/client-core/", () => {
  const root = path.join(repoRoot, "pion/client-core");
  const hits = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "target") continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".pion") || ent.name.endsWith(".c") || ent.name.endsWith(".h")) {
        const text = fs.readFileSync(full, "utf8");
        if (/\/messages\/.*\/edit/.test(text)) hits.push(`edit-route:${path.relative(repoRoot, full)}`);
        if (/\/cards\/.*\/answer/.test(text)) hits.push(`card-answer-route:${path.relative(repoRoot, full)}`);
        if (/\/events\?after=/.test(text)) hits.push(`events-after-param:${path.relative(repoRoot, full)}`);
      }
    }
  };
  walk(root);
  assert.deepEqual(hits, [], `Forbidden routes/params found in pion/client-core/: ${hits.join(", ")}`);
});
