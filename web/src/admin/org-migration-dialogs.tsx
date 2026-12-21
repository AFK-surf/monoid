import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "preact/compat";
import { Link } from "wouter-preact";
import { useToast } from "@stillfail/ui/toast.tsx";
import { t } from "../i18n.ts";
import { Button, Dialog, ErrorLine, Field, SearchInput, Select, SwitchRow, TextArea } from "../ui.tsx";
import { useActionSaid } from "./action-core.ts";
import { useAction } from "./action.ts";
import { admin } from "./api.ts";
import type { Account } from "./auth.ts";
import * as css from "./console.css.ts";
import { BYOD_RESOURCES, buildAdoptPayload, canConfirmAdopt, importableGuestEmails, parseEmails, pastedWorkspaceId, shortStationId, unclaimedStationsOf } from "./org-migration.ts";
import type { Guardrails } from "./org-quotas.ts";
import { PATH, useKept } from "./shared.tsx";
import type { PlatformAccess, WorkspacePage } from "./types.ts";

// Re-render at the next deadline, even if no organization changes on the server.
export function usePlatformAccess(orgs: PlatformAccess[] | undefined) {
  const [revision, refresh] = useState(0);
  const now = Date.now() / 1000;
  const enabled = ({ platform_access_until: until }: PlatformAccess) => typeof until === "number" && until > now;
  let next = Infinity;
  for (const org of orgs ?? []) if (enabled(org)) next = Math.min(next, org.platform_access_until!);
  useEffect(() => {
    if (next === Infinity) return;
    // A 30-day grant exceeds the browser's maximum timeout.
    const timer = setTimeout(() => refresh((n) => n + 1), Math.min(2_147_483_647, next * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [next, revision]);
  return enabled;
}

type Target = { id: string; name: string };
export type AdminOrgSummary = Target & PlatformAccess & Partial<Guardrails> & { status: "active" | "suspended" };
type Props = { account: Account; onClose(): void };
type Imported = Awaited<ReturnType<typeof admin.importOrgMembers>>;
type Preview = Awaited<ReturnType<typeof admin.previewAdoptWorkspace>>;
type Match = Awaited<ReturnType<typeof admin.searchWorkspaces>>[number];

export function DialogFooter({ error, children }: { error: Error | null; children: ReactNode }) {
  return <div className={css.dialogFootStack}>
    {error && <ErrorLine>{error.message}</ErrorLine>}
    <div className={css.dialogFootRow}>{children}</div>
  </div>;
}

function TargetLine({ target, label, children }: { target: Target; label: string; children?: ReactNode }) {
  return <div className={css.orgHead}>
    <div className={css.growStack}>
      <span className={css.hint}>{label}</span>
      {target.name && <strong>{target.name}</strong>}
      <span className={css.hint}>{target.id}</span>
    </div>
    {children}
  </div>;
}

function Results({ result }: { result: Imported }) {
  return <div className={css.choices} role="status">
    <dl className={css.probeItems}>
      {(["joined", "invited", "already", "suspended"] as const).map((key) =>
        <div key={key}><dt>{t(`web-pages.admin.orgs.result.${key}`)}</dt><dd>{result[key].length}</dd></div>)}
    </dl>
    {result.suspended.length > 0 && <>
      <span className={css.warning}>{t("web-pages.admin.orgs.restore")}</span>
      {result.suspended.map((email) => <span key={email}>{email}</span>)}
    </>}
  </div>;
}

export function ImportMembersDialog({ account, org, onClose }: Props & { org: Target }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<Imported | null>(null);
  const emails = parseEmails(text);
  const submit = useAction(() => admin.importOrgMembers(account.sub, org.id, emails), (r) => setResult(r));
  return <Dialog open onClose={onClose} title={t("web-pages.admin.orgs.importTitle")}
    footer={<DialogFooter error={submit.error}>
      {result ? <>
        <Button onClick={() => { setText(""); setResult(null); }}>{t("web-pages.admin.orgs.moreImports")}</Button>
        <Button variant="primary" onClick={onClose}>{t("common.done")}</Button>
      </> : <>
        <Button variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!emails.length} busy={submit.busy} onClick={() => submit.run()}>{t("web-pages.admin.orgs.import")}</Button>
      </>}
    </DialogFooter>}>
    <TargetLine target={org} label={t("web-pages.admin.orgs.target")} />
    {result ? <Results result={result} /> :
      <Field label={t("web-pages.admin.orgs.emails")} hint={t("web-pages.admin.orgs.separators")} htmlFor="org-emails">
        <TextArea id="org-emails" className={css.replyInput} rows={5} value={text} disabled={submit.busy}
          placeholder="alice@example.com, bob@example.com" onInput={(e) => setText(e.currentTarget.value)} />
      </Field>}
  </Dialog>;
}

function toggle(selected: string[], id: string) {
  return selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
}

export function ClaimStationsDialog({ account, org, workspace, stations, onClose }: Props & {
  org: Target; workspace: Target; stations: readonly (Target & { managed?: "org" })[];
}) {
  const toast = useToast();
  const { value, error: loadError } = useKept<{ orgs: AdminOrgSummary[] }>({ topic: "admin", account: account.sub, list: "orgs" });
  const enabled = usePlatformAccess(value?.orgs);
  const targetOrg = value?.orgs.find((o) => o.id === org.id);
  const canAssist = !!targetOrg && targetOrg.status === "active" && enabled(targetOrg);
  const available = unclaimedStationsOf(stations);
  const [checked, setChecked] = useState(() => available.map((s) => s.id));
  const selected = available.filter((s) => checked.includes(s.id)).map((s) => s.id);
  const claim = useAction(() => admin.claimOrgStations(account.sub, org.id, { workspace: workspace.id, stations: selected }), (r) => {
    toast(r.already.length ? t("web-pages.admin.orgs.claimedBoth", { n: r.claimed.length, already: r.already.length })
      : t("web-pages.admin.orgs.claimed", { n: r.claimed.length }));
    onClose();
  });
  return <Dialog open onClose={onClose} title={t("web-pages.admin.ws.claim")}
    footer={<DialogFooter error={loadError ?? claim.error}>
      <Button variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant="primary" busy={claim.busy} disabled={!selected.length || !canAssist} onClick={() => claim.run()}>{t("web-pages.admin.orgs.confirmClaim")}</Button>
    </DialogFooter>}>
    <TargetLine target={org} label={t("web-pages.admin.ws.org")} />
    {targetOrg?.status === "active" && !canAssist && <span className={css.hint}>{t("web-pages.admin.orgs.platformAccessHint")}</span>}
    {targetOrg?.status === "suspended" && <span className={css.warning}>{t("core-misc.cloud.org_suspended")}</span>}
    <TargetLine target={workspace} label={t("web-pages.admin.orgs.workspace")} />
    <div className={css.choices}>
      {available.map((s) => <label key={s.id} className={css.choice}>
        <input type="checkbox" checked={checked.includes(s.id)} disabled={claim.busy} onChange={() => setChecked(toggle(checked, s.id))} />
        <span className={css.growStack}>
          {s.name && <span>{s.name}</span>}
          <span className={css.stationId} title={s.id}>{shortStationId(s.id)}</span>
        </span>
      </label>)}
    </div>
  </Dialog>;
}

function WorkspaceSearch({ sub, select, report }: { sub: string; select(w: Target): void; report(error: Error | null): void }) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[] | null>(null);
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      void admin.searchWorkspaces(sub, query).then((rows) => {
        if (current) setMatches(rows);
      }, (error: Error) => { if (current) { setMatches([]); report(error); } });
    }, query ? 200 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [sub, query, report]);
  const id = pastedWorkspaceId(query);
  return <>
    <SearchInput value={query} label={t("web-pages.admin.orgs.workspace")} placeholder={t("web-pages.admin.orgs.search")}
      clearable onChange={(q) => { setMatches(null); report(null); setQuery(q); }} />
    <div className={css.choices}>
      {id && <Button onClick={() => select({ id, name: "" })}>{t("web-pages.admin.orgs.useId")}</Button>}
      {matches?.length === 0 && <span className={css.hint}>{t("web-pages.admin.orgs.noMatches")}</span>}
      {matches?.map((w) => <button type="button" className={css.choice} key={w.id} onClick={() => select(w)}>
        <span className={css.growStack}><strong>{w.name}</strong><span className={css.hint}>{w.id}</span></span>
        <span className={css.hint}>{t("web-pages.admin.orgs.membersCount", { n: w.membersCount })}</span>
        <span className={css.hint}>{t("web-pages.admin.orgs.stationsCount", { n: w.stationsCount })}</span>
      </button>)}
    </div>
  </>;
}

