# Station 11-Runtime Golden Corpus (G2 Oracle)

100% synthetic, deterministic JSONL golden corpus for cross-checking Node (`station/src/`, `station/test/reference/`) and Pion (`pion/station/packages/parse_*`, `pion/station/packages/sessions_*`) runtime parsers, actor steer/unread/chat_post semantics, and `dirsync` invariants.

## Sanitization Policy

- **Zero real data**: no real employee emails, real accounts, real session IDs, real workspace IDs, or real tokens.
- Use only synthetic identifiers such as `lin@example.com`, `alex@example.com`, `test-ws-01`, `s-test-01`, `tok_synthetic_01`, and `https://api.example.invalid/v1`.
- `golden-corpus.test.ts` runs an automated sanitization scanner over every file in this directory on every test run.

## Normalization Rules

When comparing actual parser/actor output against expected golden events:

1. **Allowed normalizations** (via `normalizeEvents` in `schema.ts`):
   - Adjacent `live` `delta` events for the same `(id, field)` with no `tokens` field may be coalesced into one delta (matching `DELTAS_MS` batching in `sessions_agents`).
   - Ephemeral runtime timestamps (`startedAt`, `ts`, `at`) and synthetic turn/request IDs (`turn`, `requestId`) may be normalized to canonical placeholders when marked volatile.
2. **Strict assertions** (never relaxed):
   - Exact causal ordering of `turnStarted`, `live` step `start`/`end`/`phase`/`plan`, `toolsLost`, `compacted`, `kept`, and `turnEnded`.
   - Exact `TurnOutcome` (`completed` / `aborted` / `failed` + exact `FailureReason`).
   - Exact `steer` -> `unread` -> held `chat_post` -> `unread` cleared -> released `chat_post` sequence.

## Coverage (All 11 Runtimes + Dirsync + Steer/Unread)

| File | Runtimes / Domain | Key Regression Scenarios |
|---|---|---|
| `agy-acp.jsonl` | `agy` (ACP) | `⚠ agent executor error: ... oauth2: token expired` + `end_turn` -> `noticeFailure` (`auth`), `session/open` `_meta.antigravity.systemPrompt.append`, `session/set_model`, `session/load` ghost replay guard, background tool + steer `phase: "requesting"` |
| `acp-other.jsonl` | `grok`, `devin`, `hermes` (ACP) | Subagents, `use_tool`, `cognition.ai/inferenceToolName`, `mcp__editor_stillfail_*__`, `toolsLost`, `plan`, `refusal`, `aborted` |
| `codex.jsonl` | `codex` | `The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.` classification, full turn lifecycle, `toolsLost`, `contextCompaction`, all `codexErrorInfo` branches |
| `claude.jsonl` | `claude`, `claude-tui` | Stream-JSON partial blocks, `thinking_delta` + `estimated_tokens`, subagent `parent_tool_use_id`, TUI hook lifecycle |
| `cursor-copilot.jsonl` | `cursor`, `copilot` | Bridge turn lifecycle, `stillfail` MCP `toolsLost`, `finished`/`cancelled`/`rate_limited`, Copilot subagent refusal guard |
| `dsh.jsonl` | `dsh` | Stream attempt chunks, `tool/call`/`tool/result`, `toolsLost`, `AUTH`/`RATE_LIMIT`/`CONTEXT_WINDOW_EXCEEDED`/`aborted` |
| `pi.jsonl` | `pi` | RPC `message_start`/`message_update`/`tool_execution_*`/`compaction_*`/`auto_retry_start`/`agent_settled`, `piSetup`/`piProvider` |
| `steer-unread.jsonl` | `claude`, `cursor`, `dsh`, `pi`, `agy` | Running turn receives steered message -> `chat_post` held (`Not posted:`) -> `unread` cleared -> `chat_post { send }` released and settled |
| `dirsync.jsonl` | `dirsync` | `linkInside` escape rejection, `submoduleUrl` relative resolution, `blobId` & `IGNORED` invariants |

## Running

```bash
node --test station/test/golden-corpus/golden-corpus.test.ts
```
