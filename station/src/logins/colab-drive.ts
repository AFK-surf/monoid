// station_task's drivemount (jobs/remote.ts `driveMount`): a Colab sandbox's VM of the chat's gets the account's Google
// Drive mounted, by `colab-sandbox.mjs drivemount-file` run as one of this station's logins, so the consent page Google
// gives (for the account named, `authuser` aside) reaches a person by the login's card and its end tells the agent
// (here, or on the station it asked from: `login.told`). What it is given goes in a 0600 spec file under the Colab pool,
// not on the login's command line (kept in its history), and stays there for colab-sandbox.mjs `reap` to remove, so
// the card can start the same login again. The file is named by what it asks (chat, sandbox, path, account): asked
// again while its login runs, the same command is the same login (Logins `start`), on the Pion station too.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { COLAB, type ColabAccount, colabPool, resolveColabAccount } from "../agents/sandbox.ts";
import type { Json } from "../store/store.ts";
import { type Login, type Logins, Refused, type Starter } from "./index.ts";

/// How long the call waits for the mount to finish or reach its consent page before answering with its login: past a
/// VM starting and its kernel answering (some 10 to 15 s), under a mesh request's 30 s (`IDLE_MS`). One slower (the CLI
/// installed first, a turn waited for) answers `mounting`, and its agent is told once it asks for consent (module.ts).
export const DRIVE_SETTLE_MS = 22_000;
/// The states a mount's call answers at: its consent asked, or its end.
export const driveSettled = (l: { state: string }) => ["browser", "code", "done", "failed", "cancelled"].includes(l.state);
/// Where Drive is mounted when no path is named (colab-sandbox.mjs DEFAULT_DRIVE_PATH).
export const DEFAULT_DRIVE_PATH = "/content/drive";

/// `path` as colab-sandbox.mjs `drivePathOf` takes it (checked here first, so a bad one is refused before any login).
export function drivePathOf(path: string | null): string {
  if (path === null || path === "") return DEFAULT_DRIVE_PATH;
  const words = path.replace(/\/+$/, "");
  if (!/^\/[A-Za-z0-9._/-]+$/.test(words) || words.length > 255 || words.split("/").some((w) => w === "." || w === "..")) {
    throw new Refused(400, `path ${JSON.stringify(path)} is not one Drive can be mounted at: an absolute path of letters, digits, ., _, - and /, like ${DEFAULT_DRIVE_PATH}`);
  }
  return words;
}

export type DriveMount = {
  workspace: string;
  /// The chat whose VM it is, as its tasks name it there (jobs' SandboxPlace `session`: `<station>:<session>` for a
  /// chat of another station's).
  chat: string;
  sandbox: string;
  account: string | null;
  path: string | null;
  starter: Starter;
};

export type DriveMountDeps = {
  data: string;
  logins: Logins;
  colabSandbox: (workspace: string, name: string) => { sandbox: { name: string; gpu: string }; accounts: ColabAccount[] } | null;
  link: (id: string) => string | null;
  node?: string;
  settleMs?: number;
};

/// The spec file of a mount, named by what it asks (Pion host_sessions `colab_drive.pion` `drive_spec_name`, the same).
export const driveSpecName = (chat: string, sandbox: string, path: string, account: string) =>
  `${createHash("sha256").update(`${chat}\0${sandbox}\0${path}\0${account}`).digest("hex").slice(0, 32)}.json`;

/// The mount `o` asks for, started as a login (or the one under way for it): mounted, needing a person's consent
/// (its login, for a card), or refused saying why.
export async function driveMount(deps: DriveMountDeps, o: DriveMount): Promise<Json> {
  const found = deps.colabSandbox(o.workspace, o.sandbox);
  if (found === null) throw new Refused(404, `no Google Colab sandbox ${o.sandbox} on this station for this workspace (station_list names them)`);
  if (found.accounts.length === 0) throw new Refused(409, `Google Colab sandbox ${o.sandbox} has no account for this workspace: add one in Settings → Profiles → Add Account → Google → Google Colab`);
  let picked: ColabAccount | null = null;
  try {
    if (o.account !== null) picked = resolveColabAccount(found.accounts, o.account);
  } catch (error) {
    throw new Refused(400, (error as Error).message);
  }
  const path = drivePathOf(o.path);
  const pool = colabPool(deps.data);
  const dir = join(pool, "mount-specs");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, driveSpecName(o.chat, found.sandbox.name, path, picked?.id ?? ""));
  const spec = { pool, gpu: found.sandbox.gpu, chat: o.chat, accounts: found.accounts, ...(picked !== null ? { account: picked.id } : {}), path };
  await writeFile(file, JSON.stringify(spec), { mode: 0o600 });
  const login = await deps.logins.start([deps.node ?? process.execPath, COLAB, "drivemount-file", file], o.starter);
  const now = (await deps.logins.waitUntil(login.id, deps.settleMs ?? DRIVE_SETTLE_MS, driveSettled)) ?? login;
  // Whose Drive: the account named, else the one the chat's VM is (or was last) of.
  const account = picked ?? (await chatAccount(colabPool(deps.data), o.chat, found.sandbox.gpu, found.accounts));
  const who = {
    ...(account !== null ? { account: account.id } : {}),
    ...(account?.email ? { email: account.email } : {}),
    ...(account?.name ? { name: account.name } : {}),
    path,
  };
  if (now.state === "done") {
    return { status: "mounted", ...who, message: `Google Drive is mounted at ${path} on this chat's ${found.sandbox.name} VM: tasks there see it (STILLFAIL_COLAB_DRIVE_MOUNT).` };
  }
  if (now.state === "failed" || now.state === "cancelled") {
    const why = now.state === "cancelled" ? "it was cancelled" : (now.error ?? "it failed").split("\n").filter((l) => !/https?:\/\//.test(l)).slice(-4).join(" / ");
    throw new Error(`Google Drive was not mounted on ${found.sandbox.name}: ${why}. Call drivemount again if it is still needed.`);
  }
  const link = deps.link(now.id);
  const status = now.state === "browser" || now.state === "code" ? "auth_required" : "mounting";
  return { status, login: now.id, ...(link !== null ? { link } : {}), ...who, next: driveNext(status, now.id, account?.email ?? null, null) };
}

