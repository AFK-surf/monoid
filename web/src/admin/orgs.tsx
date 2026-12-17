// The operator opens an organization for its first owner and manages its shared quotas.
import { useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { Button, Dialog, ErrorLine, Field, MobileBack, SwitchRow, TextInput, Waiting } from "../ui.tsx";
import * as pages from "../styles/pages.css.ts";
import { useAction } from "./action.ts";
import { admin } from "./api.ts";
import type { Account } from "./auth.ts";
import * as css from "./console.css.ts";
import { Failed, useKept } from "./shared.tsx";

const quotas = ["seats", "workspaces", "stations", "rigs"] as const;
type Quota = typeof quotas[number];
type Pool = Record<Quota, number>;
type Org = { id: string; name: string; status: "active" | "suspended"; used: Pool; max: Pool };
const labels = () => ({
  seats: t("web-pages.admin.orgs.seats"), workspaces: t("web-pages.admin.orgs.workspaces"),
  stations: t("web-pages.admin.orgs.stations"), rigs: t("web-pages.admin.orgs.rigs"),
});

export function OrgsPage({ account }: { account: Account }) {
  const { value, error } = useKept<{ orgs: Org[] }>({ topic: "admin", account: account.sub, list: "orgs" });
  const [editing, setEditing] = useState<Org | "new" | null>(null);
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
          <div className={pages.cardFoot}>
            <div className={css.grow}>
              <div className={css.hubPodHead}>
                <b>{org.name}</b>
                <span>{org.status === "active" ? t("web-pages.admin.orgs.active") : t("web-pages.admin.orgs.suspended")}</span>
              </div>
              <span className={css.hint}>{org.id}</span>
            </div>
            <Button onClick={() => setEditing(org)}>{t("web-pages.admin.orgs.edit")}</Button>
          </div>
          <dl className={css.probeItems}>
            {quotas.map((key) => <div key={key}><dt>{words[key]}</dt><dd>{`${org.used[key]} / ${org.max[key]}`}</dd></div>)}
          </dl>
        </section>
      ))}
      {editing && <OrgDialog account={account} org={editing === "new" ? null : editing} close={() => setEditing(null)} />}
    </div>
  );
}

function OrgDialog({ account, org, close }: { account: Account; org: Org | null; close(): void }) {
  const [name, setName] = useState(org?.name ?? "");
  const [owner, setOwner] = useState("");
  const [active, setActive] = useState(org?.status !== "suspended");
  const [limits, setLimits] = useState(() => Object.fromEntries(quotas.map((key) => [key, String(org?.max[key] ?? "")])));
  const words = labels();
  const input: Record<string, string | number> = {};
  if (name.trim() !== org?.name) input.name = name.trim();
  if (!org) input.owner_email = owner.trim();
  if (org && active !== (org.status === "active")) input.status = active ? "active" : "suspended";
  for (const key of quotas) {
    if (Number(limits[key]) !== org?.max[key]) input[`max_${key}`] = Number(limits[key]);
  }
  const save = useAction(() => admin.saveOrg(account.sub, org?.id, input), close);
  const ready = name.trim() && (org || owner.trim()) && Object.keys(input).length > 0 &&
    quotas.every((key) => /^[1-9]\d*$/.test(limits[key]!) && Number(limits[key]) <= (key === "seats" ? 100000 : 10000));
  return (
    <Dialog open onClose={close} title={org ? t("web-pages.admin.orgs.edit") : t("web-pages.admin.orgs.create")}
      footer={<>
        <Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" busy={save.busy} disabled={!ready} onClick={() => save.run()}>{t("common.save")}</Button>
      </>}>
      <Field label={t("web-pages.admin.ws.name")} htmlFor="org-name">
        <TextInput id="org-name" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.currentTarget.value)} />
      </Field>
      {!org && <Field label={t("web-pages.admin.orgs.owner")} htmlFor="org-owner">
        <TextInput id="org-owner" inputMode="email" value={owner} onChange={(e) => setOwner(e.currentTarget.value)} />
      </Field>}
      {quotas.map((key) => (
        <Field key={key} label={words[key]} htmlFor={`org-${key}`}>
          <TextInput id={`org-${key}`} inputMode="numeric" value={limits[key]!}
            onChange={(e) => setLimits({ ...limits, [key]: e.currentTarget.value })} />
        </Field>
      ))}
      {org && <SwitchRow title={t("web-pages.admin.orgs.active")} description={t("web-pages.admin.orgs.statusHint")} checked={active} onChange={setActive} />}
      {save.error && <ErrorLine>{save.error.message}</ErrorLine>}
    </Dialog>
  );
}
