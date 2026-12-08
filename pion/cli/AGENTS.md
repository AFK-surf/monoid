# Working in `pion/cli` (for agents)

Standalone Pion workspace (`pion.toml`) for `stillfail-cli`, the station's one small native command, multi-call by the
name it is run as (`packages/stillfail_cli`): installed into a station's `jobs/bin` as `stillfail-job` it is the job
command (`packages/job_cli`), the one implementation on every platform.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a second toolchain pin; the
  `AFK-surf/pion` `std/*` revisions in `pion.toml` follow that pin.
- Depend only on `AFK-surf/pion`'s `std/*` packages. Never on `libstillfail_shell.a`, Node, SQLite, iroh, ghostty-vt,
  `pion/station*/` or `pion/app/`: the binary stays a few hundred KB at most and `scripts/build.sh` refuses one that
  links anything but the system's (`scripts/native.ts check-win` on Windows).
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

## Verification

- `bash pion/cli/scripts/test.sh`
- `bash pion/cli/scripts/build.sh <target> <out>` (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`)
