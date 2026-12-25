// A chat deleted on its station goes from the copies other stations still keep of it but are sent nothing more of, two
// real stations over real loopback iroh: a station that backed up to the other, then runs on a config that sets no
// backup at all (as one upgraded to where that is the default), deletes a chat while the keeper is up, then another
// while it is away, and starts again itself before the keeper is back. Neither chat, nor its file, is in anything the
// keeper holds after; the chats left come back from it whole. Under scripts/native.ts run (mesh runner archive-rs
// reader launcher).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { setupRetireHarness, skip, given, newestHead, restoreFrom, binOf, http, rows, pair, readJson, texts, chat, attach } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// Whether any batch kept under `kept`, one a head names or not, holds `words`.
function keptSays(kept: string, words: string): boolean {
  for (const gen of readdirSync(kept)) {
    const log = join(kept, gen, "log");
    if (!existsSync(log)) continue;
    for (const b of readdirSync(log)) if (zstdDecompressSync(readFileSync(join(log, b))).includes(words)) return true;
  }
  return false;
}

test("a station that no longer backs up deletes chats, the keeper of its old copy up, then away: both gone from that copy with their files, the chats left whole in it", { skip, timeout: 240_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-copies-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0, backup: { stations: "auto", acceptOthers: true } };
  const { a, b, stations, start, store } = await pair(["alpha", "beta"], [config, config]);
  let [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const storeA = store(a.data);
  const kept = join(b.data, "replicas", "w1", a.id);
  const bin = binOf("restore");

  const stays = await chat(alpha.door, storeA, "cc", "the chat that stays", both);
  const first = await chat(alpha.door, storeA, "cc", "words of the first chat deleted", both);
  const second = await chat(alpha.door, storeA, "cc", "words of the second chat deleted", both);
  const stayFile = randomBytes(40_000);
  const staySha = await attach(alpha.door, stays.thread, "plan.bin", stayFile, "the file that stays");
  const firstSha = await attach(alpha.door, first.thread, "one.txt", Buffer.from("the first deleted chat's own bytes\n"), "a file");
  const secondSha = await attach(alpha.door, second.thread, "two.txt", Buffer.from("the second deleted chat's own bytes\n"), "a file");
  const ended = (key: string) => storeA.listTurns(key).filter((t) => t.summary.endedAt != null).length;
  await given("the turns on the files sent ended", () => [stays, first, second].every((c) => ended(c.key) >= 2), both);
  let want = await texts(alpha.door, stays.thread);
  await given("alpha's copy whole on beta", async () => {
    const h = newestHead(kept);
    if (h === null || h.head.chats !== 3 || ![staySha, firstSha, secondSha].every((s) => existsSync(join(kept, "files", s)))) return null;
    const r = await restoreFrom(b.data, a.id, "alpha", b.id, bin);
    return r !== null && JSON.stringify(r.said(stays.key)) === JSON.stringify(want) && r.sessions.length === 3;
  }, both, 60_000);

  // ── alpha on a config that sets no backup: nothing is sent to beta any more ──
  await alpha.stop();
  const cfg = readJson(join(a.data, "config.json"));
  delete cfg.backup;
  writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));
  alpha = await start(0);
  assert.ok(keptSays(kept, "words of the first chat deleted"), "beta still holds the old copy");

  const drop = async (key: string) => {
    const r = await http(alpha.door, `/admin-api/sessions/${encodeURIComponent(key)}`, { method: "DELETE" });
    assert.ok(r.status < 300, r.text);
    await given(`${key} deleted on alpha`, () => rows(a.data, "SELECT key FROM sessions WHERE key = ?", key).length === 0, both);
  };
  const gone = (words: string, file: string) => given(`"${words}" gone from the copy beta keeps`, () => !keptSays(kept, words) && !existsSync(join(kept, "files", file)), () => `kept=${JSON.stringify(newestHead(kept)?.head)}; ${both()}`, 60_000);
  /// What a new station takes back of beta's copy: `keys` alone, the chat that stays as it was, its file with it.
  const whole = async (keys: string[]) => {
    const r = await given("beta's copy taken back", () => restoreFrom(b.data, a.id, "alpha", b.id, bin), both);
    assert.deepEqual(r.sessions, keys.sort());
    assert.deepEqual(r.said(stays.key), want);
    assert.ok(r.files.some((f) => f.name === "plan.bin" && f.sha === staySha), JSON.stringify(r.files));
    assert.deepEqual(readFileSync(join(kept, "files", staySha)), stayFile);
  };

  // ── deleted while beta is up ──
  await drop(first.key);
  await gone("words of the first chat deleted", firstSha);
  await whole([stays.key, second.key]);

  // ── deleted while beta is away; alpha starts again before beta is back ──
  await beta.stop();
  await drop(second.key);
  await alpha.stop();
  assert.ok(keptSays(kept, "words of the second chat deleted"), "nothing reached beta while it was away");
  alpha = await start(0);
  beta = await start(1);
  await gone("words of the second chat deleted", secondSha);
  await whole([stays.key]);
  await given("nothing owed any more", () => rows(a.data, "SELECT id FROM copy_deletions").length === 0, both);

  // ── backed up again: beta's copy goes on, with what was said since, and brings neither chat back ──
  await alpha.stop();
  writeFileSync(join(a.data, "config.json"), JSON.stringify({ ...readJson(join(a.data, "config.json")), backup: config.backup }));
  const before = newestHead(kept)!.head;
  alpha = await start(0);
  // (what beta wrote anew itself names other batches than alpha's own copy does: alpha's next head still goes on it,
  // with nothing more said)
  await given("beta's copy level with alpha's own again", () => {
    const own = newestHead(join(a.data, "replica", "own", "w1"));
    const there = newestHead(kept);
    return own !== null && there !== null && there.head.to > before.to && there.gen === own.gen && JSON.stringify(there.head.batches) === JSON.stringify(own.head.batches);
  }, both, 60_000);
  await whole([stays.key]);
  const laterSha = await attach(alpha.door, stays.thread, "later.txt", Buffer.from("said once it was backed up again\n"), "and one more");
  await given("the turn on it ended", () => ended(stays.key) >= 3, both);
  want = await texts(alpha.door, stays.thread);
  await given("what was said since in beta's copy", async () => {
    const r = existsSync(join(kept, "files", laterSha)) ? await restoreFrom(b.data, a.id, "alpha", b.id, bin) : null;
    return r !== null && JSON.stringify(r.said(stays.key)) === JSON.stringify(want);
  }, both, 60_000);
  await whole([stays.key]);
  for (const words of ["words of the first chat deleted", "words of the second chat deleted"]) assert.ok(!keptSays(kept, words), words);
  await Promise.all([alpha.stop(), beta.stop()]);
});
