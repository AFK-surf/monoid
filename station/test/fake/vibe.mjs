// Fixture shaped as mistral-vibe 3.2.4 (`vibe-acp`):
// - `--version`: prints `vibe-acp <FAKE_VIBE_VERSION || 3.2.4>`.
// - ACP stdio:
//   - `initialize`: advertises `loadSession: true`, `sessionCapabilities.resume`, `mcpCapabilities.http: true`,
//     and when `clientCapabilities._meta["browser-auth-delegated"]` is true, `authMethods: [{ id: "browser-auth-delegated" }]`.
//   - `authenticate` (`methodId: "browser-auth-delegated"`):
//     - `action: "start"`: returns `_meta["browser-auth-delegated"]` with `attemptId`, `signInUrl`, `expiresAt`, `flow`
//       (`device` with `userCode` under `VIBE_CLI_OIDC_FLOW=device`, else the loopback `browser` flow).
//     - `action: "complete"`: persists `oidc_tokens.json` + `auth_mechanism.json` into `VIBE_HOME` and returns `status: "completed"`.
//   - `session/new` / `session/resume`: checks auth (FAKE_VIBE_AUTH=missing|expired -> -32000), returns `configOptions`
//     (model with `_meta.thinking_levels`, thinking with category `thought_level`) and `modes`.
//   - `session/set_mode`: switches mode (e.g. `auto-approve`).
//   - `session/set_config_option`: switches `model` or `thinking`.
//   - `session/prompt`: emits `agent_message_chunk`, `usage_update`, returns `PromptResponse` with `usage` (`cachedReadTokens`).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";

const dump = process.env.FAKE_DUMP;
const args = process.argv.slice(2);
const version = process.env.FAKE_VIBE_VERSION || "3.2.4";
const auth = process.env.FAKE_VIBE_AUTH || "ok";
const home = process.env.VIBE_HOME || "";

if (dump) {
  appendFileSync(
    dump,
    JSON.stringify({
      args,
      env: {
        VIBE_HOME: home,
        VIBE_TOKEN_STORE: process.env.VIBE_TOKEN_STORE ?? null,
        VIBE_ENABLE_TELEMETRY: process.env.VIBE_ENABLE_TELEMETRY ?? null,
        VIBE_ENABLE_UPDATE_CHECKS: process.env.VIBE_ENABLE_UPDATE_CHECKS ?? null,
        VIBE_ENABLE_AUTO_APPROVE: process.env.VIBE_ENABLE_AUTO_APPROVE ?? null,
        VIBE_CLI_OIDC_FLOW: process.env.VIBE_CLI_OIDC_FLOW ?? null,
        MISTRAL_API_KEY: process.env.MISTRAL_API_KEY ?? null,
        VIBE_ACTIVE_MODEL: process.env.VIBE_ACTIVE_MODEL ?? null,
      },
    }) + "\n",
  );
}

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`vibe-acp ${version}\n`);
  process.exit(0);
}

const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const MODELS = [
  { value: "devstral-2", name: "Devstral 2", thinking_levels: ["off", "low", "medium", "high"] },
  { value: "mistral-large-latest", name: "Mistral Large", thinking_levels: ["off", "low", "high"] },
];
const store = (id) => join(home, "logs", "session", `${id}.json`);
const kept = (id) => (existsSync(store(id)) ? JSON.parse(readFileSync(store(id), "utf8")) : undefined);
const keep = (id, s) => {
  mkdirSync(join(home, "logs", "session"), { recursive: true });
  writeFileSync(store(id), JSON.stringify(s));
};

let session = "";
let model = "devstral-2";
let thinking = "off";
let mode = "default";
let running = null;
const steerRequests = [];

const currentLevels = () => MODELS.find((m) => m.value === model)?.thinking_levels ?? ["off"];
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: MODELS.map((m) => ({ value: m.value, name: m.name, _meta: { thinking_levels: m.thinking_levels } })),
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: thinking,
    options: currentLevels().map((l) => ({ value: l, name: l })),
  },
];
const modesState = () => ({
  currentModeId: mode,
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto-approve", name: "Auto-approve" },
  ],
});

