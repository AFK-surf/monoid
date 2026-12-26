// Locate or install a Python + pyatv runtime environment under <data>/tools/airplay-venv.
import { type ChildProcess, spawn } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { wall } from "../../ops/fibers.ts";
import { platform } from "../../platform/index.ts";
import { AirPlayError, type AirPlayEnvStatus } from "./types.ts";

const PYATV_SPEC = "pyatv>=0.16,<0.17";
const PROBE_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

export function airplayVenvDir(dataDir: string): string {
  return join(dataDir, "tools", "airplay-venv");
}

export function airplayVenvPython(dataDir: string): string {
  const dir = airplayVenvDir(dataDir);
  return platform.os === "windows" ? join(dir, "Scripts", "python.exe") : join(dir, "bin", "python");
}

function collectLimited(chunks: Buffer[], bytes: { n: number }, chunk: Buffer): void {
  const left = MAX_OUTPUT_BYTES - bytes.n;
  if (left <= 0) return;
  if (chunk.length <= left) {
    chunks.push(chunk);
    bytes.n += chunk.length;
  } else {
    chunks.push(chunk.subarray(0, left));
    bytes.n = MAX_OUTPUT_BYTES;
  }
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (platform.os !== "windows" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child if process-group signaling fails.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore if already gone
  }
}

function runCommand(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: platform.os !== "windows" });
    } catch (err) {
      reject(err);
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { n: 0 };
    const stderrBytes = { n: 0 };
    let settled = false;
    let stop = () => {};
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      stop();
      fn();
    };
    // timer: bound external python/uv probe or installation subprocess
    stop = wall.after(timeoutMs, () => {
      killProcessGroup(child, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish(() => reject(new AirPlayError("install_timeout", `${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`)));
    });
    child.stdout?.on("data", (chunk: Buffer) => collectLimited(stdoutChunks, stdoutBytes, chunk));
    child.stderr?.on("data", (chunk: Buffer) => collectLimited(stderrChunks, stderrBytes, chunk));
    child.once("error", (err) => {
      finish(() => reject(err));
    });
    child.once("close", (code) => {
      finish(() => {
        resolve({
          code: code ?? -1,
          stdout: Buffer.concat(stdoutChunks, stdoutBytes.n).toString("utf8").trim(),
          stderr: Buffer.concat(stderrChunks, stderrBytes.n).toString("utf8").trim(),
        });
      });
    });
  });
}

async function probePyatv(pythonBin: string): Promise<string | null> {
  try {
    const res = await runCommand(pythonBin, ["-c", "import pyatv, pyatv.const; print(pyatv.const.__version__)"], PROBE_TIMEOUT_MS);
    return res.code === 0 && res.stdout !== "" ? res.stdout.split(/\r?\n/)[0]!.trim() : null;
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function detectAirPlayEnv(dataDir: string): Promise<AirPlayEnvStatus> {
  const venvPy = airplayVenvPython(dataDir);
  if (await exists(venvPy)) {
    const ver = await probePyatv(venvPy);
    if (ver !== null) return { ready: true, python: venvPy, pyatvVersion: ver };
  }
  const candidates = platform.os === "windows" ? ["python", "python3"] : ["python3", "python"];
  let foundPython: string | null = null;
  for (const bin of candidates) {
    try {
      const check = await runCommand(bin, ["-c", "import sys; print(sys.executable)"], PROBE_TIMEOUT_MS);
      if (check.code === 0 && check.stdout !== "") {
        const candidatePython = check.stdout.split(/\r?\n/)[0]!.trim();
        if (candidatePython !== "") {
          foundPython ??= candidatePython;
          const ver = await probePyatv(candidatePython);
          if (ver !== null) return { ready: true, python: candidatePython, pyatvVersion: ver };
        }
      }
    } catch {
      // candidate not available
    }
  }
  return {
    ready: false,
    python: foundPython,
    pyatvVersion: null,
    error: foundPython === null
      ? "Python 3.9+ was not found on this station"
      : "pyatv is not installed on this station",
  };
}

const installing = new Map<string, Promise<{ ok: true; pyatvVersion: string; python: string }>>();

export function installAirPlayEnv(
  dataDir: string,
  opts?: { timeoutMs?: number },
): Promise<{ ok: true; pyatvVersion: string; python: string }> {
  const key = resolvePath(dataDir);
  const existing = installing.get(key);
  if (existing !== undefined) return existing;
  const run = doInstall(dataDir, opts?.timeoutMs ?? INSTALL_TIMEOUT_MS).finally(() => {
    installing.delete(key);
  });
  installing.set(key, run);
  return run;
}

async function runInstallStep(cmd: string, args: string[], timeoutMs: number, label: string): Promise<void> {
  let res: { code: number; stdout: string; stderr: string };
  try {
    res = await runCommand(cmd, args, timeoutMs);
  } catch (err) {
    if (err instanceof AirPlayError) throw err;
    throw new AirPlayError("install_failed", `${label} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.code !== 0) {
    throw new AirPlayError("install_failed", `${label} failed: ${res.stderr || res.stdout}`);
  }
}

async function doInstall(dataDir: string, timeoutMs: number): Promise<{ ok: true; pyatvVersion: string; python: string }> {
  const venvDir = airplayVenvDir(dataDir);
  const venvPy = airplayVenvPython(dataDir);
  try {
    await mkdir(dirname(venvDir), { recursive: true });
  } catch (err) {
    throw new AirPlayError("install_failed", `cannot create the station's tools directory: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Prefer uv when installed (much faster venv + pip install).
  let hasUv = false;
  try {
    const uvCheck = await runCommand("uv", ["--version"], PROBE_TIMEOUT_MS);
    hasUv = uvCheck.code === 0;
  } catch {
    // uv unavailable or probe timed out: fall through to python -m venv
  }

  if (hasUv) {
    await runInstallStep("uv", ["venv", venvDir], timeoutMs, "uv venv");
    await runInstallStep("uv", ["pip", "install", "--python", venvPy, PYATV_SPEC], timeoutMs, "uv pip install");
  } else {
    const pyBin = platform.os === "windows" ? "python" : "python3";
    await runInstallStep(pyBin, ["-m", "venv", venvDir], timeoutMs, `${pyBin} -m venv`);
    await runInstallStep(venvPy, ["-m", "pip", "install", "--upgrade", PYATV_SPEC], timeoutMs, `pip install ${PYATV_SPEC}`);
  }

  const ver = await probePyatv(venvPy);
  if (ver === null) {
    throw new AirPlayError("install_failed", "pyatv installation finished but `import pyatv` failed");
  }
  return { ok: true, pyatvVersion: ver, python: venvPy };
}
