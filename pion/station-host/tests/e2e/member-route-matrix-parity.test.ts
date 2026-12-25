// Each entry names a concrete method and one expanded Node route. :p is the audit's path parameter.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readOnlyMay } from "../../../../station/src/api/admin.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { Twins, skip, usageCounted, type Station } from "./cross-engine-harness.ts";

const ROUTES = [
  "DELETE /memory",
  "DELETE /presets/:p",
  "DELETE /presets/clones/:p",
  "DELETE /projects/:p",
  "DELETE /sessions/:p",
  "DELETE /sessions/:p/archive",
  "DELETE /sessions/:p/jobs",
  "DELETE /sessions/:p/pin",
  "DELETE /threads/:p/archive",
  "DELETE /threads/:p/keep",
  "GET /board/drafts",
  "GET /board/files",
  "GET /chats",
  "GET /drive",
  "GET /drive/folders",
  "GET /drive/list",
  "GET /drive/read",
  "GET /drive/stat",
  "GET /drive/transfers",
  "GET /folders",
  "GET /git-identities",
  "GET /host",
  "GET /inbox-state",
  "GET /interrupted",
  "GET /jobs",
  "GET /jobs/:p",
  "GET /jobs/:p/log",
  "GET /mcp-servers",
  "GET /memory",
  "GET /moved",
  "GET /overview",
  "GET /pool/hosts",
  "GET /preset-projects",
  "GET /presets",
  "GET /presets/kept",
  "GET /presets/others",
  "GET /profiles/:p/fusion",
  "GET /profiles/pace",
  "GET /progress",
  "GET /projects/info",
  "GET /reply-suggest",
  "GET /resources",
  "GET /search",
  "GET /sessions",
  "GET /sessions/:p",
  "GET /sessions/:p/files",
  "GET /sessions/:p/open",
  "GET /sessions/:p/parts",
  "GET /sessions/:p/peek",
  "GET /sessions/:p/poster",
  "GET /sessions/:p/skills",
  "GET /sessions/:p/timeline",
  "GET /sessions/:p/transcript",
  "GET /sessions/:p/widget-state",
  "GET /sidebar-order",
  "GET /skills",
  "GET /stars",
  "GET /terminals",
  "GET /threads",
  "GET /threads/:p",
  "GET /threads/:p/entries",
  "GET /threads/:p/letters",
  "GET /tools/access",
  "GET /usage",
  "GET /usage/calls/:p",
  "GET /usage/recap",
  "GET /usage/workload",
  "GET /workspace-settings",
  "GET /workspaces",
  "POST /batch",
  "POST /board/files",
  "POST /changed/chats",
  "POST /changed/sessions",
  "POST /changed/shared",
  "POST /changed/threads",
  "POST /folders/migrate-from-projects",
  "POST /jobs/:p/pause",
  "POST /jobs/:p/resume",
  "POST /jobs/:p/stop",
  "POST /memory",
  "POST /presets",
  "POST /presets/clone",
  "POST /profiles/:p/codex-token",
  "POST /projects/info",
  "POST /projects/merge",
  "POST /projects/rename",
  "POST /sessions",
  "POST /sessions/:p/archive",
  "POST /sessions/:p/cancel-retry",
  "POST /sessions/:p/clear",
  "POST /sessions/:p/evict",
  "POST /sessions/:p/reassign",
  "POST /sessions/:p/settings",
  "POST /sessions/:p/stop",
  "POST /sessions/:p/title",
  "POST /sessions/batch-pin",
  "POST /sessions/delete",
  "POST /sessions/dismiss-interrupted",
  "POST /sessions/resume-interrupted",
  "POST /sessions/subchats",
  "POST /tags/delete",
  "POST /tags/rename",
  "POST /threads",
  "POST /threads/:p/archive",
  "POST /threads/:p/messages",
  "POST /threads/:p/proposals/:p/resolve",
  "POST /threads/:p/sessions",
  "POST /threads/batch-classify",
  "PUT /archiving",
  "PUT /auto-chats",
  "PUT /board/drafts",
  "PUT /context/settings",
  "PUT /folders",
  "PUT /inbox-state",
  "PUT /memory",
  "PUT /preset-projects",
  "PUT /presets/:p",
  "PUT /presets/kept",
  "PUT /profiles/priorities",
  "PUT /progress",
  "PUT /projects/info",
  "PUT /reply-suggest",
  "PUT /search/settings",
  "PUT /sessions/:p/pin",
  "PUT /sessions/:p/widget-state",
  "PUT /sidebar-order",
  "PUT /stars",
  "PUT /threads/:p/classification",
  "PUT /threads/:p/closed-card",
  "PUT /threads/:p/dismissed",
  "PUT /threads/:p/hidden",
  "PUT /threads/:p/keep",
  "PUT /threads/:p/muted",
  "PUT /threads/:p/read",
  "PUT /threads/:p/title",
  "PUT /tools/access",
  "PUT /workspace-settings",
];

