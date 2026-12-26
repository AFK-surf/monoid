// Where a console sends someone to add a machine's station to a workspace, with no command to copy (Monoid's console:
// its cloud/DESIGN.md §3.14, "Connect"): `?return=<console>/connect/station&state=…&name=<the machine's name>`. They
// pick a workspace they manage; the core makes its enrollment as the app's 添加 station does (`workspace.enroll`: in a
// locked workspace with its lock's head as this device holds it), and the command goes back to the console as a form
// (OpenID's form_post), so the token is in no address, history or Referer. Only a console CONNECT_CONSOLES lists is
// sent anything: the web's Worker lets that one alone in the page's form-action, and answers any other with
// `?refused=1` (cloud/src/web.ts connectConsole). Cancelling posts `error=access_denied`, so the console says so.
// In provisioning mode the console gets a reusable key. Only a workspace key can carry a lock head.
// Organization keys can also enroll stations into inventory or a compute pool without a workspace.
import { render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { addWords, I18nRoot, t, type Words } from "@stillfail/ui/i18n.ts";
import zhPages from "../../../client/i18n/catalog/zh/web-pages.json" with { type: "json" };
import zhTwPages from "../../../client/i18n/catalog/zh-TW/web-pages.json" with { type: "json" };
import enPages from "../../../client/i18n/catalog/en/web-pages.json" with { type: "json" };
import jaPages from "../../../client/i18n/catalog/ja/web-pages.json" with { type: "json" };
import koPages from "../../../client/i18n/catalog/ko/web-pages.json" with { type: "json" };
import { core } from "../core/react.ts";
import { NAME } from "../channel.ts";
import { accounts, signInHere, takeSignedIn } from "./core.ts";
import { Button, ButtonLink } from "@stillfail/ui/button.tsx";
import { ErrorLine, RadioChoices, TextInput } from "@stillfail/ui/fields.tsx";
import { Field } from "@stillfail/ui/parts.tsx";
import { StandActions, StandPage } from "@stillfail/ui/standPage.tsx";
import * as own from "./connect.css.ts";

addWords({ zh: zhPages as Words, "zh-TW": zhTwPages as Words, en: enPages as Words, ja: jaPages as Words, ko: koPages as Words });

/** A workspace, with the account (`sub`) that manages it: a call to the cloud goes as that account. */
type Workspace = {
  kind: "workspace"; id: string; name: string; email: string; account: string;
  org: { id: string; name: string; allow_byod_station?: boolean } | null;
};
type OrgTarget = {
  org: string; org_name: string; mode: "agent" | "compute";
  workspace: string | null; workspace_name: string | null; pool: string | null; pool_name: string | null;
};
type OrgChoice = { kind: "org"; id: string; account: string; email: string; target: OrgTarget };
type Choice = Workspace | OrgChoice;

function readNonBlank(obj: object, key: "message" | "code"): string | null {
  try {
    const value = (obj as Record<string, unknown>)[key];
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (typeof err === "object" && err !== null) {
    const msg = readNonBlank(err, "message");
    if (msg !== null) return msg;
    const code = readNonBlank(err, "code");
    if (code !== null) return code;
    try {
      if (err instanceof Error) return "";
    } catch {
      return "";
    }
  }
  if (err == null) return "";
  try {
    return String(err);
  } catch {
    return "";
  }
}

function parseReturnHost(back: string): string {
  const trimmed = back.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.host;
  } catch {
    return "";
  }
}

function isOrgTarget(value: unknown): value is OrgTarget {
  if (typeof value !== "object" || value === null) return false;
  const target = value as Record<string, unknown>;
  return (
    typeof target.org === "string"
    && target.org.trim() !== ""
    && typeof target.org_name === "string"
    && (target.mode === "agent" || target.mode === "compute")
  );
}

function isUnsupportedOrgTargets(err: unknown): boolean {
  try {
    const code = (err as { code?: unknown })?.code;
    return code === "not_found" || code === "http_404" || code === "unsupported";
  } catch {
    return false;
  }
}

async function orgChoices({ sub, email }: { sub: string; email: string }): Promise<OrgChoice[]> {
  try {
    const res = await core().call("org.provisionTargets", { account: sub }) as unknown;
    const rawTargets = Array.isArray(res)
      ? res
      : typeof res === "object" && res !== null && Array.isArray((res as { targets?: unknown }).targets)
        ? (res as { targets: unknown[] }).targets
        : [];
    return rawTargets.filter(isOrgTarget).map((target) => ({
      kind: "org", account: sub, email, target,
      id: JSON.stringify([sub, target.org, target.mode, target.workspace, target.pool]),
    }));
  } catch (err) {
    // Older clouds only support workspace keys.
    if (isUnsupportedOrgTargets(err)) return [];
    throw err;
  }
}

function provisionChoices(orgs: OrgChoice[], managed: Workspace[]): Choice[] {
  const covered = new Set(orgs.flatMap(({ target }) => target.mode === "agent" && target.workspace
    ? [JSON.stringify([target.org, target.workspace])] : []));
  return [...orgs, ...managed.filter((w) => !w.org ||
    (w.org.allow_byod_station !== false && !covered.has(JSON.stringify([w.org.id, w.id]))))];
}

function option(choice: Choice, several: boolean) {
  const { id: value, email } = choice;
  if (choice.kind === "workspace") return { value, label: choice.name, ...(several ? { meta: email } : {}) };
  const target = choice.target;
  const compute = target.mode === "compute";
  const label = compute ? target.pool_name || target.pool : target.workspace && (target.workspace_name || target.workspace);
  const parts = (compute || target.workspace
    ? [target.org_name, t(compute ? "web-pages.cloud.connect.provision.computePool" : "web-pages.cloud.connect.provision.agent")]
    : [t("web-pages.cloud.connect.provision.inventory")]).filter(Boolean);
  if (several && email) parts.push(email);
  const meta = parts.length === 1 ? parts[0] : <span className={own.metaParts}>{parts.map((part, i) => <span key={i}>{part}</span>)}</span>;
  return { value, label: label || target.org_name, meta };
}

/** What the core said of the workspaces: null until every account answered. */
type Listed = { managed: Workspace[] } | null;

const MANAGERS = ["owner", "admin"];

/** The workspaces the accounts signed in here manage, of the `workspaces` topic (sync/cloud.ts workspacesValue). */
function managedOf(value: unknown): Listed {
  if (!Array.isArray(value)) return null;
  const managed: Workspace[] = [];
  for (const rawEntry of value) {
    if (typeof rawEntry !== "object" || rawEntry === null) continue;
    const entry = rawEntry as Record<string, unknown>;
    if (entry.loaded !== true && entry.error === undefined) return null;
    const of = (typeof entry.account === "object" && entry.account !== null ? entry.account : {}) as { sub?: unknown; email?: unknown };
    if (typeof of.sub !== "string" || of.sub.trim() === "") continue;
    const email = typeof of.email === "string" ? of.email : "";
    for (const rawWorkspace of Array.isArray(entry.workspaces) ? entry.workspaces : []) {
      if (typeof rawWorkspace !== "object" || rawWorkspace === null) continue;
      const w = rawWorkspace as Record<string, unknown>;
      if (typeof w.id !== "string" || w.id.trim() === "" || !MANAGERS.includes(String(w.role)) || managed.some((m) => m.id === w.id)) continue;
      const rawOrg = w.org;
      const org: Workspace["org"] = (
        typeof rawOrg === "object"
        && rawOrg !== null
        && typeof (rawOrg as { id?: unknown }).id === "string"
        && (rawOrg as { id: string }).id.trim() !== ""
      )
        ? {
            id: (rawOrg as { id: string }).id,
            name: typeof (rawOrg as { name?: unknown }).name === "string" ? (rawOrg as { name: string }).name : "",
            ...((rawOrg as { allow_byod_station?: unknown }).allow_byod_station === false ? { allow_byod_station: false } : {}),
          }
        : null;
      managed.push({
        kind: "workspace", id: w.id, name: typeof w.name === "string" && w.name !== "" ? w.name : w.id,
        email, account: of.sub, org,
      });
    }
  }
  return { managed };
}

/** Sends `fields` to the console as a form, leaving this page. */
function postBack(to: string, fields: Record<string, string>): void {
  const host = document.body ?? document.documentElement;
  if (!host) return;
  const form = document.createElement("form");
  form.method = "post";
  form.action = to;
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }
  host.append(form);
  form.submit();
}

