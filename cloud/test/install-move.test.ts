// Split from install.test.ts: stillfail uninstall, stillfail move, and dual-product service ownership.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test, { describe } from "node:test";
import { installScript } from "../src/install.ts";
import { both, cli, launcher, machine, moving, running, services, uninstall } from "./_install-helpers.ts";

describe("install-move", { concurrency: 4 }, () => {

test("stillfail uninstall takes the station away for good, its data kept; installed again it is no longer said so and its service enabled", async () => {
  // (a short path: a Unix socket's is at most 104 bytes on a Mac)
  const m = machine("mac", true, "/tmp");
  const data = join(m.home, ".stillfail");
  try {
    assert.equal(m.run(["tok"]).status, 0);
    const plist = join(m.home, "Library", "LaunchAgents", "fail.still.station.plist");
    assert.ok(existsSync(plist));
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    mkdirSync(join(data, "app.old"), { recursive: true });
    // its Helper, on its socket beside its token, saying what it was asked
    mkdirSync(join(data, "helper"), { recursive: true });
    writeFileSync(join(data, "helper", "token"), "tok-1\n");
    const asked: string[] = [];
    const helper = createServer((c) => c.on("data", (d) => { asked.push(String(d)); c.end('{"ok":true}\n'); }));
    await new Promise<void>((r) => helper.listen(join(data, "helper", "helper.sock"), r));
    const station = launcher(data);
    writeFileSync(join(m.home, "said"), "");
    // (no Node on its PATH: a release of the MoonBit station has none, and the Helper is told all the same)
    const done = await uninstall(m, ["uninstall"], { PATH: `${join(m.root, "stub")}:/usr/bin:/bin:/usr/sbin:/sbin` });
    helper.close();
    assert.equal(done.status, 0, done.out);
    assert.match(done.said, /^launchctl bootout gui\/\d+\/fail\.still\.station$/m);
    assert.match(done.said, /^launchctl enable gui\/\d+\/fail\.still\.station$/m);
    assert.ok(!existsSync(plist), "its service gone");
    // (ended before it said it was done: it waited for that)
    const running = station.child.exitCode === null && station.child.signalCode === null;
    if (running) station.child.kill();
    assert.ok(!running, "its launcher ended");
    assert.deepEqual(asked.map((a) => JSON.parse(a)), [{ token: "tok-1", op: "quit" }]);
    assert.throws(() => lstatSync(join(m.home, ".local", "bin", "stillfail")), "its command's link gone");
    for (const part of ["app", "app.old", "node", "helper", "run"]) assert.ok(!existsSync(join(data, part)), part);
    assert.ok(existsSync(join(data, "mesh", "cloud.json")), "its data kept");
    assert.ok(existsSync(join(data, "uninstalled")));
    assert.match(done.out, /kept in/);

    // installed again (the app's 启动, an update): no longer said taken away, its service enabled before it is loaded
    writeFileSync(join(m.home, "said"), "");
    const again = m.run();
    assert.equal(again.status, 0, again.out);
    assert.ok(!existsSync(join(data, "uninstalled")));
    const enable = again.said.search(/^launchctl enable gui\/\d+\/fail\.still\.station$/m);
    assert.ok(enable >= 0 && enable < again.said.indexOf("launchctl bootstrap"), again.said);
  } finally {
    m.done();
  }
});

test("stillfail uninstall --purge takes its data too; anything else is refused", async () => {
  const m = machine("mac", true, "/tmp");
  const data = join(m.home, ".stillfail");
  try {
    assert.equal(m.run(["tok"]).status, 0);
    const wrong = await uninstall(m, ["uninstall", "--all"]);
    assert.equal(wrong.status, 2, wrong.out);
    assert.match(wrong.out, /usage: stillfail uninstall \[--purge\]/);
    assert.ok(existsSync(join(data, "app")), "nothing taken");
    const more = await uninstall(m, ["uninstall", "--purge", "now"]);
    assert.equal(more.status, 2, more.out);
    const purged = await uninstall(m, ["uninstall", "--purge"]);
    assert.equal(purged.status, 0, purged.out);
    assert.ok(!existsSync(data));
    assert.ok(!existsSync(join(m.home, "Library", "LaunchAgents", "fail.still.station.plist")));
  } finally {
    m.done();
  }
});

test("stillfail uninstall of a data directory of its own leaves the person's station beside it alone", async () => {
  for (const os of ["mac", "linux"] as const) {
    const m = machine(os, true, "/tmp");
    try {
      // the person's own: installed as always (~/.stillfail, its service naming it)
      assert.equal(m.run(["tok"]).status, 0);
      const plist = join(m.home, "Library", "LaunchAgents", "fail.still.station.plist");
      const unit = join(m.home, ".config", "systemd", "user", "stillfail-station.service");
      const service = os === "mac" ? plist : unit;
      assert.ok(existsSync(service));
      const mine = launcher(join(m.home, ".stillfail"));
      // another's, apart: its release, its run
      const apart = join(m.root, "apart");
      mkdirSync(join(apart, "app", "bin"), { recursive: true });
      writeFileSync(join(apart, "app", "bin", "stillfail"), "");
      writeFileSync(join(m.home, "said"), "");
      const done = await uninstall(m, ["uninstall"], { STILLFAIL_DATA: apart });
      assert.equal(done.status, 0, done.out);
      assert.ok(existsSync(service), `${os}: the person's service left`);
      assert.doesNotMatch(done.said, /launchctl|systemctl/, os);
      assert.ok(existsSync(join(m.home, ".stillfail", "app")), `${os}: the person's release left`);
      assert.ok(lstatSync(join(m.home, ".local", "bin", "stillfail")).isSymbolicLink(), `${os}: the person's command left`);
      assert.equal(mine.child.exitCode, null, `${os}: the person's station still runs`);
      mine.child.kill();
      assert.ok(!existsSync(join(apart, "app")) && existsSync(join(apart, "uninstalled")), os);

      // its own (a Linux's): the service that runs it is taken away
      if (os === "linux") {
        writeFileSync(join(m.home, "said"), "");
        const own = await uninstall(m, ["uninstall"]);
        assert.equal(own.status, 0, own.out);
        assert.match(own.said, /^systemctl --user disable --now stillfail-station\.service$/m);
        assert.match(own.said, /^systemctl --user daemon-reload$/m);
        assert.ok(!existsSync(unit));
      }
    } finally {
      m.done();
    }
  }
});

test("stillfail move takes the station's data to another disk, its name left a link to it, and back home again", async () => {
  await Promise.all((["mac", "linux"] as const).map(async (os) => {
    const { m, data } = await moving(os);
    try {
      const disk = join(m.root, "disk");
      mkdirSync(disk);
      const station = launcher(data);
      writeFileSync(join(m.home, "said"), "");
      const done = await uninstall(m, ["move", disk], { STILLFAIL_MOVE_APART: "1" });
      const running = station.child.exitCode === null && station.child.signalCode === null;
      if (running) station.child.kill();
      assert.equal(done.status, 0, done.out);
      assert.ok(!running, `${os}: what ran of its data stopped`);
      assert.equal(readlinkSync(data), join(realpathSync(disk), "stillfail"), os);
      assert.equal(readFileSync(join(data, "stillfail.db"), "utf8"), "the chats");
      assert.equal(readFileSync(join(disk, "stillfail", "sessions", "chat", "c-1", "workspace", "notes.md"), "utf8"), "kept");
      assert.ok(!existsSync(join(m.home, ".stillfail.moved")) && !existsSync(join(disk, "stillfail.moving")), `${os}: nothing left of the old place`);
      if (os === "mac") {
        assert.match(done.said, /^launchctl bootout gui\/\d+\/fail\.still\.station$/m);
        assert.match(done.said, /^launchctl bootstrap gui\/\d+ \S+fail\.still\.station\.plist$/m);
      } else {
        assert.match(done.said, /^systemctl --user stop stillfail-station\.service$/m);
        assert.match(done.said, /^systemctl --user start stillfail-station\.service$/m);
      }
      assert.match(done.out, /^100%$/m);
      assert.match(done.out, /moved to/);

      // moved again where it is: nothing done; to a folder holding one: refused
      assert.equal((await uninstall(m, ["move", disk], { STILLFAIL_MOVE_APART: "1" })).status, 0);
      const other = join(m.root, "other");
      mkdirSync(join(other, "stillfail"), { recursive: true });
      writeFileSync(join(other, "stillfail", "x"), "");
      const there = await uninstall(m, ["move", other], { STILLFAIL_MOVE_APART: "1" });
      assert.equal(there.status, 3, there.out);
      assert.match(there.out, /is there already/);

      // back home: a directory of its own again
      const back = await uninstall(m, ["move", m.home], { STILLFAIL_MOVE_APART: "1" });
      assert.equal(back.status, 0, back.out);
      assert.ok(lstatSync(data).isDirectory(), `${os}: home again`);
      assert.equal(readFileSync(join(data, "stillfail.db"), "utf8"), "the chats");
      assert.ok(!existsSync(join(disk, "stillfail")), `${os}: the disk's copy given back`);
    } finally {
      m.done();
    }
  }));
});

test("stillfail move on the same disk renames it, nothing copied", async () => {
  // (each system's stat asked its way: GNU's -f is the file system's figures, its %d free inodes)
  for (const os of ["mac", "linux"] as const) {
    const { m, data } = await moving(os);
    try {
      const folder = join(m.root, "folder");
      mkdirSync(folder);
      const done = await uninstall(m, ["move", folder]);
      assert.equal(done.status, 0, done.out);
      assert.equal(readlinkSync(data), join(realpathSync(folder), "stillfail"), os);
      assert.doesNotMatch(done.out, /copying/, os);
      assert.equal(readFileSync(join(data, "stillfail.db"), "utf8"), "the chats");
    } finally {
      m.done();
    }
  }
});

test("a station that does not start from where its data was moved stays where it was", async () => {
  const { m, data } = await moving("mac", false);
  try {
    const disk = join(m.root, "disk");
    mkdirSync(disk);
    writeFileSync(join(m.home, "said"), "");
    const done = await uninstall(m, ["move", disk], { STILLFAIL_MOVE_APART: "1", STILLFAIL_MOVE_WAIT: "1" });
    assert.equal(done.status, 7, done.out);
    assert.match(done.out, /stays in/);
    assert.ok(lstatSync(data).isDirectory(), "its own directory, as before");
    assert.equal(readFileSync(join(data, "stillfail.db"), "utf8"), "the chats");
    assert.ok(!existsSync(join(disk, "stillfail")), "the copy removed");
    assert.equal(done.said.match(/launchctl bootstrap/g)?.length, 2, "started again where it was");
  } finally {
    m.done();
  }
});

test("stillfail move refuses what it cannot do, and uninstall --purge takes the data where it was moved", async () => {
  const { m, data } = await moving("linux");
  try {
    assert.equal((await uninstall(m, ["move", "disk"])).status, 2, "a path not whole");
    assert.equal((await uninstall(m, ["move", join(m.root, "none")])).status, 2, "no such folder");
    assert.equal((await uninstall(m, ["move", join(data, "sessions")])).status, 2, "inside its data");
    const apart = await uninstall(m, ["move", m.root], { STILLFAIL_DATA: join(m.root, "apart") });
    assert.equal(apart.status, 2, apart.out);
    assert.ok(lstatSync(data).isDirectory(), "nothing moved");
    const disk = join(m.root, "disk");
    mkdirSync(disk);
    assert.equal((await uninstall(m, ["move", disk], { STILLFAIL_MOVE_APART: "1" })).status, 0);
    const purged = await uninstall(m, ["uninstall", "--purge"]);
    assert.equal(purged.status, 0, purged.out);
    assert.ok(!existsSync(join(disk, "stillfail")) && !existsSync(data));
  } finally {
    m.done();
  }
});

test("monoid's release command moves monoid's data and service, never still.fail's beside it, and brings it back", async () => {
  // called by its path (as the app calls it), with no STILLFAIL_DATA and with the app's
  const cases = (["mac", "linux"] as const).flatMap((os) => ([{}, { STILLFAIL_DATA: "" }] as const).map((env) => ({ os, env })));
  await Promise.all(cases.map(async ({ os, env }) => {
      const m = await both(os);
      const monoid = join(m.home, ".monoid");
      const stillfail = join(m.home, ".stillfail");
      const given: Record<string, string> = "STILLFAIL_DATA" in env ? { STILLFAIL_DATA: monoid, STILLFAIL_MOVE_APART: "1" } : { STILLFAIL_MOVE_APART: "1" };
      const what = `${os}, ${"STILLFAIL_DATA" in env ? "STILLFAIL_DATA=~/.monoid" : "no STILLFAIL_DATA"}`;
      const mine = launcher(stillfail);
      try {
        const disk = join(m.root, "disk");
        mkdirSync(disk);
        writeFileSync(join(m.home, "said"), "");
        const command = join(monoid, "app", "bin", "stillfail");
        const done = await cli(m, command, ["move", disk], given);
        assert.equal(done.status, 0, `${what}: ${done.out}`);
        assert.equal(readlinkSync(monoid), join(realpathSync(disk), "monoid"), what);
        assert.equal(readFileSync(join(monoid, "stillfail.db"), "utf8"), "monoid's chats", what);
        assert.ok(lstatSync(stillfail).isDirectory(), `${what}: still.fail's data where it was`);
        assert.equal(readFileSync(join(stillfail, "stillfail.db"), "utf8"), "stillfail's chats", what);
        assert.equal(mine.child.exitCode, null, `${what}: still.fail's station still runs`);
        if (os === "mac") {
          assert.match(done.said, /^launchctl bootout gui\/\d+\/build\.monoid\.station$/m, what);
          assert.match(done.said, /^launchctl bootstrap gui\/\d+ \S+build\.monoid\.station\.plist$/m, what);
          assert.doesNotMatch(done.said, /fail\.still\.station/, what);
        } else {
          assert.match(done.said, /^systemctl --user stop monoid-station\.service$/m, what);
          assert.match(done.said, /^systemctl --user start monoid-station\.service$/m, what);
          assert.doesNotMatch(done.said, /stillfail-station/, what);
        }

        // back home, called by the same path, which now runs through the link to the disk
        writeFileSync(join(m.home, "said"), "");
        const back = await cli(m, command, ["move", m.home], given);
        assert.equal(back.status, 0, `${what}: ${back.out}`);
        assert.ok(lstatSync(monoid).isDirectory(), `${what}: home again`);
        assert.equal(readFileSync(join(monoid, "stillfail.db"), "utf8"), "monoid's chats", what);
        assert.ok(!existsSync(join(disk, "monoid")), `${what}: the disk's copy given back`);
        assert.equal(readFileSync(join(stillfail, "stillfail.db"), "utf8"), "stillfail's chats", what);
        assert.doesNotMatch(back.said, /fail\.still\.station|stillfail-station/, what);
        assert.equal(mine.child.exitCode, null, `${what}: still.fail's station still runs`);
      } finally {
        mine.child.kill();
        m.done();
      }
  }));
});

test("monoid's command with its data on a disk not connected, or with still.fail's named, never moves still.fail's", async () => {
  const m = await both("mac");
  try {
    const monoid = join(m.home, ".monoid");
    const stillfail = join(m.home, ".stillfail");
    const disk = join(m.root, "disk");
    mkdirSync(disk);
    // its release's command with still.fail's STILLFAIL_DATA (an agent of still.fail's station's): refused
    const crossed = await cli(m, join(monoid, "app", "bin", "stillfail"), ["move", disk], { STILLFAIL_DATA: stillfail, STILLFAIL_MOVE_APART: "1" });
    assert.equal(crossed.status, 2, crossed.out);
    assert.ok(lstatSync(stillfail).isDirectory() && lstatSync(monoid).isDirectory(), "nothing moved");
    rmSync(monoid, { recursive: true });
    symlinkSync(join(m.root, "unplugged", "monoid"), monoid);
    // (its command where its release is not: a clone's, linked as monoid)
    mkdirSync(join(m.root, "clone", "bin"), { recursive: true });
    writeFileSync(join(m.root, "clone", "bin", "monoid"), readFileSync(join(import.meta.dirname, "..", "..", "bin", "stillfail")), { mode: 0o755 });
    writeFileSync(join(m.home, "said"), "");
    const done = await cli(m, join(m.root, "clone", "bin", "monoid"), ["move", disk], { STILLFAIL_MOVE_APART: "1" });
    assert.equal(done.status, 8, done.out);
    assert.match(done.out, /not connected/);
    assert.ok(lstatSync(stillfail).isDirectory(), "still.fail's data where it was");
    assert.equal(readFileSync(join(stillfail, "stillfail.db"), "utf8"), "stillfail's chats");
    assert.ok(!existsSync(join(disk, "stillfail")) && !existsSync(join(disk, "monoid")), "nothing copied");
    assert.doesNotMatch(done.said, /launchctl|systemctl/);
  } finally {
    m.done();
  }
});

test("monoid's release command uninstalls monoid's station alone, still.fail's beside it left as it was", async () => {
  for (const os of ["mac", "linux"] as const) {
    const m = await both(os);
    const monoid = join(m.home, ".monoid");
    const stillfail = join(m.home, ".stillfail");
    const mine = launcher(stillfail);
    try {
      writeFileSync(join(m.home, "said"), "");
      const done = await cli(m, join(monoid, "app", "bin", "stillfail"), ["uninstall"]);
      assert.equal(done.status, 0, `${os}: ${done.out}`);
      assert.ok(!existsSync(join(monoid, "app")) && existsSync(join(monoid, "uninstalled")), `${os}: monoid's taken away, its data kept`);
      assert.ok(!existsSync(join(m.home, ".local", "bin", "monoid")), `${os}: monoid's command gone`);
      assert.ok(existsSync(join(stillfail, "app")) && !existsSync(join(stillfail, "uninstalled")), `${os}: still.fail's release left`);
      assert.ok(lstatSync(join(m.home, ".local", "bin", "stillfail")).isSymbolicLink(), `${os}: still.fail's command left`);
      assert.equal(mine.child.exitCode, null, `${os}: still.fail's station still runs`);
      if (os === "mac") {
        assert.match(done.said, /^launchctl bootout gui\/\d+\/build\.monoid\.station$/m);
        assert.doesNotMatch(done.said, /fail\.still\.station|org\.3720\.ember/);
        assert.ok(!existsSync(join(m.home, "Library", "LaunchAgents", "build.monoid.station.plist")));
        assert.ok(existsSync(join(m.home, "Library", "LaunchAgents", "fail.still.station.plist")));
      } else {
        assert.match(done.said, /^systemctl --user disable --now monoid-station\.service$/m);
        assert.doesNotMatch(done.said, /stillfail-station/);
        assert.ok(existsSync(join(m.home, ".config", "systemd", "user", "stillfail-station.service")));
      }
    } finally {
      mine.child.kill();
      m.done();
    }
  }
});

test("a data directory of its own moved to monoid's cloud keeps its still.fail service: no monoid service beside it, and an update hands over", () => {
  for (const os of ["mac", "linux"] as const) {
    const m = machine(os);
    const data = join(m.root, "station");
    const svc = services(m, os);
    let pid = 0;
    try {
      // Monoid Machine's: /data/station, run by stillfail-station.service
      assert.equal(m.run(["tok"], { STILLFAIL_DATA: data }).status, 0);
      assert.ok(existsSync(svc.stillfail), os);
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.monoid.build"}');
      writeFileSync(join(m.home, "said"), "");
      const update = m.run([], { STILLFAIL_DATA: data, STILLFAIL_ORIGIN: "https://app.monoid.build" }, installScript("https://app.monoid.build"));
      assert.equal(update.status, 0, `${os}: ${update.out}`);
      assert.ok(existsSync(svc.stillfail), `${os}: its service kept`);
      assert.ok(!existsSync(svc.monoid), `${os}: no monoid service for the same data`);
      assert.throws(() => lstatSync(join(m.home, ".local", "bin", "monoid")), `${os}: no monoid command`);
      assert.equal(readlinkSync(join(m.home, ".local", "bin", "stillfail")), join(data, "app", "bin", "stillfail"));
      if (os === "mac") assert.match(update.said, /^launchctl bootstrap gui\/\d+ \S+fail\.still\.station\.plist$/m);
      else assert.match(update.said, /^systemctl --user restart stillfail-station\.service$/m);
      assert.doesNotMatch(update.said, /build\.monoid|monoid-station/, os);

      // running, its service unchanged: the next update hands over in place
      writeFileSync(join(data, "app", "VERSION"), "old\n");
      pid = running(m, data, true);
      writeFileSync(join(m.home, "said"), "");
      const handed = m.run([], { STILLFAIL_DATA: data }, installScript("https://app.monoid.build"));
      assert.equal(handed.status, 0, `${os}: ${handed.out}`);
      assert.match(handed.out, /已更新|updated/i, os);
      assert.doesNotMatch(handed.said, /launchctl (bootout|bootstrap)|systemctl --user (stop|restart|disable)/, `${os}: not restarted`);
      assert.ok(!existsSync(svc.monoid), os);
    } finally {
      if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
      m.done();
    }
  }
});

test("a data directory run by both products' services is given back its still.fail service alone, even on the release it runs", () => {
  for (const os of ["mac", "linux"] as const) {
    const m = machine(os);
    const data = join(m.root, "station");
    const svc = services(m, os);
    let pid = 0;
    try {
      assert.equal(m.run(["tok"], { STILLFAIL_DATA: data }).status, 0);
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.monoid.build"}');
      // as an installer from before left it: monoid's service for the same data, and monoid's command linked to it
      writeFileSync(svc.monoid, readFileSync(svc.stillfail, "utf8").replace("fail.still.station", "build.monoid.station"));
      symlinkSync(join(data, "app", "bin", "stillfail"), join(m.home, ".local", "bin", "monoid"));
      pid = running(m, data, true);
      writeFileSync(join(m.home, "said"), "");
      const update = m.run([], { STILLFAIL_DATA: data, STILLFAIL_NO_DRAIN: "1" }, installScript("https://app.monoid.build"));
      assert.equal(update.status, 0, `${os}: ${update.out}`);
      assert.ok(existsSync(svc.stillfail), `${os}: its service kept`);
      assert.ok(!existsSync(svc.monoid), `${os}: monoid's taken away`);
      assert.throws(() => lstatSync(join(m.home, ".local", "bin", "monoid")), `${os}: monoid's command gone`);
      if (os === "mac") {
        assert.match(update.said, /^launchctl bootout gui\/\d+\/build\.monoid\.station$/m);
        assert.match(update.said, /^launchctl bootstrap gui\/\d+ \S+fail\.still\.station\.plist$/m);
        assert.doesNotMatch(update.said, /bootstrap \S+ \S+build\.monoid/);
      } else {
        assert.match(update.said, /^systemctl --user disable --now monoid-station\.service$/m);
        assert.match(update.said, /^systemctl --user restart stillfail-station\.service$/m);
        assert.doesNotMatch(update.said, /(restart|enable) monoid-station/);
      }
    } finally {
      if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
      m.done();
    }
  }
});

test("a data directory of its own run by monoid's service alone keeps it when updated from still.fail's cloud", () => {
  const m = machine("linux");
  const data = join(m.root, "station");
  const svc = services(m, "linux");
  try {
    assert.equal(m.run(["tok"], { STILLFAIL_DATA: data }, installScript("https://app.monoid.build")).status, 0);
    assert.ok(existsSync(svc.monoid) && !existsSync(svc.stillfail));
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    writeFileSync(join(m.home, "said"), "");
    const update = m.run([], { STILLFAIL_DATA: data });
    assert.equal(update.status, 0, update.out);
    assert.ok(existsSync(svc.monoid) && !existsSync(svc.stillfail), "no still.fail service beside it");
    assert.match(update.said, /^systemctl --user restart monoid-station\.service$/m);
    assert.doesNotMatch(update.said, /stillfail-station\.service/);
  } finally {
    m.done();
  }
});

test("~/.stillfail updated from monoid's cloud keeps still.fail's service, monoid's own station beside it left as it was", () => {
  for (const os of ["mac", "linux"] as const) {
    const m = machine(os);
    const stillfail = join(m.home, ".stillfail");
    const svc = services(m, os);
    try {
      assert.equal(m.run(["tok"]).status, 0);
      assert.equal(m.run(["tok"], { STILLFAIL_DATA: join(m.home, ".monoid") }, installScript("https://app.monoid.build")).status, 0);
      const monoidService = readFileSync(svc.monoid, "utf8");
      mkdirSync(join(stillfail, "mesh"), { recursive: true });
      writeFileSync(join(stillfail, "mesh", "cloud.json"), '{"origin": "https://app.monoid.build"}');
      writeFileSync(join(m.home, "said"), "");
      const update = m.run([], { STILLFAIL_DATA: stillfail }, installScript("https://app.monoid.build"));
      assert.equal(update.status, 0, `${os}: ${update.out}`);
      assert.match(readFileSync(svc.stillfail, "utf8"), new RegExp(stillfail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), os);
      assert.equal(readFileSync(svc.monoid, "utf8"), monoidService, `${os}: monoid's service as it was`);
      assert.equal(readlinkSync(join(m.home, ".local", "bin", "monoid")), join(m.home, ".monoid", "app", "bin", "stillfail"));
      assert.doesNotMatch(update.said, /build\.monoid|monoid-station/, os);
    } finally {
      m.done();
    }
  }
});

test("stillfail uninstall of a data directory of its own takes away whichever product's service runs it, never the person's own", async () => {
  const m = machine("linux", true, "/tmp");
  try {
    assert.equal(m.run(["tok"]).status, 0);
    const svc = services(m, "linux");
    const apart = join(m.root, "apart");
    mkdirSync(join(apart, "app", "bin"), { recursive: true });
    writeFileSync(join(apart, "app", "bin", "stillfail"), "");
    writeFileSync(svc.monoid, readFileSync(svc.stillfail, "utf8").replaceAll(join(m.home, ".stillfail"), apart));
    symlinkSync(join(apart, "app", "bin", "stillfail"), join(m.home, ".local", "bin", "monoid"));
    writeFileSync(join(m.home, "said"), "");
    const done = await uninstall(m, ["uninstall"], { STILLFAIL_DATA: apart });
    assert.equal(done.status, 0, done.out);
    assert.match(done.said, /^systemctl --user disable --now monoid-station\.service$/m);
    assert.doesNotMatch(done.said, /stillfail-station/);
    assert.ok(!existsSync(svc.monoid) && existsSync(svc.stillfail));
    assert.throws(() => lstatSync(join(m.home, ".local", "bin", "monoid")));
    assert.ok(lstatSync(join(m.home, ".local", "bin", "stillfail")).isSymbolicLink(), "the person's command left");
  } finally {
    m.done();
  }
});
});
