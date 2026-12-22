// One Codex account can be signed in here and borrowed from another station at the same time.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Accounts, profileAccountMark } from "../src/accounts/index.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { GO_ON_AFTER_REFILL } from "../src/agents/instructions.ts";
import { given, Rig, message, settle } from "./hub-fakes.ts";

test("redeeming a reset through Accounts resumes a session waiting in the real hub", async () => {
  const r = new Rig();
  r.edit((raw) => { raw.profiles.find((p: any) => p.id === "cx").access = { kind: "subscription" }; });
  const config = new ConfigFile(r.dir);
  config.update((raw) => Object.assign(raw, r.raw));
  let used = 100;
  const accounts = new Accounts({
    data: r.dir, config, store: r.store, hub: r.hub, machine: null, checkOnStart: false,
    quota: async () => ({ state: "ok", windows: [{ label: "week", usedPercent: used, resetsAt: Date.now() + 7200_000 }], detail: null, checkedAt: 0 }),
    resetQuota: async (_profile, key) => { assert.equal(key, "reset-1"); used = 5; return { outcome: "reset" }; },
  });
  accounts.start();
  try {
    await accounts.refreshQuota("cx");
    await r.accept(message(), "gpt");
    await settle();
    const agent = r.codex.last();
    agent.end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
    await settle();
    assert.equal(agent.prompts.length, 1);
    assert.deepEqual(await accounts.resetQuota("cx", "reset-1"), { outcome: "reset" });
    await settle();
    assert.ok(agent.prompts[1]!.endsWith(GO_ON_AFTER_REFILL));
    assert.equal(r.hub.accounts.healthOf("cx").spent, undefined);
  } finally {
    await accounts.close();
    await r.close();
  }
});

async function withSharedAccount(run: (r: Rig, key: string) => Promise<void>) {
  const r = new Rig();
  try {
    r.edit((raw) => {
      const local = raw.profiles.find((p: any) => p.id === "cx");
      local.models = ["gpt-6.1-terra"];
      raw.profiles.push({ ...local, id: "borrowed" }, { ...local, id: "other" });
      raw.connects.find((c: any) => c.id === "gpt").bind = { runtime: "codex", model: "gpt-6.1-terra", profile: "borrowed" };
    });
    r.hub.accounts.setHealth((id) => ({ account: id === "other" ? "account-b" : "account-a" }));
    const m = message();
    await r.accept(m, "gpt");
    await settle();
    const key = sessionKey("gpt", m.channel, m.threadTs);
    assert.equal(r.session(key).profile, "borrowed");
    await run(r, key);
  } finally {
    await r.close();
  }
}

test("an account's running chats count together across its local and borrowed profiles", async () => {
  await withSharedAccount(async (r) => {
    const profiles = r.config.profiles.filter((p) => p.runtime === "codex");
    assert.equal(r.hub.accounts.pick(profiles, "gpt-6.1-terra", true).id, "other");
  });
});

test("when an account hits its allowance, its other profile cannot take over the chat", async () => {
  await withSharedAccount(async (r, key) => {
    r.store.setSessionProfile(key, "borrowed", false);
    r.hub.accounts.spend(key, "borrowed");
    assert.equal(r.session(key).profile, "other");
  });
});

test("the newest successful allowance belongs to the account, even if another profile's reading is older", async () => {
  await withSharedAccount(async (r) => {
    r.hub.accounts.setHealth((id) => ({
      account: id === "other" ? "account-b" : "account-a",
      quota: { state: "ok", checkedAt: id === "cx" ? 1 : 2, windows: [{ usedPercent: id === "cx" ? 10 : id === "borrowed" ? 90 : 60 }] },
    }));
    const profiles = r.config.profiles.filter((p) => p.runtime === "codex");
    assert.equal(r.hub.accounts.pick(profiles, "gpt-6.1-terra", true).id, "other");
  });
});

