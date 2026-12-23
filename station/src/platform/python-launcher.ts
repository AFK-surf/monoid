import { realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, join, posix, win32 } from "node:path";
import { platform, WINDOWS } from "./index.ts";

const absoluteLauncherPath = (path: string, windows: boolean) => windows
  ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path)
  : posix.isAbsolute(path);

/// uv stores its Windows console script uncompressed as __main__.py in the launcher, even when copied to PATH.
/// On Unix, uv uses a Python shebang or quotes the interpreter in an exec line if the path needs it.
export function launcherPython(launcher: string, file: string, entrypoint: string, windows: boolean): string | null {
  if (!launcher.includes(entrypoint)) return null;
  const path = windows ? win32 : posix;
  const header = windows ? /^MZ[\s\S]*?__main__\.py#!([^\r\n\0]+)\r?\n/.exec(launcher) : /^#!([^\r\n]+)\r?\n/.exec(launcher);
  let python = header?.[1];
  if (python === "/bin/sh" && !windows) {
    const quoted = /^#!\/bin\/sh\n'''exec' '([^'\r\n]+)' "\$0" "\$@"\n' '''\n/.exec(launcher);
    python = quoted?.[1];
  }
  if (python === undefined || !(windows ? /^python\.exe$/i : /^python(?:3(?:\.\d+)?)?$/).test(path.basename(python))) return null;
  if (absoluteLauncherPath(python, windows)) return python;
  return windows && !/^[\\/]|^[a-z]:/i.test(python) ? path.join(path.dirname(file), python) : null;
}

/// Find the Python interpreter in the console script's virtual environment.
export async function findLauncherPython(
  command: string,
  env: Record<string, string>,
  entrypoint: string,
  readBoundedRegularFile: (path: string, maxBytes: number) => Promise<string | null>,
): Promise<string | null> {
  const windows = WINDOWS;
  let launcher: string;
  if (/[\\/]/.test(command)) {
    if (!absoluteLauncherPath(command, windows)) return null;
    const resolved = await realpath(command).catch(() => null);
    if (resolved === null) return null;
    const entry = await stat(resolved).catch(() => null);
    if (!entry?.isFile() || (!windows && (entry.mode & 0o111) === 0)) return null;
    launcher = resolved;
  } else {
    // A relative PATH entry could resolve differently in the runner's workspace.
    const pathKey = Object.keys(env).find((key) => windows ? key.toUpperCase() === "PATH" : key === "PATH");
    if (pathKey === undefined) return null;
    const dirs = env[pathKey]!.split(delimiter);
    const relative = dirs.findIndex((dir) => !absoluteLauncherPath(dir, windows));
    const search = relative < 0 ? env : { ...env, [pathKey]: dirs.slice(0, relative).join(delimiter) };
    if (relative === 0) return null;
    const found = await platform.findCommandSoon(command, search);
    if (found === null) return null;
    launcher = found.real;
  }
  // uv's Windows launchers are about 50 KiB. Bound the read even for a custom executable on PATH.
  const script = await readBoundedRegularFile(launcher, windows ? 1 << 20 : 4096);
  if (script === null) return null;
  const python = launcherPython(script, launcher, entrypoint, windows);
  if (python === null || basename(dirname(python)).toLowerCase() !== (windows ? "scripts" : "bin")) return null;
  const [interpreter, configuration] = await Promise.all([
    stat(python).catch(() => null),
    stat(join(dirname(python), "..", "pyvenv.cfg")).catch(() => null),
  ]);
  if (!interpreter?.isFile() || (!windows && (interpreter.mode & 0o111) === 0) || !configuration?.isFile()) return null;
  // Python finds pyvenv.cfg from this path. Resolving Python's own symlink would use the system environment.
  return python;
}
