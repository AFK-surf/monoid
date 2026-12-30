// Where the cloud sends a person's browser back to once they completed organization OIDC SSO step-up
// (?org=&code=&state=[&iss=]) or canceled (?error=). The code is finished here by this browser's own core
// with the account that started verification (`org.sso.finish`), clearing the workspace block and reconnecting.
import { render } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { addWords, I18nRoot, t, type Words } from "@stillfail/ui/i18n.ts";
import zhPages from "../../../client/i18n/catalog/zh/web-pages.json" with { type: "json" };
import zhTwPages from "../../../client/i18n/catalog/zh-TW/web-pages.json" with { type: "json" };
import enPages from "../../../client/i18n/catalog/en/web-pages.json" with { type: "json" };
import jaPages from "../../../client/i18n/catalog/ja/web-pages.json" with { type: "json" };
import koPages from "../../../client/i18n/catalog/ko/web-pages.json" with { type: "json" };
import { ButtonLink } from "@stillfail/ui/button.tsx";
import { StandPage } from "@stillfail/ui/standPage.tsx";
import { core } from "../core/react.ts";
import { NAME } from "../channel.ts";
import { accounts, takeSignedIn } from "./core.ts";
import { errorCode, finishSso, planSsoCallback, type SsoResult } from "./oauth-callbacks.ts";

addWords({ zh: zhPages as Words, "zh-TW": zhTwPages as Words, en: enPages as Words, ja: jaPages as Words, ko: koPages as Words });

/** Each refusal the cloud names, with its own words; any other falls back to unavailable. */
const SAID: Record<string, string> = {
  sso_denied: "web-pages.cloud.ssoComplete.sso_denied",
  sso_refused: "web-pages.cloud.ssoComplete.sso_unavailable",
  sso_expired: "web-pages.cloud.ssoComplete.sso_expired",
  sso_identity_mismatch: "web-pages.cloud.ssoComplete.sso_identity_mismatch",
  sso_identity_taken: "web-pages.cloud.ssoComplete.sso_identity_taken",
  sso_unavailable: "web-pages.cloud.ssoComplete.sso_unavailable",
  forbidden: "web-pages.cloud.ssoComplete.forbidden",
  org_not_found: "web-pages.cloud.ssoComplete.org_not_found",
};

function SsoComplete() {
  const plan = useMemo(() => planSsoCallback(location.search), []);
  const [result, setResult] = useState<SsoResult | null>(
    plan.kind === "done" ? "done" : plan.kind === "returned" ? "returned" : plan.kind === "error" ? { error: plan.error } : null,
  );
  useEffect(() => {
    if (plan.kind !== "finish") return;
    let active = true;
    void finishSso(plan, {
      takeSignedIn,
      accounts,
      call: (method, params) => core().call(method, params),
    }).then(
      (next) => { if (active) setResult(next); },
      (error) => { if (active) setResult({ error: errorCode(error) }); },
    );
    return () => { active = false; };
  }, []);
  const back = <ButtonLink href="/">{t("web-pages.cloud.backTo", { name: NAME })}</ButtonLink>;
  if (result === null) return <StandPage title={t("web-pages.cloud.ssoComplete.finishing")} lead="" />;
  if (result === "signedOut") {
    return (
      <StandPage
        title={t("web-pages.cloud.slackInstalled.signIn", { name: NAME })}
        lead={t("web-pages.cloud.ssoComplete.signInBody", { name: NAME })}
        actions={<ButtonLink href="/login?return_to=%2F">{t("web-pages.cloud.slackInstalled.signIn", { name: NAME })}</ButtonLink>}
      />
    );
  }
  if (result === "returned") {
    return <StandPage title={t("web-pages.cloud.ssoComplete.returned")} lead={t("web-pages.cloud.ssoComplete.returnedBody", { name: NAME })} />;
  }
  if (result === "done") {
    return <StandPage title={t("web-pages.cloud.ssoComplete.done")} lead={t("web-pages.cloud.ssoComplete.doneBody", { name: NAME })} actions={back} />;
  }
  const key = SAID[result.error] ?? SAID.sso_unavailable!;
  const actions = result.error === "sso_expired"
    ? [
        <ButtonLink key="sign-in" href="/login" variant="primary">{t("web-pages.signIn.again")}</ButtonLink>,
        <ButtonLink key="back" href="/">{t("web-pages.cloud.backTo", { name: NAME })}</ButtonLink>,
      ]
    : back;
  return <StandPage title={t("web-pages.cloud.ssoComplete.failed")} lead={t(key, { name: NAME })} actions={actions} />;
}

export function show(root: HTMLElement): void {
  root.replaceChildren();
  render(<I18nRoot><SsoComplete /></I18nRoot>, root);
}
