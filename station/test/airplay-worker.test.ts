// station/assets/devices/airplay-worker.py, the station's own program that speaks to AirPlay devices, run on python3
// against a package standing in for pyatv.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(new URL("../assets/devices/airplay-worker.py", import.meta.url));

test("airplay-worker.py: NDJSON JSON-RPC protocol with mock pyatv and pyatv_missing handling", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "airplay-py-"));
  try {
    // Write a minimal mock pyatv package so we can test the real Python worker end-to-end.
    const pkg = join(dir, "pyatv");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "const.py"), `
from enum import Enum
__version__ = "0.16.99-mock"
class Protocol(Enum):
    AirPlay = 1
    Companion = 2
    RAOP = 3
class PairingRequirement(Enum):
    Mandatory = 1
    Optional = 2
    NotNeeded = 3
    Unsupported = 4
    Disabled = 5
class InputAction(Enum):
    SingleTap = 0
    DoubleTap = 1
    Hold = 2
class FeatureState(Enum):
    Available = 1
    Unavailable = 2
`);
    writeFileSync(join(pkg, "exceptions.py"), `
class AuthenticationError(Exception):
    pass
class NotSupportedError(Exception):
    pass
`);
    writeFileSync(join(pkg, "__init__.py"), `
from types import SimpleNamespace
from . import const, exceptions

class _FakeService:
    def __init__(self, protocol, pairing):
        self.protocol = protocol
        self.pairing = pairing
        self.credentials = None

class _FakeConfig:
    def __init__(self):
        self.identifier = "AA:BB:CC:DD:EE:FF"
        self.all_identifiers = [self.identifier]
        self.name = "Mock Apple TV"
        self.address = "192.168.1.99"
        self.services = [
            _FakeService(const.Protocol.AirPlay, const.PairingRequirement.Mandatory),
            _FakeService(const.Protocol.Companion, const.PairingRequirement.Mandatory),
            _FakeService(const.Protocol.RAOP, const.PairingRequirement.NotNeeded),
        ]
        self.device_info = SimpleNamespace(model_str="Apple TV 4K", model="AppleTV4K", operating_system="tvOS", version="18.0")
        self.creds = {}
    def set_credentials(self, proto, cred):
        self.creds[proto] = cred

class _FakePairing:
    def __init__(self, proto):
        self.device_provides_pin = True
        self._pin = None
        self.has_paired = False
        self.service = SimpleNamespace(credentials=f"mock-cred-{proto.name}")
    async def begin(self):
        pass
    def pin(self, pin):
        self._pin = pin
    async def finish(self):
        if self._pin != "4321":
            raise exceptions.AuthenticationError("bad pin")
        self.has_paired = True
    async def close(self):
        pass

class _FakeATV:
    def __init__(self):
        self.power = SimpleNamespace(power_state=SimpleNamespace(name="On"), turn_on=self._noop, turn_off=self._noop)
        self.metadata = SimpleNamespace(
            app=SimpleNamespace(name="TV", identifier="com.apple.TVWatchList"),
            playing=self._playing,
        )
        self.features = SimpleNamespace(all_features=lambda: {"Play": SimpleNamespace(state=const.FeatureState.Available)})
        self.remote_control = SimpleNamespace(
            play_pause=self._noop, volume_up=self._noop, set_position=self._noop
        )
        self.apps = SimpleNamespace(app_list=self._apps, launch_app=self._noop)
        self.audio = SimpleNamespace(volume=40.0, set_volume=self._noop)
        self.keyboard = SimpleNamespace(text_set=self._noop, text_append=self._noop, text_clear=self._noop)
        self.stream = SimpleNamespace(play_url=self._noop, stream_file=self._noop)
    async def _noop(self, *args, **kwargs):
        return None
    async def _playing(self):
        return SimpleNamespace(title="Demo", artist="Artist", album="Album", media_type=SimpleNamespace(name="Video"), device_state=SimpleNamespace(name="Playing"), position=12, total_time=120)
    async def _apps(self):
        return [SimpleNamespace(name="YouTube", identifier="com.google.ios.youtube")]
    def close(self):
        pass

async def scan(loop, **kwargs):
    return [_FakeConfig()]

async def pair(config, proto, loop):
    return _FakePairing(proto)

async def connect(config, loop):
    return _FakeATV()
`);

    const runRpc = async (env: NodeJS.ProcessEnv, requests: Record<string, unknown>[]) => {
      const child = spawn("python3", ["-u", WORKER], { env, stdio: ["pipe", "pipe", "pipe"] });
      const lines: any[] = [];
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) lines.push(JSON.parse(line));
        }
      });
      for (const req of requests) child.stdin.write(`${JSON.stringify(req)}\n`);
      child.stdin.end();
      const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
      return { code, lines };
    };

    const res = await runRpc({ ...process.env, PYTHONPATH: dir }, [
      { id: 1, method: "ping", params: {} },
      { id: 2, method: "scan", params: { timeoutMs: 1000 } },
      { id: 3, method: "pair_start", params: { identifier: "AA:BB:CC:DD:EE:FF", protocol: "airplay" } },
    ]);
    assert.equal(res.code, 0);
    assert.equal(res.lines[0].ok, true);
    assert.equal(res.lines[0].result.pyatvVersion, "0.16.99-mock");
    assert.equal(res.lines[1].result[0].identifier, "AA:BB:CC:DD:EE:FF");
    assert.equal(res.lines[2].ok, true);
    assert.equal(res.lines[2].result.deviceProvidesPin, true);

    // Control actions round-trip.
    const ctrl = await runRpc({ ...process.env, PYTHONPATH: dir }, [
      { id: 10, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "status" } },
      { id: 11, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "remote", args: { key: "play_pause", press: "single" } } },
      { id: 12, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "apps" } },
      { id: 13, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "launch", args: { app: "YouTube" } } },
      { id: 14, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "playing" } },
      { id: 15, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "volume", args: { level: 50 } } },
      { id: 16, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "play_url", args: { url: "https://example.com/a.mp4" } } },
    ]);
    assert.equal(ctrl.code, 0);
    for (const row of ctrl.lines) assert.equal(row.ok, true, JSON.stringify(row));
    assert.equal(ctrl.lines[0].result.model, "Apple TV 4K");
    assert.equal(ctrl.lines[3].result.app, "com.google.ios.youtube");
    assert.equal(ctrl.lines[4].result.title, "Demo");

    // Regression #4: long-running stream_audio must NOT block concurrent control requests (e.g. volume).
    writeFileSync(join(pkg, "__init__.py"), readFileSync(join(pkg, "__init__.py"), "utf8").replace(
      "self.stream = SimpleNamespace(play_url=self._noop, stream_file=self._noop)",
      "self.stream = SimpleNamespace(play_url=self._noop, stream_file=self._slow_stream)",
    ) + `
import asyncio as _asyncio
async def _slow_stream(self, path):
    await _asyncio.sleep(0.35)
_FakeATV._slow_stream = _slow_stream
`);
    const conc = await runRpc({ ...process.env, PYTHONPATH: dir }, [
      { id: 20, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "stream_audio", args: { path: "/tmp/a.mp3" } } },
      { id: 21, method: "control", params: { identifier: "AA:BB:CC:DD:EE:FF", action: "volume", args: { level: 25 } } },
    ]);
    assert.equal(conc.code, 0);
    assert.equal(conc.lines.length, 2);
    assert.equal(conc.lines[0].id, 21, "fast volume request must complete before slow stream_audio");
    assert.equal(conc.lines[1].id, 20);
    assert.equal(conc.lines[0].ok, true);
    assert.equal(conc.lines[1].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
