// The runs' stand-in agent (claude.mjs) where a call of its goes on for a second as a message comes: the station answers
// such a call with a number alone, and gives its answer in a later message (pion/station-host host_sessions
// message_first.pion, whose words these are). What the agent does next needs that answer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

for (const [how, came] of [["ended", '{"prepared":true}'], ["failed", "no station of that name\nhere"]]) {
  test(`a call moved to the background, whose answer says that it ${how}`, { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-fake-"));
    // The station: it moves `prepare` to the background, and refuses a `start` until it said what came of that.
    let said = false;
    const calls = [];
    const answer = ({ name, arguments: { action, text } }) => {
      calls.push(text ?? action ?? name);
      if (action === "prepare") return "Moved to the background as #3, as a new message came. It goes on there, and its answer comes to you by itself in a message from the station: do not call it again or wait for it.";
      if (action === "start") return said ? "started" : "the last prepare is still in progress";
      return "Recorded.";
    };
    const station = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const { id, method, params } = JSON.parse(body);
      const text = method === "tools/call" ? answer(params) : "";
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }));
    });
    let agent;
    try {
      await once(station.listen(0, "127.0.0.1"), "listening");
      const mcp = { mcpServers: { stillfail: { url: `http://127.0.0.1:${station.address().port}/mcp` } } };
      agent = spawn(process.execPath, [fileURLToPath(new URL("claude.mjs", import.meta.url)), "--session-id", "s", "--mcp-config", JSON.stringify(mcp)], {
        cwd: dir,
        env: { PATH: dirname(process.execPath), HOME: dir, STILLFAIL_MCP_TOKEN: "t" },
        stdio: ["pipe", "pipe", "inherit"],
      });
      const give = (text) => agent.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n");
      give('<message via="web" thread="CHAT/1.1" from="lin@example.com" ts="1.2">\nrigtask:box|true\n</message>');
      // (it says each time that it reads what came: first this message, then what may have come as its call was moved)
      let reads = 0;
      for await (const line of createInterface({ input: agent.stdout })) {
        const frame = JSON.parse(line);
        if (frame.status === "requesting" && ++reads === 2) {
          said = true;
          give(`<message via="station" from="station" ts="1.3">\n#3 (station_task), moved to the background before, ${how}:\n${came}\n</message>`);
        }
        if (frame.type === "result") break;
      }
      const post = calls.find((c) => c.startsWith("rigtask "));
      assert.equal(post?.replace(/^rigtask \S+: /, ""), `${came} // started`);
      assert.deepEqual(calls, ["prepare", "start", post, "chat_state"], "and the message that said it is taken as read");
    } finally {
      if (agent !== undefined) {
        const gone = once(agent, "exit");
        agent.stdin.end();
        await gone;
      }
      station.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
