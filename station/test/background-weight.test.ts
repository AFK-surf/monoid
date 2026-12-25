// The CPU weight of the station's jobs and agents against itself (src/jobs/background-weight.ts): its override, what is
// asked of the user manager, and every way it is not in effect.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { agentScopeArgv, AGENTS_SLICE } from "../src/jobs/agent-scope.ts";
import { BACKGROUND_CPU_WEIGHT, BACKGROUND_SLICE, BACKGROUND_WEIGHT_SCRIPT, backgroundWeight, setBackgroundWeight, type WeightIo } from "../src/jobs/background-weight.ts";
import { JOBS_SLICE } from "../src/jobs/linux-cgroup.ts";

describe("the background's CPU weight", () => {
  const scope = agentScopeArgv("/usr/bin/systemd-run", true);
  // The launcher (872) is the unit's main process, this station its child.
  const UNIT = "/user.slice/user-1000.slice/user@1000.service/app.slice/stillfail-station.service";
  const asks = ["/usr/bin/systemctl", "--user", "show", "-p", "MainPID", "--value"];
  const io = (over: { env?: NodeJS.ProcessEnv; reads?: string; fails?: string; without?: string; main?: string; cgroup?: string; stat?: string } = {}): WeightIo & { asked: string[][] } => {
    const asked: string[][] = [];
    return {
      asked,
      env: over.env ?? {},
      find: async (name) => (name === over.without ? null : `/usr/bin/${name}`),
      run: async (program, args) => {
        asked.push([program, ...args]);
        if (program === over.fails) throw new Error(`Failed: ${program}\nmore`);
        if (args.includes("MainPID")) return over.main ?? "872\n";
        return program === "/usr/bin/systemctl" ? "" : over.reads ?? "20\n";
      },
      read: async (path) => (path === "/proc/self/cgroup" ? over.cgroup ?? `0::${UNIT}\n` : over.stat ?? "4242 (a (b) c) S 872 4242 4242 0\n"),
    };
  };

  test("the slice is the one systemd makes above both", () => {
    for (const slice of [JOBS_SLICE, AGENTS_SLICE]) assert.equal(`${slice.slice(0, slice.indexOf("-"))}.slice`, BACKGROUND_SLICE);
  });

  test("its override is a whole number from 0 to 10000", () => {
    const of = (asked: string) => backgroundWeight({ STILLFAIL_BACKGROUND_CPU_WEIGHT: asked });
    assert.equal(backgroundWeight({}), 20);
    assert.deepEqual(["100", " 1\n", "10000", "0"].map(of), [100, 1, 10_000, 0]);
    for (const bad of ["", "10001", "-5", "2.5", "much"]) assert.equal(of(bad), 20, bad);
  });

  test("set on that slice, and in effect only where a scope below reads it back", async () => {
    const i = io();
    assert.equal(await setBackgroundWeight(i, scope), 20);
    assert.deepEqual(i.asked, [
      [...asks, "stillfail-station.service"],
      ["/usr/bin/systemctl", "--user", "set-property", "--runtime", "stillfail.slice", "CPUWeight=20"],
      [...scope, "/bin/sh", "-c", BACKGROUND_WEIGHT_SCRIPT],
    ]);
    assert.equal(await setBackgroundWeight(io({ env: { STILLFAIL_BACKGROUND_CPU_WEIGHT: "100" }, reads: "100\n" }), scope), 100);
  });

  test("only the station its user manager runs sets it: the unit's main process, or started by it", async () => {
    assert.equal(await setBackgroundWeight(io({ main: "4242\n" }), scope), 20);
    // (a test's in an agent's shell beside the station; in a job's scope, which has no main process; one that says none)
    for (const over of [{ main: "9\n" }, { main: "0\n", stat: "4242 (x) S 0 1 1 0\n" }, { main: "\n" }, { cgroup: "0::/\n" }, { stat: "" }]) {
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
    assert.equal(await setBackgroundWeight(io({ fails: "/usr/bin/systemctl" }), scope), "Failed: /usr/bin/systemctl");
    assert.equal(await setBackgroundWeight(io({ fails: "/usr/bin/systemd-run" }), scope), "Failed: /usr/bin/systemd-run");
    assert.equal(await setBackgroundWeight(io({ reads: "100\n" }), scope), "cpu.weight reads 100, not 20");
    assert.equal(await setBackgroundWeight(io({ reads: "" }), scope), "cpu.weight reads nothing, not 20");
  });

  test("the Pion station's are these, byte for byte", () => {
    const source = readFileSync(join(import.meta.dirname, "../../pion/station-main/packages/station_jobs/src/background_weight.pion"), "utf8");
    const literal = (name: string): string => JSON.parse(new RegExp(`pub let ${name} : String = ("(?:[^"\\\\]|\\\\.)*")`).exec(source)![1]!) as string;
    assert.equal(literal("BACKGROUND_SLICE"), BACKGROUND_SLICE);
    assert.equal(literal("BACKGROUND_WEIGHT_SCRIPT"), BACKGROUND_WEIGHT_SCRIPT);
    assert.equal(Number(/pub let BACKGROUND_CPU_WEIGHT : Int = (\d+)/.exec(source)![1]), BACKGROUND_CPU_WEIGHT);
  });
});
