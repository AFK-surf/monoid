# still.fail Helper (for agents)

- One Helper serves a product's programs on a person's Mac: every still.fail app and station of theirs shares the copy in
  `~/Library/Application Support/still.fail Helper/`, every monoid one the copy in `monoid Helper/` beside it. The two
  have one identifier and signer, so macOS keeps one set of grants for them: find and start one by its full path, never
  by its bundle identifier, and never quit or replace the other product's. No client owns
  it: none quits it, removes its files or restarts it for its own sake, and what one opened (a view, QCC, a watch) goes
  with its own connection alone. No station ends the shared one, not even one that hangs (only an old copy of its own
  under `<data>/helper`): it ends itself once its main thread stands still (`Pulse.swift`), and until then whoever needs
  a view uses its own copy, and QCC's start fails with words that say to try again.
- Clients older and newer than the Helper connect to it: never change or drop an op or an event's field a shipped client
  uses (`station/src/helper/`, `pion/station-host/host_connects/src/helper.pion`,
  `pion/app/packages/sfskydive_native/native/helper_client_apple.m`). Add a new one; a client asks what a Helper can do
  before it uses it.
- A view or QCC asked while it is about to start again is refused with `restart` and its `pid`: the client waits for
  another pid (the one going answers until it goes) and asks again, a bounded number of times. Any other refusal is said
  to the person and asked again only as they try again.
- A changed Helper raises `CFBundleVersion` (`scripts/helper-version.ts`): the highest version stays, and is never put in
  the place of a running one that serves somebody.
- What asks the Helper to run a program is checked by its connection's audit token, never by its token file or its path:
  only a Mac app this team signed starts QCC, and only a SkydiveHost this team signed is started. Every user process can
  read the token, and what the Helper starts has its grants.
- A served connection is ended and closed by its `Channel` alone (`end`, `close`), never by its descriptor: another
  thread may still hold the channel, and the number is soon another connection's.
- Its identifier, team and entitlements are the same whoever signs it (`.github/sign-station.sh`,
  `pion/app/scripts/mac-app.sh`): another requirement is another program to macOS, and every grant is asked again.
- `control` is input that reaches every app. From macOS 27.3 a person may allow it for chosen apps alone, and
  `AXIsProcessTrusted` says yes to that too: ask `Control.now()` only, and say the narrower one as `controlChosen`.
- Nothing asks macOS for a grant unless a person asked for what needs it (a press in the app, a view opened).
- Its Swift tests run one at a time (`node scripts/helper-tests.ts`, on a Mac; `helper-tests` runs them): they wait on
  threads, and side by side on a Mac of few cores they hold every thread that what they wait for needs. A test that
  takes 60 s is ended and fails.
