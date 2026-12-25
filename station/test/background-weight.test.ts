// The CPU weights of the station, and of its jobs and agents against it (src/jobs/background-weight.ts): their
// overrides, what is asked of the user manager, and every way one is not in effect.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { agentScopeArgv, AGENTS_SLICE } from "../src/jobs/agent-scope.ts";
import { BACKGROUND_CPU_WEIGHT, BACKGROUND_SLICE, BACKGROUND_WEIGHT_SCRIPT, cpuWeight, setBackgroundWeight, setStationWeight, STATION_CPU_WEIGHT, type WeightIo } from "../src/jobs/background-weight.ts";
import { JOBS_SLICE } from "../src/jobs/linux-cgroup.ts";

describe("the background's CPU weight", () => {
  const scope = agentScopeArgv("/usr/bin/systemd-run", true);
  // The launcher (872) is the unit's main process, this station its child.
  const UNIT = "/user.slice/user-1000.slice/user@1000.service/app.slice/stillfail-station.service";
  const asks = ["/usr/bin/systemctl", "--user", "show", "-p", "MainPID", "--value", "--"];
  const io = (over: { env?: NodeJS.ProcessEnv; reads?: string; fails?: string; without?: string; main?: string; cgroup?: string; stat?: string; group?: string; weighs?: string | null; thrown?: unknown } = {}): WeightIo & { asked: string[][] } => {
    const asked: string[][] = [];
    return {
      asked,
      env: over.env ?? {},
      find: async (name) => (name === over.without ? null : `/usr/bin/${name}`),
      run: async (program, args) => {
        asked.push([program, ...args]);
        if (program === over.fails || args.includes(over.fails ?? "")) throw "thrown" in over ? over.thrown : new Error(`Failed: ${over.fails}\nmore`);
        if (args.includes("MainPID")) return over.main ?? "872\n";
        if (args.includes("ControlGroup")) return over.group ?? `${UNIT}\n`;
        return program === "/usr/bin/systemctl" ? "" : over.reads ?? "20\n";
      },
      read: async (path) => path === `/sys/fs/cgroup${UNIT}/cpu.weight` ? (over.weighs === undefined ? "500\n" : over.weighs) : (path === "/proc/self/cgroup" ? over.cgroup ?? `0::${UNIT}\n` : over.stat ?? "4242 (a (b) c) S 872 4242 4242 0\n"),
    };
  };

  test("the slice is the one systemd makes above both", () => {
    for (const slice of [JOBS_SLICE, AGENTS_SLICE]) assert.equal(`${slice.slice(0, slice.indexOf("-"))}.slice`, BACKGROUND_SLICE);
  });

  test("its override is a whole number from 0 to 10000", () => {
    const of = (asked: string) => cpuWeight(asked, 20);
    assert.equal(cpuWeight(undefined, 20), 20);
    assert.deepEqual(["100", " 1\n", "10000", "0"].map(of), [100, 1, 10_000, 0]);
    for (const bad of ["", "10001", "-5", "2.5", "much"]) assert.equal(of(bad), 20, bad);
  });

  test("set on that slice, and in effect only where a scope below reads it back", async () => {
    const i = io();
    assert.equal(await setBackgroundWeight(i, scope), 20);
    assert.deepEqual(i.asked, [
      [...asks, "stillfail-station.service"],
      ["/usr/bin/systemctl", "--user", "set-property", "--runtime", "--", "stillfail.slice", "CPUWeight=20"],
      [...scope, "/bin/sh", "-c", BACKGROUND_WEIGHT_SCRIPT],
    ]);
    assert.equal(await setBackgroundWeight(io({ env: { STILLFAIL_BACKGROUND_CPU_WEIGHT: "100" }, reads: "100\n" }), scope), 100);
  });

  test("only the station its user manager runs sets it: the unit's main process, or started by it", async () => {
    assert.equal(await setBackgroundWeight(io({ main: "4242\n" }), scope), 20);
    for (const end of ["/\n", "\r\n", ""]) assert.equal(await setBackgroundWeight(io({ cgroup: `0::${UNIT}${end}` }), scope), 20, JSON.stringify(end));
    // (a test's in an agent's shell beside the station; in a job's scope, which has no main process; one that says none)
    for (const over of [{ main: "9\n" }, { main: "0\n", stat: "4242 (x) S 0 1 1 0\n" }, { main: "\n" }, { cgroup: "0::/\n" }, { stat: "" }, { fails: "MainPID" }]) {
      const i = io(over);
      assert.equal(await setBackgroundWeight(i, scope), "not the station this user manager runs", JSON.stringify(over));
      assert.ok(i.asked.every((a) => !a.includes("set-property")), JSON.stringify(over));
    }
  });

  test("0 leaves the slice as it is: nothing run", async () => {
    const i = io({ env: { STILLFAIL_BACKGROUND_CPU_WEIGHT: "0" } });
    assert.equal(await setBackgroundWeight(i, scope), "STILLFAIL_BACKGROUND_CPU_WEIGHT=0");
    assert.deepEqual(i.asked, []);
  });

  test("each way it does not hold is said, never thrown", async () => {
    assert.equal(await setBackgroundWeight(io({ without: "systemctl" }), scope), "no systemctl");
    assert.equal(await setBackgroundWeight(io({ fails: "set-property" }), scope), "Failed: set-property");
    for (const thrown of ["a word\nmore", null, undefined, { code: 1 }]) assert.equal(await setBackgroundWeight(io({ fails: "set-property", thrown }), scope), String(thrown).split("\n")[0]);
    assert.equal(await setBackgroundWeight(io({ fails: "/usr/bin/systemd-run" }), scope), "Failed: /usr/bin/systemd-run");
    assert.equal(await setBackgroundWeight(io({ reads: "100\n" }), scope), "cpu.weight reads 100, not 20");
    assert.equal(await setBackgroundWeight(io({ reads: "" }), scope), "cpu.weight reads nothing, not 20");
  });

  test("the station's own: set on the unit it runs as, and in effect only where its cgroup reads it back", async () => {
    const i = io();
    assert.equal(await setStationWeight(i), 500);
    assert.deepEqual(i.asked, [
      [...asks, "stillfail-station.service"],
      ["/usr/bin/systemctl", "--user", "set-property", "--runtime", "--", "stillfail-station.service", "CPUWeight=500"],
      ["/usr/bin/systemctl", "--user", "show", "-p", "ControlGroup", "--value", "--", "stillfail-station.service"],
    ]);
    assert.equal(await setStationWeight(io({ env: { STILLFAIL_STATION_CPU_WEIGHT: "300" }, weighs: "300\n" })), 300);
    const off = io({ env: { STILLFAIL_STATION_CPU_WEIGHT: "0" } });
    assert.equal(await setStationWeight(off), "STILLFAIL_STATION_CPU_WEIGHT=0");
    assert.deepEqual(off.asked, []);
    for (const over of [{ main: "9\n" }, { main: "\n" }, { cgroup: "0::/\n" }, { stat: "" }, { fails: "MainPID" }]) {
      const other = io(over);
      assert.equal(await setStationWeight(other), "not the station this user manager runs", JSON.stringify(over));
      assert.ok(other.asked.every((a) => !a.includes("set-property")), JSON.stringify(over));
    }
    assert.equal(await setStationWeight(io({ without: "systemctl" })), "no systemctl");
    assert.equal(await setStationWeight(io({ fails: "set-property" })), "Failed: set-property");
    assert.equal(await setStationWeight(io({ fails: "ControlGroup" })), "Failed: ControlGroup");
    assert.equal(await setStationWeight(io({ group: "/elsewhere\n" })), "stillfail-station.service's cgroup is not the station's");
    assert.equal(await setStationWeight(io({ weighs: "100\n" })), "cpu.weight reads 100, not 500");
    assert.equal(await setStationWeight(io({ weighs: null })), "cpu.weight reads nothing, not 500");
  });

  test("the Pion station's are these, byte for byte", () => {
    const source = readFileSync(join(import.meta.dirname, "../../pion/station-main/packages/station_jobs/src/background_weight.pion"), "utf8");
    const literal = (name: string): string => JSON.parse(new RegExp(`pub let ${name} : String = ("(?:[^"\\\\]|\\\\.)*")`).exec(source)![1]!) as string;
    assert.equal(literal("BACKGROUND_SLICE"), BACKGROUND_SLICE);
    assert.equal(literal("BACKGROUND_WEIGHT_SCRIPT"), BACKGROUND_WEIGHT_SCRIPT);
    assert.equal(Number(/pub let BACKGROUND_CPU_WEIGHT : Int = (\d+)/.exec(source)![1]), BACKGROUND_CPU_WEIGHT);
    assert.equal(Number(/pub let STATION_CPU_WEIGHT : Int = (\d+)/.exec(source)![1]), STATION_CPU_WEIGHT);
  });
});