test("a revoked login check remains specific when another profile shares its account's allowance", async () => {
  await withSharedAccount(async (r) => {
    r.hub.accounts.setHealth((id) => ({
      account: id === "other" ? "account-b" : "account-a",
      check: { state: id === "borrowed" ? "login" : "ok" },
      quota: id === "borrowed" ? { state: "unavailable", windows: [], checkedAt: 3 } : { state: "ok", checkedAt: 4, windows: [{ usedPercent: 10 }] },
    }));
    const health = r.hub.accounts.healthOf("borrowed");
    assert.equal(health.check.state, "login");
    const profiles = r.config.profiles.filter((p) => ["borrowed", "other"].includes(p.id));
    assert.equal(r.hub.accounts.pick(profiles, null, true).id, "other");
  });
});

test("two profiles on the same account do not win two successive picks while neither has started", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      const local = raw.profiles.find((p: any) => p.id === "cx");
      local.models = ["gpt-6.1-terra"];
      raw.profiles.push({ ...local, id: "borrowed" }, { ...local, id: "other" });
    });
    r.hub.accounts.setHealth((id) => ({ account: id === "other" ? "account-b" : "account-a" }));
    const profiles = r.config.profiles.filter((p) => p.runtime === "codex");
    assert.equal(r.hub.accounts.pick(profiles, "gpt-6.1-terra", true).id, "cx");
    assert.equal(r.hub.accounts.pick(profiles, "gpt-6.1-terra", true).id, "other");
  } finally {
    await r.close();
  }
});

test("Codex subscription profiles identify the actual account, including a borrowed login", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      const local = raw.profiles.find((p: any) => p.id === "cx");
      local.access = { kind: "subscription" };
      raw.profiles.push({ ...local, id: "borrowed", home: "homes/borrowed", share: { borrowed: true } });
      raw.profiles.push({ ...local, id: "other", home: "homes/other" });
      raw.profiles.push({ ...local, id: "workspace", home: "homes/workspace" });
      raw.profiles.push({ ...local, id: "api", home: "homes/api", access: { kind: "env" } });
    });
    const writeLogin = (home: string, account: string, user: string) => {
      const path = join(r.dir, "homes", home);
      mkdirSync(path, { recursive: true });
      const claims = Buffer.from(JSON.stringify({ sub: user, email: "same@example.test" })).toString("base64url");
      writeFileSync(join(path, "auth.json"), JSON.stringify({ tokens: { account_id: account, id_token: `header.${claims}.signature` } }));
    };
    writeLogin("cx", "first", "user-a");
    writeLogin("borrowed", "first", "user-a");
    writeLogin("other", "first", "user-b");
    writeLogin("workspace", "second", "user-a");
    writeLogin("api", "first", "user-a");
    const config = new ConfigFile(r.dir);
    config.update((raw) => Object.assign(raw, r.raw));
    const accounts = new Accounts({ data: r.dir, store: r.store, config, machine: null });
    // (each login read off the station's thread: the pool's picks go by what was read last)
    await accounts.codexAccountsRead();
    assert.ok(accounts.health("cx").account);
    assert.equal(accounts.health("cx").account, accounts.health("borrowed").account);
    assert.notEqual(accounts.health("cx").account, accounts.health("other").account, "different users in the same workspace");
    assert.notEqual(accounts.health("cx").account, accounts.health("workspace").account, "the same user in different workspaces");
    assert.equal(accounts.health("api").account, undefined, "a gateway is not a Codex subscription");
    r.hub.accounts.setHealth((id) => accounts.health(id));
    const profiles = r.config.profiles.filter((p) => ["cx", "borrowed", "other"].includes(p.id));
    const [first, second] = [r.hub.accounts.pick(profiles, null, true), r.hub.accounts.pick(profiles, null, true)];
    assert.notEqual(accounts.health(first.id).account, accounts.health(second.id).account);
    writeLogin("borrowed", "new-account", "user-a");
    await accounts.codexAccountsRead();
    assert.notEqual(accounts.health("cx").account, accounts.health("borrowed").account, "a changed login is read again");
  } finally {
    await r.close();
  }
});

