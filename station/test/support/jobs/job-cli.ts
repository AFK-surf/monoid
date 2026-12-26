// `stillfail-job` where a station's jobs find it, and Git Bash as a station finds it: what a test of the command itself
// needs of a station (pion/station-main `station_jobs` `install_job_command`, whose own tests hold it to these files).
import { copyFileSync, chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";

/// What Git Bash runs for `stillfail-job` on Windows: byte for byte `station_jobs` `JOB_TRAMPOLINE`
/// (job-cli.test.ts holds the two alike).
export const JOB_TRAMPOLINE = `#!/bin/sh
STILLFAIL_JOB_MSYS2_ARG_CONV_EXCL="\${MSYS2_ARG_CONV_EXCL-}" MSYS2_ARG_CONV_EXCL='*' exec "\${0}.exe" "$@"
`;

/// `cli` in `bin` under the name jobs run: on Windows `stillfail-job.exe`, and the trampoline beside it for Git Bash.
export function installJobCli(bin: string, cli: string, windows: boolean): void {
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "stillfail-job");
  copyFileSync(cli, windows ? `${path}.exe` : path);
  chmodSync(windows ? `${path}.exe` : path, 0o755);
  if (windows) writeFileSync(path, JOB_TRAMPOLINE, { mode: 0o755 });
}

const there = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/// Git's sh: CLAUDE_CODE_GIT_BASH_PATH, else beside a git.exe on PATH, else where Git installs by default; never
/// System32's bash (WSL's, another machine's files).
export function gitBash(env: NodeJS.ProcessEnv = process.env): string {
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  const found = [
    env.CLAUDE_CODE_GIT_BASH_PATH ?? "",
    ...path
      .split(win32.delimiter)
      .filter((dir) => dir !== "" && !/\\system32\\?$/i.test(dir) && there(win32.join(dir, "git.exe")))
      .map((dir) => win32.join(win32.dirname(dir), "bin", "sh.exe")),
    ...[env.ProgramFiles, env["ProgramFiles(x86)"]].flatMap((root) => (root ? [win32.join(root, "Git", "bin", "sh.exe")] : [])),
  ].find((at) => at !== "" && there(at));
  if (found === undefined) throw new Error("no Git Bash: install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH");
  return found;
}
