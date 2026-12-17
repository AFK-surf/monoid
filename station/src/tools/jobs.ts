// The agents' tools for background jobs: job_start, job_list, job_log, job_stop, job_manage (what came of a run: store
// job-runs.ts),
// run as the session whose token the MCP request carries. Names and parameters as the Rust's; the descriptions are
// held short (test/tools-weight.test.ts), the details in src/skills/stillfail-jobs.md.
import { type Jobs, LOG_LINES, named, tail } from "../jobs/jobs.ts";
import { joinPath } from "../ops/paths.ts";
import type { Places } from "../ops/places.ts";
import { JOB_RUN_OUTCOMES } from "../store/job-runs.ts";
import type { JobRow } from "../store/store.ts";
import type { Tool } from "./mcp.ts";

export const JOB_START_DESCRIPTION =
  "Start a background job: a shell command run apart from your turns, output in a log; you are told when it ends; `stillfail-job notify <words>` inside it messages you. port: a web service kept up (PORT, a link returned). watch: a long watch. schedule: run at each time, or wake you (prompt). More: skill stillfail-jobs.";

export const JOB_MANAGE_DESCRIPTION =
  "Say what came of a job's run (report; else a turn a notice woke is said changed when you posted or ended all_done, noop when you went back to waiting), what it is for (update), or pause, resume, trigger (run now) or update a schedule.";

const text = (args: Record<string, unknown>, key: string): string => (typeof args[key] === "string" ? (args[key] as string) : "");
const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/// A JSON number serde reads as a u64: a whole number, not negative.
const asU64 = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/// The job a tool names (`id`), when it is this session's.
function owned(jobs: Jobs, key: string, args: Record<string, unknown>): JobRow {
  const id = text(args, "id").trim();
  const job = jobs.store.getJob(id);
  if (!job) throw new Error(`no job ${id}: job_list names this session's`);
  if (job.sessionKey !== key) throw new Error(`job ${id} is another session's`);
  return job;
}