test("the overview marks which account of an address a Codex subscription is signed in to (FB-170)", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      const local = raw.profiles.find((p: any) => p.id === "cx");
      local.access = { kind: "subscription" };
      raw.profiles.push({ ...local, id: "twin", home: "homes/twin" });
      raw.profiles.push({ ...local, id: "workspace", home: "homes/workspace" });
      raw.profiles.push({ ...local, id: "api", home: "homes/api", access: { kind: "env" } });
    });
    const writeLogin = (home: string, account: string, user: string) => {
      const path = join(r.dir, "homes", home);
      mkdirSync(path, { recursive: true });
      const claims = Buffer.from(JSON.stringify({ sub: user, email: "same@example.test" })).toString("base64url");
      writeFileSync(join(path, "auth.json"), JSON.stringify({ tokens: { account_id: account, id_token: `header.${claims}.signature` } }));
    };
    writeLogin("cx", "first", "user-a");
    writeLogin("twin", "first", "user-a");
    writeLogin("workspace", "second", "user-a");
    writeLogin("api", "first", "user-a");
    const config = new ConfigFile(r.dir);
    config.update((raw) => Object.assign(raw, r.raw));
    const accounts = new Accounts({ data: r.dir, store: r.store, config, machine: null });
    // (read before the overview is first made, as it waits for the homes: no read of its own)
    await accounts.homesReadSoon();
    const mark = (id: string) => (accounts.profilesView().find((p) => p.id === id) as { account?: string } | undefined)?.account;
    assert.equal(mark("cx"), profileAccountMark(JSON.stringify(["first", "user-a"])));
    assert.equal(mark("cx"), mark("twin"), "one account signed in twice is one account");
    assert.notEqual(mark("cx"), mark("workspace"), "another ChatGPT workspace of the same address is another account");
    assert.equal(mark("api"), undefined, "a gateway says no account");
    assert.ok(!JSON.stringify(accounts.profilesView()).includes("\"first\""), "the account's id is never said");
    // (the Pion station's `codex_account_mark` makes the same: `profiles_view_account_test.pion`)
    assert.equal(profileAccountMark(JSON.stringify(["acct-team", "user-lin"])), "63be6231364b78aa");
    // A login moved to another workspace is told, and the overview says its account anew.
    let told = 0;
    accounts.onChange(() => void told++);
    writeLogin("workspace", "third", "user-a");
    await accounts.codexAccountsRead();
    assert.ok(told > 0, "a moved account is told");
    assert.equal(mark("workspace"), profileAccountMark(JSON.stringify(["third", "user-a"])));
    const before = told;
    await accounts.codexAccountsRead();
    assert.equal(told, before, "an account read again as it was tells nothing");
  } finally {
    await r.close();
  }
});

test("an overview made before the Codex accounts are read is made again once they are (FB-170)", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles.find((p: any) => p.id === "cx").access = { kind: "subscription" };
    });
    const path = join(r.dir, "homes", "cx");
    mkdirSync(path, { recursive: true });
    const claims = Buffer.from(JSON.stringify({ sub: "user-a", email: "same@example.test" })).toString("base64url");
    writeFileSync(join(path, "auth.json"), JSON.stringify({ tokens: { account_id: "first", id_token: `header.${claims}.signature` } }));
    const config = new ConfigFile(r.dir);
    config.update((raw) => Object.assign(raw, r.raw));
    const accounts = new Accounts({ data: r.dir, store: r.store, config, machine: null });
    const mark = () => (accounts.profilesView().find((p) => p.id === "cx") as { account?: string } | undefined)?.account;
    const marked = new Promise<string | undefined>((resolve) => accounts.onChange(() => {
      const m = mark();
      if (m !== undefined) resolve(m);
    }));
    // (made with nothing read: its homes read off the thread as it is made, `readHomesSoon`)
    assert.equal(mark(), undefined);
    assert.equal(await given(marked, "the overview is told the account read"), profileAccountMark(JSON.stringify(["first", "user-a"])));
  } finally {
    await r.close();
  }
});
