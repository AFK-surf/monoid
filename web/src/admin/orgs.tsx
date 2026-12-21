// The operator opens an organization for its first owner and manages its shared quotas.
import { useState } from "preact/hooks";
import { Minus, Plus } from "@stillfail/ui/icons.tsx";
import { t } from "../i18n.ts";
import { Button, Dialog, Field, ICON, MobileBack, Segmented, SwitchRow, TextInput, Waiting } from "../ui.tsx";
import * as pages from "../styles/pages.css.ts";
import { useAction } from "./action.ts";
import { admin } from "./api.ts";
import type { Account } from "./auth.ts";
import * as css from "./console.css.ts";
import { AdoptWorkspaceDialog, DialogFooter, ImportMembersDialog, type AdminOrgSummary } from "./org-migration-dialogs.tsx";
import { OrgProvisionKeysDialog } from "./org-provision-keys-dialog.tsx";
import { POLICY_MODES, guardrailsOf, type OrgPolicyMode, DEFAULT_PRESET, PRESET_NAMES, PRESETS, QUOTA_MAX, QUOTAS as quotas, presetOf, saveInput, stepped, valid, written, type Pool, type Preset, type Quota, type Written } from "./org-quotas.ts";
import { Failed, useKept } from "./shared.tsx";

type Org = AdminOrgSummary & { used: Pool; max: Pool };
const policyLabel = (mode: OrgPolicyMode) => t(`web-pages.admin.orgs.policy.${mode}`);
const labels = () => ({
  seats: t("web-pages.admin.orgs.seats"), workspaces: t("web-pages.admin.orgs.workspaces"),
  stations: t("web-pages.admin.orgs.stations"), rigs: t("web-pages.admin.orgs.rigs"),
});

export function OrgsPage({ account }: { account: Account }) {
  const { value, error } = useKept<{ orgs: Org[] }>({ topic: "admin", account: account.sub, list: "orgs" });
  const [provisioning, setProvisioning] = useState<string | null>(null);
  const selected = value?.orgs.find((org) => org.id === provisioning && org.status === "active" && org.operator_provision === true);
  const [editing, setEditing] = useState<Org | "new" | null>(null);
  const [migration, setMigration] = useState<{ kind: "import" | "adopt"; org: Org } | null>(null);
  const close = () => setMigration(null);
  const words = labels();
  return (
    <div className={`${pages.page} ${css.mid}`}>
      <MobileBack to="/" label={t("web-pages.admin.title")} />
      <header className={pages.pageHead}>
        <h1>{t("web-pages.admin.orgs")}</h1>
        <Button variant="primary" onClick={() => setEditing("new")}>{t("web-pages.admin.orgs.create")}</Button>
      </header>
      <Failed error={error} />
      {!value && !error && <Waiting sample={<section className={pages.card}>{t("web-pages.admin.orgs.empty")}</section>} />}
      {value?.orgs.length === 0 && <p className={css.hint}>{t("web-pages.admin.orgs.empty")}</p>}
      {value?.orgs.map((org) => (
        <section key={org.id} className={pages.card}>
          <div className={css.orgHead}>
            <div className={css.growStack}>
              <div className={css.hubPodHead}>
                <b>{org.name}</b>
                <span>{org.status === "active" ? t("web-pages.admin.orgs.active") : t("web-pages.admin.orgs.suspended")}</span>
              </div>
              <span className={css.hint}>{org.id}</span>
            </div>
            <div className={css.dialogFootRow}>
              {org.status === "active" && <>
                {org.operator_provision === true && <Button onClick={() => setProvisioning(org.id)}>{t("web-pages.admin.orgs.keys")}</Button>}
                <Button onClick={() => setMigration({ kind: "import", org })}>{t("web-pages.admin.orgs.import")}</Button>
                <Button onClick={() => setMigration({ kind: "adopt", org })}>{t("web-pages.admin.orgs.adopt")}</Button>
              </>}
              <Button onClick={() => setEditing(org)}>{t("web-pages.admin.orgs.edit")}</Button>
            </div>
          </div>
          <dl className={css.probeItems}>
            {quotas.map((key) => <div key={key}><dt>{words[key]}</dt><dd>{`${org.used[key]} / ${org.max[key]}`}</dd></div>)}
          </dl>
          <dl className={css.probeItems}>
            <div><dt>{t("web-pages.admin.orgs.byod")}</dt><dd>{policyLabel(org.allow_byod_station ? "allow" : "deny")}</dd></div>
            <div><dt>{t("web-pages.admin.orgs.guests")}</dt><dd>{policyLabel(org.guests_policy ?? "deny")}</dd></div>
            <div><dt>{t("web-pages.admin.orgs.share")}</dt><dd>{policyLabel(org.xshare_policy ?? "deny")}</dd></div>
            {org.operator_provision === true && <div><dt>{t("web-pages.admin.ws.operatorProvision")}</dt><dd>{t("web-pages.admin.ws.operatorProvisionOn")}</dd></div>}
          </dl>
        </section>
      ))}
      {migration?.kind === "import" && <ImportMembersDialog account={account} org={migration.org} onClose={close} />}
      {migration?.kind === "adopt" && <AdoptWorkspaceDialog account={account} fixedOrg={migration.org} onClose={close} />}
      {selected && <OrgProvisionKeysDialog key={selected.id} account={account} org={selected} onClose={() => setProvisioning(null)} />}
      {editing && <OrgDialog account={account} org={editing === "new" ? null : editing} close={() => setEditing(null)} />}
    </div>
  );
}

