// The still.fail Helper a person's programs share (src/helper/app.ts `Share`): two stations dial one app where it was
// put for them all, an old copy of a station's own goes, and a station stopping leaves the app to the others. The app
// is a fake in this process: what `install` itself does is the app's to test (native/helper InstallTests.swift).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { HELPER_APP, HelperApp, type Share, shareApp } from "../src/helper/app.ts";
import { WINDOWS } from "../src/platform/index.ts";

const servers = new Set<net.Server>();
const bases = new Set<string>();
/// Each lets go of its app before the app goes: one that does not starts it again, in the time of another file's tests.
const helpers: HelperApp[] = [];
after(async () => {
  for (const h of helpers) await h.quit();
  for (const s of servers) s.close();
  for (const b of bases) rmSync(b, { recursive: true, force: true });
});

const helperOf = (options: ConstructorParameters<typeof HelperApp>[0]) => {
  const helper = new HelperApp(options);
  helpers.push(helper);
  return helper;
};

const directory = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "helper-shared-")));
  bases.add(base);
  return base;
};

/// An app listening at `path`, answering whoever gives its token, a watch's connection kept; what it was asked.
const listening = async (path: string, token: string, asked: string[], app?: string) => {
  const server = net.createServer((c) => {
    c.setEncoding("utf8");
    c.on("error", () => {});
    c.on("data", (line: string) => {
      const said = JSON.parse(line);
      asked.push(said.op);
      const answer = `${JSON.stringify(said.token === token ? { ok: true, pid: 1, app } : { error: "not this app's token" })}\n`;
      if (said.op === "watch") c.write(answer);
      else c.end(answer);
      if (said.op === "quit") server.close();
    });
  });
  servers.add(server);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
};

/// A Mac with the shared directory as `install` leaves it, and the stations' own.
const machine = () => {
  const base = directory();
  const dir = join(base, "shared");
  mkdirSync(join(dir, HELPER_APP), { recursive: true });
  writeFileSync(join(dir, "token"), "shared-token\n");
  const asked: string[] = [];
  const seen = { launches: 0, installs: 0, asked };
  const share: Share = async () => {
    seen.installs++;
    return { dir, app: join(dir, HELPER_APP) };
  };
  const station = (name: string) =>
    helperOf({
      app: join(base, "release", HELPER_APP),
      dir: join(base, name, "helper"),
      share,
      launch: async (app, env) => {
        seen.launches++;
        assert.equal(app, join(dir, HELPER_APP));
        assert.deepEqual(env, { STILLFAIL_HELPER_SOCKET: join(dir, "helper.sock") });
        await listening(join(dir, "helper.sock"), "shared-token", asked);
      },
    });
  return { base, dir, seen, station };
};

test("two stations share one app: started once, and still there when one of them stops", { skip: WINDOWS }, async () => {
  const { dir, seen, station } = machine();
  const [one, other] = [station("one"), station("other")];
  assert.equal((await one.request({ op: "status" })).pid, 1);
  assert.equal((await other.request({ op: "status" })).pid, 1);
  assert.equal(seen.launches, 1);
  assert.equal(one.socket, join(dir, "helper.sock"));
  await one.quit();
  assert.ok(!seen.asked.includes("quit"), "a station stopping does not end the app the others use");
  assert.equal((await other.request({ op: "status" })).pid, 1);
  assert.equal(seen.installs, 2, "put there once a station");
});

