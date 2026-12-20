// GitHub's OAuth device grant for a Copilot profile (the Copilot CLI's OAuth app): a code the person enters at
// github.com/login/device, then the token the profile keeps. Its sessions are given that token alone (agents/copilot.ts);
// a fine-grained PAT works the same way.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Device, DeviceAnswer } from "./console.ts";
import { copilotHome } from "../agents/copilot.ts";
import { profileFetch, type PoolLoginEgress } from "../ops/agent-env.ts";

/// The GitHub OAuth app the Copilot CLI signs in with.
const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const DEVICE_CODE = "https://github.com/login/device/code";
const ACCESS_TOKEN = "https://github.com/login/oauth/access_token";

const post = async (url: string, body: Record<string, string>, egress?: PoolLoginEgress): Promise<Record<string, unknown>> => {
  const headers = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
  const answer =
    egress !== undefined
      ? await profileFetch(url, { method: "POST", headers, body: new URLSearchParams(body).toString(), egress })
      : await fetch(url, { method: "POST", headers, body: new URLSearchParams(body) });
  const said = (await answer.json().catch(() => ({}))) as Record<string, unknown>;
  if (!answer.ok) throw new Error(typeof said.error_description === "string" ? said.error_description : `GitHub answered ${answer.status}`);
  return said;
};

/// A code to enter at github.com/login/device, and how often to ask whether it was entered.
export async function startCopilotDevice(egress?: PoolLoginEgress): Promise<Device> {
  const said = await post(DEVICE_CODE, { client_id: CLIENT_ID, scope: "read:user" }, egress);
  const deviceCode = String(said.device_code ?? "");
  const userCode = String(said.user_code ?? "");
  const url = String(said.verification_uri ?? "https://github.com/login/device");
  const expires = Number(said.expires_in);
  const interval = Number(said.interval);
  if (deviceCode === "" || userCode === "") throw new Error("GitHub did not give a device code");
  return { deviceCode, userCode, url, expiresInMs: (Number.isFinite(expires) ? expires : 900) * 1000, intervalMs: (Number.isFinite(interval) ? interval : 5) * 1000 };
}

/// Whether the code was entered: the token, still waiting, or GitHub's refusal.
export async function copilotDeviceToken(deviceCode: string, egress?: PoolLoginEgress): Promise<DeviceAnswer> {
  const said = await post(ACCESS_TOKEN, {
    client_id: CLIENT_ID,
    device_code: deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  }, egress);
  const access = typeof said.access_token === "string" ? said.access_token : "";
  if (access !== "") return { token: { access, refresh: "", expiresInMs: 365 * 24 * 60 * 60 * 1000, org: null } };
  const error = typeof said.error === "string" ? said.error : "unknown_error";
  if (error === "authorization_pending") return { pending: true, slowDown: false };
  if (error === "slow_down") return { pending: true, slowDown: true };
  return { error };
}

/// Where a Copilot profile keeps its GitHub token (in its own home, beside what the station keeps of Copilot there).
export const copilotTokenFile = (home: string) => join(copilotHome(home), "github-token");

/// Writes the token the sign-in gave, readable by its owner alone.
export async function writeCopilotToken(home: string, token: string): Promise<void> {
  const file = copilotTokenFile(home);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${token}\n`, { mode: 0o600 });
}