type Adoption = Props & ({ fixedOrg: AdminOrgSummary; fixedWorkspace?: never } | { fixedOrg?: never; fixedWorkspace: Target });

export function AdoptWorkspaceDialog({ account, fixedOrg, fixedWorkspace, onClose }: Adoption) {
  const toast = useToast();
  const { value, error: loadError } = useKept<{ orgs: AdminOrgSummary[] }>({ topic: "admin", account: account.sub, list: "orgs" });
  const enabled = usePlatformAccess(value?.orgs);
  const active = value?.orgs.filter((o) => o.status === "active") ?? [];
  const [orgId, chooseOrg] = useState("");
  const [picked, pick] = useState<Target | null>(null);
  const org = fixedOrg ? (value ? value.orgs.find((o) => o.id === fixedOrg.id) ?? null : fixedOrg)
    : active.find((o) => o.id === orgId) ?? (!orgId && active.length === 1 ? active[0]! : null);
  const canAssist = !!org && enabled(org);
  const workspace = fixedWorkspace ?? picked;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<Imported | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [preserveUiConfig, preserve] = useState(true);
  const [claimStations, claim] = useState(false);
  const reqId = useRef(0);
  const refresh = () => {
    const request = ++reqId.current;
    setPreview(null);
    setSelected([]);
    setError(null);
    claim(false);
    if (org?.status !== "active" || !canAssist || !workspace) return;
    void admin.previewAdoptWorkspace(account.sub, org.id, { workspace: workspace.id }).then((next) => {
      if (request !== reqId.current) return;
      setPreview(next);
      setSelected(importableGuestEmails(next.guests));
    }, (e: Error) => { if (request === reqId.current) setError(e); });
  };
  // Changing targets also invalidates any preview still in flight. An import keeps its receipt across the next preview.
  useLayoutEffect(() => {
    setResult(null);
    preserve(true);
    refresh();
    return () => { reqId.current++; };
  }, [account.sub, org?.id, org?.status, canAssist, workspace?.id]);

  const allowed = canConfirmAdopt(org, preview);
  const report = (e: unknown) => setError(e instanceof Error ? e : new Error(String(e)));
  const importMembers = useActionSaid(report, () => admin.importOrgMembers(account.sub, org!.id, selected), (r) => {
    setResult(r);
    refresh();
  });
  const adopt = useActionSaid(report, () => admin.adoptWorkspace(account.sub, org!.id, buildAdoptPayload(workspace!.id, {
    preserveUiConfig, claimStations, hasUnclaimedStations: !!preview?.unclaimed_stations.length,
  })), () => { toast(t("web-pages.admin.orgs.adopted")); onClose(); });
  const enableByod = useActionSaid(report, () => admin.saveOrg(account.sub, org!.id, { allow_byod_station: true }), () => {
    toast(t("web-pages.admin.orgs.byodEnabled"));
    refresh();
  });
  const counts = preview?.byod_required;
  const unclaimed = preview && t("web-pages.admin.orgs.unclaimed", { n: preview.unclaimed_stations.length });
  const busy = importMembers.busy || adopt.busy || enableByod.busy;
  const ready = canAssist && org?.status === "active" && workspace && !loadError;
  return <Dialog open onClose={onClose} title={t("web-pages.admin.orgs.adopt")}
    footer={<DialogFooter error={loadError ?? error}>
      <Button variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>
      {ready && error && !preview && <Button onClick={refresh}>{t("common.retry")}</Button>}
      <Button variant="primary" busy={adopt.busy} disabled={!ready || !allowed.ok || busy}
        onClick={() => { setError(null); adopt.run(); }}>{t("web-pages.admin.orgs.confirmAdopt")}</Button>
    </DialogFooter>}>
    {fixedOrg && <TargetLine target={org ?? fixedOrg} label={t("web-pages.admin.orgs.target")} />}
    {workspace ? <TargetLine target={workspace} label={t("web-pages.admin.orgs.workspace")}>
      {!fixedWorkspace && <Button disabled={busy} onClick={() => pick(null)}>{t("web-pages.admin.orgs.change")}</Button>}
    </TargetLine> : <WorkspaceSearch sub={account.sub} select={pick} report={setError} />}
    {fixedWorkspace && value === undefined && !loadError && <span role="status" className={css.hint}>{t("common.reading")}</span>}
    {fixedWorkspace && value && (active.length ? <Field label={t("web-pages.admin.orgs.target")} htmlFor="target-org">
      <Select id="target-org" value={org?.id ?? ""} disabled={busy} onChange={chooseOrg} placeholder={t("web-pages.admin.orgs.choose")}
        options={active.map((o) => ({ value: o.id, label: o.name || o.id, hint: o.id }))} />
    </Field> : <Link className={css.link} to={PATH.orgs}>{t("web-pages.admin.orgs.noActive")}</Link>)}
    {org?.status === "active" && !canAssist && <span className={css.hint}>{t("web-pages.admin.orgs.platformAccessHint")}</span>}
    {fixedOrg && allowed.blockedBySuspended && <span className={css.warning}>{t("core-misc.cloud.org_suspended")}</span>}
    {result && <Results result={result} />}
    {ready && !preview && !error && <span role="status" className={css.hint}>{t("web-pages.admin.orgs.previewing")}</span>}
    {preview && <>
      {allowed.blockedBySharedStations && <section className={css.migrationWarning}>
        <strong>{t("web-pages.admin.orgs.sharedStations")}</strong>
        <span>{t("web-pages.admin.orgs.sharedHint")}</span>
        {preview.shared_stations?.map((s) => <span key={s.id} className={css.hint}>{s.name || shortStationId(s.id)}</span>)}
        <Button disabled={busy} onClick={refresh}>{t("web-pages.admin.orgs.previewAgain")}</Button>
      </section>}
      {counts && <section className={css.migrationWarning}>
        <strong>{t("web-pages.admin.orgs.byodRequired")}</strong>
        <span>{t("web-pages.admin.orgs.byodHint")}</span>
        <dl className={css.byodCounts}>
          {BYOD_RESOURCES.map((key) => counts[key] > 0 && <div key={key}>
            <dt>{t(`web-pages.admin.orgs.byodCount.${key}`)}</dt><dd>{counts[key]}</dd>
          </div>)}
        </dl>
        <Button disabled={!ready || busy} busy={enableByod.busy}
          onClick={() => { setError(null); enableByod.run(); }}>{t("web-pages.admin.orgs.enableByod")}</Button>
      </section>}
      {!preview.guests.length ? allowed.ok && <span role="status">{t("web-pages.admin.orgs.allMembers")}</span> :
        <div className={css.choices}>
          <strong>{t("web-pages.admin.orgs.outside")}</strong>
          <span className={allowed.blockedByGuestPolicy ? css.warning : css.hint}>
            {allowed.blockedByGuestPolicy ? t("web-pages.admin.orgs.blocked") : t("web-pages.admin.orgs.demote")}
          </span>
          {preview.guests.map((g) => {
            const email = g.email.trim().toLowerCase();
            return <label key={g.sub ?? email} className={css.choice}>
              <input type="checkbox" disabled={!email || busy} checked={selected.includes(email)} onChange={() => setSelected(toggle(selected, email))} />
              <span className={css.growStack}>{email || g.sub}</span>
              <span className={css.hint}>{g.role === "owner" ? t("core-views.admin.role.owner") : g.role === "admin" ? t("core-views.admin.role.admin") : t("core-views.admin.role.member")}</span>
            </label>;
          })}
          <Button disabled={!selected.length || busy} busy={importMembers.busy}
            onClick={() => { setError(null); setResult(null); importMembers.run(); }}>{t("web-pages.admin.orgs.importSelected", { n: selected.length })}</Button>
        </div>}
      <SwitchRow title={t("web-pages.admin.orgs.keep")} description={t("web-pages.admin.orgs.keepHint")}
        checked={preserveUiConfig} onChange={preserve} disabled={busy} />
      {preview.unclaimed_stations.length > 0 && <div className={css.choices}>
        <SwitchRow title={t("web-pages.admin.orgs.claim")} description={t("web-pages.admin.orgs.claimHint")}
          checked={claimStations} onChange={claim} disabled={busy} />
        <div className={css.claimDetails}>
          {org && !org.allow_byod_station && !claimStations && <span className={css.hint}>{t("web-pages.admin.orgs.claimByodHint")}</span>}
          <span className={css.hint}>
            <span>{unclaimed}</span>{unclaimed?.endsWith(":") && " "}
            {preview.unclaimed_stations.map((s, i) => <span key={s.id}>{i > 0 ? ", " : ""}{s.name || shortStationId(s.id)}</span>)}
          </span>
        </div>
      </div>}
    </>}
  </Dialog>;
}

