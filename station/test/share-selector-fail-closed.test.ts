// Emergency rollback safety (src/share/index.ts): a Node station does not evaluate Pion `share.selector` rules.
// Any profile whose `share.selector` is non-null (valid object, empty object, or malformed primitive/array) must fail
// closed (`allow: []`, local only) across `shares()`, `reconcile()`, `handle()`, `profileView()`, `canLendTo()`, and
// `lendTo()`, without falling back to `allow: null` or `allowAuto: true`. Profiles with `selector: null` or missing
// keep existing behavior.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Sharing } from "../src/share/index.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

class World {
  roster = [A, B, C];
  accepts: Record<string, boolean> = { [A]: false, [B]: true, [C]: false };
  stations = new Map<string, Station>();
  cloudFor(station: string) {
    const world = this;
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station, workspace: "w", workspace_name: "w", peers: world.roster.map((id) => ({ id, name: id.slice(0, 1) })), revocations: [], joined: [] } as any;
      },
      listen() {
        return () => {};
      },
    })) as any;
  }
}

type Station = { data: string; config: ConfigFile; sharing: Sharing };
const made: Sharing[] = [];
after(() => Promise.all(made.map((s) => s.close())));

function station(world: World, id: string, profiles: any[] = []): Station {
  const data = mkdtempSync(join(tmpdir(), "share-sel-closed-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  mkdirSync(join(data, "agent", "skills"), { recursive: true });
  const sharing = new Sharing({
    data,
    config,
    cloud: world.cloudFor(id),
    ask: async (to, _workspace, request) => {
      const other = world.stations.get(to);
      if (!other) throw new Error("peer unavailable");
      if (request.method === "describe") return { protocol: 1, acceptAutoChats: world.accepts[to] === true };
      return other.sharing.handle(id, request, "w");
    },
    agentHome: () => join(data, "agent"),
    env: {},
    claudeToken: async (p) => ({ token: `token-of-${p.id}`, expiresAt: Date.now() + 2 * 3600_000 }),
    codexRenewRunning: async () => false,
    status: async () => ({ check: null, quota: null }),
    changed: () => {},
    autoChats: () => ({ accept: world.accepts[id] === true, tasksOnly: false }),
  });
  made.push(sharing);
  const s = { data, config, sharing };
  world.stations.set(id, s);
  return s;
}

const settle = async (...stations: Station[]) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all(stations.map((s) => s.sharing.reconcile()));
  }
  await Promise.all(stations.map((s) => s.sharing.stateWritten()));
};

const mkProfile = (id: string, share: Record<string, any>) => ({
  id,
  name: id,
  access: { kind: "api-provider", provider: "deepseek", key: `sk-${id}` },
  home: `homes/${id}`,
  env: {},
  share,
});

const hasCopy = (s: Station, shareId: string) =>
  s.config.raw().profiles.some((p: any) => p.share?.id === shareId && p.share.borrowed === true);

