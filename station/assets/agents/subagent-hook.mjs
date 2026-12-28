// 7-day upgrade compatibility shim; production callers use native `stillfail-station-pion subagent-hook`.
// Best-effort UX guardrail (PreToolUse hook for Claude Code): nudges subagents away from tools by which a session
// speaks or acts in chats as itself (tools/mcp.ts `SPEAKS`, and writing `slack_api` methods). Not a security or
// isolation boundary: subagents share the session's `STILLFAIL_MCP_TOKEN` and OS account, and hook errors/timeouts
// fail open (`|| true` / `exit(0)`) so the main agent is never silenced. What Claude Code gives a hook sets `agent_id`
// inside a subagent and omits it in the main agent (`agent_type` is no sign of one, `--agent` sets it too).
// argv[2]: comma-separated Slack write method prefixes (`SLACK_SPOKEN`).
import { readFileSync } from "node:fs";

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  // What cannot be read is let through, on purpose, as is anything else that goes wrong here (the command ends
  // `|| true`): this runs before the main agent's every post and every turn's end, and a session that cannot speak is
  // worse than a subagent that can, as it could before there was this.
  process.exit(0);
}
const agent = input?.agent_id;
if (agent === undefined || agent === null || agent === "") process.exit(0);

const tool = typeof input.tool_name === "string" ? input.tool_name.split("__").at(-1) : "this tool";
const instead = "Nothing was sent or changed. Finish your task and return what you did or found to the agent that started you so it can post or ask the user for approval if needed.";
let reason = `Refused: you are a subagent, and ${tool} is only for the agent that started you. A subagent does not post to the chat, end the turn, write to another chat's agent, or open, leave or archive a chat. ${instead}`;
if (tool === "slack_api") {
  // A subagent reads Slack as its parent does; only a write is its parent's alone. The method as the station reads it
  // (tools/slack.ts trims it; one that is no text is no method there, and is left to the station to refuse).
  const method = typeof input.tool_input?.method === "string" ? input.tool_input.method.trim() : "";
  const writes = (process.argv[2] ?? "").split(",").filter((w) => w !== "");
  if (!writes.some((w) => method.startsWith(w))) process.exit(0);
  reason = `Refused: you are a subagent, and writing to Slack (${method.slice(0, 60)}) is only for the agent that started you. Reading Slack with slack_api is fine (conversations.history, conversations.replies, users.info, files.info and the like). ${instead}`;
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
