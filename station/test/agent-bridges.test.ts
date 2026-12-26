// What the agents' own programs (station/assets/agents, run on Node) work out by themselves: the Copilot bridge's
// refusals to a subagent, a profile's own servers and skills and the lines it keeps, and the Cursor bridge's model names.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { callOf, countsOf, ownConfig, refusal, resultOf } from "../assets/agents/copilot-bridge.mjs";
import { modelOf } from "../assets/agents/cursor-bridge.mjs";
import { SILENT } from "./support/agents/silent.ts";

const { tools: SPEAKS, slackWrites: SLACK_SPOKEN } = SILENT;
const data = mkdtempSync(join(tmpdir(), "agent-bridges-"));
after(() => rmSync(data, { recursive: true, force: true }));

test("a subagent's call of a tool a session speaks by is refused; its reads, and the main agent's calls, are not", () => {
  const sub = (toolName: string, toolArgs: unknown = {}) => refusal({ agentId: "a1", toolName, toolArgs }, SILENT);
  for (const tool of SPEAKS) assert.match(sub(`stillfail-${tool}`) ?? "", new RegExp(`you are a subagent, and ${tool} is only`));
  assert.equal(refusal({ toolName: "stillfail-chat_post" }, SILENT), null, "the session's own agent");
  assert.equal(refusal({ agentId: "", toolName: "stillfail-chat_post" }, SILENT), null);
  assert.equal(sub("stillfail-read_file"), null);
  assert.equal(sub("powershell"), null);
  assert.equal(sub("other-chat_post"), null, "another server's tool of that name");
  assert.equal(sub("stillfail-slack_api", { method: "conversations.history" }), null);
  assert.match(sub("stillfail-slack_api", { method: " chat.postMessage" }) ?? "", /writing to Slack \(chat\.postMessage\)/);
  assert.ok(SLACK_SPOKEN.every((m) => sub("stillfail-slack_api", { method: m }) !== null));
});

test("a profile's own MCP servers and skills, from its Copilot directory; the station's server name stays the station's", () => {
  assert.deepEqual(ownConfig(undefined), { servers: {}, skills: null });
  const none = join(data, "own-none");
  mkdirSync(none, { recursive: true });
  assert.deepEqual(ownConfig(none), { servers: {}, skills: null }, "nothing given: nothing added");
  const dir = join(data, "own");
  mkdirSync(join(dir, "skills"), { recursive: true });
  const ado = { type: "stdio", command: "npx", args: ["-y", "@azure-devops/mcp", "org"], tools: ["*"] };
  const remote = { type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer k" } };
  const ours = { type: "http", url: "http://127.0.0.1:1/mcp" };
  writeFileSync(join(dir, "mcp-config.json"), JSON.stringify({ mcpServers: { ado, remote, stillfail: ours, StillFail: ours, "stillfail-x": ours, odd: "no" } }));
  assert.deepEqual(ownConfig(dir), { servers: { ado, remote }, skills: join(dir, "skills") });
  writeFileSync(join(dir, "mcp-config.json"), "{ not json");
  assert.throws(() => ownConfig(dir), /mcp-config.json is not JSON/);
});

test("its calls, results and counts as Cursor's lines have them", () => {
  assert.deepEqual(callOf({ toolName: "stillfail-chat_post", mcpServerName: "stillfail", mcpToolName: "chat_post", arguments: { text: "hi" } }), { name: "mcp", args: { providerIdentifier: "stillfail", toolName: "chat_post", args: { text: "hi" } } });
  assert.deepEqual(callOf({ toolName: "powershell", arguments: { command: "ls" } }), { name: "powershell", args: { command: "ls" } });
  assert.equal(resultOf({ success: true, result: { content: "out" } }), "out");
  assert.equal(resultOf({ success: false, error: { message: "Denied", code: "denied" } }), "Denied");
  // The runtime counts what the cache read in the input, as OpenAI's API does.
  assert.deepEqual(countsOf({ inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 3, outputTokens: 7 }), { inputTokens: 60, cacheReadTokens: 40, cacheWriteTokens: 3, outputTokens: 7 });
});

test("the Cursor bridge reads a model's name and its variant's parameters apart", () => {
  assert.deepEqual(modelOf("gpt-5.5[reasoning=high, fast=false]"), { id: "gpt-5.5", params: [{ id: "reasoning", value: "high" }, { id: "fast", value: "false" }] });
  assert.deepEqual(modelOf("composer-2.5"), { id: "composer-2.5" });
  assert.equal(modelOf(""), undefined);
});
