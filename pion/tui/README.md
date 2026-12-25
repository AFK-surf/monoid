# Run a chat from a script

Use `monoid-tui exec` on macOS or Linux. It acts as the signed-in member. Only give access to a program you trust with that account. The agent works in the chat directory on the station. It has no automatic access to the caller’s current directory.

## Set up a client

Run `monoid-tui --data-dir "$dir"` interactively with a separate directory. Sign in and complete any device approvals. Close the interactive client before the script starts. Only one client can open a directory at a time.

```sh
monoid-tui exec --jsonl --capabilities
monoid-tui exec --jsonl --data-dir "$dir" --status
```

The first command works without a directory. The second returns `signedIn` and `targets`. Take `account`, `workspace` and `station` from the same target. The station address already includes the workspace. The `online` field is a snapshot. The link can still be opening.

## Send and resume

These examples use Bash. Set the three target variables first. Give each new input a fresh request ID. Save that ID before you start the process.

```bash
client=(monoid-tui exec --jsonl --data-dir "$dir" --account "$account"
        --workspace "$workspace" --station "$station" --timeout-ms 120000)
"${client[@]}" --new --request "$first" < question.txt
"${client[@]}" --session "$session" --request "$next" < followup.txt
"${client[@]}" --attach "$next"
"${client[@]}" --attach "$next" --after 1
"${client[@]}" --stop "$next"
```

Send up to 4 MiB of UTF-8 on stdin, then close it. Use the canonical session key from the receipt for follow-ups. Wait for one request to finish before sending another to that chat.

## Choose a model for one new chat

By default, new chats use the station’s model selection in this client. If `--capabilities` reports `"models":true`, you can override that selection for one new chat.

```bash
"${client[@]}" --models
"${client[@]}" --new --request "$request" --runtime "$runtime" --model "$model" < question.txt
```

`--models` reads the station’s options without a prompt or request ID. The `models` event includes the current `default` and a `models` array. Each entry has a display `name`, a `runtime` and a `model` ID. Take both IDs from the same entry.

Use both flags together only on `--new`. The client leaves the saved default unchanged. If the pair is unavailable, the client returns `model_unavailable` before it creates a chat. Refresh the list and choose again. Reuse a request ID only with the original choice. Omit both flags for follow-ups, replay and cancellation.

## Output and recovery

Read JSON Lines from stdout even when the command exits with an error. Each line has `v: 1` and a `type`.

- A `receipt` gives the request ID, session key and chat URL. Only a receipt with `seq` confirms the input. Later receipts can add the observed turn ID.
- A `message` gives the text, ID, revision and cursor of a visible agent post. Use the session and message ID to remove duplicates. The client holds posts until the turn settles. Open the chat for cards, files and approvals.
- A `result` gives the last cursor and a state of `all_done`, `waiting`, `need_human`, `failed` or `cancelled`. A turn can end without a post. A later automatic wake starts another turn. Follow that work in the app. An agent can declare a wait and continue the same turn. The client gives `waiting` when it receives that state. This is at the end of the turn at the latest, and can be earlier when the client has the session summary. Until then, it gives no result and refuses new input as `busy`.
- An `error` gives a code and a message. A failed or cancelled turn or an error exits nonzero. Check the app on `conflict`, `unknown_delivery` or `stop_unconfirmed`.

A timeout or closed output pipe ends the local wait. After the process exits, attach with the same directory, account, workspace, station and request ID. Attach never submits a new input. Core can finish an existing outbox delivery on reconnect. A repeated send with the same ID and input follows that request. A different input or target with that ID fails.

Without `--after`, attach replays the receipt and all verified posts for the turn. With a cursor, it skips posts through that cursor. Replay needs access to the original messages in the current chat page. Missing or edited posts can prevent replay. Receipts under `$dir/exec` contain identifiers, status, cursors and hashes. They do not contain the prompt or reply text. Deleting a receipt also removes the duplicate check.

Use SIGINT while the process runs. After exit, use `--stop` with the request ID. The client checks the observed input and turn before it requests a stop. The station stops a session without a turn precondition. A turn can change in transit. A stop that reaches the station during an open turn cancels that turn, also after the agent declares a wait. The result is `cancelled`, and background jobs of the station continue. If the turn ends first, a stop that is in transit also stops the jobs of the wait. The client does not send a stop when it sees a completed turn or a declared wait. A timeout does not send a stop. Avoid other writers to the same chat. The client rejects overlapping inputs it can see. If it cannot establish delivery, inspect the chat before you send more input.
