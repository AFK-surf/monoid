// Where cloud/src/l4es.ts sends a workspace manager's browser once L4ES sent it back from authorizing still.fail there
// (`?result=connected`, or `?error=` saying why not): the binding is already kept or refused, so this page only says
// which and what to do next. The app shows the binding as the workspace's view changes.
import { render } from "preact";
import { addWords, I18nRoot, t, type Words } from "@stillfail/ui/i18n.ts";
import zhPages from "../../../client/i18n/catalog/zh/web-pages.json" with { type: "json" };
import zhTwPages from "../../../client/i18n/catalog/zh-TW/web-pages.json" with { type: "json" };
import enPages from "../../../client/i18n/catalog/en/web-pages.json" with { type: "json" };
import jaPages from "../../../client/i18n/catalog/ja/web-pages.json" with { type: "json" };
import koPages from "../../../client/i18n/catalog/ko/web-pages.json" with { type: "json" };
import { ButtonLink } from "@stillfail/ui/button.tsx";
import { StandPage } from "@stillfail/ui/standPage.tsx";
import { NAME } from "../channel.ts";

addWords({ zh: zhPages as Words, "zh-TW": zhTwPages as Words, en: enPages as Words, ja: jaPages as Words, ko: koPages as Words });

/** Each refusal the cloud names, with its own words; any other is L4ES not answering. */
const SAID: Record<string, string> = {
  l4es_denied: "web-pages.cloud.l4esConnected.l4es_denied",
  l4es_expired: "web-pages.cloud.l4esConnected.l4es_expired",
  l4es_scope: "web-pages.cloud.l4esConnected.l4es_scope",
  l4es_in_use: "web-pages.cloud.l4esConnected.l4es_in_use",
  l4es_refused: "web-pages.cloud.l4esConnected.l4es_refused",
  l4es_unavailable: "web-pages.cloud.l4esConnected.l4es_unavailable",
  forbidden: "web-pages.cloud.l4esConnected.forbidden",
  workspace_not_found: "web-pages.cloud.l4esConnected.workspace_not_found",
};

function L4esConnected() {
  const query = new URLSearchParams(location.search);
  const back = <ButtonLink href="/">{t("web-pages.cloud.backTo", { name: NAME })}</ButtonLink>;
  if (query.get("result") === "connected") {
    return <StandPage title={t("web-pages.cloud.l4esConnected.done")} lead={t("web-pages.cloud.l4esConnected.doneBody", { name: NAME })} actions={back} />;
  }
  const key = SAID[query.get("error") ?? ""] ?? SAID.l4es_unavailable!;
  return <StandPage title={t("web-pages.cloud.l4esConnected.failed")} lead={t(key)} actions={back} />;
}

export function show(root: HTMLElement): void {
  // (in place of the splash index.html paints first)
  root.replaceChildren();
  render(<I18nRoot><L4esConnected /></I18nRoot>, root);
}
