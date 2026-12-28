// A model server that a station starts on Windows, in real processes, in a scheduled task as the installer has the
// station: nobody can leave the job that is in. Adding an account on that server answers, and the server and its runner
// go on, the process the station started for them gone.
// Usage: node pion/station-host/tests/windows_model_server.mjs <stillfail-station-pion.exe> <stillfail-runner.exe>
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { end, inTask, launcher, processes, program, within } from "./windows_station.mjs";

const { args: [binary, runner], passed } = await inTask();
assert.ok(binary && runner, "usage: windows_model_server.mjs <stillfail-station-pion.exe> <stillfail-runner.exe>");

// llama.cpp's server as the station asks it: whether it is up, and its models.
const SERVER = String.raw`
using System; using System.IO; using System.Net; using System.Net.Sockets; using System.Text;
class Server {
  static void Main(string[] a) {
    TcpListener l = new TcpListener(IPAddress.Loopback, int.Parse(a[Array.IndexOf(a, "--port") + 1]));
    l.Start();
    byte[] body = Encoding.ASCII.GetBytes("{\"status\":\"ok\",\"object\":\"list\",\"data\":[{\"id\":\"fixture-model\",\"object\":\"model\"}]}");
    byte[] head = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + body.Length + "\r\nConnection: close\r\n\r\n");
    for (;;) {
      using (TcpClient c = l.AcceptTcpClient()) try {
        NetworkStream s = c.GetStream(); StreamReader r = new StreamReader(s); string line;
        while (!string.IsNullOrEmpty(line = r.ReadLine())) { }
        s.Write(head, 0, head.Length); s.Write(body, 0, body.Length);
      } catch (IOException) { }
    }
  }
}`;

const root = await mkdtemp(join(tmpdir(), "host-model-"));
const bin = join(root, "bin");
const data = join(root, "data");
await mkdir(bin);
await mkdir(data);
// (the station looks for it under the name it has on Unix)
await copyFile(program(bin, "server", SERVER), join(bin, "llama-server"));
await writeFile(join(data, "BUILD"), "");
await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles: [] }));

const stations = launcher(binary);
const path = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
const dir = join(data, "run", "model-runners");
const kept = async () => {
  const file = (await readdir(dir).catch(() => [])).find((f) => f.startsWith("model-") && f.endsWith(".json"));
  return file && JSON.parse(await readFile(join(dir, file), "utf8"));
};
try {
  await within(async () => {
    const station = await stations.start(data, [47743, 47744], { [path]: `${bin};${process.env.PATH}`, STILLFAIL_RUNNER: runner, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1" });
    assert.ok(station.child.pid, "the station runs");
    // (the port app.json names is the launcher's, which carries what comes to it on to this one)
    const { serving, port } = await station.next("serving");
    assert.equal(serving, "admin");
    const door = JSON.parse(await readFile(join(data, "run", "app.json"), "utf8"));
    const from = performance.now();
    const answer = await fetch(`http://127.0.0.1:${port}/app/profiles`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${door.token}` },
      body: JSON.stringify({ label: "llama.cpp", runtime: "claude", access: { kind: "api-provider", provider: "llama-cpp" } }),
    });
    const said = await answer.text();
    assert.ok(answer.ok, `POST /profiles: ${answer.status} ${said}`);
    console.log(`windows_model_server: an account on it (${Math.round(performance.now() - from)} ms)`);

    const own = await kept();
    const all = processes(runner);
    assert.ok(all.has(own.runner), "its runner runs on");
    assert.ok(all.has(own.pid), "the server runs on");
    // It is over before the runner says it is ready. Windows may list it a moment longer, so Windows itself is asked; or
    // may have given its pid to another process by now, so only this station's own child of the runner's program is it.
    const runnerProc = all.get(own.runner);
    const parent = all.get(runnerProc.ppid);
    if (parent && parent.ppid === station.child.pid && basename(parent.command).toLowerCase() === basename(runnerProc.command).toLowerCase()) {
      assert.throws(() => process.kill(runnerProc.ppid, 0), { code: "ESRCH" }, "the process the station started is gone");
    }
    const at = own.args[own.args.indexOf("--port") + 1];
    assert.equal((await fetch(`http://127.0.0.1:${at}/health`)).status, 200);
  });
  console.log("windows_model_server: ok");
} catch (e) {
  const own = await kept().catch((e) => e.message);
  const all = processes(runner);
  // (whatever has the pid of the runner's parent, by any name)
  const ppid = all.get(own?.runner)?.ppid;
  console.log(`  runner ${JSON.stringify(own)}\n  processes ${JSON.stringify([...all.values()].filter((p) => p.pid === ppid || /stillfail|llama/.test(p.command)))}`);
  throw e;
} finally {
  await stations.close();
  const own = await kept().catch(() => null);
  if (own) await within((late) => end(runner, [own.runner, own.pid], late));
  await rm(root, { recursive: true, force: true }).catch((e) => console.log(`left ${root}: ${e.message}`));
}
await passed();