test("selector profile fails closed on Node rollback: allow=[], zero peers, canLendTo=false, lendTo rejects", async () => {
  const world = new World();
  const whitelistShareId = "sh-whitelist0001";
  const emptySelShareId = "sh-emptysel00001";
  const malformedSelShareId = "sh-malformed0001";
  const strSelShareId = "sh-strsel0000001";
  const arrSelShareId = "sh-arrsel0000001";
  const boolSelShareId = "sh-boolsel000001";
  const allSids = [whitelistShareId, emptySelShareId, malformedSelShareId, strSelShareId, arrSelShareId, boolSelShareId];
  const allPids = ["p-wl", "p-empty", "p-bad", "p-str", "p-arr", "p-bool"];
  const a = station(world, A, [
    mkProfile("p-wl", { id: whitelistShareId, allow: null, selector: { matchLabels: { "工作区白名单": "true" } } }),
    mkProfile("p-empty", { id: emptySelShareId, allow: null, selector: {} }),
    mkProfile("p-bad", { id: malformedSelShareId, allow: [B], allowAuto: true, selector: { bogus: 1 } }),
    mkProfile("p-str", { id: strSelShareId, allow: null, selector: "all" }),
    mkProfile("p-arr", { id: arrSelShareId, allow: null, selector: [] }),
    mkProfile("p-bool", { id: boolSelShareId, allow: null, allowAuto: true, selector: false }),
  ]);
  const b = station(world, B);
  const c = station(world, C);

  const shares = (a.sharing as any).shares() as Map<string, { allow: string[] | null; allowAuto?: boolean }>;
  for (const sid of allSids) {
    const entry = shares.get(sid);
    assert.ok(entry, `shares() includes ${sid}`);
    assert.deepEqual(entry.allow, [], `${sid} fails closed to allow: []`);
    assert.equal(entry.allowAuto, undefined, `${sid} does not fall back to allowAuto`);
  }

  await settle(a, b, c);
  for (const sid of allSids) {
    assert.equal(hasCopy(b, sid), false, `B must not receive ${sid}`);
    assert.equal(hasCopy(c, sid), false, `C must not receive ${sid}`);
    await assert.rejects(a.sharing.handle(B, { method: "share.get", id: sid }, "w"), /not for this station/);
    await assert.rejects(a.sharing.handle(C, { method: "share.version", id: sid }, "w"), /not for this station/);
  }

  for (const pid of allPids) {
    assert.equal(a.sharing.canLendTo(pid, B), false, `canLendTo(${pid}, B) is false`);
    assert.equal(a.sharing.canLendTo(pid, C), false, `canLendTo(${pid}, C) is false`);
    await assert.rejects(() => a.sharing.lendTo(pid, B), /not shared with that station|未共享给目标/);
    await assert.rejects(() => a.sharing.lendTo(pid, C), /not shared with that station|未共享给目标/);
    const view = a.sharing.profileView(a.config.raw().profiles.find((p: any) => p.id === pid), "w")!;
    assert.deepEqual(view.allow, [], `profileView(${pid}).allow fails closed to []`);
    assert.equal(view.allowAuto, undefined, `profileView(${pid}).allowAuto is omitted`);
  }
});

test("selector: null or absent preserves original allow: null, allow: [...], and allowAuto: true behavior", async () => {
  const world = new World();
  const allId = "sh-all0000000001";
  const listId = "sh-list000000001";
  const autoId = "sh-auto000000001";
  const a = station(world, A, [
    mkProfile("p-all", { id: allId, allow: null, selector: null }),
    mkProfile("p-list", { id: listId, allow: [A, B] }),
    mkProfile("p-auto", { id: autoId, allow: null, allowAuto: true, selector: null }),
  ]);
  const b = station(world, B);
  const c = station(world, C);

  await settle(a, b, c);

  const shares = (a.sharing as any).shares() as Map<string, { allow: string[] | null; allowAuto?: boolean }>;
  assert.equal(shares.get(allId)?.allow, null, "selector: null keeps allow: null");
  assert.deepEqual(shares.get(listId)?.allow, [A, B], "missing selector keeps allow: [A, B]");
  assert.equal(shares.get(autoId)?.allowAuto, true, "selector: null keeps allowAuto: true");
  assert.deepEqual([...shares.get(autoId)!.allow!].sort(), [A, B], "allowAuto resolves to [A, B]");

  assert.deepEqual([hasCopy(b, allId), hasCopy(c, allId)], [true, true], "allow: null reaches B and C");
  assert.deepEqual([hasCopy(b, listId), hasCopy(c, listId)], [true, false], "allow: [A, B] reaches B only");
  assert.deepEqual([hasCopy(b, autoId), hasCopy(c, autoId)], [true, false], "allowAuto reaches whitelist B only");

  assert.equal(a.sharing.canLendTo("p-all", C), true);
  assert.equal(a.sharing.canLendTo("p-list", B), true);
  assert.equal(a.sharing.canLendTo("p-list", C), false);
  assert.equal(a.sharing.canLendTo("p-auto", B), true);
  assert.equal(a.sharing.canLendTo("p-auto", C), false);

  const lent = await a.sharing.lendTo("p-list", B);
  assert.equal(lent.share, listId);
  await assert.rejects(() => a.sharing.lendTo("p-list", C), /not shared with that station|未共享给目标/);
});
