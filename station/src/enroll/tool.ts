// station_enroll: ask a workspace member (via an in-chat approval card) to mint a one-time enrollment token
// and install commands for adding a new station to this workspace, without manually opening Settings -> Stations.
import type { Tool } from "../tools/mcp.ts";

export const STATION_ENROLL = {
  name: "station_enroll",
  description:
    "Ask to enroll a new station into this workspace via an approval card (no manual Settings token copy-paste). mode \"full\" (default) needs an owner/admin; \"tasks\" adds a tasks-only station for the approver. Non-blocking: on approval you receive one-time install commands for Linux/macOS, Windows, and Docker; never paste the token into chat. Pass cancel with a pending request id to withdraw it.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Proposed station name (up to 64 chars)." },
      mode: { type: "string", enum: ["full", "tasks"], description: "full (default, whole station) or tasks (tasks-only station)." },
      reason: { type: "string", description: "Why this station is being added (shown on the card)." },
      person: { type: "string", description: "Approver email (default: chat starter)." },
      cancel: { type: "string", description: "Pending request id (se_...) to withdraw." },
    },
    additionalProperties: false,
  },
};

export type EnrollUse = {
  ask(session: string, name: string, mode: unknown, reason: string, person: string | undefined, signal?: AbortSignal): Promise<string>;
  cancel(session: string, id: string): string;
};

export function enrollTools(use: EnrollUse): Tool[] {
  return [{
    ...STATION_ENROLL,
    run: async (session, args, signal) => {
      const cancelId = typeof args.cancel === "string" ? args.cancel.trim() : "";
      if (cancelId !== "") return use.cancel(session, cancelId);
      const name = typeof args.name === "string" ? args.name : "";
      const reason = typeof args.reason === "string" ? args.reason : "";
      const person = typeof args.person === "string" && args.person.trim() !== "" ? args.person.trim() : undefined;
      return use.ask(session, name, args.mode, reason, person, signal);
    },
  }];
}