const update = (u) => out({ method: "session/update", params: { sessionId: session, update: u } });
const said = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  if (dump) appendFileSync(dump + ".rpc", line + "\n");
  const m = JSON.parse(line);
  const p = m.params ?? {};
  if (m.method === "initialize") {
    const delegated = p?.clientCapabilities?._meta?.["browser-auth-delegated"] === true;
    out({
      id: m.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { audio: false, embeddedContext: true, image: true },
          sessionCapabilities: { close: {}, delete: {}, list: {}, fork: {}, resume: {} },
        },
        agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version },
        authMethods: delegated ? [{ id: "browser-auth" }, { id: "browser-auth-delegated" }] : [{ id: "browser-auth" }],
      },
    });
  } else if (m.method === "authenticate") {
    if (p.methodId !== "browser-auth-delegated") {
      out({ id: m.id, error: { code: -32602, message: `Unsupported auth method: ${p.methodId}` } });
      continue;
    }
    // ACP SDK 1.0.0 AuthenticateRequest only passes `methodId` and `_meta`; top-level fields are dropped and
    // missing `_meta.action` defaults to "start".
    const metaIn = p._meta && typeof p._meta === "object" ? p._meta : {};
    const action = typeof metaIn.action === "string" ? metaIn.action : "start";
    if (action === "start") {
      if (process.env.FAKE_VIBE_AUTH_FAIL === "start") {
        out({ id: m.id, error: { code: -32603, message: "OIDC sign-in failed to start." } });
        continue;
      }
      // As Vibe 3.2.7: `VIBE_CLI_OIDC_FLOW=device` starts the device flow; otherwise (`auto` on macOS or a Linux with a
      // display) its loopback browser flow, redirecting to the agent host's own 127.0.0.1 and showing no code.
      // (`FAKE_VIBE_DEVICE_FALLBACK=1`: the device flow unavailable, Vibe falls back to the browser flow)
      const device = process.env.VIBE_CLI_OIDC_FLOW === "device" && process.env.FAKE_VIBE_DEVICE_FALLBACK !== "1";
      const verify = "https://auth.mistral.ai/oauth2/device/verify";
      const meta = device
        ? {
            attemptId: "attempt-vibe-1",
            expiresAt: "2026-12-18T12:00:00Z",
            signInUrl: `${verify}?user_code=VIBE-1234`,
            flow: "device",
            userCode: "VIBE-1234",
            verificationUri: verify,
            verificationUriComplete: `${verify}?user_code=VIBE-1234`,
          }
        : {
            attemptId: "attempt-vibe-1",
            expiresAt: "2026-12-18T12:00:00Z",
            signInUrl: "https://auth.mistral.ai/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A8766%2Fcallback",
            flow: "browser",
            ...(process.env.FAKE_VIBE_DEVICE_FALLBACK === "1" ? { fallbackReason: "device_flow_unavailable" } : {}),
          };
      out({ id: m.id, result: { _meta: { "browser-auth-delegated": meta } } });
    } else if (action === "complete") {
      if (process.env.FAKE_VIBE_AUTH_FAIL === "complete") {
        out({ id: m.id, error: { code: -32602, message: "OIDC sign-in was cancelled." } });
        continue;
      }
      if (process.env.FAKE_VIBE_AUTH_FAIL === "incomplete") {
        out({ id: m.id, result: { _meta: { "browser-auth-delegated": { attemptId: metaIn.attemptId, status: "pending" } } } });
        continue;
      }
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "oidc_tokens.json"), JSON.stringify({ access_token: "tok" }) + "\n");
      writeFileSync(join(home, "auth_mechanism.json"), JSON.stringify({ mechanism: "oidc" }) + "\n");
      out({ id: m.id, result: { _meta: { "browser-auth-delegated": { attemptId: metaIn.attemptId, status: "completed" } } } });
    } else {
      out({ id: m.id, error: { code: -32602, message: `Unsupported action: ${action}` } });
    }
  } else if (m.method === "session/new") {
    if (auth === "missing") {
      out({ id: m.id, error: { code: -32000, message: "Sign in to Mistral to continue." } });
      continue;
    }
    if (auth === "expired") {
      out({ id: m.id, error: { code: -32000, message: "Your Mistral sign-in has expired." } });
      continue;
    }
    session = randomBytes(6).toString("base64url");
    keep(session, { model, thinking, mode });
    out({ id: m.id, result: { sessionId: session, configOptions: configOptions(), modes: modesState() } });
  } else if (m.method === "session/resume") {
    const s = kept(p.sessionId);
    if (s === undefined) {
      out({ id: m.id, error: { code: -32602, message: `Session not found: ${p.sessionId}` } });
      continue;
    }
    session = p.sessionId;
    ({ model, thinking, mode } = s);
    out({ id: m.id, result: { configOptions: configOptions(), modes: modesState() } });
  } else if (m.method === "session/set_mode") {
    mode = p.modeId;
    keep(session, { model, thinking, mode });
    out({ id: m.id, result: {} });
  } else if (m.method === "session/set_config_option") {
    if (p.configId === "model" && MODELS.some((x) => x.value === p.value)) {
      model = p.value;
      if (!currentLevels().includes(thinking)) thinking = "off";
    } else if (p.configId === "thinking" && currentLevels().includes(p.value)) {
      thinking = p.value;
    } else {
      out({ id: m.id, error: { code: -32602, message: `Invalid option ${p.configId}=${p.value}` } });
      continue;
    }
    keep(session, { model, thinking, mode });
    out({ id: m.id, result: { configOptions: configOptions() } });
  } else if (m.method === "session/prompt") {
    const text = (p.prompt ?? []).map((b) => b.text).join("");
    if (process.env.FAKE_VIBE_FAIL) {
      out({ id: m.id, error: { code: -32000, message: process.env.FAKE_VIBE_FAIL === "1" ? "Your Mistral sign-in has expired." : process.env.FAKE_VIBE_FAIL } });
      continue;
    }
    if (process.env.FAKE_VIBE_HANG || (process.env.FAKE_VIBE_STEER && text === "长轮")) {
      running = { id: m.id };
      said("working");
      continue;
    }
    said(`${model} ${thinking} ${mode} prompt:${text}`);
    update({ sessionUpdate: "usage_update", used: 4096, size: 131072 });
    out({
      id: m.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 3500, outputTokens: 420, totalTokens: 3920, cachedReadTokens: 1200 },
      },
    });
  } else if (m.method === "_monoid/steer" && process.env.FAKE_VIBE_STEER) {
    if (running === null || p.sessionId !== session || m.id !== p.deliveryId || !m.id.startsWith("vibe:")) {
      out({ id: m.id, result: { accepted: false } });
    } else {
      steerRequests.push(m.id);
    }
  } else if (m.method === "_test/vibe" && process.env.FAKE_VIBE_STEER) {
    // One write lets a test put the turn end and a steer reply in the same reader batch.
    const frames = p.actions.map(({ action, request, sessionId }) => {
      const id = steerRequests[request];
      if (action === "end") {
        const ended = { id: running.id, result: { stopReason: "end_turn" } };
        running = null;
        return ended;
      }
      if (id === undefined) throw new Error(`No fake steer request ${request}`);
      if (action === "read") return { method: "_monoid/steered", params: { sessionId: sessionId ?? session, deliveryId: id } };
      if (action === "reject") return { id, error: { code: -32602, message: "steer refused" }, result: { accepted: true } };
      if (action === "wrong-id") return { id: `${id}-wrong`, result: { accepted: true } };
      return { id, result: { accepted: action === "accept" ? true : "true" } };
    });
    frames.push({ id: m.id, result: {} });
    process.stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""));
  } else if (m.method === "session/cancel") {
    if (running !== null) {
      out({ id: running.id, result: { stopReason: "cancelled", usage: {} } });
      running = null;
    }
  } else if (m.id !== undefined && m.method !== undefined) {
    out({ id: m.id, error: { code: -32601, message: "Method not found", data: m.method } });
  }
}
