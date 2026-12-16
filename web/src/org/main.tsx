import "../styles/index.ts";
import "@fontsource-variable/inter";
import { render } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import { Boxes, Chart, Users, Server, List, More } from "@stillfail/ui/icons.tsx";
import { followAppearance, useDark } from "../theme.ts";
import { I18nRoot, lang } from "../i18n.ts";
import {
  loadAccounts,
  retryAccounts,
  useAccounts,
  signOut,
  type Account,
  useRetired,
  useStorageFailure,
} from "../admin/auth.ts";
import { setPrefs } from "../admin/prefs.ts";
import { signInFrom } from "../login/return-to.ts";
import { loadWords } from "../admin/words.ts";
import { client, follow } from "./api.ts";
import {
  RefreshNotice,
  css,
  word,
  Shell,
  Sidebar,
  Surface,
  EmptyState,
  ConfirmDialog,
} from "./primitives.tsx";
import {
  sections,
  errorText,
  visible,
  route,
  rights,
  invalidated,
  type Data,
  type ConsoleProps,
} from "./model.ts";
import type { OrgSummary, OrgList } from "../../../cloud/src/types.ts";
import { Overview, Security } from "./overview.tsx";
import { Members, Workspaces } from "./people.tsx";
import { Stations } from "./stations.tsx";

const root = document.getElementById("app")!;
const icons = { overview: Chart, workspaces: Boxes, members: Users, stations: Server, audit: List };

