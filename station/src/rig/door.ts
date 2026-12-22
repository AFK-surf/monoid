import { type Jobs, notifyEndpoint, reportEndpoint, screenEndpoint } from "../jobs/jobs.ts";
import { type AgentsDoor, openAgentsDoor } from "../tools/http.ts";
import { McpEndpoint } from "../tools/mcp.ts";

export function openRigDoor(at: Parameters<typeof openAgentsDoor>[0], jobs: Jobs): Promise<AgentsDoor> {
  return openAgentsDoor(
    at, new McpEndpoint(() => undefined, []), (auth, body) => notifyEndpoint(jobs, auth, body),
    () => null, () => [], (auth, body) => screenEndpoint(jobs, auth, body),
    undefined, (auth, body) => reportEndpoint(jobs, auth, body),
  );
}
