// The admin's console's own sign-in page (/login on its host), without the core as the web's is (login/): what it is,
// then 登录或注册 on to still.fail cloud's sign-in, or an email and a password (the accounts the cloud set up for it).
import { useState } from "preact/hooks";
import { t } from "@stillfail/ui/i18n.ts";
import { Button } from "@stillfail/ui/button.tsx";
import { ErrorLine, FieldStack, TextInput } from "@stillfail/ui/fields.tsx";
import { NAME } from "../channel.ts";
import { name, Page, start } from "../login/Login.tsx";
import { password, returnTo, SignInError } from "../login/signin.ts";
import * as own from "./signin.css.ts";

/** The app's own logo (light and dark), over the page in place of the sign-in picture: this page is for staff, not a welcome. */
const LOGO = { src: "/favicon.svg", width: 96, height: 96 };

export function AdminSignIn() {
  const to = returnTo(location.search);
  const [error, setError] = useState<string | null>(null);
  const [withPassword, setWithPassword] = useState(false);
  return (
    <Page illustration={LOGO} title={t("web-login.adminTitle", { name: NAME })} lead={error ?? t("web-login.adminLead", { name: NAME })}>
      <div className={own.ways}>
        <Button variant={withPassword ? "secondary" : "primary"} onClick={() => { setError(null); start(to).catch((e: unknown) => setError(t("web-login.unreachable", { name: NAME, error: String(e) }))); }}>{t("web-login.adminStart", { name: NAME })}</Button>
        {withPassword ? <PasswordSignIn to={to} /> : <Button variant="ghost" onClick={() => setWithPassword(true)}>{t("web-login.password")}</Button>}
      </div>
    </Page>
  );
}

function PasswordSignIn({ to }: { to: string }) {
  const [email, setEmail] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form className={own.form} onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      setBusy(true);
      password(email.trim(), secret, name()).then(() => location.replace(to), (e: unknown) => {
        setBusy(false);
        setError(e instanceof SignInError ? t(e.key === "wrongPassword" ? "web-login.wrongPassword" : `web-login.${e.key}`) : t("web-login.unreachable", { name: NAME, error: String(e) }));
      });
    }}>
      <FieldStack>
        <TextInput filled type="email" autoComplete="username" autoFocus placeholder={t("web-login.email")} aria-label={t("web-login.email")} value={email} onInput={(e) => setEmail(e.currentTarget.value)} />
        <TextInput filled type="password" autoComplete="current-password" placeholder={t("web-login.passwordField")} aria-label={t("web-login.passwordField")} value={secret} onInput={(e) => setSecret(e.currentTarget.value)} />
      </FieldStack>
      {error && <ErrorLine className={own.error}>{error}</ErrorLine>}
      <Button type="submit" variant="primary" busy={busy} disabled={!email.trim() || !secret}>{t("web-login.passwordSubmit")}</Button>
    </form>
  );
}
