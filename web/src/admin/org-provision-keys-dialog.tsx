import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { Button, Confirm, CopyCommand, Dialog, ErrorLine, Field, Segmented, TextInput, Waiting } from "../ui.tsx";
import { useActionSaid } from "./action-core.ts";
import { admin, ApiError } from "./api.ts";
import type { Account } from "./auth.ts";
import * as css from "./console.css.ts";
import type { AdminOrgSummary } from "./org-migration-dialogs.tsx";

type Keys = Awaited<ReturnType<typeof admin.orgProvisionKeys>>;
type Key = Keys["keys"][number];

function message(error: Error) {
  return error instanceof ApiError && (error.status === 403 || error.status === 404)
    ? t("web-pages.admin.orgs.unavailable") : error.message;
}

function target(key: Key, data: Keys) {
  const compute = key.mode === "compute";
  const id = compute ? key.pool_id : key.workspace_id;
  return (compute ? data.pools : data.workspaces).find((row) => row.id === id)?.name ?? id ?? t("web-pages.admin.orgs.unassigned");
}

export function OrgProvisionKeysDialog({ account, org, onClose }: { account: Account; org: AdminOrgSummary; onClose(): void }) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<Key["mode"]>("agent");
  const [workspace, setWorkspace] = useState("");
  const [pool, setPool] = useState("");
  const [days, setDays] = useState("");
  const [confirm, setConfirm] = useState<Key | null>(null);
  const read = useActionSaid(() => {}, () => admin.orgProvisionKeys(account.sub, org.id));
  const refresh = read.run;
  useEffect(() => refresh(), [refresh]);
  const data = read.result;
  const compute = mode === "compute";
  const noPool = compute && !data?.pools.length;
  const invalid = days !== "" && (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 3650);
  const create = useActionSaid(() => {}, () => admin.createOrgProvisionKey(account.sub, org.id, {
    name: name.trim(), mode, ...(compute ? { pool } : { workspace: workspace || null }), ...(days ? { days: Number(days) } : {}),
  }), () => refresh());
  const revoke = useActionSaid(() => {}, (id: string) => admin.revokeOrgProvisionKey(account.sub, org.id, id), () => {
    setConfirm(null);
    refresh();
  });
  const busy = read.busy || create.busy || revoke.busy;
  const disabled = busy || !!read.error || !name.trim() || invalid || (compute ? !data?.pools.some((p) => p.id === pool)
    : !!workspace && !data?.workspaces.some((w) => w.id === workspace));
  const made = create.result;
  const showingMade = !!made && revoke.result?.id !== made.id && !data?.keys.some((k) => k.id === made.id && k.revoked_at !== null);
  const now = Date.now() / 1000;
  return <Dialog open onClose={onClose} title={t("web-pages.admin.orgs.keys")}
    footer={<Button onClick={onClose}>{t("common.done")}</Button>}>
    <div className={css.provision}>
      <strong>{org.name}</strong>
      {read.error && <ErrorLine>{message(read.error)}</ErrorLine>}
      {!data && !read.error && <Waiting sample={<span>{org.name}</span>} />}
      {showingMade &&
        <div role="status" className={css.choices}>
          <span>{t("web-pages.admin.key.madeLead")}</span>
          <div className={css.command}><CopyCommand text={made.key} /></div>
        </div>}
      {data && !read.error && <>
        {!showingMade && <form className={css.provision} noValidate onSubmit={(e) => { e.preventDefault(); if (!disabled) create.run(); }}>
          <Field label={t("web-pages.admin.key.name")} htmlFor="key-name">
            <TextInput id="key-name" className={css.orgInput} maxLength={64} value={name} onChange={(e) => setName(e.currentTarget.value)} />
          </Field>
          <Segmented<Key["mode"]> label={t("web-pages.admin.orgs.mode")} value={mode} onChange={setMode}
            options={[{ value: "agent", label: t("web-pages.admin.orgs.agent") }, { value: "compute", label: t("web-pages.admin.orgs.compute") }]} />
          <Field label={t("web-pages.admin.orgs.provisionTarget")} htmlFor="key-target">
            {noPool ? <span className={css.hint}>{t("web-pages.admin.orgs.noPool")}</span> :
              <select id="key-target" className={css.orgTarget} value={compute ? pool : workspace}
                onChange={(e) => (compute ? setPool : setWorkspace)(e.currentTarget.value)}>
                <option value="">{compute ? t("web-pages.admin.orgs.choosePool") : t("web-pages.admin.orgs.unassigned")}</option>
                {(compute ? data.pools : data.workspaces).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>}
          </Field>
          <Field label={t("web-pages.admin.orgs.days")} htmlFor="key-days">
            <TextInput id="key-days" className={css.orgInput} inputMode="numeric" placeholder={t("web-pages.admin.key.never")}
              value={days} aria-invalid={invalid} onChange={(e) => setDays(e.currentTarget.value)} />
            {invalid && <ErrorLine>{t("web-pages.admin.orgs.invalidDays")}</ErrorLine>}
          </Field>
          {create.error && <ErrorLine>{message(create.error)}</ErrorLine>}
          <div className={css.dialogFootRow}><Button type="submit" variant="primary" busy={create.busy} disabled={disabled}>{t("web-pages.admin.key.make")}</Button></div>
        </form>}
        {data.keys.map((key) => {
          const operator = key.created_by === "operator";
          const status = key.revoked_at !== null ? "revoked" : key.expires_at !== null && key.expires_at <= now ? "expired" : "active";
          return <div key={key.id} className={css.orgHead}>
            <div className={css.growStack}>
              <b>{key.name}</b>
              <code className={css.stationId}>{key.prefix}</code>
              <span>{target(key, data)}</span>
              <span className={css.hint}>{operator ? t("web-pages.admin.orgs.operator") : t("web-pages.admin.orgs.member")} · {t(`core-views.admin.key.${status}`)}</span>
            </div>
            {operator && status === "active" && <Button disabled={busy} onClick={() => setConfirm(key)}>{t("web-pages.admin.key.revokeShort")}</Button>}
          </div>;
        })}
      </>}
      {confirm && <Confirm open title={t("web-pages.admin.key.revokeConfirm", { name: confirm.name })}
        action={t("web-pages.admin.key.revokeShort")} busy={revoke.busy} onClose={() => setConfirm(null)}
        error={revoke.error && revoke.arg === confirm.id ? message(revoke.error) : null} onConfirm={() => revoke.run(confirm.id)} />}
    </div>
  </Dialog>;
}
