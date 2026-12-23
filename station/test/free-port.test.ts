import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { test } from "node:test";
import { freePort, freeUdpPort } from "./free-port.ts";

for (const [protocol, pick] of [["TCP", freePort], ["UDP", freeUdpPort]] as const) {
  for (const host of ["127.0.0.1", "0.0.0.0"]) {
    test(`${protocol} skips a listener on ${host} and never repeats a port`, async (t) => {
      // Use a separate module instance so the scan has no record of the occupied port.
      const fixture = await import(new URL("./free-port.ts?fixture", import.meta.url).href);
      const port: number = await (protocol === "TCP" ? fixture.freePort : fixture.freeUdpPort)(host);
      const listener = protocol === "TCP" ? createServer() : createSocket("udp4");
      if ("listen" in listener) listener.listen(port, host);
      else listener.bind(port, host);
      await once(listener, "listening");
      t.after(() => { listener.close(); });

      // Force both scans to start at the occupied port.
      t.mock.method(crypto, "randomInt", () => port - 18_000);
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const first = await pick();
      const second = await pick();
      for (const chosen of [first, second]) {
        assert.ok(chosen >= 18_000 && chosen < 30_000);
        assert.notEqual(chosen, port);
      }
      assert.notEqual(first, second);
    });
  }
}
