// The agents' tools for other stations of the workspace: station_list,
// station_task, station_file (once the Rust's; station_task has since taken `dir` and `back`); what they do is
// Remote.tool. Their descriptions are held short (test/tools-weight.test.ts): the details are in
// src/skills/stillfail-jobs.md.
import type { Remote } from "../jobs/remote.ts";
import type { Json } from "../store/store.ts";
import type { Tool } from "./mcp.ts";

export const STATION_TOOLS: { name: string; description: string; inputSchema: unknown }[] = [
  {
    name: "station_list",
    description:
      "List the stations of this workspace, and this station's sandboxes, with how busy each is and what it has (cores, arch/OS, GPU, CPU busy, load, free memory and disk, what it runs, relay ping), to pick where station_task runs. There are no locks between agents: never wait for, ask for or announce one; start the task and the station queues it when it must. One with mode: \"tasks\" only runs tasks and is its owner's: where it says this chat may not use it (thisChat), ask with station_use. One listed unprotected cannot be called from here and says why: not a bug, tell the person. unanswered is not offline; version_seen is an old copy. Skill stillfail-jobs (Another station) says how to choose.",
    inputSchema: { type: "object", properties: { station: { type: "string", description: "One station, in detail, with whether it accepts tasks and its file limits." } }, additionalProperties: false },
  },
  {
    name: "station_task",
    description:
      "Run a shell task on another station of this workspace, or in a sandbox of this station's (station_list lists both). action run starts command once under a key you choose, queued there when it must be; you are told here when it ends. With wait it then ends your turn waiting as chat_state does. To upload inputs: prepare, station_file, start. After an uncertain answer use the same key again; a new key is new work. On a station it runs as its OS user, unconfined. All tasks of this session there share one directory, removed with anything still running when this chat is archived or deleted, or after 14 days unused: bring back what must last. With dir, each start first syncs that directory to a mirror there and runs the command in it; on syncing: true call again with the same key. action clean deletes a mirror, results not brought back included. Skill stillfail-jobs (Another station) says the rest.",
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string" },
        key: { type: "string" },
        action: { type: "string", enum: ["run", "prepare", "start", "get", "log", "stop", "release", "list", "mirrors", "clean"], description: "get, log (lines) and stop address the task of key. release, on a task some of whose results could not be saved, frees its mirror for others: keep them with station_file first. list and mirrors need only station; clean also mirror." },
        mirror: { type: "string", description: "Name returned by action mirrors; action clean removes this one mirror." },
        command: { type: "string" },
        name: { type: "string" },
        lines: { type: "integer" },
        dir: { type: "string", description: "An absolute path here, synced before each start (what Git tracks or would add, only what changed)." },
        back: { type: "array", items: { type: "string" }, description: "Paths relative to where the command runs, downloaded when it ends into station-back/<key> here (removed once unchanged for 6 hours: move what you keep)." },
        screen: { type: "boolean", description: "The task has the screen (windows, simulators) from start to end. For one command of it, run that as `stillfail-job screen <command>` instead." },
        small: { type: "boolean", description: "A brief one-CPU offscreen task (not a build, test suite, video or screen work)." },
        wait: { type: "object", properties: { for: { type: "string" }, seconds: { type: "integer" } }, description: "run: chat_state waiting's for and seconds." },
      },
      required: ["station", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "station_file",
    description:
      "Upload an input before starting a remote task, or download a task artifact to this session. path is relative to this session's directory on that station; local is a path in this session workspace. Files are transferred in chunks, up to 1 GiB each; repeat upload after a disconnect. Downloads never overwrite an existing local file. Post downloaded artifacts using chat_post files.",
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string" },
        key: { type: "string" },
        direction: { type: "string", enum: ["upload", "download"] },
        path: { type: "string" },
        local: { type: "string" },
      },
      required: ["station", "key", "direction", "path", "local"],
      additionalProperties: false,
    },
  },
  {
    name: "station_rescue",
    description:
      "Call another station's independent stillfail-rescue daemon (stillfail/rescue/1) when its main station/front is down or wedged. Refused for self, rigs, and unprotected peers; mutating ops refused while primary answers describe. See skill stillfail-jobs.",
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string" },
        action: {
          type: "string",
          enum: ["ping", "diag", "exec", "file_stat", "file_read", "file_write", "rollback_app", "service", "config_patch", "kill_front", "upgrade_rescue"],
        },
        command: { type: "string" },
        cwd: { type: "string" },
        path: { type: "string" },
        offset: { type: "integer" },
        max_bytes: { type: "integer" },
        content: { type: "string" },
        content_base64: { type: "string" },
        mode: { type: "integer" },
        service_action: { type: "string", enum: ["restart", "status"] },
        patch: { type: "object" },
        allow_downgrade: { type: "boolean" },
        timeout_ms: { type: "integer" },
        force: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["station", "action"],
      additionalProperties: false,
    },
  },
];