const EXCLUDED_ROUTES: Record<string, string[]> = {
  "Needs a connected third-party account": [
    "DELETE /connects/:p",
    "DELETE /feishu/registrations/:p",
    "DELETE /me/slack/:p",
    "DELETE /slack/apps/:p",
    "DELETE /slack/config-tokens/:p",
    "DELETE /telegram/connects/:p/pairings",
    "DELETE /telegram/connects/:p/users/:p",
    "DELETE /weixin/registrations/:p",
    "GET /connects/:p/slack-app",
    "GET /link-preview",
    "GET /slack/create-app-url",
    "GET /slack/people",
    "POST /comma/connects",
    "POST /connects",
    "POST /connects/:p/hub/abort",
    "POST /connects/:p/hub/feishu-threads",
    "POST /connects/:p/hub/finish",
    "POST /connects/:p/hub/import",
    "POST /connects/:p/hub/prepare",
    "POST /connects/:p/hub/routes",
    "POST /connects/:p/move",
    "POST /connects/:p/reconnect",
    "POST /connects/:p/session",
    "POST /connects/:p/slack-app",
    "POST /connects/drain",
    "POST /connects/takeover",
    "POST /feishu/connects",
    "POST /feishu/registrations",
    "POST /feishu/verify",
    "POST /group/connects",
    "POST /slack/apps",
    "POST /slack/config-tokens",
    "POST /slack/installs",
    "POST /slack/verify",
    "POST /telegram/connects",
    "POST /telegram/connects/:p/pairings",
    "POST /telegram/verify",
    "POST /weixin/connects",
    "POST /weixin/registrations",
    "POST /weixin/registrations/:p/verify",
    "PUT /connects/:p",
    "PUT /connects/:p/slack-app",
    "PUT /feishu/connects/:p/secret",
    "PUT /me/slack/:p",
    "PUT /telegram/connects/:p/token",
  ],
  "Needs a device or a screen service": [
    "DELETE /devices/:p",
    "GET /devices",
    "GET /rigs",
    "GET /rigs/:p/log",
    "GET /screens",
    "GET /screens/:p/apps",
    "GET /screens/:p/chrome/:p/:p",
    "GET /screens/:p/logs",
    "GET /screens/:p/settings",
    "POST /devices",
    "POST /devices/:p/pair",
    "POST /devices/airplay/install",
    "POST /devices/pair/cancel",
    "POST /devices/pair/finish",
    "POST /devices/pair/start",
    "POST /devices/scan",
    "POST /permissions/request",
    "POST /rigs/:p/add",
    "POST /rigs/:p/devices",
    "POST /rigs/:p/full",
    "POST /rigs/:p/join",
    "POST /rigs/:p/settings",
    "POST /rigs/requests/:p/decide",
    "POST /rigs/requests/:p/revoke",
    "POST /screens/:p/back",
    "POST /screens/:p/biometrics",
    "POST /screens/:p/close",
    "POST /screens/:p/forward",
    "POST /screens/:p/install",
    "POST /screens/:p/location",
    "POST /screens/:p/open-url",
    "POST /screens/:p/push",
    "POST /screens/:p/record",
    "POST /screens/:p/record/stop",
    "POST /screens/:p/relaunch",
    "POST /screens/:p/reload",
    "POST /screens/:p/screenshot",
    "POST /screens/:p/settings",
    "POST /screens/:p/sleep",
    "POST /screens/:p/status-bar",
    "POST /screens/:p/uninstall",
    "POST /screens/:p/views/:p/end",
    "POST /screens/:p/views/:p/watch",
    "POST /screens/:p/views/end",
    "POST /screens/browser",
    "PUT /elevation",
    "PUT /screen-service",
  ],
  "Reconfigures the runtime or account used by the pair": [
    "DELETE /git-identities",
    "DELETE /pool/hosts/:p",
    "DELETE /profiles/:p",
    "POST /profiles",
    "PUT /agent-env",
    "PUT /diagnostics/settings",
    "PUT /git-identities",
    "PUT /mcp-servers",
    "PUT /network/settings",
    "PUT /pool/hosts",
    "PUT /profiles/:p",
    "PUT /runtimes",
  ],
  "Needs a login, a vault or a pending approval": [
    "DELETE /logins/:p",
    "DELETE /machine-logins/:p",
    "DELETE /profiles/:p/login",
    "GET /enroll/requests/:p/check",
    "GET /folders/proposals/:p/check",
    "GET /machine-logins",
    "GET /machine-logins/:p",
    "GET /passwords/requests",
    "GET /profiles/:p/login",
    "GET /vault/asks",
    "GET /vault/boxes",
    "GET /vault/cross-uses",
    "GET /vault/discover",
    "GET /vault/grants",
    "GET /vault/items",
    "GET /vault/joins",
    "GET /vault/plain",
    "GET /vault/plain/item",
    "GET /vault/requests",
    "GET /vault/resets",
    "GET /vault/uses",
    "GET /vault/vaults",
    "POST /browser/sign-ins/:p/deny",
    "POST /browser/sign-ins/:p/fill",
    "POST /browser/sign-ins/:p/fill-for",
    "POST /browser/sign-ins/:p/self",
    "POST /enroll/requests/:p/decide",
    "POST /folders/proposals/:p/decide",
    "POST /logins",
    "POST /logins/:p/browser",
    "POST /logins/:p/code",
    "POST /machine-logins/:p/again",
    "POST /machine-logins/:p/answer",
    "POST /machine-logins/:p/browser",
    "POST /machine-logins/:p/callback",
    "POST /machine-logins/:p/code",
    "POST /passwords/denials",
    "POST /passwords/grants",
    "POST /profiles/:p/login",
    "POST /profiles/:p/login-browser",
    "POST /profiles/:p/login-code",
    "POST /profiles/:p/login-token",
    "POST /profiles/claude-token",
    "POST /vault/browses",
    "POST /vault/denials",
    "POST /vault/described",
    "POST /vault/grants",
    "POST /vault/grants/amend",
    "POST /vault/grants/revoke",
    "POST /vault/plain/denials",
    "POST /vault/plain/described",
    "POST /vault/plain/grants",
    "POST /vault/plain/grants/amend",
    "POST /vault/plain/grants/revoke",
    "POST /vault/plain/removed",
    "POST /vault/plain/saves",
    "POST /vault/removed",
    "POST /vault/saves",
    "POST /vault/vaults/latest",
    "PUT /vault/asks",
    "PUT /vault/boxes",
    "PUT /vault/items",
    "PUT /vault/joins",
    "PUT /vault/joins/dismiss",
    "PUT /vault/plain",
    "PUT /vault/plain/lasts",
    "PUT /vault/reset",
    "PUT /vault/vaults",
  ],
  "Changes the release, station lifecycle or backup state": [
    "DELETE /retire",
    "GET /copies/history",
    "GET /copies/settings",
    "GET /move",
    "GET /retire/preview",
    "POST /copies/compact",
    "POST /copies/handoff",
    "POST /copies/restore",
    "POST /copies/s3/test",
    "POST /mode",
    "POST /move",
    "POST /move/back",
    "POST /move/pause",
    "POST /move/resume",
    "POST /move/stop",
    "POST /retire",
    "POST /retire/again",
    "POST /station/cloud-origin",
    "POST /station/restart",
    "POST /updates",
    "POST /updates/auto",
    "POST /updates/cancel",
    "POST /updates/channel",
    "POST /updates/check",
    "POST /updates/uninstall",
    "POST /updates/wait",
    "PUT /copies/settings",
  ],
  "Open event stream": [
    "GET /drive/watch",
    "GET /events",
  ],
  "Needs a development station or machine runtime": [
    "GET /machine-sessions",
    "GET /machine-sessions/:p/:p",
    "POST /dev/inject",
    "POST /machine-sessions",
    "POST /profiles/machine",
  ],
  "Needs a running process, peer or configured provider": [
    "GET /threads/:p/relay",
    "GET /threads/:p/relay/people",
    "POST /mcp-servers/:p/reload",
    "POST /mcp-servers/reload",
    "POST /profiles/:p/check",
    "POST /profiles/:p/move",
    "POST /profiles/:p/quota",
    "POST /profiles/:p/reset-quota",
    "POST /profiles/:p/share",
    "POST /resources/processes/:p/end",
    "POST /skills/:p/share",
    "POST /terminals/:p/end",
    "POST /threads/:p/relay",
    "POST /threads/:p/report",
    "POST /workspaces/join",
    "PUT /sessions/:p/xshare",
    "PUT /xshare/hosts",
  ],
  "Mutates a shared filesystem or starts a transfer": [
    "POST /board/stage",
    "POST /drive/grant",
    "POST /drive/mkdir",
    "POST /drive/remove",
    "POST /drive/rename",
    "POST /drive/stage",
    "POST /drive/transfers",
    "POST /drive/transfers/:p/cancel",
    "POST /drive/transfers/:p/retry",
    "POST /drive/zip",
    "POST /uploads",
    "POST /uploads/parts",
    "PUT /drive/roots",
    "PUT /drive/upload",
  ],
  "Starts a model turn or scheduled command": [
    "POST /folders/organize-plan",
    "POST /jobs/:p/trigger",
    "POST /projects/organize-plan",
    "POST /sessions/:p/compact",
    "POST /sessions/:p/retry",
    "POST /sessions/:p/warm",
    "POST /threads/:p/regenerate-title",
    "POST /threads/:p/selection-intent",
  ],
};