/// `workspace`: a session's workspace directory (its record's), null for a session there is not. `places`: how a cwd
/// given is looked at (ops/places.ts: never on the station's thread in a folder macOS protects).
export function jobTools(jobs: Jobs, workspace: (session: string) => string | null, places?: Places): Tool[] {
  return [
    {
      name: "job_start",
      description: JOB_START_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command (run by sh -c)." },
          name: { type: "string", description: "A short name for it." },
          summary: { type: "string", description: "What it is for, a line for people." },
          cwd: { type: "string", description: "Where it runs; default this session's workspace." },
          port: { type: "integer", minimum: 1024, maximum: 65535, description: "For a web service: the port it listens on (127.0.0.1 is enough)." },
          watch: { type: "boolean", description: "It keeps watch for a long while. Not with a port." },
          schedule: { type: "string", description: 'Cron ("0 9 * * 1-5"), "every 30m" or a time, once.' },
          tz: { type: "string", description: "IANA zone (UTC)." },
          prompt: { type: "string", description: "Without command: what wakes you." },
        },
        additionalProperties: false,
      },
      run: async (key, args) => {
        const home = workspace(key);
        if (home === null) throw new Error("unknown session");
        const given = text(args, "cwd").trim();
        const cwd = given === "" ? home : joinPath(home, given);
        let port: number | null = null;
        if (args.port !== undefined && args.port !== null) {
          const p = asU64(args.port);
          if (p === null || p > 65535) throw new Error("port must be a number from 1024 to 65535");
          port = p;
        }
        const watch = args.watch === true;
        const schedule = text(args, "schedule").trim();
        if (schedule === "" && (args.command === undefined || args.command === null)) throw new Error("command is required (or schedule with prompt)");
        if (schedule === "" && text(args, "command").trim() === "") throw new Error("command is empty");
        if (schedule !== "" && text(args, "command").trim() === "" && text(args, "prompt").trim() === "") throw new Error("a schedule runs a command or wakes you with a prompt: give one");
        if (schedule !== "" && port !== null) throw new Error("a schedule has no port");
        // A directory given is looked at first, as ops/places.ts does; the job itself runs there as the station's
        // launcher does (macOS may keep it out of a protected folder, as any of the agent's commands).
        if (places && given !== "") await places.directory(cwd, { lang: "en", agent: true });
        const job = schedule !== ""
          ? jobs.startSchedule(key, text(args, "name"), text(args, "command"), cwd, schedule, text(args, "tz"), text(args, "prompt").trim(), text(args, "summary").trim())
          : await jobs.start(key, text(args, "name"), text(args, "command"), cwd, port, watch, places !== undefined && given !== "");
        const summary = text(args, "summary").trim();
        if (summary !== "") jobs.store.setJobSummary(job.id, summary);
        return pretty(jobs.view(job));
      },
    },
    {
      name: "job_list",
      description: "This session's jobs, newest first.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 500 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      run: async (key, args) => {
        const rawLimit = asU64(args.limit);
        const limit = rawLimit === null ? 100 : Math.min(Math.max(rawLimit, 1), 500);
        const offset = asU64(args.offset) ?? 0;
        const list = jobs.store.listJobs(key, limit, offset).map((j) => jobs.view(j));
        return list.length === 0 ? "No jobs." : pretty(list);
      },
    },
    {
      name: "job_log",
      description: "Last lines of a job's output.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, lines: { type: "integer", minimum: 1, maximum: 1000, description: "Default 50." } },
        required: ["id"],
        additionalProperties: false,
      },
      run: async (key, args) => {
        const job = owned(jobs, key, args);
        const n = asU64(args.lines);
        const lines = n === null ? LOG_LINES : Math.min(Math.max(n, 1), 1000);
        const log = await tail(job.log, lines);
        return log === "" ? `${named(job)} has written nothing yet.` : log;
      },
    },
    {
      name: "job_stop",
      description: "Stop a background job (a service is then not started again).",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      run: async (key, args) => {
        const job = await jobs.stop(owned(jobs, key, args).id);
        return `${named(job)} is ${job.state}.`;
      },
    },
    {
      name: "job_manage",
      description: JOB_MANAGE_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          action: { type: "string", enum: ["report", "update", "pause", "resume", "trigger"] },
          outcome: { type: "string", enum: ["changed", "ok", "noop", "failed"], description: "For report." },
          summary: { type: "string", description: "One line for people." },
          schedule: { type: "string", description: "For update: its new schedule." },
          tz: { type: "string" },
          prompt: { type: "string" },
        },
        required: ["id", "action"],
        additionalProperties: false,
      },
      run: async (key, args) => {
        const job = owned(jobs, key, args);
        const summary = text(args, "summary").trim();
        if (text(args, "action") === "report") {
          const outcome = text(args, "outcome") || "changed";
          if (!JOB_RUN_OUTCOMES.includes(outcome)) throw new Error("outcome is changed, ok, noop or failed");
          jobs.store.reportJobRun(job.id, outcome, summary);
          return `Reported ${outcome}.`;
        }
        const action = text(args, "action");
        if (action === "pause" || action === "resume" || action === "trigger") return pretty(jobs.view(jobs.manageSchedule(job.id, action)));
        if (action === "update") {
          const change: { schedule?: string; tz?: string; prompt?: string } = {};
          // (an empty schedule or zone says nothing of it, as on the Pion station; an empty prompt clears it)
          for (const k of ["schedule", "tz", "prompt"] as const) {
            if (typeof args[k] !== "string") continue;
            const v = (args[k] as string).trim();
            if (v !== "" || k === "prompt") change[k] = v;
          }
          if (Object.keys(change).length > 0) jobs.manageSchedule(job.id, "update", change);
          if (summary !== "" || Object.keys(change).length === 0) jobs.store.setJobSummary(job.id, summary);
          return "Updated.";
        }
        throw new Error("action is report, update, pause, resume or trigger");
      },
    },
  ];
}
