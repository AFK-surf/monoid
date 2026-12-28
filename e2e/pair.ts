// A station added by a code of six characters, end to end against the local still.fail (scripts/e2e-local.sh run, after
// up; scripts/side.sh pair): alice's device is still.fail's Pion core (e2e/device.ts), the cloud its Workers, and the
// machine the Pion station's own `enroll` (E2E_PAIR_STATION_BIN: `stillfail-station-pion`), as install.sh runs it:
//   1 with safe mode off, the machine given the code waits for the person's yes too, and joins named as they said;
//   2 a mistyped code is refused on the machine, which may ask again, and said on the device; the right one still joins;
//   3 the code is over after three wrong ones;
//   4 in safe mode the machine waits for the person's one yes, then joins with the lock to pin, signed into it.
// Each check says PASS or FAIL, as e2e/locks.ts's. E2E_SF_SRC, E2E_ORIGIN, E2E_PEER_DATA, E2E_WORK as there.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { Device, dir, failures, type J, log, must, origin } from "./device.ts";

const bin = process.env.E2E_PAIR_STATION_BIN!;
const a = new Device("A", "alice", { holds: true });

/** The machine's end: `enroll` with `code` on data of its own; how it ended, and what it said. */
function machine(name: string, code: string) {
  const data = `${dir}/machine-${name}`;
  mkdirSync(data, { recursive: true });
  // (only these: an agent's STILLFAIL_DATA names the real station)
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: data, STILLFAIL_LANG: "en" };
  const child = spawn(bin, ["enroll", origin, code, "--stay", "--data", data], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d));
  child.stderr.on("data", (d: Buffer) => (out += d));
  const ended = new Promise<{ status: number | null; out: string }>((resolve) => child.on("close", (status) => resolve({ status, out })));
  return { data, ended };
}
const joinable = (workspace: string) => ({ topic: "joinable", workspace });
const stage = (workspace: string, want: string): Promise<J> => a.until(joinable(workspace), (v) => (v?.pairing?.stage === want ? v.pairing : undefined));
const assert = (ok: unknown, what: string) => {
  if (!ok) throw new Error(what);
};
/** Another code than `code` in the same mailbox. */
const mistyped = (code: string) => code.slice(0, -1) + (code.endsWith("2") ? "3" : "2");

try {
  rmSync(dir, { recursive: true, force: true });
  const { workspace } = await a.signIn();
  const listed = (station: string) => a.until({ topic: "workspace", workspace }, (v) => (v?.stations ?? []).find((s: J) => s.id === station));

  await must("1 safe mode off: the machine given the code says what it is, and joins on one yes, named as told", async () => {
    await a.call("station.pair", { workspace });
    const shown = await stage(workspace, "waiting");
    assert(/^[2-9A-Z]{3}-[2-9A-Z]{3}$/.test(shown.code), `the code: ${shown.code}`);
    assert(shown.install.endsWith(` ${shown.code}`), `the command: ${shown.install}`);
    const m = machine("one", shown.code);
    const asking = await stage(workspace, "asking");
    assert(asking.host && asking.os && asking.station, `who asks: ${JSON.stringify(asking)}`);
    await a.call("station.pairConfirm", { workspace, name: "den" });
    const { status, out } = await m.ended;
    assert(status === 0, `enroll ended ${status}: ${out}`);
    const joined = await stage(workspace, "joined");
    await listed(joined.station);
    const cloud = JSON.parse(readFileSync(`${m.data}/mesh/cloud.json`, "utf8"));
    assert(cloud.workspace === workspace && cloud.station === joined.station && cloud.name === "den" && joined.name === "den", `its cloud.json: ${JSON.stringify(cloud).slice(0, 300)}`);
    await a.call("station.pairEnd", { workspace });
  });

  await must("2 a mistyped code is refused on the machine and said here; the right one joins after", async () => {
    await a.call("station.pair", { workspace });
    const { code } = await stage(workspace, "waiting");
    const wrong = await machine("two", mistyped(code)).ended;
    assert(wrong.status === 3 && /wrong or no longer valid/.test(wrong.out), `ended ${wrong.status}: ${wrong.out}`);
    await a.until(joinable(workspace), (v) => (v?.pairing?.wrong && v.pairing.stage === "waiting" ? v.pairing : undefined));
    const second = machine("two", code.toLowerCase().replace("-", ""));
    await stage(workspace, "asking");
    await a.call("station.pairConfirm", { workspace });
    const right = await second.ended;
    assert(right.status === 0, `ended ${right.status}: ${right.out}`);
    await stage(workspace, "joined");
    await a.call("station.pairEnd", { workspace });
  });

  await must("3 three wrong codes end it, and the right one is refused after", async () => {
    await a.call("station.pair", { workspace });
    const { code } = await stage(workspace, "waiting");
    for (let i = 0; i < 3; i++) await machine("three", mistyped(code)).ended;
    await stage(workspace, "over");
    const late = await machine("three", code).ended;
    assert(late.status === 3, `ended ${late.status}: ${late.out}`);
    await a.call("station.pairEnd", { workspace });
  });

  await must("4 in safe mode one yes joins the machine and signs it in", async () => {
    const draft = await a.until({ topic: "lockDraft", workspace }, (v) => (v?.ready ? v : undefined));
    for (const d of draft.devices ?? []) if (!d.current) await a.call("lock.toggle", { workspace, id: d.id });
    await a.call("lock.open", { workspace });
    await a.lock(workspace, (l) => l.locked && l.signs);
    const before = a.asked();
    await a.call("station.pair", { workspace });
    const { code, unsigned } = await stage(workspace, "waiting");
    assert(!unsigned, "this device signs");
    const m = machine("four", code);
    const asking = await stage(workspace, "asking");
    assert(asking.host !== "" && asking.station, `who asks: ${JSON.stringify(asking)}`);
    assert(a.asked() === before, "nobody asked before the yes");
    await a.call("station.pairConfirm", { workspace });
    const { status, out } = await m.ended;
    assert(status === 0 && /Paired/.test(out), `ended ${status}: ${out}`);
    const joined = await stage(workspace, "joined");
    assert(!joined.error, `signed in: ${joined.error}`);
    assert(a.asked() === before + 1, `asked ${a.asked() - before} times`);
    await a.lock(workspace, (l) => JSON.stringify(l).includes(joined.station.slice(0, 12)) || JSON.stringify(l.stations ?? []).includes(joined.name));
    const pending = JSON.parse(readFileSync(`${m.data}/mesh/lock-pending.json`, "utf8"));
    assert(/^[0-9a-f]{64}$/.test(pending.hash), `the lock it pins: ${JSON.stringify(pending)}`);
    await a.call("station.pairEnd", { workspace });
  });
} catch (error) {
  log(String(error instanceof Error ? error.stack : error));
} finally {
  await a.close();
}
process.exit(failures() > 0 ? 1 : 0);
