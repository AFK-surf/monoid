// Where L4ES sends a workspace manager's browser back to, through cloud/src/l4es.ts `l4esCallback`, once they
// authorized Monoid there (`?code=&state=&workspace=`) or did not (`?error=`). The code is finished here, by this
// browser's own core with the account that began connecting (`workspace.finishL4es`): the cloud refuses any other,
// so a link that began in someone else's workspace binds nothing (RFC 9700 §4.7; as pages/slack.tsx finishes Slack's
// way back). The app shows the binding as the workspace's view changes.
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
import { errorCode, finishL4es, planL4esCallback, type L4esResult } from "./oauth-callbacks.ts";

addWords({ zh: zhPages as Words, "zh-TW": zhTwPages as Words, en: enPages as Words, ja: jaPages as Words, ko: koPages as Words });

/** Each refusal the cloud names, with its own words; any other is L4ES not answering. */
const SAID: Record<string, string> = {
  l4es_denied: "web-pages.cloud.l4esConnected.l4es_denied",
  l4es_expired: "web-pages.cloud.l4esConnected.l4es_expired",
  l4es_scope: "web-pages.cloud.l4esConnected.l4es_scope",
  l4es_in_use: "web-pages.cloud.l4esConnected.l4es_in_use",
  l4es_refused: "web-pages.cloud.l4esConnected.l4es_refused",
  l4es_not_enabled: "web-pages.cloud.l4esConnected.l4es_not_enabled",
  l4es_unavailable: "web-pages.cloud.l4esConnected.l4es_unavailable",
  forbidden: "web-pages.cloud.l4esConnected.forbidden",
  workspace_not_found: "web-pages.cloud.l4esConnected.workspace_not_found",
};

function L4esConnected() {
  const plan = useMemo(() => planL4esCallback(location.search), []);
  const [result, setResult] = useState<L4esResult | null>(plan.kind === "error" ? { error: plan.error } : null);
  useEffect(() => {
    if (plan.kind !== "finish") return;
    let active = true;
    void finishL4es(plan, {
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
  if (result === null) return <StandPage title={t("web-pages.cloud.l4esConnected.finishing")} lead="" />;
  if (result === "signedOut") return <StandPage title={t("web-pages.cloud.slackInstalled.signIn", { name: NAME })} lead={t("web-pages.cloud.l4esConnected.signInBody", { name: NAME })} actions={<ButtonLink href={signInHere()}>{t("web-pages.cloud.slackInstalled.signIn", { name: NAME })}</ButtonLink>} />;
  if (result === "connected") {
    return <StandPage title={t("web-pages.cloud.l4esConnected.done")} lead={t("web-pages.cloud.l4esConnected.doneBody", { name: NAME })} actions={back} />;
  }
  const key = SAID[result.error] ?? SAID.l4es_unavailable!;
  return <StandPage title={t("web-pages.cloud.l4esConnected.failed")} lead={t(key, { name: NAME })} actions={back} />;
}

export function show(root: HTMLElement): void {
  // (in place of the splash index.html paints first)
  root.replaceChildren();
  render(<I18nRoot><L4esConnected /></I18nRoot>, root);
}
