// Cross-core byte-for-byte parity test between TypeScript (`client/core-ts`) and Pion (`pion/client-core`)
// for usage billing split (`costSplit`, `profiles[].billing`, `tile[0].sub`, `basis`) and untruncated CSV export (`usageCsv`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { holdLanguage, setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { usageView } from "../../../client/core-ts/src/views/usage.ts";
import { usageCsv } from "../../../client/core-ts/src/views/usage-csv.ts";

holdLanguage();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function findPionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

let tmpDir;
let cliBin;

function runCli(requests) {
  const input = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const raw = execFileSync(cliBin, { input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parity-usage-csv-"));
  cliBin = path.join(tmpDir, "parity_cli");
  execFileSync(findPionc(), ["build", "--release", path.join(repoRoot, "pion/client-core/packages/parity_cli"), "-o", cliBin], {
    stdio: "pipe",
  });
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 9, 2, 8, 0, 0);
const row = (day, person, thread, profile, model, calls, cost) => ({
  day,
  session: `chat:c-${thread}`,
  thread,
  person,
  profile,
  runtime: "claude",
  model,
  calls,
  input: 100 * calls,
  cacheRead: 900 * calls,
  cacheWrite: 0,
  output: 10 * calls,
  cost,
});

test("TS and Pion cores produce byte-identical usageView (costSplit + billing) and untruncated usageCsv", () => {
  const rows = [];
  const threads = {};
  const accounts = [];
  for (let i = 1; i <= 24; i++) {
    const pid = `p-${i}`;
    const day = i % 2 === 0 ? "2026-10-02" : "2026-10-01";
    const person = i % 3 === 0 ? "system:auto" : i % 2 === 0 ? "lin@example.com" : "ana@example.com";
    rows.push(row(day, person, i, pid, i % 2 === 0 ? "claude-opus-5-5" : "gpt-6", i, i * 1.25));
    threads[String(i)] = {
      title: i === 1 ? '=CMD|\'/C calc\'!A0, "quoted"' : i === 2 ? "@SUM(1,2)" : `Chat ${i}`,
      surface: "ember",
      home: `chat:c-${i}`,
      archived: false,
    };
    if (i <= 20) {
      const kind = i % 3 === 0 ? "api-provider" : i % 3 === 1 ? "subscription" : "anthropic-api";
      const access =
        kind === "api-provider"
          ? i === 6
            ? { kind: "api-provider", provider: "ollama-local" }
            : { kind: "api-provider", provider: "kimi-code", login: true }
          : kind === "subscription"
            ? { kind: "subscription" }
            : { kind: "anthropic-api", key: `sk-${i}` };
      accounts.push({
        key: `acc-${i}`,
        title: i === 3 ? "+1+2" : `Account ${i}`,
        group: kind === "anthropic-api" ? "key" : i === 6 ? "local" : "claude",
        profile: { access },
        members: [{ station: "ws/st", profileId: pid }],
      });
    }
  }
  const sources = [
    {
      address: "ws/st",
      name: "Willow",
      online: true,
      value: {
        ok: {
          since: 0,
          from: 0,
          reading: false,
          rows,
          threads,
          people: {
            "lin@example.com": { id: "lin@example.com", name: "林", email: "lin@example.com" },
            "ana@example.com": { id: "ana@example.com", name: "Ana", email: "ana@example.com" },
          },
          profiles: {},
          owners: { "chat:c-3": "lin@example.com", "chat:c-6": "ana@example.com" },
        },
      },
    },
  ];
  const me = { id: "lin@example.com", email: "lin@example.com" };
  const members = [
    { email: "lin@example.com", name: "林" },
    { email: "ana@example.com", name: "Ana" },
  ];

  const cases = [
    { lang: "zh", pick: {} },
    { lang: "en", pick: { day: "2026-10-02", autoToOwner: true } },
    { lang: "ja", pick: { only: { list: "profiles", key: "acc-2" } } },
  ];

  const reqs = [];
  for (const c of cases) {
    reqs.push({ op: "usage.view", args: { sources, days: 7, now: NOW, offset: 480, me, members, accounts, pick: c.pick, lang: c.lang } });
    reqs.push({ op: "usage.csv", args: { sources, scope: "ws/1", days: 7, now: NOW, offset: 480, me, members, accounts, pick: c.pick, lang: c.lang } });
  }
  const replies = runCli(reqs);

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    setCurrent(c.lang);
    const tsView = usageView(sources, 7, NOW, 480, me, members, c.pick, accounts);
    const tsCsv = usageCsv(sources, "ws/1", 7, NOW, 480, me, members, c.pick, accounts);
    const pionViewResp = replies[i * 2];
    const pionCsvResp = replies[i * 2 + 1];
    const pionView = pionViewResp.ok;
    const pionCsv = pionCsvResp.ok;
    assert.ok(pionView !== undefined, `usage.view failed: ${JSON.stringify(pionViewResp)}`);
    assert.ok(pionCsv !== undefined, `usage.csv failed: ${JSON.stringify(pionCsvResp)}`);
    assert.deepEqual(pionView.costSplit, tsView.costSplit, `costSplit mismatch (${c.lang})`);
    assert.equal(pionView.tiles[0].sub, tsView.tiles[0].sub, `tile[0].sub mismatch (${c.lang})`);
    assert.equal(pionView.basis, tsView.basis, `basis mismatch (${c.lang})`);
    assert.deepEqual(
      pionView.lists[2].items.map((x) => [x.key, x.billing]),
      tsView.lists[2].items.map((x) => [x.key, x.billing]),
      `profiles billing mismatch (${c.lang})`,
    );
    assert.equal(pionCsv.filename, tsCsv.filename, `csv filename mismatch (${c.lang})`);
    assert.equal(pionCsv.csv, tsCsv.csv, `csv byte-for-byte mismatch (${c.lang})`);
  }
  setCurrent("zh");
});