// A new organization starts at the team size, so only its name and owner are written; an edited one at its own. A size
// sets all four at once; a quota is stepped with − and +, the arrow keys, or written.
function OrgDialog({ account, org, close }: { account: Account; org: Org | null; close(): void }) {
  const [name, setName] = useState(org?.name ?? "");
  const [owner, setOwner] = useState("");
  const [operatorProvision, setOperatorProvision] = useState(false);
  const [active, setActive] = useState(org?.status !== "suspended");
  const [values, setValues] = useState<Written>(() => written(org?.max ?? PRESETS[DEFAULT_PRESET]));
  const words = labels();
  const [guardrails, setGuardrails] = useState(() => guardrailsOf(org));
  const tighter = org && POLICY_MODES.indexOf(guardrails.guests_policy) < POLICY_MODES.indexOf(guardrailsOf(org).guests_policy);
  const input = saveInput(org, { name, owner, active, values, guardrails, operatorProvision });
  const save = useAction(() => admin.saveOrg(account.sub, org?.id, input ?? {}), close);
  const submit = () => { if (input && !save.busy) save.run(); };
  const preset = presetOf(values);
  const set = (key: Quota, text: string) => setValues((v) => ({ ...v, [key]: text }));
  const step = (key: Quota, up: boolean) => setValues((v) => ({ ...v, [key]: String(stepped(key, v[key], up)) }));
  return (
    <Dialog open onClose={close} title={org ? t("web-pages.admin.orgs.edit") : t("web-pages.admin.orgs.create")}
      footer={<DialogFooter error={save.error}>
        <Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" type="submit" form="org-form" busy={save.busy} disabled={!input}>
          {org ? t("common.save") : t("web-pages.admin.orgs.createAction")}
        </Button>
      </DialogFooter>}>
      <form id="org-form" className={css.orgForm} noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label={t("web-pages.admin.ws.name")} htmlFor="org-name">
          <TextInput id="org-name" className={css.orgInput} autoFocus maxLength={80} value={name}
            placeholder={t("web-pages.admin.orgs.namePlaceholder")} onChange={(e) => setName(e.currentTarget.value)} />
        </Field>
        {!org && <Field label={t("web-pages.admin.orgs.owner")} htmlFor="org-owner">
          <TextInput id="org-owner" className={css.orgInput} type="email" inputMode="email" autoComplete="off" value={owner}
            placeholder={t("web-pages.admin.orgs.ownerPlaceholder")} onChange={(e) => setOwner(e.currentTarget.value)} />
        </Field>}
        <div className={css.orgSize}>
          <span className={css.orgSizeLabel}>{t("web-pages.admin.orgs.size")}</span>
          <Segmented<Preset | "custom"> label={t("web-pages.admin.orgs.size")} value={preset}
            onChange={(next) => { if (next !== "custom") setValues(written(PRESETS[next])); }}
            options={[
              ...PRESET_NAMES.map((p) => ({ value: p, label: t(`web-pages.admin.orgs.size.${p}`) })),
              { value: "custom" as const, label: t("web-pages.admin.orgs.size.custom"), disabled: preset !== "custom" },
            ]} />
        </div>
        <div className={css.quotaGrid}>
          {quotas.map((key) => {
            const wrong = valid(key, values[key]) === null;
            const id = `org-${key}`;
            return (
              <div key={key} className={css.quota} data-invalid={wrong || undefined}>
                <div className={css.quotaTop}>
                  <label htmlFor={id}>{words[key]}</label>
                  <span>{org ? t("web-pages.admin.orgs.used", { n: org.used[key].toLocaleString() }) : t("web-pages.admin.orgs.most", { max: QUOTA_MAX[key].toLocaleString() })}</span>
                </div>
                <div className={css.stepper}>
                  <button type="button" tabIndex={-1} aria-label={t("web-pages.admin.orgs.less", { name: words[key] })}
                    disabled={valid(key, values[key]) === 1} onClick={() => step(key, false)}><Minus {...ICON} /></button>
                  <input id={id} inputMode="numeric" autoComplete="off" value={values[key]} aria-invalid={wrong || undefined}
                    onChange={(e) => set(key, e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); step(key, e.key === "ArrowUp"); }
                    }} />
                  <button type="button" tabIndex={-1} aria-label={t("web-pages.admin.orgs.more", { name: words[key] })}
                    disabled={valid(key, values[key]) === QUOTA_MAX[key]} onClick={() => step(key, true)}><Plus {...ICON} /></button>
                </div>
                {wrong && <div className={css.quotaError} role="alert">{t("web-pages.admin.orgs.invalid", { max: QUOTA_MAX[key].toLocaleString() })}</div>}
              </div>
            );
          })}
        </div>
        {!org && <SwitchRow title={t("web-pages.admin.ws.operatorProvisionSwitch")} description={t("web-pages.admin.orgs.operatorHint")}
          checked={operatorProvision} disabled={save.busy} onChange={setOperatorProvision} />}
        <SwitchRow title={t("web-pages.admin.orgs.allowByod")} checked={guardrails.allow_byod_station}
          onChange={(allow_byod_station) => setGuardrails({ ...guardrails, allow_byod_station })} />
        {(["guests_policy", "xshare_policy"] as const).map((key) => {
          const label = key === "guests_policy" ? t("web-pages.admin.orgs.guestPolicy") : t("web-pages.admin.orgs.sharePolicy");
          return <Field key={key} label={label} hint={key === "guests_policy" && tighter && <span className={css.warning}>{t("web-pages.admin.orgs.tighter")}</span>}>
            <Segmented<OrgPolicyMode> className={css.policy} label={label} value={guardrails[key]}
              options={POLICY_MODES.map((value) => ({ value, label: policyLabel(value) }))}
              onChange={(mode) => setGuardrails({ ...guardrails, [key]: mode })} />
          </Field>;
        })}
        {org && <SwitchRow title={t("web-pages.admin.orgs.active")} description={t("web-pages.admin.orgs.statusHint")} checked={active} onChange={setActive} />}
      </form>
    </Dialog>
  );
}
