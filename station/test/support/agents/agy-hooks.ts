// The command lines Antigravity CLI runs its hooks by, as the station writes them for a hook with no program of its own
// beside it: run on Node (pion/station-main station_drivers `repo_rules.pion` `agy_hook_command`,
// `agy_post_invocation_command`; pion/station-host host_sessions `agy_hooks_test.pion` holds that they are written).
const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const cmdQuoted = (word: string) => `"${word.replaceAll('"', "")}"`;

/// A hook's file, with `{}` on stdout when it is missing.
export const agyHookCommand = (file: string, os = process.platform === "win32" ? "windows" : "unix") =>
  os === "windows"
    ? `call ${cmdQuoted(process.execPath)} ${cmdQuoted(file)} 2>nul || echo {}`
    : `${quoted(process.execPath)} ${quoted(file)} 2>/dev/null || printf '{}'`;

/// The repository rules hook after every step of its model: started only while a conversation has rules queued.
export const agyPostInvocationCommand = (file: string) =>
  `set -- "\${TMPDIR:-\${TMP:-\${TEMP:-/tmp}}}"/stillfail-repo-rules/agy-waiting/*; if [ -e "$1" ]; then ${agyHookCommand(file, "unix")}; else cat >/dev/null; printf '{}'; fi`;
