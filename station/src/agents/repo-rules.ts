// The hook that tells a session a repository's rules (its AGENTS.md or CLAUDE.md files) as its tools first touch the
// repository (./repo-rules-hook.mjs), as Claude Code, Codex and Antigravity CLI run it: none reads them all below where
// it was started up (Claude Code as its Read tool opens a file there; Antigravity CLI only AGENTS.md there; Codex never),
// and a session starts in its workspace, its clones below it, and often reads them with the shell.
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { platform } from "../platform/index.ts";

export const REPO_RULES_HOOK = fileURLToPath(import.meta.url.endsWith(".ts") ? new URL("../../assets/agents/repo-rules-hook.mjs", import.meta.url) : new URL("./repo-rules-hook.mjs", import.meta.url));
export const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
export const cmdQuoted = (s: string) => `"${s.replaceAll('"', "")}"`;
export const shellQuote = (s: string, os: string = platform.os) => (os === "windows" ? cmdQuoted(s) : quoted(s));

/// The Node a hook's command names, which must be there for as long as the agent's process given the command runs, an
/// update of the station later too: the release's own, beside the hook's file where the release is (<app>/station/ the
/// file, <app>/node the Node: a link to node/v<version> made by cloud/src/install.ts, a copy by install-windows.ts,
/// where the launcher finds it), which an update puts the next release's in the place of. Not process.execPath there:
/// that is what the link led to as the station started (node/v<version>/bin/node), which the installer prunes once a
/// release runs on another version, so a Claude Code or Codex process started before kept a command whose Node was
/// gone, and its hooks failed unseen (`|| true`) from then on. A checkout and the tests have no Node beside them and
/// run the hook on their own.
export function hookNode(file: string, has: (path: string) => boolean = existsSync): string {
  // Where each installer puts it: bin/node, and on Windows node.exe; whichever is there.
  const node = join(dirname(dirname(file)), "node");
  return [join(node, "bin", "node"), join(node, "node.exe")].find((own) => has(own)) ?? process.execPath; // sync: two stats at most as the module loads, before the station serves
}

/// The hooks `stillfail-station-pion` runs itself, told by the same file as its first argument
/// (pion/station-host/host_main/src/hooks_tui.pion).
const NATIVE_HOOKS = ["repo-rules-hook.mjs", "subagent-hook.mjs"];

/// The release's own program for a hook's file, beside it, which an update replaces in place as it does the file; none in
/// a checkout, or for a hook the program does not run. Node takes about ten times its CPU only to start, on every tool call.
export function hookNative(file: string, has: (path: string) => boolean = existsSync): string | undefined {
  if (!NATIVE_HOOKS.includes(basename(file))) return undefined;
  return ["stillfail-station-pion", "stillfail-station-pion.exe"].map((name) => join(dirname(file), name)).find((own) => has(own)); // sync: two stats at most as the module loads, before the station serves
}

/// The programs a hook's command tries in turn: the native one where the release has it, then Node, which reads the same
/// input where the native one could not start (it reads none before that, and ends with 0 once it ran).
const hookPrograms = (file: string, has?: (path: string) => boolean) => [hookNative(file, has), hookNode(file, has)].filter((program) => program !== undefined);

/// A hook's file as a command, run by the first of `hookPrograms` that starts, with `args` (failing quietly where the
/// station's files are not, in a sandbox elsewhere). Claude Code and Codex run it in a POSIX shell (Git Bash on Windows):
/// each word in single quotes, so nothing in a path or an argument is the shell's to read.
export const hookCommandIn = (has: ((path: string) => boolean) | undefined, file: string, ...args: string[]) =>
  `${hookPrograms(file, has).map((program) => `${[program, file, ...args].map(quoted).join(" ")} 2>/dev/null`).join(" || ")} || true`;
export const hookCommand = (file: string, ...args: string[]) => hookCommandIn(undefined, file, ...args);
export const REPO_RULES_COMMAND = hookCommand(REPO_RULES_HOOK);

/// A hook's file as Antigravity CLI runs it (`sh -c` on Unix, `cmd /c` on Windows), with `{}` on stdout when the
/// station's files are missing (`call` on Windows keeps `cmd /c` from stripping outer quotes).
export const agyHookCommand = (file: string, os: string = platform.os, has?: (path: string) => boolean) =>
  os === "windows"
    ? `${hookPrograms(file, has).map((program) => `call ${[program, file].map(cmdQuoted).join(" ")} 2>nul`).join(" || ")} || echo {}`
    : `${hookPrograms(file, has).map((program) => `${[program, file].map(quoted).join(" ")} 2>/dev/null`).join(" || ")} || printf '{}'`;
export const AGY_REPO_RULES_COMMAND = agyHookCommand(REPO_RULES_HOOK);

/// The repository rules hook as Antigravity CLI's PostInvocation runs it, after every step of its model: started only
/// while a conversation has rules its PostToolUse queued, each such one marked by a file in `agy-waiting` beside the
/// hook's state (the hook's `tmpdir()`: TMPDIR, else TMP, else TEMP, else /tmp), `{}` without the hook otherwise,
/// answered only once its input was read to the end, as the hook does: a shell gone before that breaks the writer's pipe
/// (EPIPE). `cat` reads it, for the shell's own `read` takes a byte at a time. A mark left by a conversation gone only
/// starts the hook as before. `cmd /c` on Windows starts it every time.
export const agyPostInvocationCommand = (file: string, os: string = platform.os, has?: (path: string) => boolean) =>
  os === "windows"
    ? agyHookCommand(file, os, has)
    : `set -- "\${TMPDIR:-\${TMP:-\${TEMP:-/tmp}}}"/stillfail-repo-rules/agy-waiting/*; if [ -e "$1" ]; then ${agyHookCommand(file, os, has)}; else cat >/dev/null; printf '{}'; fi`;
export const AGY_POST_INVOCATION_COMMAND = agyPostInvocationCommand(REPO_RULES_HOOK);