/// What the agent does next with a mount's login: post its card (naming the station it is on when another's) and the
/// Google account to consent as.
export function driveNext(status: string, login: string, email: string | null, station: string | null): string {
  const card = `{type: "login", login: "${login}"${station !== null ? `, station: "${station}"` : ""}, assignee}`;
  return status === "auth_required"
    ? `Post a chat_post card ${card}, tell the person to consent ${email ? `as ${email} (pick that account in Google's chooser)` : "as the Colab profile's Google account"}, and end need_human. You are told when the mount ends.`
    : "The mount is still starting (setting up Colab CLI or VM): end waiting; you will be told as soon as Google asks for consent (with the login card to post) or the mount finishes.";
}

/// The account the chat's VM of `gpu` is of (one with Drive first), else the one the chat used last, else the only one.
async function chatAccount(pool: string, chat: string, gpu: string, accounts: readonly ColabAccount[]): Promise<ColabAccount | null> {
  let st: { vms?: Record<string, { chat?: string; gpu?: string; account?: string; driveMounted?: boolean }>; chatAccounts?: Record<string, string> } = {};
  try {
    st = JSON.parse(await readFile(join(pool, "state.json"), "utf8"));
  } catch {}
  const vms = Object.values(st.vms ?? {}).filter((v) => v.chat === chat && v.gpu === gpu);
  const id = (vms.find((v) => v.driveMounted === true) ?? vms[0])?.account ?? st.chatAccounts?.[chat];
  return accounts.find((a) => a.id === id) ?? (accounts.length === 1 ? accounts[0]! : null);
}

/// A drivemount asked of the station whose Colab sandbox it is (`colab.drivemount`, answered there by
/// `driveMountAsked`): its answer with that station named for the login's card.
export async function driveMountThere(
  ask: (hostId: string, request: Json) => Promise<Json>,
  hostId: string,
  hostName: string,
  o: { workspace: string; session: string; sandbox: string; account: string | null; path: string | null; starter: Starter },
): Promise<Json> {
  const answer = await ask(hostId, {
    method: "colab.drivemount", workspace: o.workspace, session: o.session, sandbox: o.sandbox, account: o.account, path: o.path,
    by: o.starter.by, chatTitle: o.starter.chatTitle ?? null,
  });
  if (answer === null || typeof answer !== "object" || typeof answer.status !== "string") throw new Error(`${hostName} gave no answer`);
  if (typeof answer.login !== "string") return answer;
  const email = typeof answer.email === "string" ? answer.email : null;
  return { ...answer, station: hostId, stationName: hostName, next: driveNext(answer.status, answer.login, email, hostId) };
}

/// `colab.drivemount` of station `peer`'s agent: its chat's VM here as its tasks from there name it (jobs' SandboxPlace
/// `session`, sessions_remote `sbx_session`: `<peer>:<session>`), its login's end told there (`peer`).
export async function driveMountAsked(deps: DriveMountDeps, peer: string, request: Json, workspace: string): Promise<Json> {
  const session = typeof request?.session === "string" ? request.session : "";
  const sandbox = typeof request?.sandbox === "string" ? request.sandbox : "";
  if (session === "" || sandbox === "") throw new Refused(400, "colab.drivemount needs session and sandbox");
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  const by = request.by && typeof request.by.email === "string" ? { email: String(request.by.email), name: String(request.by.name ?? "") } : { email: "", name: "" };
  const starter: Starter = { by, workspace: workspace || null, chat: null, chatTitle: str(request.chatTitle), peer: { station: peer, session } };
  return await driveMount(deps, { workspace, chat: `${peer}:${session}`, sandbox, account: str(request.account), path: str(request.path), starter });
}

/// What the agent of a mount is told once it asks for consent after its call answered `mounting` (`driveConsentTold`).
export function driveConsentNotice(login: Login, link: string | null, where: { station: string; name: string } | null): string {
  const card = `{type: "login", login: "${login.id}"${where ? `, station: "${where.station}"` : ""}, assignee}`;
  return `The Google Drive mount you asked for (login ${login.id} ${where ? `on ${where.name}` : "on this station"}) now asks for the person's consent at Google. Post a chat_post card ${card}, tell the person to consent as the Google account drivemount named (pick it in Google's chooser), and end need_human.${link ? ` (Its link: ${link}.)` : ""} You are told when the mount ends.`;
}

/// Tells a drivemount's agent, once, that its mount asks for consent where no call of the agent's waits on it any more
/// (it answered `mounting`: the CLI or a VM was slow to start); one a call waits on is told by that call's answer.
export function driveConsentTold(logins: Logins, tell: (login: Login, starter: Starter) => void): () => void {
  const told = new Set<string>();
  const offChanges = logins.changes((change) => {
    const login = logins.get(change.login);
    if (!login || login.endedAt !== undefined || told.has(login.id)) return;
    if (!login.command.includes("drivemount-file") || (login.state !== "browser" && login.state !== "code")) return;
    told.add(login.id);
    if (logins.heard(login.id)) return;
    const starter = logins.starterOf(login.id);
    if (starter) tell(login, starter);
  });
  const offEnded = logins.onEnded((login) => void told.delete(login.id));
  return () => (offChanges(), offEnded());
}