test("each Node member route has a paired request or an exclusion", () => {
  // Use the local Node route parser for mapped methods, helper calls, action
  // switches and alternations. Include the batch handler before the route table.
  const found = execFileSync("python3", ["-c", `
from pathlib import Path
from node_routes import member_route_objects, door_routes
repo = Path.cwd()
routes = member_route_objects(repo) + [r for r in door_routes(repo) if r["source"] == "station/src/api/admin.ts"]
for key in sorted({r["method"] + " " + r["path"] for r in routes}):
    print(key)
`], {
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
    env: { ...process.env, PYTHONPATH: "pion/station-host/tests/e2e" },
    encoding: "utf8",
  });
  for (const reason of Object.keys(EXCLUDED_ROUTES)) assert.ok(reason.trim());
  const listed = [...ROUTES, ...Object.values(EXCLUDED_ROUTES).flat()];
  assert.deepEqual(listed.sort(), found.trim().split("\n"));
  assert.ok(!listed.includes("POST /sessions/:p") && !listed.includes("POST /threads/:p"),
    "a keyed collection POST needs a new distinction in unseen_path");
});

async function fixture(s: Station) {
  const made = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(made.status, 200, made.text);
  const db = s.db(false);
  try {
    // A schedule belongs to the store. A synthetic process job has no live
    // JobManager entry and cannot exercise stop on the two stations.
    const atMs = Date.now() + 86_400_000;
    db.prepare(`INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, kind, schedule_json, next_run_at)
      VALUES ('j', ?, 'job', 'true', ?, 'fixture', 'running', ?, ?, 'schedule', ?, ?)`)
      .run(made.json.key, s.data, Date.now(), s.data + "/job.log", JSON.stringify({ type: "once", atMs }), atMs);
    // Idle for longer than an agent is told of a job someone stopped (jobs.ts AWAKE_MS). Told, it runs a turn beside the
    // requests, and what a later one is answered (a clear) follows how fast that turn went on each station.
    db.prepare("UPDATE sessions SET last_active_at = ? WHERE key = ?").run(Date.now() - 10 * 60_000, made.json.key);
  } finally {
    db.close();
  }
  return { s, key: made.json.key as string, thread: made.json.thread.id as number };
}