function Connect() {
  const query = new URLSearchParams(location.search);
  const back = query.get("return") ?? "";
  const state = query.get("state") ?? "";
  const asked = (query.get("name") ?? "").trim().slice(0, 64);
  const provision = query.get("mode") === "provision";
  /** The catalog's key for this mode's words: the provisioning key's where it has its own. */
  const k = (key: string) => `web-pages.cloud.connect.${provision ? `provision.${key}` : key}`;
  const consoleHost = useMemo(() => parseReturnHost(back), [back]);
  const refused = query.has("refused") || !consoleHost || !state.trim();
  const mounted = useRef(true);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [listed, setListed] = useState<Listed>(null);
  const [orgs, setOrgs] = useState<OrgChoice[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [multiAccount, setMultiAccount] = useState(false);
  const [selection, setSelection] = useState("");
  const [name, setName] = useState(asked);
  const [busy, setBusy] = useState<"adding" | "handing" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (refused) return;
    let active = true;
    void (async () => {
      try {
        await takeSignedIn();
        if (!active) return;
        const rawAccounts = await accounts();
        if (!active) return;
        const signed = Array.isArray(rawAccounts)
          ? rawAccounts.filter((item) => typeof item?.sub === "string" && item.sub.trim() !== "")
          : [];
        setSignedIn(signed.length > 0);
        if (provision && signed.length) {
          setMultiAccount(signed.length > 1);
          const loadedOrgs = (await Promise.all(signed.map(orgChoices))).flat();
          if (active) setOrgs(loadedOrgs);
        }
      } catch (err) {
        if (active) setLoadError(errorText(err));
      }
    })();
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!signedIn) return;
    try {
      return core().subscribe({ topic: "workspaces" }, (value) => {
        const now = managedOf(value);
        setListed(now);
        if (!provision && now?.managed.length === 1) setSelection((w) => w || now.managed[0]!.id);
      }, () => setListed({ managed: [] }), () => {
        setListed(null);
        setSelection("");
      });
    } catch (err) {
      setLoadError(errorText(err));
      return;
    }
  }, [signedIn]);

  const page = (title: string, lead: string, action?: [string, string]) => (
    <StandPage title={title} lead={lead} actions={action && <ButtonLink href={action[1]}>{action[0]}</ButtonLink>} />
  );
  const home: [string, string] = [t("web-pages.cloud.backTo", { name: NAME }), "/"];

  if (refused) return page(t("web-pages.cloud.connect.refused"), t("web-pages.cloud.connect.refusedBody", { name: NAME }), home);
  if (signedIn === false) return page(t("web-pages.cloud.slackInstalled.signIn", { name: NAME }), t("web-pages.cloud.connect.signInBody", { name: NAME }), [t("web-pages.cloud.slackInstalled.signIn", { name: NAME }), signInHere()]);
  if (busy === "handing") return page(t("web-pages.cloud.connect.handing", { host: consoleHost }), "");
  if (loadError !== null) return page(t(k("title")), t(provision ? "web-pages.cloud.connect.provision.loadFailed" : "web-pages.cloud.connect.failed", { error: loadError }), home);
  if (signedIn === null || listed === null || (provision && !orgs)) return page(t("web-pages.cloud.connect.reading"), "");
  const choices = orgs ? provisionChoices(orgs, listed.managed) : listed.managed;
  if (provision && !choices.length) return page(t(k("empty")), t(k("emptyBody"), { name: NAME }), home);
  if (choices.length === 0) return page(t("web-pages.cloud.connect.noWorkspace"), t("web-pages.cloud.connect.noWorkspaceBody", { name: NAME }), home);

  const several = provision ? multiAccount : new Set(listed.managed.map((w) => w.email)).size > 1;
  const selected = provision && choices.length === 1 ? choices[0]!.id : selection;
  const chosen = choices.find((w) => w.id === selected);
  const field = t(provision ? k("target") : "web-pages.cloud.connect.workspace");
  const join = async (e: Event) => {
    e.preventDefault();
    if (!chosen || !name.trim() || busy) return;
    setBusy("adding");
    setError(null);
    try {
      if (chosen.kind === "org") {
        const { org, mode, workspace, workspace_name, pool } = chosen.target;
        const made = await core().call("org.createProvisionKey", {
          account: chosen.account, org, name: name.trim(), mode,
          ...(workspace ? { workspace } : {}), ...(pool ? { pool } : {}),
        }) as { key?: unknown };
        if (!mounted.current) return;
        if (typeof made?.key !== "string") throw new Error(t(k("noKey")));
        setBusy("handing");
        postBack(back, { state, provision_key: made.key, ...(workspace ? { workspace, workspace_name: workspace_name ?? workspace } : {}) });
        return;
      }
      const workspace = chosen.id;
      if (provision) {
        const made = (await core().call("workspace.createProvisionKey", { workspace, name: name.trim(), account: chosen.account })) as { key?: unknown; lock?: unknown };
        if (!mounted.current) return;
        if (typeof made?.key !== "string") throw new Error(t("web-pages.cloud.connect.provision.noKey"));
        setBusy("handing");
        postBack(back, { state, provision_key: made.key, workspace: chosen.id, workspace_name: chosen.name, ...(typeof made.lock === "string" ? { lock: made.lock } : {}) });
        return;
      }
      const made = (await core().call("workspace.enroll", { workspace, name: name.trim(), account: chosen.account })) as { command?: unknown };
      if (!mounted.current) return;
      if (typeof made?.command !== "string") throw new Error(t("web-pages.cloud.connect.noCommand"));
      setBusy("handing");
      postBack(back, { state, command: made.command });
    } catch (err) {
      if (!mounted.current) return;
      setBusy(null);
      setError(errorText(err));
    }
  };
  return (
    <StandPage title={t(k("title"))} lead={provision ? t(k("targetLead"), { host: consoleHost }) : t("web-pages.cloud.connect.lead", { host: consoleHost, machine: asked || t("web-pages.cloud.connect.aMachine") })}>
      <form className={own.form} onSubmit={join}>
        <Field label={field}>
          <RadioChoices name="workspace" label={field} value={selected} onChange={setSelection} disabled={busy !== null}
            options={choices.map((choice) => option(choice, several))} />
        </Field>
        <Field label={t(k("name"))} htmlFor="connect-name">
          <TextInput id="connect-name" value={name} maxLength={64} disabled={busy !== null} onInput={(e) => setName(e.currentTarget.value)} />
        </Field>
        <p className={own.note}>{t(k(provision ? "targetNote" : "note"), { host: consoleHost })}</p>
        {error !== null && <ErrorLine>{t(k("failed"), { error })}</ErrorLine>}
        <StandActions>
          <Button disabled={busy !== null} onClick={() => { setBusy("handing"); postBack(back, { state, error: "access_denied" }); }}>
            {t("web-pages.cloud.connect.cancel")}
          </Button>
          <Button type="submit" variant="primary" busy={busy === "adding"} disabled={!chosen || !name.trim() || busy !== null}>
            {busy === "adding" ? t(k("adding")) : t(k("add"))}
          </Button>
        </StandActions>
      </form>
    </StandPage>
  );
}

export function show(root: HTMLElement): void {
  // (in place of the splash index.html paints first)
  root.replaceChildren();
  render(<I18nRoot><Connect /></I18nRoot>, root);
}