/// How a session's turn ends waiting, as chat_state's `waiting` records it (sessions/conversations.ts `chatState`), and
/// whether nothing is left for its model to read (`nothingUnread`): what station_task's run with wait goes by.
export type TurnWaits = {
  wait(session: string, args: { kind: "waiting"; for: string; seconds: number }): Promise<string>;
  idle(session: string): boolean;
};

/// run's wait, checked before anything is prepared or started, so that a bad one never leaves a task running that the
/// agent took for failed.
function waitOf(given: unknown): { for: string; seconds: number } {
  const w = given !== null && typeof given === "object" && !Array.isArray(given) ? given as Record<string, unknown> : null;
  const words = typeof w?.for === "string" ? w.for.trim() : "";
  if (words === "") throw new Error("wait.for is required: what you wait for, in a few words people read. Nothing was started");
  const s = w?.seconds;
  const seconds = typeof s === "number" ? s : typeof s === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(s) ? Number(s) : NaN;
  if (!Number.isFinite(seconds)) throw new Error("wait.seconds is required: how long until the task brings you back. Nothing was started");
  return { for: words, seconds };
}

const syncing = (answer: unknown) => answer !== null && typeof answer === "object" && (answer as { syncing?: unknown }).syncing === true;

/// station_task's run: prepare, then start under the same key, each the program's own (the target refuses a key used
/// with other inputs, takes the same inputs again as nothing new, and starts a key once). An answer that the directory
/// is still syncing is given back as it is and records no wait: the agent runs again with the same key.
async function run(remote: Remote, waits: TurnWaits | undefined, session: string, args: Record<string, unknown>): Promise<unknown> {
  const { wait, ...task } = args;
  if (task.action !== "run") {
    if (wait !== undefined) throw new Error("wait goes with action run alone: end the turn with chat_state");
    return await remote.tool("station_task", session, task as Json);
  }
  const waiting = wait === undefined ? null : waitOf(wait);
  if (waiting !== null && waits === undefined) throw new Error("wait is not supported here: leave it out and end the turn with chat_state");
  if (typeof task.key !== "string" || task.key === "") throw new Error("key is required for run");
  if (typeof task.command !== "string" || task.command.trim() === "") throw new Error("command is required for run");
  await remote.tool("station_task", session, { ...task, action: "prepare" } as Json);
  const started = await remote.tool("station_task", session, { ...task, action: "start" } as Json);
  if (waiting === null || waits === undefined || syncing(started)) return started;
  const answer = started !== null && typeof started === "object" && !Array.isArray(started) ? started : { started };
  try {
    return { ...answer, wait: await waits.wait(session, { kind: "waiting", ...waiting }) };
  } catch (error) {
    return { ...answer, waitNotRecorded: `${(error as Error).message}: the task started; end the turn with chat_state` };
  }
}

export function remoteTools(remote: Remote, waits?: TurnWaits): Tool[] {
  return STATION_TOOLS.map((t) => t.name !== "station_task"
    ? { ...t, run: async (session, args) => JSON.stringify((await remote.tool(t.name, session, args as Json)) ?? null, null, 2) }
    : {
      ...t,
      run: async (session, args) => JSON.stringify((await run(remote, waits, session, args)) ?? null, null, 2),
      // A run whose wait was recorded ended the turn as chat_state does, when nothing is left unread.
      endsTurn: (session, args, said) => args.action === "run" && args.wait !== undefined && waits !== undefined && recorded(said) && waits.idle(session),
    });
}

function recorded(said: string): boolean {
  try {
    return typeof (JSON.parse(said) as { wait?: unknown } | null)?.wait === "string";
  } catch {
    return false;
  }
}
