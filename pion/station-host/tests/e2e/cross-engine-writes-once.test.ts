// A member's keyed write sent again to the process after the one that took it, across the two engines (`kept_writes`,
// written and read by both: station/src/api/kept-writes.ts, host_mesh `member_writes_store.pion`): Node → Node,
// Pion → Node, Node → Pion (Pion → Pion: writes-once-restart.test.ts). One process takes the writes, some answered and
// some never by what they ask, and is killed; the next, of the other engine, starts on its data and is sent the same
// requests under the same keys. Nothing is done twice, and what may have been done is said so.
import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { type Answer, Station, Twins, closers, endAll, fresh, readJson, skip } from "./cross-engine-harness.ts";

type Engine = "node" | "pion";
const DIRECTIONS: [Engine, Engine][] = [["node", "node"], ["pion", "node"], ["node", "pion"]];

/// Slack's API as these writes ask it: each call kept, those in `silent` never answered.
async function slackStandIn() {
  const calls: { method: string; form: URLSearchParams }[] = [];
  const silent = new Set<string>();
  /// Who waits for a call of a method, by it.
  const waiting = new Map<string, () => void>();
  /// (what a relayed chat's agent says there, whenever its turn comes, is no relay: a relay's post holds its note, its
  /// key here)
  const counts = (c: { method: string; form: URLSearchParams }) => c.method !== "chat.postMessage" || (c.form.get("text") ?? "").includes("relay-");
  let n = 0;
  const said: Record<string, () => unknown> = {
    "auth.test": () => ({ ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: "bot", bot_id: "B1" }),
    "users.info": () => ({ ok: true, user: { real_name: "Mock Bot", profile: { display_name: "Mock Bot" } } }),
    "apps.connections.open": () => ({ ok: true, url: "ws://127.0.0.1:1/never" }),
    "users.conversations": () => ({ ok: true, channels: [{ id: "C1", name: "general" }], response_metadata: { next_cursor: "" } }),
    "users.lookupByEmail": () => ({ ok: false, error: "users_not_found" }),
    "chat.postMessage": () => ({ ok: true, ts: `1700000000.00010${n++}` }),
    "apps.manifest.create": () => ({ ok: true, app_id: `A${n++}`, credentials: { client_id: "1.2", client_secret: "fixture-client-secret" } }),
    "tooling.tokens.rotate": () => ({ ok: true, token: "xoxe.xoxp-next", refresh_token: "xoxe-1-next", exp: 2_000_000_000, team_id: "T5" }),
    "team.info": () => ({ ok: true, team: { name: "Five", domain: "five" } }),
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const method = (req.url ?? "").split("?")[0]!.replace(/^\/api\//, "");
      const call = { method, form: new URLSearchParams(body) };
      calls.push(call);
      if (silent.has(method)) {
        if (counts(call)) {
          waiting.get(method)?.();
          waiting.delete(method);
        }
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(said[method]?.() ?? { ok: false, error: "unknown_method" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    /// `method` never answered from here on; told once it is asked.
    silence: (method: string) => new Promise<void>((asked) => {
      silent.add(method);
      waiting.set(method, asked);
    }),
    answerAll: () => silent.clear(),
    count: (method: string) => calls.filter((c) => c.method === method && counts(c)).length,
  };
}

/// Once what the launcher and its stations said makes `holds` true, looked at as they say more.
const saying = (s: Station, holds: () => boolean) => new Promise<void>((done, failed) => {
  const look = () => {
    if (!holds()) return;
    s.child.stdout!.off("data", look);
    s.child.stderr!.off("data", look);
    done();
  };
  s.child.stdout!.on("data", look);
  s.child.stderr!.on("data", look);
  s.child.once("exit", () => failed(new Error(`the launcher ended: ${s.tail()}`)));
  look();
});

/// Station `s` killed, its launcher first (which would start another), and `to` started on its data.
async function killedThen(twins: Twins, s: Station, to: Engine): Promise<Station> {
  s.child.kill("SIGKILL");
  await s.ended;
  endAll(s.data);
  Twins.layOut(s.app, to);
  const next = new Station({ kind: to, app: s.app, data: s.data, out: s.out, id: s.id, bin: s.bin });
  twins.stations = [next];
  await twins.launch(next);
  return next;
}

const unknown = (a: Answer, words: string) => {
  assert.equal(a.status, 409, a.text);
  assert.deepEqual([a.json.code, a.json.errorCode?.key], ["outcome_unknown", words], a.text);
  assert.ok(String(a.json.error).length > 0, a.text);
};

for (const [from, to] of DIRECTIONS) {
  test(`writes taken by ${from}, killed, sent again to ${to}: none done twice`, { skip, timeout: 120_000 }, async () => {
    const slack = await slackStandIn();
    const root = fresh("drive-root");
    const twins = new Twins();
    twins.env = { STILLFAIL_SLACK_API: slack.api };
    try {
      await twins.start([]);
      let s = await twins.station(from, { later: true });
      twins.stations = [s];
      const config = readJson(join(s.data, "config.json"));
      writeFileSync(join(s.data, "config.json"), JSON.stringify({
        ...config, drive: { roots: [root] },
        slackConfigTokens: [{ accessToken: "xoxe.xoxp-fixture", refreshToken: "xoxe-1-fixture", expiresAt: Date.now() + 3_600_000, teamId: "T1", by: "ada@x.com" }],
      }));
      await twins.launch(s);
      const ask = (path: string, body: unknown, key: string) => s.ask("POST", path, body, { "idempotency-key": key });
      const made = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(made.status, 200, made.text);
      const connect = await s.ask("POST", "/connects", { bind: { runtime: "claude" }, slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" } });
      assert.equal(connect.status, 200, connect.text);
      {
        using db = s.db(false);
        db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, kind, prompt, paused, schedule_json) VALUES ('sch-1', ?, 'daily', '', '/tmp', 'tok-sch', 'paused', ?, '/tmp/none.log', 'schedule', 'look again', 1, ?)")
          .run(made.json.key, Date.now(), JSON.stringify({ kind: "cron", expr: "0 9 * * *", tz: "UTC", mode: "wake" }));
      }
      const runs = () => {
        using db = s.db();
        return (db.prepare("SELECT count(*) AS n FROM job_runs WHERE job_id = 'sch-1'").get() as { n: number }).n;
      };
      const file = join(root, "report.txt");
      writeFileSync(file, "old\n");
      const trigger = (key: string) => ask("/jobs/sch-1/trigger", {}, key);
      const relay = (key: string) => ask(`/threads/${made.json.thread.id}/relay`, { connect: connect.json.id, channel: "C1", note: key }, key);
      const app = (key: string) => ask("/slack/apps", { team: "T1", settings: { name: "Helper" } }, key);
      const token = (key: string) => ask("/slack/config-tokens", { refreshToken: "xoxe-1-other" }, key);
      const remove = (key: string) => ask("/drive/remove", { root, path: "report.txt", permanent: true }, key);

      // Answered by the first.
      const answered: [string, () => Promise<Answer>, Answer][] = [];
      for (const [what, write] of [["run", () => trigger("run-1")], ["relay", () => relay("relay-1")], ["app", () => app("app-1")], ["remove", () => remove("rm-1")]] as const) {
        const a = await write();
        assert.equal(a.status, 200, `${what}: ${a.text}; ${s.tail()}`);
        answered.push([what, write, a]);
      }
      assert.ok(!existsSync(file));
      // Taken by Slack and never answered.
      const asked = { "chat.postMessage": () => relay("relay-2"), "apps.manifest.create": () => app("app-2"), "tooling.tokens.rotate": () => token("token-1") };
      for (const [method, write] of Object.entries(asked)) {
        const taken = slack.silence(method);
        void write();
        await taken;
      }
      const calls = () => Object.keys(asked).map(slack.count);
      const before = calls();

      s = await killedThen(twins, s, to);
      slack.answerAll();
      writeFileSync(file, "new\n");

      for (const [what, write, first] of answered) {
        const again = await write();
        assert.deepEqual([again.status, again.json], [first.status, first.json], `${what}: the first answer again`);
      }
      assert.equal(runs(), 1, "run once");
      assert.equal(readFileSync(file, "utf8"), "new\n", "the file put there since stays");
      unknown(await relay("relay-2"), "station.outcomeUnknown.relay");
      unknown(await app("app-2"), "station.outcomeUnknown.slackApp");
      unknown(await token("token-1"), "station.outcomeUnknown.slackToken");
      assert.deepEqual(calls(), before, "Slack asked nothing again");

      // Asked again by the person (a new key), each is done.
      for (const write of [trigger("run-3"), relay("relay-3"), app("app-3"), token("token-3"), remove("rm-3")]) {
        const a = await write;
        assert.equal(a.status, 200, `${a.text}; ${s.tail()}`);
      }
      assert.equal(runs(), 2);
      assert.deepEqual(calls(), before.map((n) => n + 1));
      assert.ok(!existsSync(file));
      using db = s.db();
      const kept = JSON.stringify(db.prepare("SELECT * FROM kept_writes").all());
      assert.ok(!kept.includes("fixture-client-secret") && !kept.includes("xoxe"), kept);
    } finally {
      await twins.stop();
    }
  });

  test(`a restart asked of ${from}, its key sent again to ${to}: restarted once`, { skip, timeout: 120_000 }, async () => {
    const twins = new Twins();
    try {
      await twins.start([]);
      const s = await twins.station(from, { later: true });
      twins.stations = [s];
      // (Node looks its launcher up by `ps`)
      symlinkSync(["/bin/ps", "/usr/bin/ps"].find(existsSync)!, join(s.bin, "ps"));
      await twins.launch(s);
      const restart = (key: string) => s.ask("POST", "/station/restart", {}, { "idempotency-key": key });
      /// The `n`th process serving, and the member's connection to it.
      const serving = async (n: number, meshes: number, doors: number) => {
        await saying(s, () => s.takenOver().length >= n && s.meshPorts().length > meshes && (to === "node" || s.memberDoorServing() > doors));
        await twins.connect(s);
      };
      Twins.layOut(s.app, to);
      let [meshes, doors] = [s.meshPorts().length, s.memberDoorServing()];
      const first = await restart("restart-1");
      assert.equal(first.status, 202, first.text);
      await serving(2, meshes, doors);
      // (one done again would be kept anew, at another time)
      const row = () => {
        using db = s.db();
        return JSON.stringify(db.prepare("SELECT * FROM kept_writes WHERE key = 'restart-1'").all());
      };
      const kept = row();
      const again = await restart("restart-1");
      assert.deepEqual([again.status, again.json], [first.status, first.json], again.text);
      assert.equal(row(), kept, "answered from what was kept");
      [meshes, doors] = [s.meshPorts().length, s.memberDoorServing()];
      const anew = await restart("restart-2");
      assert.equal(anew.status, 202, anew.text);
      await serving(3, meshes, doors);
      assert.equal(s.takenOver().length, 3, "restarted by each key once");
    } finally {
      await twins.stop();
    }
  });
}
