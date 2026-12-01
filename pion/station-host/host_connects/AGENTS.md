# host_connects

Flat vertical Actor package for station connects (Slack, Feishu, group IM, Comma),
Browser / `sign_in` MCP tools + Farview process lifecycle, Drive chunked transfers
and directory watching, Screens enumeration, and member PTY Terminals.

## Rules

- Keep protocol wire types in `src/schema.pion` with `// @json(...)` annotations
  and regenerate `src/schema_codec_gen.pion` with `pion/tools/codecgen`.
- Never depend on `pion/station-main/`.
- Fatal auth errors (`invalid_auth`, `token_revoked`, `account_inactive`,
  `not_authed`, Feishu auth codes) stop reconnect immediately (`StoppedAuth`)
  rather than looping.
- Drive file operations traverse component-by-component with `openat` + `O_NOFOLLOW`
  from a pinned root descriptor and reject `..`, NUL, absolute paths, and symlink
  escapes.
- Terminal view streams parse the streaming head `{terminal:{cols,rows}}` before
  request EOF and forward stdin/resize/stdout through `host_runtime::Stream` and
  `host_runtime::CancelToken`.

## Checks

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check --pkg pion/station-host/host_connects --out pion/station-host/host_connects/src/schema_codec_gen.pion
"$PIONC" fmt --check pion/station-host/host_connects
"$PIONC" check --json pion/station-host/host_connects
"$PIONC" test --json pion/station-host/host_connects
```
