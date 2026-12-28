// A stand-in for MAR's process, for the tests. It imports nothing: a CI job that checks out few files runs it too.
// MAR is parsed by the same reader on both hosts. Drive it through its
// public wire format so the two engines also exercise the request side.
export const MAR_WIRE = String.raw`
if (process.argv.includes("--version")) {
  console.log("agent-runtime 0.1.0 (protocol=monoid-rpc/1)");
  process.exit(0);
}
const say = m => console.log(JSON.stringify(m));
let session_id = "01M9MM82A0MM7RNDKB8F4FM54C", seq = 0, revision = 1, host = "", binding, last, done, server;
const history = method => { if (process.env.MAR_TRACE) require("node:fs").appendFileSync(process.env.MAR_TRACE, method + "\n"); };
const event = (event, rest) => say({ event, seq: ++seq, session_id, host_turn_id: host, ...rest });
function end(outcome) {
  done = { host_turn_id: host, outcome };
  event("turn_ended", done);
  host = "";
}
require("node:readline").createInterface({input:process.stdin}).on("line", async line => {
  const {id, method, params:p} = JSON.parse(line);
  history(method);
  const answer = result => say({id,result});
  if (method === "open" || method === "retune") {
    if (p.system_prompt === "refuse") return say({id,error:{ code:-1 }});
    const file = require("node:path").join(process.cwd(), ".fake-mar-binding");
    const disk = require("node:fs");
    if (p.execution) {
      const {model,protocol,profile_id} = p.execution;
      binding = { model, protocol, profile_id, workspace:p.workspace || binding.workspace };
      server = p.mcp_servers[0];
      disk.writeFileSync(file, JSON.stringify(binding));
    }
    if (method === "retune") return answer({config_revision:++revision});
    if (p.session_id && !p.recover_only) throw new Error("unsafe reopen");
    binding ||= JSON.parse(disk.readFileSync(file, "utf8"));
  }
  if (method === "open" || method === "status") return answer({
    protocol_version:1, session_id, config_revision:revision, binding, last_event_seq:seq,
    last_consumed_input_id:last, last_input_receipt:last && {input_id:last},
    active_turn:host ? {host_turn_id:host} : undefined, last_turn_outcome:done
  });
  if (method === "shutdown") { answer({}); return process.exit(0); }
  if (method === "prompt" || method === "compact") {
    if (host || !p.host_turn_id) throw new Error("duplicate turn");
    host=p.host_turn_id;
    if (p.input_id) last=p.input_id;
    answer({accepted:true});
    event("turn_started");
    event("fault",{fatal:false});
    if (method === "compact") { event("compacted"); return end("completed"); }
    if (typeof act === "function") {
      await act("mar",server.url || server,server.token,p.text);
      end("completed");
    }
    return;
  }
  if (!host || host !== p.host_turn_id) throw new Error("wrong target");
  if (method === "steer") {
    if (p.text === "too late") return answer({accepted:false,code:"not_running"});
    last=p.input_id;
    return answer({accepted:true});
  }
  if (method === "background_tools") return answer({});
  if (method === "cancel") { answer({}); return end("aborted"); }
  throw new Error("unexpected method");
});
`;
