// Node buffers TAP in file order. A stuck first file must not hide the others.
import "../../../../station/test/setup-env.mjs";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";

const dir = process.env.STILLFAIL_TEST_HUNG;
if (dir && process.env.NODE_TEST_CONTEXT === "child-v8") {
  const file = relative(process.cwd(), realpathSync(process.argv[1]));
  const start = performance.now();
  // Linux /proc/stat field 22 identifies this process even if the PID is reused.
  const born = readFileSync("/proc/self/stat", "utf8").split(") ").at(-1).split(" ")[19];
  const log = (event) => appendFileSync(`${dir}/files`, JSON.stringify({
    event, file, ready: process.listenerCount("SIGUSR2") > 0, pid: process.pid, runner: process.ppid, born, ms: Math.round(performance.now() - start),
  }) + "\n");
  log("start");
  process.on("exit", () => log("end"));
}
