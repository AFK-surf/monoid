# Working on CI (for agents)

- `workflows/pipeline.yml` is the one for pushes: its plan (`scripts/plan.sh`) decides from the paths changed which
  checks run and, on main, what is deployed (the beta of each part); `scripts/plan-covers.ts` checks that every file a
  deployed part is built from deploys it. `contributions` runs forks' pull requests on GitHub's runners with no
  secrets; never give pipeline a fork's trigger.
- A pull request merges once its own checks passed (`gh pr merge --squash`), no queue before it. What a branch's
  pushes leave out, the mbui app's tests and mbui's own at 120, 60, 24 and 7 frames a second, runs on main (`workflows/mbui-ci.yml` on push; `workflows/mbui-check.yml` runs only its 5 cache-warming build jobs on main push so branch `check-mbui` stays warm, and runs the full test/rates/switches suite every 6 hours plus its daily one-process schedule now that all betas ship `STILLFAIL_UI=pion`, while branches and `release/*` still call it via `pipeline.yml`'s `check-mbui`); a branch runs at 120, 60 and 24 only the test files it changed of sfapp and of the small packages (sfpages, settings,
  gallery, player, sfgraphic) (`rates-changed`; the user, 2026-11-14:
  「PR 上也跑改到文件的帧率检查」, after four pull requests' own changed tests went red at a rate on main). Red on main
  holds no one back and is mended forward by whoever brought it, never rolled back: the run's
  `rates-said` says what merged since the last run that went through, the likeliest first (`scripts/rates-said.sh`).
- Push-triggered workflows use `branches: ["**"]` (or an explicit branch list) so force-pushing the `deployed/beta` tag never re-runs CI. `workflows/cache-prune.yml` runs on its 15-minute schedule and manual dispatch (no `workflow_run` fan-out). To stay under `GITHUB_TOKEN`'s 1,000 req/hr REST limit, CI lookups prefer git or the separate GraphQL quota over REST, REST wait loops poll at a deadline-clamped 15 s cadence and skip `/artifacts` while queued, and rolling check caches save only when their contents change.
- Every job says `timeout-minutes`, 5 at most, except the limits listed in `scripts/ci-timeouts.py`'s `LONGER`.
  Those allow 10 minutes, except `prebuild.yml`'s `build` job, which allows 15. Cold Windows shell builds take around
  540 seconds and can exceed 10 minutes with setup and packaging. Pion workflows (`pion-station.yml`,
  `pion-station-main.yml`, `pion-ui.yml`, `mbui-sync-invar.yml`) are capped at 3 minutes (`PION_LIMIT` in
  `scripts/ci-timeouts.py`) and emit a `::warning title=CI duration > 60s::` summary step (`if: always()`). Other jobs that need longer are made faster,
  never finished over several pushes or reruns: a branch's
  mbui-check run cut before its programs were all built keeps none of the units it compiled (test.sh's
  `MBUI_BUILT_MARK`), and main's store keeps what its runs used for two hours on app-build, one hour on secondary
  stores, and three hours on cut runs. Minutes are whole (the runner cut a
  step's 3.8 at 3): a step that
  must end some seconds before its job, for the caches saved after it, runs under `scripts/with-timeout.sh`
  `@$((JOB_END - 35))` (by what follows it: mbui-check's 25, its app build's 35 on a branch and 25 on main or release/*, its replay build's 35 on branches and main, 25 on release/*), JOB_END written by the
  job's first step, less its 5 s of setting up (preview's ios and windows 8). The units' stores of GitHub's Linux and iOS (`xcode-27`)
  images are keyed by their compiler (`IMG`, `cc` and 12 hex digits of clang, its `--version` and the C standard headers it
  preprocesses — plus the SDK build version on iOS — not `linux-libc-dev`'s version or `ImageVersion`): two compilers in
  turn kept only the last run's units in one, while multiple runner images carrying the same clang and headers tore main's
  store apart and left a push's image's units hours behind main's.
- Jobs that build or test the Pion station keep pionc's CAS (`~/.cache/pion/cas`) per job slot (`pion-cas-v2-*`) and
  share station `pion.lock` checkouts (`~/.cache/pion/git`) once across slots (`pion-station-git-v1-*`) through
  `actions/pion-cas`: restored before the build, saved after it on main alone (the
  repository's Actions cache is full, and a branch's entries were evicted within minutes) with its `reserve` seconds left
  before `JOB_END`, one CAS slot per job (two jobs saving one key keep only the first's), skipped on
  self-hosted runners, whose disk keeps it. The full Pion station's real-process closed loop
  (`station/side/pion-station-sessions-host-e2e.test.ts`) is a step of `check-base` (`scripts/check.sh` part station,
  `g3_paths`; `test/g3-gate-plan.test.ts`), not a job of its own.
- Use GitHub's standard `ubuntu-24.04` runners for Linux CI; do not use paid runners. The pipeline plans only
  missing native parts. `natives-build` splits heavy independent Rust builds (`shell-station` and `mesh`) onto separate
  VMs with per-target Cargo target and Zig caches (kept warm on main by `workflows/native-cargo-cache.yml`), and defers Linux readers to `natives-linux-readers` when
  `shell-station` is rebuilt so cold builds stay under 5 minutes. Main publishes the archives by source key. A branch
  stages them in company R2 and uploads per-slot receipt artifacts for the rest of that run. `natives` combines the
  status for the pipeline and Windows preview. `natives-linux-readers`, `natives-win-reader`, and `natives-harness`
  take their static shell from that run when it changed. The reader jobs build the Pion reader (`pion-reader`), the
  opt-in Pion station (`station-pion`) and the tests' harnesses (`pion-harness` for check-core, `station-test-harness` for
  check-base's G3 when plan.sh's `g3` says it runs), keeping pionc's CAS through
  `actions/pion-cas`. Each Rust check shard uses its own GitHub runner and Cargo target. `plan.sh` selects Rust checks when their inputs changed.
- Keep the Apple native jobs and Xcode or simulator tasks on their existing Mac pools. A branch's `check-mac`
  runs on GitHub's `macos-26` (main's too with `vars.MINI1 = 'off'`). A branch plans `natives-mac` only when a
  job uses those parts, `natives-mac-reader` only for `check-mac` and `mac-build`, and `natives-mac-shell-station` /
  `natives-mac-station-pion` only when `station=true`. On main, those four jobs — and
  `workflows/mbui-figure.yml`'s `renderer` and `film`, and `workflows/stable.yml`'s `station-natives-mac` — on the self-hosted Macs put what the store lacks in the store (`native.ts ensure --publish-store`, the `production`
  environment's Cloudflare token), never in the release: `gh release upload` from Shanghai timed out at the job's 5
  minutes. GitHub's `macos-26`, or a run without the token, still uses `--publish`. Android release builds
  and `station-update` use Mini1; Mac app and station release signing use GitHub's `macos-26`.
- A job that needs another job's output says that job's result in its `if:` (`contains(fromJSON('["success","skipped"]'),
  needs.natives.result)`): one cut at its `timeout-minutes` is `cancelled`, not `failure`, and the run is not
  cancelled, so `!cancelled() && !failure()` alone ran nine jobs without the readers (main 44466921858).
- A check that failed and passed on the same commit is never rerun green (the root AGENTS.md): a branch's `gate`, in a
  run attempted again, fails unless every job that failed or was cancelled before failed for GitHub's or the network's
  sake (`scripts/gate-rerun-check.mjs`). The gate also allows a job stopped only by `native.ts`'s exact missing-prebuild
  diagnostic, with no other failure: its build or test never started. Supplying the artifact lets that work start.
  Do not rerun an old commit's main pipeline: it deploys that commit's beta over
  the newer one.
- An artifact uploaded for people to look at (pictures, logs, what moved) says `continue-on-error: true`: a runner's
  connection to GitHub's artifact service reset fails a check that had passed (main acb00686, 2026-11-01; #5157's
  `offscreen`, 2026-11-10). One a later job downloads does not: there the upload's failure is the job's, unless that
  job is skipped without it (monoid's betas, `monoid-upload`'s outcome in the job's outputs) or does without it (mbui-size's measures and what they measure: `record` carries the one before's for a measure
  missing). mbui-size downloads what it measures by `scripts/download-artifact.sh --optional`, `.github/actions/natives`
  downloads branch native receipts by `scripts/download-artifact.sh --merge --allow-empty`, and `workflows/mbui-check.yml`
  stages its 5 test-binary directories via R2 (`scripts/mbui-artifact-handoff.sh`, passing `natives.r2.json` in job
  `outputs.manifest` with actions/download-artifact kept only as an empty-manifest fallback), avoiding
  actions/download-artifact, which once ended 0 with half a zip on the disk (43955196994, 2026-11-16) and can hang
  180 s after completing on Node 24's retried `@actions/http-client` socket (46631707989, 46726962650, 2026-12-01): each zip is
  checked by its size and digest, a cut one taken on by Range, and the directory is there only when all matched zips came whole.
- A release's deltas (`scripts/release-deltas.ts`: the `deltas-<part>` jobs, each waiting for its own part's build
  alone, `put_feed` in `scripts/release.sh`) never fail or hold back a release: what goes wrong is a warning and that
  delta is left out, the feed whole without it. Their time is bounded by `--deadline` inside the job's own 5 minutes;
  a part that needs more is made faster, split (the station's, a job a platform: `--platform`, put's `--merge`) or gets
  fewer bases, not longer (10 bases: the owner, 2026-11-11). All `deltas-*` jobs (`deltas-android`, its `javac`
  `ubuntu-24.04`'s JDK, `deltas-desktop`, `deltas-desktop-win`, `deltas-desktop-win-arm64`, and the station's five platforms) run on `ubuntu-24.04`:
  fast R2 transfers keep them around 53–77 s, whereas running `deltas-station` on `ci-1` stalled 200–304 s downloading
  staged archives over Shanghai international egress.
- Stable (`workflows/stable.yml`) runs from main's head against the release's older checkout: a step that needs newer
  scripts takes them from `$GITHUB_SHA` (`git show`, a sparse checkout). Its station is built into a directory and
  staged; only `station-put` puts it, packages then `station.json` seconds apart, so a run cut before leaves the channel
  as it was. Its native parts come from `station-natives-*`, which build only what neither the release
  `native-artifacts` (10 of a part, hours of main's) nor the store (`natives/`: main's `natives-store`, after its natives
  jobs; readers kept 14 days, `scripts/release-prune.ts`) has.
- Stable's apps and web are of `stable.yml`'s `STILLFAIL_UI` (pion, the betas' pure-Pion UI), as `.github/stable-plan.py`'s
  `ui` resolves it for the release: mbui's where the release's checkout cannot build it with no MoonBit (no
  `.github/actions/pion-ui`, #10057, or before #10130's Node fallbacks of `win.sh`'s variant and `apps/mbui/scripts/assets`), each
  job taking `needs.plan.outputs.ui`, never the top-level line. Every app is built
  from the release's checkout (Android and the Mac on Mini1 with `ensure-pionc.sh`'s pionc, Windows with
  `actions/pion-ui`'s, whose CAS slots stable reads and never saves). Its web is the beta's own build, promoted byte for byte:
  `.github/stable-plan.py` and `scripts/promote-web.py` (this workflow's, run over the release's checkout:
  `STILLFAIL_REPO_ROOT`) take main's artifact of that UI (`cloud-web-pion-<sha>` for the
  pure-Pion one, `cloud-web-<sha>` for mbui's; monoid's `monoid-` before it) when there is one, else stable builds its
  own (`stable.yml`'s `mbui-web`, `web=build`).
- Every beta ships the pure-Pion UI (`STILLFAIL_UI=pion`): `pipeline.yml`'s `WEB_UI` (`mbui-web` uses sparse checkout, `actions/node`, and `apps/mbui/scripts/assets`'s Node fallback without MoonBit/pnpm; `mbui-kit` builds `kit-web.sh` in parallel for `monoid-kit`), `DESKTOP_UI` (`desktop-build`
  links it in its bundling step and runs none of mbui's MoonBit prebuild), `WIN_UI` (`desktop-win`, `desktop-win-arm64`:
  no MoonBit installed — `win.sh variant()` reads `mbui.json` via Node — no mbui units or build saved, `setup-bare.exe` cached by exact source hash and shared with `preview.yml`'s `windows`/`windows-arm64`, the posthog core.hbc still saved, which `stable.yml` restores) and `android`, `mbui-testflight.yml`'s
  `ui` (its `tests` then `pion-ui.yml`'s jobs, called, never `mbui-check.yml`'s, which test an app it does not carry; `ui: mbui`
  calls `mbui-check.yml` again) and `preview.yml`'s `LINUX_UI` and `IOS_UI` (its unsigned iOS app, whose CAS slot
  `preview-ios` seeds the TestFlight's `testflight-ios`), each one line back to `mbui`. Their pionc, the lockfiles' checkouts and each
  job's CAS slot come from `actions/pion-ui` (a slot falls back to `pion-ui.yml`'s job building the same library;
  main saves). `preview.yml`'s Windows jobs stay mbui's, keeping warm on main the mbui builds `stable.yml`'s Windows
  apps restore for a release that cannot build the pure-Pion UI.
- `desktop-build` waits for `natives-mac` alone (it uses only the Apple parts, not the Mac's reader, which
  `natives-mac-reader` builds beside it); `desktop` and `monoid-desktop` both wait for `desktop-build` alone and sign
  `mac-unsigned-<sha>` in parallel (with `monoid-desktop-put` offloading monoid Mac deltas to `ubuntu-24.04`), never
  waiting for `natives`' slower Linux build nor the reader's. On main, `api`, `static`, `monoid-*`, `put`, and
  `changelog` deploy directly after their builds without waiting synchronously on `check*` (which already passed in the
  PR `gate` and still run in parallel on main; `done` still waits for `check*` so `deployed/beta` never advances past a
  red main check). The release's upload jobs (`deltas-*`, `desktop`,
  `monoid-desktop`, `monoid-desktop-put`, `monoid-android`, `monoid-desktop-win*`, `put`, `changelog`) take Node
  alone (`.github/actions/node`), no pnpm: `release-put.sh` and `changelog-put.sh` go through Cloudflare's API with the
  token (wrangler only without it). `release-prune` deletes old files after `put` in a job of its own, which neither
  `done` nor `station-update` waits for.
- The Mac's beta never holds back the others' (`put` runs whatever `desktop` and its build, `desktop-build`, came to): its signing waits on Apple's
  notary service, which can take a job's five minutes (2026-11-12, four runs in a row). Nor does Windows' (`desktop-win`, `desktop-win-arm64`): a new MoonBit's cold
  build was cut at its five minutes run after run and held every part's beta back (the user, 2026-11-17). Nor do the
  station's and Android's (`station`, `android`): each hands `put` only what it finished, and one cut at its upload held
  the signed Mac and Windows betas back (main 44147606865, 2026-11-17). A failed or cancelled part leaves its feed as
  it was; it is main's red, and `done` waits for it, so the next run plans it again.
- The Android delta's deflater is part of the format: JZlib's version (`libs/ui/android/jzlib`) and the level and settings
  `Delta.java` deflates with must be what every installed app carries, or what it makes no longer is the release's APK
  (each delta is checked by the Java applier before it is published, so such a change only stops Android's deltas).
- Keep `fetch-depth: 0` and a complete checkout on persistent `macos-ci` workspaces. A shallow job leaves
  `.git/shallow` and sends the next full-depth job through an expensive unshallow. Dedicated shallow pools
  (`quick` and `mbui-render`) use shallow checkouts. On ephemeral hosted runners that need commit history, use a
  shallow actions/checkout@v5 followed by `bash scripts/git-history.sh [--tags] [branch...]` instead of
  `filter: "blob:none"` on actions/checkout (checkout's lazy promisor blob fetch has no retries). Quote `'0'` in
  GitHub Actions expressions because numeric `0` is falsy in `&&` and `||`.
- Windows on ARM64's app (`preview.yml` `windows-arm64`, `pipeline.yml` and `stable.yml` `desktop-win-arm64`) is
  cross-built on `windows-2025` (`MBUI_WIN_ARCH=arm64`, `libs/ui/scripts/win.sh`); its natives (`shell`, `engine`:
  `win32-arm64`) are built natively on `windows-11-arm` by `prebuild.yml`, whose shell tests run there in `windows-natives`.
  Windows on ARM64's station parts (`launcher`, `mesh`, `runner`, `rescue`, `screen`, `shell-station`, `pion-reader`,
  `station-pion`) are cross-built on Linux in `natives-build` as x64's are (`aarch64-pc-windows-gnullvm`, zig's
  `aarch64-windows-gnu`), and a branch that changes the station runs them on `windows-11-arm` in `station-win-arm64` (its tests in `station-win-arm64-tests` and `station-win-arm64-installer`: a PowerShell takes 20-30 s to start there). A
  new target's first shell-station and mesh, cold, take longer than a branch job's 5 minutes, and a branch's warmed
  Cargo cache is evicted within minutes: its archives were built once elsewhere and put in `native-artifacts` by key, as
  main's `--publish` puts them, so natives-build plans only what changes after. Its build
  (mbui's out/win-arm64 and out/mbc/win-arm64, made by the build) and units (`mbui-win-arm64-store-*`) never share x64's: the target is in `CL`, which neither
  moon's nor mbc's keys see, so an x64 object would pass for an ARM64 one.
