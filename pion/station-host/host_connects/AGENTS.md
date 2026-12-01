# host_connects

Flat vertical Actor package for station connects (Slack, Feishu, group IM, Comma),
Browser / `sign_in` MCP tools + Farview process lifecycle, Drive chunked transfers
and directory watching, Screens enumeration, and member PTY Terminals.

## Rules

- Keep protocol wire types split across `proto/*/src/schema.pion` with
  `// @json(...)` annotations so every generated `schema_codec_gen.pion` stays
  `<= 800` lines and passes `pion/tools/codecgen` `check`.
- Never depend on `pion/station-main/`.
- Fatal auth errors (`invalid_auth`, `token_revoked`, `account_inactive`,
  `not_authed`, Feishu auth codes) stop reconnect immediately (`StoppedAuth`)
  and fire the stop-reconnect callback rather than looping.
- Slack download requests only attach the bot Bearer token to verified HTTPS
  Slack hosts (`slack.com`, `*.slack.com`, `*.slack-edge.com`) or the exact
  configured base origin.
- Drive resolves logical root IDs exclusively through `DriveRootRegistry`
  (pinned `dirfd`, never trusting raw paths from requests), enforces caller/grant
  permissions, checks canonical source/destination overlap before any mutation,
  refuses implicit `replace`, and never releases source on premature EOF.
- Farview launches pass the requested URL and wait for the child's published
  `host.json` port before reporting ready; `sign_in` delegates card post/withdraw
  through `SignInCardSink`.
- `ConnectsRoutes` wires `POST /admin/api/terminals/new/view` directly to a real
  PTY duplex stream with trusted `TerminalViewer` read-only enforcement.

## Checks

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
for p in connects_proto group_proto comma_proto browser_proto signin_proto drive_io_proto drive_transfer_proto screens_proto terminals_proto; do
  PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check --pkg "pion/station-host/host_connects/proto/$p" --out "pion/station-host/host_connects/proto/$p/src/schema_codec_gen.pion"
done
"$PIONC" fmt --check pion/station-host/host_connects
"$PIONC" fmt --check pion/station-host/host_connects/tests
"$PIONC" check --json pion/station-host/host_connects
"$PIONC" check --json pion/station-host/host_connects/tests
"$PIONC" test --json pion/station-host/host_connects
"$PIONC" run pion/station-host/host_connects/tests
```
