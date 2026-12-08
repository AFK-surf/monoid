# Working in `pion/cli` (for agents)

Standalone Pion workspace (`pion.toml`) for `stillfail-cli`, the station's one small native command, multi-call by the
name it is run as (`packages/stillfail_cli`): installed into a station's `jobs/bin` as `stillfail-job` it is the job
command (`packages/job_cli`), and behind `bin/stillfail`, `bin/stillfail.cmd` and `bin/stillfail.ps1` it is `stillfail`
(`packages/main_cli`), each the one implementation on every platform.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a second toolchain pin; the
  `AFK-surf/pion` `std/*` revisions in `pion.toml` follow that pin.
- Depend only on `AFK-surf/pion`'s `std/*` packages. Never on `libstillfail_shell.a`, Node, SQLite, iroh, ghostty-vt,
  `pion/station*/` or `pion/app/`: `scripts/build.sh` refuses a binary past its size and one that links anything but
  the system's (`scripts/native.ts check-win` on Windows).
- `job_cli` speaks the station's `/jobs/notify` and `/jobs/screen` (`station/src/jobs/jobs.ts`, Pion
  `station_jobs`) byte for byte as the shell script it replaced: the same words, exit codes, usage lines and answers
  read by the words they hold. A change to that wire changes both stations and this in one PR.
- `screen` gives the screen back on every way out: the command's end, a failed start, and this process told to stop.
  Every command (`screen`'s, `show`'s, one run with no screen) runs supervised: told to stop, this process gives the
  command a grace period, then asks its tree to end and kills it if it will not, and ends 128 + the signal. On POSIX
  the command stays in the caller's process group, so a signal to that group (the station stopping a job) reaches it
  at once; one sent to `stillfail-job` alone reaches it through the grace period's end.
- On Windows a command named with no extension is looked for with PATHEXT's in each PATH directory before std/proc
  sees it (`win_program`): npm's directory holds a POSIX `npm` script beside `npm.cmd`, and CreateProcess cannot run
  the script.
- On Windows, Git Bash reaches the `.exe` through the two-line `jobs/bin/stillfail-job` trampoline that turns MSYS2's
  argument conversion off; `job_cli::restore_msys_env` gives the caller's own setting back to the commands it runs.

## `stillfail` (`packages/main_cli`)

- `bin/stillfail` stays a script `sh` runs, in a release too: the released desktop apps read it as text for
  `stillfail move <folder>` and run it with `sh`. It keeps `start` (systemd's `KillMode=process` needs the service's main
  process to be `stillfail-station`) and what replaces, moves or removes the release; no other command has a line there.
- `bin/stillfail.cmd uninstall` goes straight to `stillfail.ps1`, whose `function Uninstall` is
  `pion/app/native/station_uninstall.h`'s byte for byte: an uninstall must work with no `stillfail-cli.exe`. Read `%~2`
  only after a `goto` on `%~1`: cmd expands it into the line whatever the `if` before it says.
- What a command is stays in `plan`, with no IO but the `Machine` it is given, so Windows' answers are tested on Linux.
- It becomes the program it names (`become_unix.pion`: `execvp`) or, on Windows, waits for it outside any job object
  (`become_windows.pion`: `_wspawnv`). Never `std/proc` here: its Windows children end with this process and all they
  left running, which would kill the agents' runners a station started by `stillfail start` leaves for the next.
- `STILLFAIL_CLI_APP` and `STILLFAIL_CLI_ARGV0` are the scripts' word to this call alone: taken out of the environment
  before the program runs, or a command an agent runs later would be for the wrong release.
- A command's words, arguments, environment and exit code are held to `scripts/reference-stillfail.sh` by
  `scripts/parity-stillfail.sh`; one meant to change changes there too.

## Verification

- `bash pion/cli/scripts/test.sh`
- `bash pion/cli/scripts/build.sh <target> <out>` (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`)