type Chat = Awaited<ReturnType<typeof fixture>>;

function request({ s, key, thread }: Chat, route: string) {
  const [method, pattern] = route.split(" ") as [string, string];
  const path = pattern.replace("/sessions/:p", "/sessions/" + encodeURIComponent(key))
    .replace("/threads/:p", "/threads/" + thread).replace("/jobs/:p", "/jobs/j")
    .replace("/profiles/:p", "/profiles/cc").replace(":p", "1");
  const bodies: Record<string, unknown> = {
    "/sessions": { runtime: "claude", profile: "cc" },
    "/sessions/batch-pin": { items: [{ session: key, pinned: true }] },
    "/threads/batch-classify": { items: [{ thread, tags: [] }] },
    "/folders": { folders: {} },
    "/sessions/subchats": { keys: [key] },
    "/sessions/delete": { subchats: [] },
    "/batch": { gets: ["/sessions"] },
  };
  const query = path === "/search" ? "?q=example" : path === "/usage/recap" ? "?year=2026&tz=0" : ["/drive/list", "/drive/stat", "/drive/read"].includes(path)
    ? "?root=" + encodeURIComponent(s.out) + (path === "/drive/list" ? "" : "&path=sample.txt") : "";
  return s.ask(method, path + query, method === "GET" ? undefined : bodies[path] ?? {});
}

