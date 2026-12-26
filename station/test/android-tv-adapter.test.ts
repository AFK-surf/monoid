// Unit tests for LocalAndroidTvAdapter protocol routing and credential normalization.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AndroidTvAdbClient } from "../src/devices/android-tv/adb-client.ts";
import { LocalAndroidTvAdapter } from "../src/devices/android-tv/adapter.ts";
import type { AndroidTvRemoteClient } from "../src/devices/android-tv/remote-client.ts";
import { AndroidTvError, type AndroidTvCredentials } from "../src/devices/android-tv/types.ts";

function makeAdapter() {
  const remoteCalls: Array<{ action: string; args?: Record<string, unknown> }> = [];
  const adbConnects: Array<{ host: string; port: number }> = [];
  const adbCalls: Array<{ serial: string; action: string; args?: Record<string, unknown> }> = [];

  const fakeRemote = {
    control: async (params: { action: string; args?: Record<string, unknown> }) => {
      remoteCalls.push({ action: params.action, args: params.args });
      return { ok: true, via: "atv_remote" };
    },
    close: async () => {},
  } as unknown as AndroidTvRemoteClient;

  const fakeAdb = {
    ensureConnected: async (host: string, port: number) => {
      adbConnects.push({ host, port });
      return `${host}:${port}`;
    },
    control: async (serial: string, action: string, args?: Record<string, unknown>) => {
      adbCalls.push({ serial, action, args });
      return { ok: true, via: "adb" };
    },
    close: async () => {},
  } as unknown as AndroidTvAdbClient;

  const adapter = new LocalAndroidTvAdapter({
    dataDir: join(tmpdir(), "sf-atv-adapter-unit"),
    remote: fakeRemote,
    adb: fakeAdb,
  });
  return { adapter, remoteCalls, adbConnects, adbCalls };
}

const DUAL_CREDS: AndroidTvCredentials = {
  atv_remote: {
    certPem: "CERT",
    keyPem: "KEY",
    host: "192.168.1.5",
    remotePort: 6466,
    pairPort: 6467,
  },
  adb: {
    host: "192.168.1.5",
    port: 5555,
    mode: "legacy_tcp",
    serial: "192.168.1.5:5555",
  },
};

test("LocalAndroidTvAdapter routes launch with args.url to atv_remote on dual-paired TVs", async () => {
  const { adapter, remoteCalls, adbCalls } = makeAdapter();
  try {
    const resUrl = await adapter.control({
      target: "192.168.1.5",
      credentials: DUAL_CREDS,
      protocols: ["atv_remote", "adb"],
      action: "launch",
      args: { url: "https://example.com/video" },
    });
    assert.deepEqual(resUrl, { ok: true, via: "atv_remote" });
    assert.equal(remoteCalls.length, 1);
    assert.equal(adbCalls.length, 0);

    const resBlankApp = await adapter.control({
      target: "192.168.1.5",
      credentials: DUAL_CREDS,
      protocols: ["atv_remote", "adb"],
      action: "launch",
      args: { app: "   ", url: "https://example.com/video" },
    });
    assert.deepEqual(resBlankApp, { ok: true, via: "atv_remote" });
    assert.equal(remoteCalls.length, 2);
    assert.equal(adbCalls.length, 0);

    const resPkg = await adapter.control({
      target: "192.168.1.5",
      credentials: DUAL_CREDS,
      protocols: ["atv_remote", "adb"],
      action: "launch",
      args: { app: "com.netflix.ninja" },
    });
    assert.deepEqual(resPkg, { ok: true, via: "adb" });
    assert.equal(remoteCalls.length, 2);
    assert.equal(adbCalls.length, 1);
  } finally {
    await adapter.close();
  }
});

test("LocalAndroidTvAdapter handles null protocol credentials and defaults missing or non-positive adb.port to 5555", async () => {
  const { adapter, remoteCalls, adbConnects, adbCalls } = makeAdapter();
  try {
    await adapter.ensureAdbConnected({
      target: "192.168.1.5",
      credentials: { adb: { host: "192.168.1.5", port: 0, mode: "legacy_tcp", serial: "192.168.1.5:0" } },
    });
    assert.deepEqual(adbConnects[0], { host: "192.168.1.5", port: 5555 });

    await adapter.ensureAdbConnected({
      target: "192.168.1.5",
      credentials: { adb: { host: "192.168.1.6" } } as unknown as AndroidTvCredentials,
    });
    assert.deepEqual(adbConnects[1], { host: "192.168.1.6", port: 5555 });

    await adapter.ensureAdbConnected({
      target: "192.168.1.7:5556",
      credentials: { adb: null, atv_remote: DUAL_CREDS.atv_remote } as unknown as AndroidTvCredentials,
    });
    assert.deepEqual(adbConnects[2], { host: "192.168.1.7", port: 5556 });

    await assert.rejects(
      adapter.control({
        target: "192.168.1.5",
        credentials: { adb: null, atv_remote: DUAL_CREDS.atv_remote } as unknown as AndroidTvCredentials,
        protocols: ["atv_remote"],
        action: "apps",
      }),
      (err: unknown) => err instanceof AndroidTvError && err.code === "not_supported",
    );

    const resFallback = await adapter.control({
      target: "192.168.1.5",
      credentials: { atv_remote: null, adb: DUAL_CREDS.adb } as unknown as AndroidTvCredentials,
      protocols: ["adb"],
      action: "status",
    });
    assert.deepEqual(resFallback, { ok: true, via: "adb" });
    assert.equal(remoteCalls.length, 0);
    assert.equal(adbCalls.length, 1);
  } finally {
    await adapter.close();
  }
});
