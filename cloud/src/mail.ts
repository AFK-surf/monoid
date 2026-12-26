// The sign-in codes sent to an email (login.ts), and the word to someone added to a workspace (api.ts, `sendAdded`),
// through Cloudflare Email Service: the send_email binding EMAIL
// (wrangler.jsonc), from EMAIL_FROM, whose domain is onboarded in the dashboard (Email Service › Email Sending).
import { escape } from "./page";
import { cloudProduct, tr, type Lang } from "./i18n.ts";
import type { Env } from "./env";

/** An address with the name shown beside it. */
export type MailAddress = { email: string; name?: string };
/** What the binding takes (the Workers API's EmailMessageBuilder, the part of it used here). */
export type MailMessage = { from: string | MailAddress; to: string; subject: string; text: string; html: string };
/** The send_email binding. Throws an Error with a `code` (E_SENDER_NOT_VERIFIED, E_RATE_LIMIT_EXCEEDED, …) when it cannot. */
export interface Mailer {
  send(message: MailMessage): Promise<{ messageId: string }>;
}

function headerText(value: string): string {
  return value.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").replace(/ {2,}/g, " ").trim();
}

/** Whether signing in with an email is offered: there is a binding to send with and an address to send from. */
export const mailConfigured = (env: Env) => Boolean(env.EMAIL && env.EMAIL_FROM?.trim());

/** Sends `code` to `to`, in `lang`; `device`, what is signing in when it is a device's sign-in (the name it gave), else "". */
export async function sendCode(env: Env, lang: Lang, to: string, code: string, device: string, purpose: "login" | "apple_link" = "login"): Promise<void> {
  const from = env.EMAIL_FROM!.trim();
  const recipient = to.trim();
  const deviceName = device.trim();
  const trimmedCode = code.trim();
  const lead = tr(lang, purpose === "apple_link" ? "cloud.mail.appleLink.lead" : "cloud.mail.code.lead");
  const more = [...(deviceName ? [tr(lang, "cloud.mail.code.for", { name: deviceName })] : []), tr(lang, "cloud.mail.code.notYou")];
  // The code on a line of its own, big, to read off or copy; not in the subject, which lock screens and mail lists show.
  // Six digits read as two groups of three, as the app's code boxes group them (the sign-in page takes it with the space).
  const shown = /^\d{6}$/.test(trimmedCode) ? `${trimmedCode.slice(0, 3)} ${trimmedCode.slice(3)}` : trimmedCode;
  const html =
    `<div style="font:16px/1.7 system-ui;color:#242424"><p>${escape(lead)}</p>` +
    `<p style="margin:16px 0;font-size:32px;font-weight:700;letter-spacing:4px;word-spacing:10px;font-variant-numeric:tabular-nums">${escape(shown)}</p>` +
    more.map((line, i) => `<p${i === more.length - 1 ? ' style="color:#777"' : ""}>${escape(line)}</p>`).join("") +
    "</div>";
  await env.EMAIL!.send({
    from: { email: from, name: cloudProduct().name },
    to: recipient,
    subject: headerText(tr(lang, purpose === "apple_link" ? "cloud.mail.appleLink.subject" : "cloud.mail.code.subject")),
    text: [lead, shown, ...more].join("\n\n"),
    html,
  });
}

/**
 * Tells `to` that `inviter` added them to `workspace` (Directory `addMembers`), in `lang`: in it already (`joined`, an
 * account of that email signed in before), or once they first sign in with it. A link to this cloud's app, no token:
 * the email itself is what lets them in. The product's name is the cloud's (`tr`, client/i18n/brand.ts).
 */
export async function sendAdded(env: Env, lang: Lang, to: string, joined: boolean, inviter: string, workspace: string): Promise<void> {
  const from = env.EMAIL_FROM!.trim();
  const recipient = to.trim();
  const args = { inviter: headerText(inviter), workspace: headerText(workspace), email: recipient };
  const lead = tr(lang, joined ? "cloud.mail.added.joined" : "cloud.mail.added.signIn", args);
  const open = tr(lang, "cloud.mail.added.open");
  const notYou = tr(lang, "cloud.mail.added.notYou");
  const link = env.PUBLIC_ORIGIN.trim().replace(/\/+$/, "");
  // still.fail's own page look (page.ts): its text colour, a pill of the primary colour for the one thing to do.
  const html =
    `<div style="font:16px/1.7 system-ui;color:#24272b"><p>${escape(lead)}</p>` +
    `<p style="margin:20px 0"><a href="${escape(link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#24272b;color:#fff;font-weight:600;text-decoration:none">${escape(open)}</a></p>` +
    `<p style="color:#777">${escape(notYou)}</p></div>`;
  await env.EMAIL!.send({
    from: { email: from, name: cloudProduct().name },
    to: recipient,
    subject: headerText(tr(lang, "cloud.mail.added.subject", args)),
    text: [lead, `${open}: ${link}`, notYou].join("\n\n"),
    html,
  });
}
