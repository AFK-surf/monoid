// The command lines Antigravity CLI runs its hooks by, as the station writes them
// (pion/station-main station_drivers `repo_rules.pion` `agy_hook_command`,
// `agy_post_invocation_command`; pion/station-host host_sessions `agy_hooks_test.pion` holds that they are written).
const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const cmdQuoted = (word: string) => `"${word.replaceAll('"', "")}"`;

/// A native `stillfail-station-pion` hook subcommand, with `{}` on stdout when unavailable.
export const agyHookCommand = (exe: string, subcommand: string, os = process.platform === "win32" ? "windows" : "unix") =>
  os === "windows"
    ? `call ${cmdQuoted(exe)} ${cmdQuoted(subcommand)} 2>nul || echo {}`
    : `${quoted(exe)} ${quoted(subcommand)} 2>/dev/null || printf '{}'`;

/// The repository rules hook after every step of its model: started only while a conversation has rules queued.
export const agyPostInvocationCommand = (exe: string, subcommand: string) =>
  `set -- "\${TMPDIR:-\${TMP:-\${TEMP:-/tmp}}}"/stillfail-repo-rules/agy-waiting/*; if [ -e "$1" ]; then ${agyHookCommand(exe, subcommand, "unix")}; else cat >/dev/null; printf '{}'; fi`;
