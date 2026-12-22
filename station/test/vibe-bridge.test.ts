import { execFile as execFileCb, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const script = fileURLToPath(new URL("./vibe-bridge.py", import.meta.url));
const python = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0 ? "python3" : null;

test(
  "vibe-bridge.py unit tests",
  { skip: python === null ? "python3 not available on this platform" : false },
  async () => {
    await execFile(python!, ["-I", "-B", script], { encoding: "utf8" });
  },
);
