// station_enroll: ask a workspace member (via an in-chat approval card) to mint a one-time enrollment token
// for adding a new station to this workspace, then execute the install command with the credentials injected
// into the subprocess environment and redacted from output (zero token exposure to chat, prompt, or transcripts).
import type { Tool } from "../tools/mcp.ts";

export const STATION_ENROLL = {
  name: "station_enroll",
  description:
    "Enroll a new station into this workspace via an approval card, or run an install command with an approved grant (skill stillfail-jobs). mode: full (owner/admin) or tasks. Tokens stay in station memory only and are injected as STILLFAIL_ENROLL_* env vars (redacted from output); pass cancel to withdraw/revoke.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Proposed station name (max 64 chars)." },
      mode: { type: "string", enum: ["full", "tasks"], description: "full (default) or tasks." },
      reason: { type: "string", description: "Why it is added (shown on card)." },
      person: { type: "string", description: "Approver email (tasks: starter; full: omit for any owner/admin)." },
      cancel: { type: "string", description: "Request/grant id (en_...) to withdraw or revoke." },
      run: { type: "string", description: "Approved grant id (en_...) to run command with." },
      command: { type: "string", description: "Shell command (sh -c) to run with grant." },
      cwd: { type: "string", description: "Working directory in workspace (with run)." },
      timeout: { type: "integer", minimum: 1, maximum: 3600, description: "Timeout seconds (default 600)." },
    },
    additionalProperties: false,
  },
};

export type EnrollUse = {
  ask(session: string, name: string, mode: unknown, reason: string, person: string | undefined, signal?: AbortSignal): Promise<string>;
  cancel(session: string, id: string): string;
  run(session: string, id: string, command: string, cwd: string | undefined, timeout: number | undefined, signal?: AbortSignal): Promise<string>;
};

export function enrollTools(use: EnrollUse): Tool[] {
  return [{
    ...STATION_ENROLL,
    run: async (session, args, signal) => {
      const cancelId = typeof args.cancel === "string" ? args.cancel.trim() : "";
      if (cancelId !== "") return use.cancel(session, cancelId);
      const runId = typeof args.run === "string" ? args.run.trim() : "";
      if (runId !== "") {
        const command = typeof args.command === "string" ? args.command : "";
        const cwd = typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd.trim() : undefined;
        const timeout = typeof args.timeout === "number" ? args.timeout : undefined;
        return use.run(session, runId, command, cwd, timeout, signal);
      }
      const name = typeof args.name === "string" ? args.name : "";
      const reason = typeof args.reason === "string" ? args.reason : "";
      const person = typeof args.person === "string" && args.person.trim() !== "" ? args.person.trim() : undefined;
      return use.ask(session, name, args.mode, reason, person, signal);
    },
  }];
}
