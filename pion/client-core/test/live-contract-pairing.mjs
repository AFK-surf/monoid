// A station added by a code, on the native `core_runtime` (`live-contract-cloud-station.test.mjs`'s loopback cloud): the
// code asked for as `cloud/src/api.ts` takes it, and how the machine's installer gets on, told on `/v1/events`
// (`cloud/src/pairing.ts` `station_install`) and read again as that socket opens anew.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

export function registerPairingTest({ Loopback, Core, signedIn, viewOf, onAbort, WS, BUILD, INSTALL }) {
  test("live contract: a station's code, and how its installer gets on, told and read again as the events open anew", { timeout: 60_000 }, async (t) => {
    const cloud = await new Loopback().listen();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-pairing-"));
    signedIn(dataDir, cloud);
    const mailbox = `/v1/workspaces/${WS}/pairings/K7/p1`;
    const events = [];
    let install = null;
    cloud.pairings = (method, p, body) => {
      if (method === "POST" && p === `/v1/workspaces/${WS}/pairings`) {
        assert.equal(typeof body.rig, "boolean");
        return [201, { id: "p1", slot: "K7", install: "curl https://c/i | sh -s {code}", installWindows: "ps {code}", installDocker: "docker run x {code}", expires_at: 1900000000 }];
      }
      if (method === "GET" && p === mailbox) return [200, { expires_at: 1900000000, events }];
      if (method === "GET" && p === `${mailbox}/install`) return install ? [200, install] : [404, { error: "install_not_found" }];
      return null;
    };
    const core = new Core(dataDir, cloud.origin);
    const state = { step: "the code" };
    onAbort(t, core, cloud, state);
    try {
      await core.waitFor((m) => m.id === 0 && m.auth);
      assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "en" })).error);
      core.send({ id: 9, subscribe: { topic: "workspace", workspace: WS } });
      await core.waitFor((m) => m.id === 9 && viewOf(core, 9)?.name === "Contract Workspace", "the workspace");
      await cloud.heard((e) => e.upgrade && e.path === "/v1/events");
      core.send({ id: 10, subscribe: { topic: "joinable", workspace: WS } });
      const code = await core.call(2, "station.pair", { workspace: WS, holder: "w1" });
      assert.match(code.ok?.code ?? "", /^K7/, JSON.stringify(code));
      const pairing = () => viewOf(core, 10)?.pairing;
      const shows = (want) => core.waitFor((m) => m.id === 10 && ["stage", "installStep", "installWhy"].every((k, i) => (pairing()?.[k] ?? "") === want[i]), want.join(" "));
      state.dump = () => JSON.stringify(pairing());
      await shows(["waiting", "", ""]);
      state.step = "told";
      events.push({ n: 1, event: "arrived", host: "studio", os: "macOS" });
      cloud.tellEvents({ type: "station_pairing", id: "p1", ...events[0] });
      cloud.tellEvents({ type: "station_install", id: "p1", run: 1, k: 0, step: "installing" });
      await shows(["arrived", "installing", ""]);
      cloud.tellEvents({ type: "station_install", id: "p1", run: 1, k: 1, step: "waiting" });
      await shows(["arrived", "waiting", ""]);
      state.step = "read again";
      const [first, ...reasons] = INSTALL.reasons;
      install = { run: 1, k: 2, step: "failed", reason: first };
      cloud.dropEvents();
      await shows(["arrived", "failed", first]);
      state.step = "every word";
      // (each the cloud has for it is one the core shows)
      let k = 2;
      for (const reason of reasons) {
        cloud.tellEvents({ type: "station_install", id: "p1", run: 1, k: ++k, step: "failed", reason });
        await shows(["arrived", "failed", reason]);
      }
      for (const step of INSTALL.steps.filter((s) => s !== "failed" && s !== "done")) {
        cloud.tellEvents({ type: "station_install", id: "p1", run: 2, k: ++k, step });
        await shows(["arrived", step, ""]);
      }
      assert.deepEqual(cloud.broken, []);
    } finally {
      state.ended = true;
      await core.stop();
      await cloud.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