test("member routes on Node and Pion through the mesh", { skip, timeout: 60_000 }, async () => {
  const twins = new Twins();
  twins.joined = [{ workspace: "w2", workspace_name: "Joined", name: "second", peers: [], revocations: [] }];
  try {
    await twins.start([]);
    for (const kind of ["node", "pion"] as const) {
      const s = await twins.station(kind, { later: true });
      twins.stations.push(s);
      const file = s.data + "/config.json";
      writeFileSync(s.out + "/sample.txt", "sample");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), drive: { roots: [s.out] } }));
    }
    await Promise.all(twins.stations.map((s) => twins.launch(s)));
    const chats = await Promise.all(twins.stations.map(fixture));
    const differences: string[] = [];
    const category = (status: number) => [403, 404].includes(status) ? status : Math.floor(status / 100);
    const mustSucceed = new Set(["GET /sessions/:p", "GET /threads/:p", "GET /jobs/:p", "GET /folders",
      "PUT /folders", "POST /folders/migrate-from-projects", "GET /usage/recap"]);
    const as = (role: string, ws = "w1") => Promise.all(chats.map(({ s }) => twins.connect(s, role, ws)));
    await as("member", "w2");
    for (const route of ["GET /sessions/:p", "GET /threads/:p", "GET /jobs/:p", "PUT /sessions/:p/pin", "PUT /threads/:p/read", "POST /jobs/:p/stop"]) {
      for (const chat of chats) assert.equal((await request(chat, route)).status, 404, chat.s.kind + " " + route);
    }
    // Viewer first. Leave archive and deletion until all reads and marks have used the same chat.
    const last = (r: string) => r === "DELETE /sessions/:p" ? 3 : r.endsWith("/archive") ? 2 : r.startsWith("DELETE") ? 1 : 0;
    for (const role of ["viewer", "member"]) {
      await as(role);
      for (const route of [...ROUTES].sort((a, b) => last(a) - last(b))) {
        const [node, pion] = await Promise.all(chats.map((chat) => request(chat, route)));
        assert.ok(node && pion);
        const [method, path] = route.split(" ") as [string, string];
        // These GET handlers also require drive management or pool management.
        const managed = route === "GET /drive/folders" || route === "GET /pool/hosts";
        const denied = role === "viewer" && (managed || !readOnlyMay({ method, path }));
        const collection = /^POST \/(sessions|threads)\/[^/:]+$/.test(route);
        if (node.status < 100 || node.status >= 500 || category(node.status) !== category(pion.status) ||
            (role === "viewer" && (node.status === 403) !== denied) ||
            ((collection || mustSucceed.has(route)) && !denied && node.status !== 200)) {
          differences.push(`${role} ${route} Node ${node.status} Pion ${pion.status}`);
        }
      }
    }
    assert.deepEqual(differences, []);
  } finally {
    await twins.stop();
  }
});

function recapEtagOf(headers?: Record<string, string>): string {
  if (!headers) return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "etag") return v;
  }
  return "";
}