test("two products' Helpers are up at once, and nobody ends the other's", { skip: WINDOWS }, async () => {
  const base = directory();
  const asked: Record<string, string[]> = { "still.fail": [], monoid: [] };
  const launched: string[] = [];
  const share: Share = async (app) => {
    const dir = join(base, "Application Support", basename(app, ".app"));
    mkdirSync(join(dir, basename(app)), { recursive: true });
    writeFileSync(join(dir, "token"), `token of ${basename(app)}`);
    return { dir, app: join(dir, basename(app)) };
  };
  // (each fake says which app it is, as the Helper does: another product's was asked to quit by a station of its own)
  const station = (name: string, product: () => string) =>
    helperOf({
      app: () => join(base, "release", `${product()} Helper.app`),
      dir: join(base, name, "helper"),
      share,
      launch: async (app, env) => {
        launched.push(app);
        await listening(env.STILLFAIL_HELPER_SOCKET!, `token of ${basename(app)}`, asked[basename(app, " Helper.app")]!, app);
      },
    });
  let cloud = "still.fail";
  const [one, other] = [station("one", () => cloud), station("other", () => "monoid")];
  assert.equal((await one.request({ op: "status" })).ok, true);
  assert.equal((await other.request({ op: "status" })).ok, true);
  const place = (product: string) => join(base, "Application Support", `${product} Helper`);
  assert.deepEqual([one.socket, other.socket], [join(place("still.fail"), "helper.sock"), join(place("monoid"), "helper.sock")]);
  assert.deepEqual(launched, ["still.fail", "monoid"].map((product) => join(place(product), `${product} Helper.app`)), "each started by its own path");
  // One is in the other product's cloud since: it goes to that one's, which is up, and leaves its first one to whoever has it.
  cloud = "monoid";
  assert.equal((await one.request({ op: "status" })).ok, true);
  assert.equal(one.socket, other.socket);
  assert.equal(launched.length, 2);
  await one.quit();
  await other.quit();
  assert.ok(!Object.values(asked).flat().includes("quit"), "neither was asked to quit");
  assert.ok(existsSync(join(place("still.fail"), HELPER_APP)) && existsSync(join(place("monoid"), "monoid Helper.app")));
});

test("the copy a station had for itself is ended and removed", { skip: WINDOWS }, async () => {
  const { base, seen, station } = machine();
  const own = join(base, "one", "helper");
  mkdirSync(join(own, HELPER_APP), { recursive: true });
  writeFileSync(join(own, "token"), "own-token");
  const asked: string[] = [];
  await listening(join(own, "helper.sock"), "own-token", asked);
  await station("one").request({ op: "status" });
  assert.deepEqual(asked, ["hello", "quit"]);
  assert.ok(!existsSync(join(own, HELPER_APP)));
  assert.equal(seen.launches, 1);
});

test("a shared app that does not start is put there again the next time", { skip: WINDOWS }, async () => {
  const { base, dir } = machine();
  let installs = 0;
  let launches = 0;
  const helper = helperOf({
    app: join(base, "release", HELPER_APP),
    dir: join(base, "one", "helper"),
    share: async () => (installs++, { dir, app: join(dir, HELPER_APP) }),
    launch: async () => {
      if (++launches === 1) throw new Error("the app is gone");
      await listening(join(dir, "helper.sock"), "shared-token", []);
    },
  });
  await assert.rejects(helper.request({ op: "status" }), /the app is gone/);
  assert.equal((await helper.request({ op: "status" })).ok, true);
  assert.equal(installs, 2);
});

test("what the release's copy says of its place", { skip: WINDOWS }, async () => {
  const app = join(directory(), HELPER_APP);
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  const says = (line: string, exit = 0) => writeFileSync(join(app, "Contents/MacOS/stillfail-helper"), `#!/bin/sh\n[ "$1" = install ] || exit 9\necho '${line}'\nexit ${exit}\n`, { mode: 0o700 });
  says('{"shared":true,"dir":"/d","app":"/d/a.app","version":2}');
  assert.deepEqual(await shareApp(app), { dir: "/d", app: "/d/a.app" });
  says('{"shared":false}');
  assert.equal(await shareApp(app), null);
  says('{"error":"the disk is full"}', 1);
  await assert.rejects(shareApp(app), /the disk is full/);
  says("", 1);
  await assert.rejects(shareApp(app), /was not put in its place/);
});
