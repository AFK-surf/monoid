// A folder's own icon (`icon` in PROJECTS.jsonl): checked as it is kept, set and cleared beside the folder's prompt
// without touching it, moved by a rename or merge, merged between stations by its time, never told agents. The Pion
// twins are host_sessions/src/projects_icon_test.pion (the same steps, the same bytes).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { routes as projectRoutes } from "../src/api/routes/projects.ts";
import type { Request } from "../src/api/request.ts";
import { folderInstructionsOf, hasFolderPrompts } from "../src/projects/folder.ts";
import {
  MAX_PROJECT_ICON,
  normalizeProjectIcon,
  parseProjectsJsonlWithRaw,
  projectsInfoPath,
  readProjectsInfoBestEffort,
  readProjectsInfoLenient,
  renameProjectInfo,
  updateProjectInfo,
} from "../src/projects/info.ts";
import type { Rec } from "../src/share/memory.ts";
import { memoryProgram, skip } from "./memory-program.ts";
import { compactProjectsJsonl, decide } from "./reference/memory-merge.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const STEPS: [string, string, string][] = [
  ["1", "{\"name\":\"Ops\",\"note\":\"Deploy with care.\",\"noteAt\":1000,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"updatedAt\":1000}\n", "{\"projects\":{\"Ops\":{\"note\":\"Deploy with care.\",\"noteAt\":1000,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1000}},\"corruptLines\":0}"],
  ["2", "{\"name\":\"Ops\",\"note\":\"Deploy with care.\",\"noteAt\":1000,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"icon\":\"glyph:rocket:blue\",\"iconAt\":1100,\"updatedAt\":1100}\n", "{\"projects\":{\"Ops\":{\"note\":\"Deploy with care.\",\"noteAt\":1000,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"icon\":\"glyph:rocket:blue\",\"iconAt\":1100,\"updatedAt\":1100}},\"corruptLines\":0}"],
  ["3", "{\"name\":\"Ops\",\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"icon\":\"glyph:rocket:blue\",\"iconAt\":1100,\"updatedAt\":1200}\n", "{\"projects\":{\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"icon\":\"glyph:rocket:blue\",\"iconAt\":1100,\"updatedAt\":1200}},\"corruptLines\":0}"],
  ["4", "{\"name\":\"Ops\",\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"icon\":\"\ud83d\ude80\",\"iconAt\":1300,\"updatedAt\":1300}\n", "{\"projects\":{\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"icon\":\"\ud83d\ude80\",\"iconAt\":1300,\"updatedAt\":1300}},\"corruptLines\":0}"],
  ["5", "{\"name\":\"Ops\",\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"updatedAt\":1400,\"iconClearedAt\":1400}\n", "{\"projects\":{\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1400,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
  ["6", "{\"name\":\"Docs\",\"icon\":\"glyph:book\",\"iconAt\":1500,\"updatedAt\":1500}\n{\"name\":\"Ops\",\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"updatedAt\":1400,\"iconClearedAt\":1400}\n", "{\"projects\":{\"Docs\":{\"icon\":\"glyph:book\",\"iconAt\":1500,\"updatedAt\":1500},\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1400,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
  ["7", "{\"name\":\"Docs\",\"deleted\":true,\"updatedAt\":1600}\n{\"name\":\"Guides\",\"icon\":\"glyph:book\",\"iconAt\":1600,\"updatedAt\":1600}\n{\"name\":\"Ops\",\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"updatedAt\":1400,\"iconClearedAt\":1400}\n", "{\"projects\":{\"Guides\":{\"icon\":\"glyph:book\",\"iconAt\":1600,\"updatedAt\":1600},\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1400,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
  ["8", "{\"name\":\"Docs\",\"deleted\":true,\"updatedAt\":1600}\n{\"name\":\"Guides\",\"icon\":\"glyph:book\",\"iconAt\":1600,\"updatedAt\":1600}\n{\"name\":\"Ops\",\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"icon\":\"\ud83d\udc69\u200d\ud83d\udcbb\",\"iconAt\":1700,\"updatedAt\":1700,\"iconClearedAt\":1400}\n", "{\"projects\":{\"Guides\":{\"icon\":\"glyph:book\",\"iconAt\":1600,\"updatedAt\":1600},\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"icon\":\"\ud83d\udc69\u200d\ud83d\udcbb\",\"iconAt\":1700,\"updatedAt\":1700,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
  ["9", "{\"name\":\"Docs\",\"deleted\":true,\"updatedAt\":1600}\n{\"name\":\"Guides\",\"note\":\"Deploy slowly.\",\"noteAt\":1800,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1800,\"refAts\":{\"https://example.com/ops\":1800},\"icon\":\"glyph:book\",\"iconAt\":1800,\"updatedAt\":1800,\"iconClearedAt\":1400}\n{\"name\":\"Ops\",\"deleted\":true,\"updatedAt\":1800}\n", "{\"projects\":{\"Guides\":{\"note\":\"Deploy slowly.\",\"noteAt\":1800,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1800},\"refsAt\":1800,\"icon\":\"glyph:book\",\"iconAt\":1800,\"updatedAt\":1800,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
  ["10", "{\"name\":\"Bare\",\"updatedAt\":1900}\n{\"name\":\"Docs\",\"deleted\":true,\"updatedAt\":1600}\n{\"name\":\"Guides\",\"note\":\"Deploy slowly.\",\"noteAt\":1800,\"refs\":[\"https://example.com/ops\"],\"refsAt\":1800,\"refAts\":{\"https://example.com/ops\":1800},\"icon\":\"glyph:book\",\"iconAt\":1800,\"updatedAt\":1800,\"iconClearedAt\":1400}\n{\"name\":\"Ops\",\"deleted\":true,\"updatedAt\":1800}\n", "{\"projects\":{\"Bare\":{\"updatedAt\":1900},\"Guides\":{\"note\":\"Deploy slowly.\",\"noteAt\":1800,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1800},\"refsAt\":1800,\"icon\":\"glyph:book\",\"iconAt\":1800,\"updatedAt\":1800,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
  ["11", "{\"name\":\"Bare\",\"note\":\"Deploy slowly.\",\"noteAt\":2000,\"refs\":[\"https://example.com/ops\"],\"refsAt\":2000,\"refAts\":{\"https://example.com/ops\":2000},\"icon\":\"glyph:book\",\"iconAt\":2000,\"updatedAt\":2000,\"iconClearedAt\":1400}\n{\"name\":\"Docs\",\"deleted\":true,\"updatedAt\":1600}\n{\"name\":\"Guides\",\"deleted\":true,\"updatedAt\":2000}\n{\"name\":\"Ops\",\"deleted\":true,\"updatedAt\":1800}\n", "{\"projects\":{\"Bare\":{\"note\":\"Deploy slowly.\",\"noteAt\":2000,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":2000},\"refsAt\":2000,\"icon\":\"glyph:book\",\"iconAt\":2000,\"updatedAt\":2000,\"iconClearedAt\":1400}},\"corruptLines\":0}"],
];
test("normalizeProjectIcon: a glyph or an emoji kept trimmed, a link, data, a control character or long text refused", () => {
  assert.equal(normalizeProjectIcon(" glyph:rocket:blue ", true), "glyph:rocket:blue");
  assert.equal(normalizeProjectIcon("glyph:screwdriver-2", true), "glyph:screwdriver-2");
  assert.equal(normalizeProjectIcon("🚀", true), "🚀");
  assert.equal(normalizeProjectIcon("👩‍👩‍👧‍👦", true), "👩‍👩‍👧‍👦");
  assert.equal(normalizeProjectIcon("", true), undefined);
  assert.equal(normalizeProjectIcon("   ", true), undefined);
  assert.equal(normalizeProjectIcon(null, true), undefined);
  assert.equal(normalizeProjectIcon("x".repeat(MAX_PROJECT_ICON), true), "x".repeat(MAX_PROJECT_ICON));
  const refused: [unknown, RegExp][] = [
    [42, /icon must be a string/],
    ["x".repeat(MAX_PROJECT_ICON + 1), /at most 64 characters/],
    [`data:image/png;base64,${"A".repeat(40)}`, /not a link or data/],
    ["DATA:x", /not a link or data/],
    ["https://example.com/a.png", /not a link or data/],
    ["Http://x", /not a link or data/],
    ["a\nb", /control characters/],
    ["a\u0085b", /control characters/],
    ["a\u007fb", /control characters/],
    ["glyph:", /glyph:<name>/],
    ["glyph:rocket:", /glyph:<name>/],
    ["glyph:rocket:Blue", /glyph:<name>/],
    ["glyph:rocket:blue:x", /glyph:<name>/],
    ["glyph:ro cket", /glyph:<name>/],
    ["glyph:rocket_1", /glyph:<name>/],
  ];
  for (const [raw, why] of refused) {
    assert.throws(() => normalizeProjectIcon(raw, true), why, String(raw));
    assert.equal(normalizeProjectIcon(raw, false), undefined, `read as none: ${String(raw)}`);
  }
});

test("PROJECTS.jsonl with icons: set beside a prompt, the prompt edited, cleared, renamed and merged, byte for byte as the Pion station", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-project-icon-"));
  const home = join(dir, "agent");
  const steps: (() => Promise<unknown>)[] = [
    () => updateProjectInfo(home, null, null, { name: "Ops", note: "Deploy with care.", refs: ["https://example.com/ops"], now: 1000 }),
    () => updateProjectInfo(home, null, null, { name: "Ops", icon: " glyph:rocket:blue ", now: 1100 }),
    () => updateProjectInfo(home, null, null, { name: "Ops", note: "Deploy slowly.", now: 1200 }),
    () => updateProjectInfo(home, null, null, { name: "Ops", icon: "🚀", now: 1300 }),
    () => updateProjectInfo(home, null, null, { name: "Ops", icon: "", now: 1400 }),
    () => updateProjectInfo(home, null, null, { name: "Docs", icon: "glyph:book", now: 1500 }),
    () => renameProjectInfo(home, null, null, "Docs", "Guides", 1600),
    () => updateProjectInfo(home, null, null, { name: "Ops", icon: "👩\u200d💻", now: 1700 }),
    () => renameProjectInfo(home, null, null, "Ops", "Guides", 1800),
    () => updateProjectInfo(home, null, null, { name: "Bare", now: 1900 }),
    () => renameProjectInfo(home, null, null, "Guides", "Bare", 2000),
  ];
  try {
    assert.equal(steps.length, STEPS.length);
    for (let i = 0; i < steps.length; i++) {
      await steps[i]!();
      const [step, file, said] = STEPS[i]!;
      assert.equal(await readFile(join(home, "PROJECTS.jsonl"), "utf8"), file, `step ${step}: file`);
      assert.equal(JSON.stringify(await readProjectsInfoLenient(home, null, null)), said, `step ${step}: GET`);
    }
    // (a clear of an icon already cleared as late is not written again; one asked as the same icon neither)
    assert.equal((await updateProjectInfo(home, null, null, { name: "Bare", icon: "glyph:book", now: 2100 })).changed, false);
    assert.equal((await updateProjectInfo(home, null, null, { name: "Bare", icon: "glyph:bad name", now: 2100 }).catch((e: Error) => e.message)), "icon glyph must be glyph:<name> or glyph:<name>:<colour>");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// (each member's write and what it answers, byte for byte the Pion station's: the entry as Node's object has it)
const HTTP: [string, string, number, number, string][] = [
  ["PUT", "{\"name\":\"Ops\",\"note\":\"Deploy with care.\",\"refs\":[\"https://example.com/ops\"]}", 1000, 200, "{\"projects\":{\"Ops\":{\"note\":\"Deploy with care.\",\"refs\":[\"https://example.com/ops\"],\"noteAt\":1000,\"refsAt\":1000,\"refAts\":{\"https://example.com/ops\":1000},\"updatedAt\":1000}}}"],
  ["PUT", "{\"name\":\"Ops\",\"icon\":\"glyph:rocket:blue\"}", 1100, 200, "{\"projects\":{\"Ops\":{\"note\":\"Deploy with care.\",\"noteAt\":1000,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1100,\"icon\":\"glyph:rocket:blue\",\"iconAt\":1100}}}"],
  ["PUT", "{\"name\":\"Ops\",\"note\":\"Deploy slowly.\"}", 1200, 200, "{\"projects\":{\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"icon\":\"glyph:rocket:blue\",\"iconAt\":1100,\"updatedAt\":1200}}}"],
  ["PUT", "{\"name\":\"Ops\",\"icon\":\"data:image/png;base64,AAAA\"}", 1250, 400, "{\"error\":\"icon must be a glyph or an emoji, not a link or data\"}"],
  ["PUT", "{\"name\":\"Ops\",\"icon\":7}", 1250, 400, "{\"error\":\"icon must be a string\"}"],
  ["PUT", "{\"name\":\"Ops\",\"icon\":\"\"}", 1300, 200, "{\"projects\":{\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1300,\"iconClearedAt\":1300}}}"],
  ["POST", "{\"name\":\"Empty\",\"icon\":\"\ud83d\ude80\"}", 1400, 200, "{\"ok\":true,\"created\":true,\"updatedAt\":1400,\"projects\":{\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1300,\"iconClearedAt\":1300},\"Empty\":{\"icon\":\"\ud83d\ude80\",\"iconAt\":1400,\"updatedAt\":1400}}}"],
  ["GET", "null", 1500, 200, "{\"projects\":{\"Empty\":{\"icon\":\"\ud83d\ude80\",\"iconAt\":1400,\"updatedAt\":1400},\"Ops\":{\"note\":\"Deploy slowly.\",\"noteAt\":1200,\"refs\":[\"https://example.com/ops\"],\"refAts\":{\"https://example.com/ops\":1000},\"refsAt\":1000,\"updatedAt\":1300,\"iconClearedAt\":1300}}}"],
];

test("PUT /projects/info: an icon alone keeps the prompt, a prompt alone keeps the icon, \"\" clears it, a bad one 400; POST makes a folder with one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-project-icon-http-"));
  let now = 0;
  const told: (string | null)[] = [];
  const store = { now: () => now, listPendingRenameInfoOpIds: () => new Set<string>() };
  const routes = projectRoutes({ data: dir, store, events: { projectsChanged: (w: string | null) => told.push(w) } } as any, { home: () => "w1" } as any);
  const call = async (method: string, body: string, at: number): Promise<{ status: number; body: string }> => {
    now = at;
    const route = routes.find((r) => r.method === method && r.pattern.test("/projects/info"))!;
    const req = {
      method, path: "/projects/info", query: [], headers: {}, body: Buffer.from(body, "utf8"), lang: "en",
      viewer: { sub: "u1", email: "a@example.com", role: "member", workspace: "w1", device: "d1", home: true },
    } as unknown as Request;
    const a = (await route.handle(req, [])) as { status: number; body: Buffer | string };
    return { status: a.status, body: a.body.toString() };
  };
  try {
    for (const [method, body, at, status, said] of HTTP) {
      const got = await call(method, body === "null" ? "" : body, at);
      assert.equal(got.status, status, `${method} ${body}`);
      assert.equal(got.body, said, `${method} ${body}`);
    }
    for (const bad of ["https://example.com/i.png", "a\nb", "x".repeat(65), "glyph:Rocket:Blue"]) {
      assert.equal((await call("PUT", JSON.stringify({ name: "Ops", icon: bad }), 1600)).status, 400, bad);
    }
    assert.equal(JSON.parse((await call("GET", "", 1700)).body).projects.Ops.icon, undefined, "nothing refused was written");
    assert.deepEqual(told, ["w1", "w1", "w1", "w1", "w1"], "each write told");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an icon is never told agents: a folder with only an icon has no prompt, one with a note says the note alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-project-icon-prompt-"));
  const home = join(dir, "agent");
  try {
    await updateProjectInfo(home, null, null, { name: "Bare", icon: "glyph:rocket:blue", now: 1000 });
    const bare = await readProjectsInfoBestEffort(home, null, null);
    assert.equal(hasFolderPrompts(bare), false, "an icon alone is no prompt");
    assert.equal(folderInstructionsOf(bare, "Bare"), "");
    await updateProjectInfo(home, null, null, { name: "Ops", note: "Deploy with care.", icon: "🚀", now: 1100 });
    const doc = await readProjectsInfoBestEffort(home, null, null);
    assert.equal(hasFolderPrompts(doc), true);
    const text = folderInstructionsOf(doc, "Ops");
    assert.match(text, /<folder-instructions name="Ops">\nDeploy with care\.\n<\/folder-instructions>/);
    assert.equal(text.includes("🚀") || text.includes("icon"), false, "the icon is not in the prompt");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("between stations: a cleared icon is not brought back by an older copy, a later one wins, the memory builder merges alike", { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-project-icon-merge-"));
  const home = join(dir, "agent");
  await mkdir(home, { recursive: true });
  try {
    const path = projectsInfoPath(home, null, null);
    await updateProjectInfo(home, null, null, { name: "Ops", note: "n", icon: "glyph:rocket:blue", now: 100 });
    const withIcon = await readFile(path);
    await updateProjectInfo(home, null, null, { name: "Ops", icon: "", now: 200 });
    const cleared = await readFile(path);
    // (one station cleared it, another still has the old copy: a merge with no common ancestor keeps it cleared)
    const recOld: Rec = { hash: sha(withIcon), at: 100, by: "a".repeat(64), prev: [], size: withIcon.length, mode: 0o644 };
    const recClr: Rec = { hash: sha(cleared), at: 101, by: "b".repeat(64), prev: [], size: cleared.length, mode: 0o644 };
    const blobs = new Map([[recOld.hash, withIcon], [recClr.hash, cleared]]);
    const merged = decide("PROJECTS.jsonl", recClr, recOld, (h) => blobs.get(h) ?? null, (s) => s);
    assert.equal(merged.kind, "merge");
    const kept = parseProjectsJsonlWithRaw(merged.content!.toString("utf8"), { strict: true }).doc.projects.Ops!;
    assert.equal(kept.icon, undefined, "a cleared icon stays cleared");
    assert.equal(kept.note, "n", "the prompt is kept");
    const mbMerged = await memoryProgram().ask<any>("decide", {
      path: "PROJECTS.jsonl", mine: recClr, theirs: recOld,
      names: { [recClr.by]: "b", [recOld.by]: "a" },
      given: { [recOld.hash]: withIcon.toString("hex"), [recClr.hash]: cleared.toString("hex") },
      blobs: join(dir, "blobs-clr"), prevMost: 16,
    });
    assert.equal(mbMerged.rec.hash, merged.rec.hash, "the memory builder merges a clear byte for byte as the reference");
    // (an icon set after the clear wins over the clear and over an older icon, whichever order the lines come in)
    await updateProjectInfo(home, null, null, { name: "Ops", icon: "🚀", now: 300 });
    const later = await readFile(path, "utf8");
    const laterBuf = Buffer.from(later, "utf8");
    const recLater: Rec = { hash: sha(laterBuf), at: 300, by: "b".repeat(64), prev: [], size: laterBuf.length, mode: 0o644 };
    const blobs2 = new Map([[recOld.hash, withIcon], [recLater.hash, laterBuf]]);
    const merged2 = decide("PROJECTS.jsonl", recLater, recOld, (h) => blobs2.get(h) ?? null, (s) => s);
    assert.equal(merged2.kind, "merge");
    assert.equal(parseProjectsJsonlWithRaw(merged2.content!.toString("utf8"), { strict: true }).doc.projects.Ops?.icon, "🚀");
    const mbMerged2 = await memoryProgram().ask<any>("decide", {
      path: "PROJECTS.jsonl", mine: recLater, theirs: recOld,
      names: { [recLater.by]: "b", [recOld.by]: "a" },
      given: { [recOld.hash]: withIcon.toString("hex"), [recLater.hash]: laterBuf.toString("hex") },
      blobs: join(dir, "blobs-later"), prevMost: 16,
    });
    assert.equal(mbMerged2.rec.hash, merged2.rec.hash, "the memory builder merges a later icon byte for byte as the reference");
    for (const text of [`${later}${withIcon.toString("utf8")}`, `${withIcon.toString("utf8")}${later}`, `${cleared.toString("utf8")}${later}`]) {
      const compact = compactProjectsJsonl(text);
      const doc = parseProjectsJsonlWithRaw(compact, { strict: true }).doc;
      assert.equal(doc.projects.Ops?.icon, "🚀");
      assert.equal(doc.projects.Ops?.note, "n");
      assert.equal(compact, compactProjectsJsonl(compact), "compaction settles");
      assert.equal(parseProjectsJsonlWithRaw(text, { strict: true }).doc.projects.Ops?.icon, "🚀", "the station reads the lines alike");
    }
    // (two stations set icons at once: the later time wins, the same time the greater text, on both sides)
    const a = `${JSON.stringify({ name: "Ops", icon: "glyph:a", iconAt: 500, updatedAt: 500 })}\n`;
    const b = `${JSON.stringify({ name: "Ops", icon: "glyph:b", iconAt: 500, updatedAt: 500 })}\n`;
    assert.equal(compactProjectsJsonl(a + b), compactProjectsJsonl(b + a));
    assert.equal(parseProjectsJsonlWithRaw(a + b, { strict: true }).doc.projects.Ops?.icon, "glyph:b");
    assert.equal(parseProjectsJsonlWithRaw(b + a, { strict: true }).doc.projects.Ops?.icon, "glyph:b");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