const login = () => location.assign(signInFrom(location));
function App() {
  const accounts = useAccounts(),
    failed = useStorageFailure(),
    retired = useRetired();
  const [sub, pick] = useState("");
  const account = accounts?.find((a) => a.sub === sub) ?? accounts?.at(-1);
  if (retired || failed)
    return (
      <EmptyState>
        <p>{word(retired ? "retired" : "storageFailed")}</p>
        <button
          onClick={() =>
            retired ? location.reload() : void retryAccounts().catch(() => undefined)
          }
        >
          {word(retired ? "reload" : "retry")}
        </button>
      </EmptyState>
    );
  if (!account)
    return (
      <EmptyState>
        <h1>{word("title")}</h1>
        <button data-primary onClick={login}>
          {word("login")}
        </button>
      </EmptyState>
    );
  return (
    <Home
      key={`${account.sub}\u0000${account.session}`}
      account={account}
      pick={pick}
      accounts={accounts!}
    />
  );
}
function Home({
  account,
  accounts,
  pick,
}: {
  account: Account;
  accounts: Account[];
  pick: (s: string) => void;
}) {
  const { sub, session } = account;
  const [orgs, setOrgs] = useState<OrgSummary[]>(),
    [path, setPath] = useState(location.pathname),
    [error, fail] = useState(""),
    [settings, show] = useState(false);
  const dark = useDark();
  const { org, section } = route(path, orgs ?? []);
  const request = client(sub, session);
  const version = useRef(0),
    update = useRef<((lists?: OrgList[]) => void) | null>(null);
  const read = () => {
    const n = ++version.current;
    request<{ orgs: OrgSummary[] }>("").then(
      (v) => {
        if (n === version.current) {
          setOrgs(v.orgs);
          fail("");
        }
      },
      (e) => {
        if (n === version.current) fail(errorText(e));
      },
    );
  };
  useEffect(() => {
    read();
    const pop = () => setPath(location.pathname);
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const listener = useRef<Parameters<typeof follow>[1]>(() => {});
  useEffect(() => {
    listener.current = (event) => {
      if (!event || event.lists?.includes("overview")) read();
      if (org) update.current?.(event ? invalidated(section, org.id, event) : undefined);
    };
  }, [org?.id, section]);
  useEffect(() => follow(sub, (event) => listener.current(event)), [sub]);
  useEffect(() => {
    if (org) history.replaceState(null, "", `/${org.id}/${section}`);
  }, [org?.id, section, path]);
  function go(s: OrgList, id = org?.id) {
    const next = `/${id}/${s}`;
    history.pushState(null, "", next);
    setPath(next);
  }
  const controls = (
    <>
      {accounts.length > 1 ? (
        <select
          aria-label={word("account")}
          value={sub}
          onChange={(e) => pick(e.currentTarget.value)}
        >
          {accounts.map((a) => (
            <option key={a.sub} value={a.sub}>
              {a.email}
            </option>
          ))}
        </select>
      ) : (
        <small>{account.email}</small>
      )}
      <div class={css.flow}>
        <button onClick={() => setPrefs({ appearance: dark ? "light" : "dark" })}>
          {word(dark ? "light" : "dark")}
        </button>
        <button onClick={() => signOut(sub).catch((e) => fail(errorText(e)))}>
          {word("logout")}
        </button>
      </div>
      <button onClick={login}>{word("switch")}</button>
    </>
  );
  if (!org)
    return (
      <EmptyState>
        <h1>{word("title")}</h1>
        {error || word(orgs ? "none" : "loading")}
        {error && <button onClick={read}>{word("retry")}</button>}
        {controls}
      </EmptyState>
    );
  return (
    <>
      <Sidebar>
        <div class={css.stack}>
          <div class={css.pair}>
            <strong>{word("title")}</strong>
            <div class={css.mobile}>
              <button aria-label={word("account")} onClick={() => show(true)}>
                <More size={16} />
              </button>
            </div>
          </div>
          <select
            aria-label={word("org")}
            value={org.id}
            onChange={(e) => go("overview", e.currentTarget.value)}
          >
            {orgs?.map((o) => (
              <option key={o.id} disabled={o.role === "member"} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <div class={css.pair}>
            <small>{word(org.role)}</small>
            {org.status === "suspended" && <span data-danger>{word(org.status)}</span>}
          </div>
        </div>
        {error && (
          <div role="alert">
            {error}
            <button onClick={read}>{word("retry")}</button>
          </div>
        )}
        <nav class={css.nav}>
          {sections.map((s) => {
            const Icon = icons[s];
            return (
              <button
                key={s}
                aria-label={word(s)}
                aria-current={s === section ? "page" : undefined}
                onClick={() => go(s)}
              >
                <Icon size={18} />
                <span>{word(s)}</span>
              </button>
            );
          })}
        </nav>
        <div class={css.bottom}>{controls}</div>
        {settings && (
          <ConfirmDialog title="account" close={() => show(false)}>
            {controls}
          </ConfirmDialog>
        )}
      </Sidebar>
      <Page
        key={org.id + section + org.role + org.status}
        {...{ org, section, update, go, sub, request }}
      />
    </>
  );
}
function Page({
  org,
  section,
  update,
  go,
  sub,
  request,
}: {
  org: OrgSummary;
  section: OrgList;
  update: { current: ((lists?: OrgList[]) => void) | null };
  go: ConsoleProps["go"];
  sub: string;
  request: ReturnType<typeof client>;
}) {
  const [data, set] = useState<Partial<Data>>({}),
    [errors, fail] = useState<Partial<Record<OrgList, string>>>({});
  const error = Object.values(errors).find(Boolean);
  const versions = useRef<Partial<Record<OrgList, number>>>({});
  const call: ConsoleProps["call"] = (path, method, body) =>
    request("/" + org.id + path, method, body);
  // The two collection endpoints wrap their rows, the other three return the view directly.
  async function read(k: OrgList) {
    switch (k) {
      case "overview":
        return call<Data["overview"]>("");
      case "workspaces":
        return (await call<Pick<Data, "workspaces">>("/workspaces")).workspaces;
      case "members":
        return (await call<Pick<Data, "members">>("/members")).members;
      case "stations":
        return call<Data["stations"]>("/stations");
      case "audit":
        return call<Data["audit"]>(section === "overview" ? "/audit?limit=5" : "/audit?limit=50");
    }
  }
  const refresh = (lists = visible[section]) => {
    if (!lists.length) return;
    for (const k of lists) {
      const n = (versions.current[k] = (versions.current[k] ?? 0) + 1);
      read(k).then(
        (result) => {
          if (versions.current[k] !== n) return;
          set((old) => ({ ...old, [k]: result }));
          fail((old) => (old[k] ? { ...old, [k]: "" } : old));
        },
        (e) => {
          if (versions.current[k] === n) fail((old) => ({ ...old, [k]: errorText(e) }));
        },
      );
    }
  };
  useEffect(() => {
    update.current = refresh;
    refresh();
    return () => {
      update.current = null;
    };
  }, [update, org.id, section]);
  const notice = error && (
    <div class={css.notice} role="alert">
      {error}
      <button onClick={() => refresh()}>{word("retry")}</button>
    </div>
  );
  if (visible[section].some((k) => !data[k])) return <Surface>{notice || word("loading")}</Surface>;
  const props = { ...rights(org), org, sub, go, call, refresh: () => refresh() };
  function view() {
    switch (section) {
      case "overview":
        return (
          <Overview
            {...props}
            overview={data.overview!}
            audit={data.audit!}
            stations={data.stations!}
          />
        );
      case "members":
        return <Members {...props} workspaces={data.workspaces!} members={data.members!} />;
      case "workspaces":
        return (
          <Workspaces
            {...props}
            overview={data.overview!}
            workspaces={data.workspaces!}
            members={data.members!}
          />
        );
      case "stations":
        return <Stations {...props} stations={data.stations!} workspaces={data.workspaces!} />;
      case "audit":
        return <Security {...props} overview={data.overview!} audit={data.audit!} />;
    }
  }
  return <RefreshNotice.Provider value={notice}>{view()}</RefreshNotice.Provider>;
}
async function start() {
  followAppearance();
  await loadWords(lang());
  document.title = word("title");
  const path = location.pathname.replace(/\/+$/, "");
  if (path === "/login" || path === "/auth/callback") {
    const [page, own] = await Promise.all([
      import("../login/page.tsx"),
      import("../admin/signin.tsx"),
    ]);
    page.show(root, path, <own.AdminSignIn title={word("title")} lead={word("login")} />);
  } else {
    await loadAccounts().catch(() => undefined);
    render(
      <I18nRoot>
        <Shell>
          <App />
        </Shell>
      </I18nRoot>,
      root,
    );
  }
}
start().catch((e) => {
  root.textContent = errorText(e);
  const retry = document.createElement("button");
  retry.textContent = "↻";
  retry.onclick = () => location.reload();
  root.append(retry);
});
