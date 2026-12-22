// The CLI a desktop app keeps for itself (Codex.app's, Claude Desktop's), for a machine with no `codex` or `claude` on
// its PATH (Pion: host_upkeep desktop_apps.pion). Asked only after PATH, the user's shell's and Windows' saved one found
// nothing, and always answered as the absolute path of a file that can be run: that path is what is run, and the app's
// directory never goes on PATH, where the updater would take the app's own files for a runtime it may change. An app
// with no such file, or the transcripts an app left in ~/.codex or ~/.claude, is no CLI.
// Windows' packaged apps (Program Files\WindowsApps) are not looked at: their directory is closed to other programs.
import { readdir, stat } from "node:fs/promises";
import { withShellCommand } from "../ops/shell-path.ts";
import { type Env, platform } from "../platform/index.ts";

export type DesktopRuntime = "claude" | "codex";

/// What the lookup reads of the machine: which it is (platform.os), a directory's names ([] where there is none), and
/// whether a path is a regular file that can be run.
export type DesktopDeps = {
  os: string;
  list: (dir: string) => Promise<string[]>;
  runs: (path: string) => Promise<boolean>;
};

/// The most versions, and builds of one version, looked at.
export const VERSIONS_MOST = 32;
export const BUILDS_MOST = 16;

/// This machine's.
export const machineDeps: DesktopDeps = {
  os: platform.os,
  list: (dir) => readdir(dir).catch(() => []),
  runs: async (path) => {
    const st = await stat(path).catch(() => null);
    return st !== null && st.isFile() && (platform.os === "windows" || (st.mode & 0o111) !== 0);
  },
};

/// 2.1.12 after 2.1.4: part by part as numbers (of any length), a part that is no number before any that is.
export function compareVersions(a: string, b: string): number {
  const [xs, ys] = [a.split("."), b.split(".")];
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const [x, y] = [xs[i], ys[i]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const [xn, yn] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xn !== yn) return xn ? 1 : -1;
    const [p, q] = xn ? [BigInt(x), BigInt(y)] : [x, y];
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/// The newest `most` of `names`, newest first; hidden ones (.DS_Store) left out.
const newest = (names: string[], most: number) => names.filter((n) => n !== "" && !n.startsWith(".")).sort((a, b) => compareVersions(b, a)).slice(0, most);

async function claudeOnMac(root: string, deps: DesktopDeps): Promise<string | null> {
  for (const version of newest(await deps.list(root), VERSIONS_MOST)) {
    const dir = `${root}/${version}`;
    for (const build of newest(await deps.list(dir), BUILDS_MOST)) {
      const bin = `${dir}/${build}/claude.app/Contents/MacOS/claude`;
      if (await deps.runs(bin)) return bin;
    }
    if (await deps.runs(`${dir}/claude`)) return `${dir}/claude`;
  }
  return null;
}

async function claudeOnWindows(root: string, deps: DesktopDeps): Promise<string | null> {
  for (const version of newest(await deps.list(root), VERSIONS_MOST)) {
    const bin = `${root}\\${version}\\claude.exe`;
    if (await deps.runs(bin)) return bin;
  }
  return null;
}

/// The `claude` or `codex` a desktop app on this machine brings; null on Linux, or where no app has one that can be run.
export async function resolveDesktopCli(runtime: DesktopRuntime, env: Env, deps: DesktopDeps = machineDeps): Promise<string | null> {
  if (deps.os === "macos") {
    const home = env.HOME ?? "";
    if (runtime === "codex") {
      const app = "/Applications/Codex.app/Contents/Resources/codex";
      if (await deps.runs(app)) return app;
      return home.startsWith("/") && (await deps.runs(home + app)) ? home + app : null;
    }
    if (!home.startsWith("/")) return null;
    for (const app of ["Claude", "Claude-3p"]) {
      const found = await claudeOnMac(`${home}/Library/Application Support/${app}/claude-code`, deps);
      if (found !== null) return found;
    }
    return null;
  }
  if (deps.os === "windows") {
    // (its variables' names in whatever case an environment copied from process.env has them)
    const value = (name: string) => env[Object.keys(env).find((k) => k.toUpperCase() === name) ?? name] ?? "";
    if (runtime === "codex") {
      const local = value("LOCALAPPDATA");
      const bin = `${local}\\Programs\\OpenAI\\Codex\\bin\\codex.exe`;
      return local !== "" && (await deps.runs(bin)) ? bin : null;
    }
    const roaming = value("APPDATA");
    if (roaming === "") return null;
    for (const app of ["Claude", "Claude-3p"]) {
      const found = await claudeOnWindows(`${roaming}\\${app}\\claude-code`, deps);
      if (found !== null) return found;
    }
  }
  return null;
}

/// What `command` is started as with `env`: itself, but a bare `claude` or `codex` that no PATH has (`withShellCommand`)
/// is the desktop app's, by its path, where one brings it. `env` is left as it is.
export async function resolveCommandOrDesktop(command: string, env: Env, deps: DesktopDeps = machineDeps): Promise<string> {
  if ((command !== "claude" && command !== "codex") || (deps.os !== "macos" && deps.os !== "windows")) return command;
  if ((await platform.findCommandSoon(command, await withShellCommand(command, env))) !== null) return command;
  return (await resolveDesktopCli(command, env, deps)) ?? command;
}