test("Node and Pion twins return identical 200 JSON, identical ETag, 304 on If-None-Match, and isolate viewers on GET /usage/recap", { skip, timeout: 60_000 }, async () => {
  const twins = new Twins();
  try {
    await twins.start([]);
    for (const kind of ["node", "pion"] as const) {
      const s = await twins.station(kind, { later: true });
      twins.stations.push(s);
      const st = Store.open(join(s.data, "stillfail.db"));
      const at2026 = Date.UTC(2026, 6, 4, 15, 0, 0);
      const at2025 = Date.UTC(2025, 6, 4, 15, 0, 0);
      st.insertSession({
        key: "s-lin",
        connect: "ember",
        runtime: "claude",
        profile: "cc",
        workspace: "/w/s-lin",
        token: "s-lin",
        createdAt: at2026,
        lastActiveAt: at2026,
        createdBy: "lin@example.com",
        ws: null,
      });
      st.insertSession({
        key: "s-pat",
        connect: "ember",
        runtime: "claude",
        profile: "cc",
        workspace: "/w/s-pat",
        token: "s-pat",
        createdAt: at2026,
        lastActiveAt: at2026,
        createdBy: "pat@example.com",
        ws: null,
      });
      const thLin = st.openThreadOf("ember", "CHAT", "t-lin", "Lin Year Chat", "lin@example.com", "s-lin");
      const thPat = st.openThreadOf("ember", "CHAT", "t-pat", "Pat Year Chat", "pat@example.com", "s-pat");
      st.recordUsage("/lin.jsonl", { session: "s-lin", offset: 2, model: null }, "claude", [
        [
          { id: "u1", at: at2026, model: "claude-opus-5-5", subagent: false, fast: false, input: 10_000, cacheRead: 2000, cacheWrite: 500, cacheWriteLong: 0, output: 3000, calls: 4, context: null, window: null },
          { turn: null, person: "system:auto", thread: thLin.id, profile: "cc" },
        ],
        [
          { id: "u2", at: at2025, model: "claude-opus-5-5", subagent: false, fast: false, input: 99_000, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 9000, calls: 9, context: null, window: null },
          { turn: null, person: "lin@example.com", thread: thLin.id, profile: "cc" },
        ],
      ]);
      st.recordUsage("/pat.jsonl", { session: "s-pat", offset: 1, model: null }, "claude", [
        [
          { id: "u3", at: at2026, model: "claude-sonnet-5-5", subagent: false, fast: false, input: 4000, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 1000, calls: 2, context: null, window: null },
          { turn: null, person: "pat@example.com", thread: thPat.id, profile: "cc" },
        ],
      ]);
      st.close();
    }
    await Promise.all(twins.stations.map((s) => twins.launch(s)));
    const [node, pion] = twins.stations;

    // Each station says `reading` until it counted its transcripts once, each in its own time.
    await Promise.all(twins.stations.map((s) => usageCounted(s)));

    // Viewer 1: lin@example.com -> identical 200 JSON + identical ETag + 304 on If-None-Match
    await Promise.all(twins.stations.map((s) => twins.connect(s, "member", "w1", { sub: "u-lin", email: "lin@example.com", name: "Lin" })));
    const [nLin, pLin] = await Promise.all([
      node.ask("GET", "/usage/recap?year=2026&tz=0"),
      pion.ask("GET", "/usage/recap?year=2026&tz=0"),
    ]);
    assert.equal(nLin.status, 200);
    assert.equal(pLin.status, 200);
    assert.deepEqual(pLin.json, nLin.json, "Node and Pion 200 JSON must match identically for lin");
    assert.equal(nLin.json.total.calls, 4);
    const nEtag = recapEtagOf(nLin.headers);
    const pEtag = recapEtagOf(pLin.headers);
    assert.ok(nEtag.length > 0, "Node must return ETag");
    assert.equal(pEtag, nEtag, "Node and Pion must produce identical ETag");

    const [n304, p304] = await Promise.all([
      node.ask("GET", "/usage/recap?year=2026&tz=0", undefined, { "if-none-match": nEtag }),
      pion.ask("GET", "/usage/recap?year=2026&tz=0", undefined, { "if-none-match": pEtag }),
    ]);
    assert.equal(n304.status, 304, "Node must return 304 on If-None-Match");
    assert.equal(p304.status, 304, "Pion must return 304 on If-None-Match");

    // Viewer 2: pat@example.com with lin's ETag -> 200, different ETag, isolated data, identical across Node & Pion
    await Promise.all(twins.stations.map((s) => twins.connect(s, "member", "w1", { sub: "u-pat", email: "pat@example.com", name: "Pat" })));
    const [nPat, pPat] = await Promise.all([
      node.ask("GET", "/usage/recap?year=2026&tz=0", undefined, { "if-none-match": nEtag }),
      pion.ask("GET", "/usage/recap?year=2026&tz=0", undefined, { "if-none-match": pEtag }),
    ]);
    assert.equal(nPat.status, 200, "Node must not 304 across viewers");
    assert.equal(pPat.status, 200, "Pion must not 304 across viewers");
    assert.deepEqual(pPat.json, nPat.json, "Node and Pion 200 JSON must match identically for pat");
    assert.equal(nPat.json.total.calls, 2);
    const nPatEtag = recapEtagOf(nPat.headers);
    const pPatEtag = recapEtagOf(pPat.headers);
    assert.notEqual(nPatEtag, nEtag, "Viewer ETags must differ");
    assert.equal(pPatEtag, nPatEtag, "Node and Pion pat ETags must match");
  } finally {
    await twins.stop();
  }
});
