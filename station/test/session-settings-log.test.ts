// Session settings changes log the operator (`by`) and `pinned` state on the existing `hub` log line
// without emitting duplicate lines, and OTLP log export scrubs emails from `by`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routes as hubRoutes } from "../src/api/routes/hub.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import { record } from "../src/ops/log-export.ts";
import { chatConfigure, configureForPeer } from "../src/sessions/chat-configure.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { Rig } from "./hub-fakes.ts";

test("POST /sessions/:key/settings logs by and pinned on the single existing hub line and scrubs emails on export", async () => {
  const r = new Rig();
  const seen: Line[] = [];
  hearLines((line) => seen.push(line));
  try {
    r.edit((raw) => {
      raw.profiles[0].models = ["opus", "sonnet"];
      raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second", models: ["opus", "sonnet"] });
    });
    const [key] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: "lin@example.com" });
    const all = hubRoutes({
      store: r.store,
      agents: { hub: r.hub } as any,
      read: async () => { throw new Error("unexpected read"); },
    } as any);
    const route = all.find((x) => x.method === "POST" && x.pattern.test(`/sessions/${key}/settings`))!;
    const call = (body: object, email: string) => {
      const path = `/sessions/${key}/settings`;
      return route.handle(
        {
          method: "POST",
          path,
          query: [],
          headers: {},
          body: Buffer.from(JSON.stringify(body)),
          viewer: { workspace: "ws-1", sub: "u-1", email, name: "Lin", role: "member", device: "dev-1", home: true },
          lang: "en",
        },
        path.match(route.pattern)!.slice(1),
      );
    };

    seen.length = 0;
    const pinnedRes = await call({ profile: "cc2", model: "sonnet" }, "lin@example.com");
    assert.equal(pinnedRes.status, 200);
    const changed = seen.filter((l) => l.message === "session changed");
    assert.equal(changed.length, 1);
    assert.equal(changed[0]!.at, "hub");
    assert.equal(changed[0]!.fields.session, key);
    assert.equal(changed[0]!.fields.profile, "cc2");
    assert.equal(changed[0]!.fields.pinned, true);
    assert.equal(changed[0]!.fields.model, "sonnet");
    assert.equal(changed[0]!.fields.by, "lin@example.com");
    // No duplicate admin line is emitted for the same settings write.
    assert.equal(seen.filter((l) => l.at === "admin").length, 0);

    // OTLP export keeps the field key while scrubbing the operator email.
    const exported = record(changed[0]!, "/home/lin");
    const byAttr = exported.attributes.find((a) => a.key === "log.by");
    assert.deepEqual(byAttr, { key: "log.by", value: { stringValue: "<email>" } });

    // Clearing the pin logs pinned=false on the single hub line.
    seen.length = 0;
    const unpinnedRes = await call({ profile: null }, "lin@example.com");
    assert.equal(unpinnedRes.status, 200);
    const unpinned = seen.filter((l) => l.message === "session changed");
    assert.equal(unpinned.length, 1);
    assert.equal(unpinned[0]!.fields.pinned, false);
    assert.equal(unpinned[0]!.fields.by, "lin@example.com");

    // An afresh-only settings write logs by on the existing afresh line and does not emit session changed.
    seen.length = 0;
    const afreshRes = await call({ afresh: true }, "lin@example.com");
    assert.equal(afreshRes.status, 200);
    const afreshLines = seen.filter((l) => l.message === "going on afresh once its cache is over set");
    assert.equal(afreshLines.length, 1);
    assert.equal(afreshLines[0]!.fields.afresh, true);
    assert.equal(afreshLines[0]!.fields.by, "lin@example.com");
    assert.equal(seen.filter((l) => l.message === "session changed").length, 0);
  } finally {
    hearLines(null);
    await r.close();
  }
});

test("chat_configure logs the calling agent session as by locally and across peers", async () => {
  const r = new Rig();
  const seen: Line[] = [];
  hearLines((line) => seen.push(line));
  try {
    r.edit((raw) => {
      raw.profiles[0].models = ["opus", "sonnet"];
      raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second", models: ["opus", "sonnet"] });
    });
    const [caller] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: "lin@example.com" });
    const [target] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: "lin@example.com" });

    seen.length = 0;
    await chatConfigure(r.hub, caller, { chat: target, profile: "cc2" });
    const local = seen.filter((l) => l.message === "session changed");
    assert.equal(local.length, 1);
    assert.equal(local[0]!.fields.session, target);
    assert.equal(local[0]!.fields.pinned, true);
    assert.equal(local[0]!.fields.by, `agent:${caller}`);

    seen.length = 0;
    await configureForPeer(r.hub, { chat: target, session: "chat:remote-1", change: { model: "sonnet" } }, null, "peer-st");
    const peer = seen.filter((l) => l.message === "session changed");
    assert.equal(peer.length, 1);
    assert.equal(peer[0]!.fields.session, target);
    assert.equal(peer[0]!.fields.by, "agent:peer-st/chat:remote-1");
  } finally {
    hearLines(null);
    await r.close();
  }
});
