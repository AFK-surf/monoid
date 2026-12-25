// Where a service sends back a person who signed in to it for their vault (添加 › Slack 账号: the core's
// client/core-ts/src/vault/oauth.ts, which says why it comes back here): the query is handed on to where the sign-in
// began, as its state says (`{n, w, b}` in base64url): the app's own scheme, the app's loopback address, or this page's
// core (`b` "web"), which changes the code for the token and writes it into the vault. With `done` this is the page the
// app's loopback sends the browser on to once it has the query.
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
import { accounts, signInHere, takeSignedIn } from "./core.ts";
import { errorMessage, finishVaultOauth, planVaultOauthCallback, type VaultOauthResult } from "./oauth-callbacks.ts";

addWords({ zh: zhPages as Words, "zh-TW": zhTwPages as Words, en: enPages as Words, ja: jaPages as Words, ko: koPages as Words });

function VaultOauth() {
  const plan = useMemo(() => planVaultOauthCallback(location.search), []);
  const [result, setResult] = useState<VaultOauthResult | null>(null);
  useEffect(() => {
    if (plan.kind === "handoff") return void location.replace(plan.to);
    if (plan.kind !== "web") return;
    let active = true;
    void finishVaultOauth(plan, {
      takeSignedIn,
      accounts,
      call: (method, params) => core().call(method, params),
    }).then(
      (next) => { if (active) setResult(next); },
      (error) => { if (active) setResult({ error: errorMessage(error) }); },
    );
    return () => { active = false; };
  }, []);
  const page = (title: string, lead: string, action?: [string, string]) => (
    <StandPage title={title} lead={lead} actions={action && <ButtonLink href={action[1]}>{action[0]}</ButtonLink>} />
  );
  const back: [string, string] = [t("web-pages.cloud.backTo", { name: NAME }), "/"];
  if (plan.kind === "done") return page(t("web-pages.cloud.vaultOauth.added"), t("web-pages.cloud.vaultOauth.backInApp", { name: NAME }));
  if (plan.kind === "notOurs") return page(t("web-pages.cloud.vaultOauth.failed"), t("web-pages.cloud.vaultOauth.notOurs", { name: NAME }), back);
  if (plan.kind === "handoff") return page(t("web-pages.cloud.vaultOauth.handing", { name: NAME }), "", [t("web-pages.cloud.vaultOauth.openApp", { name: NAME }), plan.to]);
  if (result === "signedOut") return page(t("web-pages.cloud.slackInstalled.signIn", { name: NAME }), t("web-pages.cloud.vaultOauth.signInBody", { name: NAME }), [t("web-pages.cloud.slackInstalled.signIn", { name: NAME }), signInHere()]);
  if (result === null) return page(t("web-pages.cloud.vaultOauth.adding"), "");
  if ("error" in result) return page(t("web-pages.cloud.vaultOauth.failed"), result.error, back);
  return page(t("web-pages.cloud.vaultOauth.added"), t("web-pages.cloud.vaultOauth.addedBody", { item: result.name, name: NAME }), back);
}

export function show(root: HTMLElement): void {
  // (in place of the splash index.html paints first)
  root.replaceChildren();
  render(<I18nRoot><VaultOauth /></I18nRoot>, root);
}