function ClaimStationsButton({ account, orgId, onClick }: { account: Account; orgId: string; onClick(): void }) {
  const { value } = useKept<{ orgs: AdminOrgSummary[] }>({ topic: "admin", account: account.sub, list: "orgs" });
  const enabled = usePlatformAccess(value?.orgs);
  const org = value?.orgs.find((o) => o.id === orgId);
  const disabled = !org || org.status !== "active" || !enabled(org);
  return <Button disabled={disabled} title={disabled ? (org?.status === "suspended" ? t("core-misc.cloud.org_suspended") : t("web-pages.admin.orgs.platformAccessHint")) : undefined}
    onClick={onClick}>{t("web-pages.admin.ws.claim")}</Button>;
}

export function WorkspaceOrgActions({ account, id, workspace: w, bones }: {
  account: Account; id: string; workspace: WorkspacePage; bones: boolean;
}) {
  const [migration, setMigration] = useState<"adopt" | "claim" | null>(null);
  const unclaimed = unclaimedStationsOf(w.stations);
  return (
    <>
      {!bones && !w.org && <Button onClick={() => setMigration("adopt")}>{t("web-pages.admin.ws.adopt")}</Button>}
      {!bones && w.org && unclaimed.length > 0 && <ClaimStationsButton account={account} orgId={w.org.id} onClick={() => setMigration("claim")} />}
      {migration === "adopt" && <AdoptWorkspaceDialog account={account} fixedWorkspace={{ id, name: w.title }} onClose={() => setMigration(null)} />}
      {migration === "claim" && w.org && <ClaimStationsDialog account={account} org={w.org} workspace={{ id, name: w.title }}
        stations={unclaimed} onClose={() => setMigration(null)} />}
    </>
  );
}
