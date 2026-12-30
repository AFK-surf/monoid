import { cloudProduct, htmlLang, type Lang } from "./i18n.ts";
import { SIGN_IN_ILLUSTRATION } from "./illus.ts";

export function escape(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
/** The pages' look: the app's (its light and dark palettes: the warm paper, white fields on it, its ink as the
 * one solid button), the sign-in picture over the title as on the app's sign-in page, the system's theme. */
const STYLE = [
  ":root{color-scheme:light dark;--bg:#f5f3ef;--text:#24272b;--muted:#535559;--field:#fff;--edge:#dcd8d0;--edge-hover:#b9b4aa;--chip:#e8e4dc;--chip-hover:#ddd8ce;--primary:#24272b;--primary-hover:#41464c;--on-primary:#fff;--red:#991302}",
  "@media(prefers-color-scheme:dark){:root{--bg:#1b1c1f;--text:#ececed;--muted:#b8bbc1;--field:#26272b;--edge:#3a3b40;--edge-hover:#55575d;--chip:#313237;--chip-hover:#3a3b41;--primary:#eceded;--primary-hover:#d3d4d6;--on-primary:#1f2023;--red:#fe9d8c}}",
  'body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,system-ui,"PingFang SC","Hiragino Sans GB",sans-serif}',
  "main{box-sizing:border-box;max-width:380px;margin:0 auto;padding:10vh 30px 40px;text-align:center}",
  "main>svg{display:block;width:240px;max-width:100%;height:auto;margin:0 auto 16px}",
  "h1{margin:0;font-size:22px;line-height:1.3;font-weight:700}",
  "p{margin:12px 0;color:var(--muted)}",
  "strong{color:var(--text);font-weight:600}",
  "form,.actions{display:flex;flex-direction:column;gap:12px;margin:24px 0 0}",
  "button,a.button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:10px;height:48px;padding:0 20px;border:0;border-radius:999px;background:var(--primary);color:var(--on-primary);font:inherit;font-weight:600;text-decoration:none;cursor:default;transition:background .15s}",
  "button:hover,a.button:hover{background:var(--primary-hover)}",
  "button.secondary,a.button.secondary{background:var(--chip);color:var(--text)}",
  "button.secondary:hover,a.button.secondary:hover{background:var(--chip-hover)}",
  "button svg,a.button svg{flex:none}",
  "input{box-sizing:border-box;width:100%;height:48px;margin:0;padding:0 20px;border:1px solid var(--edge);border-radius:999px;background:var(--field);color:inherit;font:inherit;outline:none;scroll-margin-block:24px 160px;transition:border-color .15s}",
  "input:hover,input:focus{border-color:var(--edge-hover)}",
  "input::placeholder{color:var(--muted)}",
  "input.code{font-size:22px;font-variant-numeric:tabular-nums;letter-spacing:8px;text-indent:8px;text-align:center}",
  "input.code:placeholder-shown{text-indent:0}",
  "input.code::placeholder{font-size:15px;letter-spacing:0}",
  ".or{margin:20px 0 -8px;font-size:13px}",
  ".error{color:var(--red);font-size:13px}",
  ".notice{color:var(--text);font-size:13px}",
  // 重新发送 while another code may not be sent yet (login.ts codePage, `--w` the seconds left): dimmed, the seconds
  // counted down beside it, then as any other link (no script: the page's CSP runs none).
  '@property --s{syntax:"<integer>";inherits:false;initial-value:0}',
  "button.link.wait{gap:0;counter-reset:s var(--s);animation:wait calc(var(--w)*1s) linear forwards}",
  'button.link.wait::after{content:"(" counter(s) "s)";margin-left:.25em;animation:waited 0s calc(var(--w)*1s) forwards}',
  "@keyframes wait{from{--s:var(--w);opacity:.5}99.9%{opacity:.5}to{--s:0;opacity:1}}",
  "@keyframes waited{to{font-size:0}}",
  ".links{display:flex;justify-content:center;gap:4px;margin:16px 0 0}",
  "form .links{margin:4px 0 0}",
  "button.link{height:36px;padding:0 14px;background:none;color:var(--text);font-size:13px;font-weight:500}",
  "button.link:hover{background:var(--chip)}",
  ".legal{margin:24px 0 0;font-size:12px}",
  ".legal a{color:var(--text)}",
  "@media(pointer:coarse),(max-width:600px),(max-height:780px){main{padding:20px 24px 40px}main>svg{width:168px;margin-bottom:10px}form,.actions{margin-top:16px}.or{margin:14px 0 -4px}main:has(input:focus){padding-bottom:45vh}}",
].join("");

function pageHeaders(cookies?: string, returnTo?: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "same-origin",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com${returnTo ? ` ${returnTo}` : ""}; frame-ancestors 'none'`,
    ...(cookies ? { "set-cookie": cookies } : {}),
  };
}

// A self POST needs a non-null Origin; only same-origin requests receive the
// referrer. Chromium also applies form-action to the subsequent Google redirect,
// and to where a form's answer sends the browser back (`returnTo`: the app's
// scheme, a loopback listener's origin), which is blocked unless it is listed.
export function devicePage(lang: Lang, title: string, content: string, cookies?: string, returnTo?: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="${htmlLang(lang)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · ${escape(cloudProduct().name)}</title><style>${STYLE}</style><main>${SIGN_IN_ILLUSTRATION}<h1>${escape(title)}</h1>${content}</main></html>`,
    { status, headers: pageHeaders(cookies, returnTo) },
  );
}

// Official Monoid mark from web/public/mark.svg & mark-dark.svg (theme-switched via CSS fill classes).
const MONOID_MARK =
  '<svg width="20" height="20" viewBox="0 0 32 32" aria-hidden="true"><rect class="idp-bg" width="32" height="32" rx="7.2"/><path class="idp-eye" d="M12.48 15.23C12.48 16.4 11.54 17.34 10.37 17.34C9.2 17.34 8.26 16.4 8.26 15.23C8.26 14.06 9.2 13.12 10.37 13.12C11.54 13.12 12.48 14.06 12.48 15.23Z"/><path class="idp-eye" d="M23.74 15.23C23.74 16.4 22.8 17.34 21.63 17.34C20.46 17.34 19.52 16.4 19.52 15.23C19.52 14.06 20.46 13.12 21.63 13.12C22.8 13.12 23.74 14.06 23.74 15.23Z"/><path d="M5.73 21.7L7.84 21.7C8.53 21.7 9.09 22.26 9.09 22.94C9.09 23.63 8.53 24.19 7.84 24.19L5.73 24.19C5.04 24.19 4.48 23.63 4.48 22.94C4.48 22.26 5.04 21.7 5.73 21.7Z" fill="#F6BC9F"/><path d="M24.16 21.7L26.27 21.7C26.96 21.7 27.52 22.26 27.52 22.94C27.52 23.63 26.96 24.19 26.27 24.19L24.16 24.19C23.47 24.19 22.91 23.63 22.91 22.94C22.91 22.26 23.47 21.7 24.16 21.7Z" fill="#F6BC9F"/></svg>';

const LOCK_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2.5"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/></svg>';

export const CLIENT_LINK_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';

export const DEVICE_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5"/><path d="M13 14.5h3.5"/></svg>';

export const CHECK_ICON =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

export const INFO_ICON =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8.25v4.25"/><path d="M12 15.75h.01"/></svg>';

/**
 * Styling for third-party ecosystem identity sign-in pages (Swiss grid, neutral grayscale card, concentric 16px/10px
 * radii, single primary action, zero JS). Kept strictly separate from `STYLE` so still.fail's own login pages never shift.
 */
const IDENTITY_STYLE = [
  ":root{color-scheme:light dark;--bg:#f6f6f7;--card:#ffffff;--card-border:rgba(15,23,42,.08);--foot-bg:#fafafa;--well:#f5f6f8;--input-bg:#ffffff;--text:#18191b;--muted:#5f646d;--line:rgba(15,23,42,.07);--edge:#dcdfe4;--edge-hover:#b8bec8;--surface-btn:#ffffff;--surface-btn-hover:#f8f9fa;--primary:#18191b;--primary-hover:#2b2d31;--on-primary:#ffffff;--ring:rgba(24,25,27,.08);--red:#c62828;--ok-bg:#edf7f1;--ok-fg:#1f7a4c;--ok-edge:rgba(31,122,76,.14);--info-bg:#f3f4f6;--info-fg:#525866;--info-edge:rgba(15,23,42,.08);--idp-bg:#1c1d20;--idp-eye:#ffffff;--card-shadow:0 1px 2px rgba(15,23,42,.04),0 12px 32px rgba(15,23,42,.05);--btn-shadow:0 1px 2px rgba(15,23,42,.04)}",
  "@media(prefers-color-scheme:dark){:root{--bg:#0e0f11;--card:#17181c;--card-border:rgba(255,255,255,.09);--foot-bg:#131417;--well:#1e2025;--input-bg:#131417;--text:#f4f4f5;--muted:#9ea3ae;--line:rgba(255,255,255,.08);--edge:rgba(255,255,255,.12);--edge-hover:rgba(255,255,255,.22);--surface-btn:#212328;--surface-btn-hover:#292c32;--primary:#f4f4f5;--primary-hover:#e2e3e6;--on-primary:#141517;--ring:rgba(255,255,255,.12);--red:#f87171;--ok-bg:rgba(52,211,153,.12);--ok-fg:#6ee7b7;--ok-edge:rgba(52,211,153,.20);--info-bg:rgba(255,255,255,.07);--info-fg:#b8bdc7;--info-edge:rgba(255,255,255,.10);--idp-bg:#f4f4f5;--idp-eye:#1c1d20;--card-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 16px 40px rgba(0,0,0,.48);--btn-shadow:0 1px 2px rgba(0,0,0,.28)}}",
  '*{box-sizing:border-box}',
  'body{margin:0;min-height:100svh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:32px 16px 48px;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}',
  ".card{width:100%;max-width:400px;border-radius:16px;overflow:hidden;background:var(--card);border:1px solid var(--card-border);box-shadow:var(--card-shadow)}",
  ".idp-bar{display:flex;align-items:center;gap:8px;padding:14px 28px;border-bottom:1px solid var(--line);font-size:13px;font-weight:500;line-height:1.4;color:var(--muted)}",
  ".idp-bar svg{flex:none;display:block}",
  ".idp-bg{fill:var(--idp-bg)}",
  ".idp-eye{fill:var(--idp-eye)}",
  ".body{padding:26px 28px 24px;text-align:left}",
  ".app-head{display:flex;align-items:center;gap:10px}",
  ".app-badge{width:28px;height:28px;border-radius:8px;background:var(--well);border:1px solid var(--line);display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--text)}",
  "h1{margin:0;font-size:20px;font-weight:600;letter-spacing:-0.02em;line-height:1.3;color:var(--text)}",
  ".device-row{margin-top:12px;padding:9px 12px;border-radius:10px;background:var(--well);border:1px solid var(--line);display:flex;align-items:center;gap:8px;font-size:13px;line-height:1.4;color:var(--muted)}",
  ".device-row svg{flex:none;color:var(--muted)}",
  ".device-row span{min-width:0;overflow-wrap:anywhere}",
  ".device-row strong{color:var(--text);font-weight:600}",
  ".subtitle{margin:8px 0 0;font-size:13px;line-height:1.55;color:var(--muted);text-wrap:pretty}",
  ".subtitle strong{color:var(--text);font-weight:500}",
  ".state-icon{width:36px;height:36px;border-radius:999px;display:flex;align-items:center;justify-content:center;margin-bottom:16px}",
  ".state-icon.ok{background:var(--ok-bg);color:var(--ok-fg);border:1px solid var(--ok-edge)}",
  ".state-icon.info{background:var(--info-bg);color:var(--info-fg);border:1px solid var(--info-edge)}",
  ".stack{display:flex;flex-direction:column;gap:10px;margin:22px 0 0}",
  ".divider{display:flex;align-items:center;gap:12px;margin:20px 0;font-size:12px;line-height:1;color:var(--muted)}",
  '.divider::before,.divider::after{content:"";flex:1;height:1px;background:var(--line)}',
  ".mail-form{display:flex;flex-direction:column;gap:12px;margin:0}",
  ".mail-form.solo{margin-top:22px}",
  ".field{display:flex;flex-direction:column;gap:6px}",
  ".label{font-size:13px;font-weight:500;line-height:1.4;color:var(--text)}",
  "input{width:100%;height:44px;margin:0;padding:0 13px;border:1px solid var(--edge);border-radius:10px;background:var(--input-bg);color:var(--text);font:inherit;font-size:14px;outline:none;scroll-margin-block:24px 160px;transition:border-color .15s,box-shadow .15s}",
  "input:hover{border-color:var(--edge-hover)}",
  "input:focus{border-color:var(--text);box-shadow:0 0 0 3px var(--ring)}",
  "input::placeholder{color:var(--muted);opacity:.72}",
  'input.code{font-family:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:.35em;text-indent:.35em;text-align:center}',
  "input.code:placeholder-shown{font-family:inherit;font-size:14px;font-weight:400;letter-spacing:0;text-indent:0;caret-color:transparent}",
  "button,a.button{width:100%;height:44px;padding:0 16px;border:1px solid transparent;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;gap:10px;font:inherit;font-size:14px;font-weight:500;line-height:1;text-decoration:none;cursor:default;transition:background .15s,border-color .15s,color .15s}",
  "button svg,a.button svg{flex:none}",
  "button.primary,a.button.primary{background:var(--primary);color:var(--on-primary)}",
  "button.primary:hover,a.button.primary:hover{background:var(--primary-hover)}",
  "button.oauth,a.button.oauth{background:var(--surface-btn);color:var(--text);border-color:var(--edge);box-shadow:var(--btn-shadow)}",
  "button.oauth:hover,a.button.oauth:hover{background:var(--surface-btn-hover);border-color:var(--edge-hover)}",
  "button.link{width:auto;height:32px;padding:0 10px;border:0;border-radius:8px;background:none;color:var(--muted);font-size:13px;font-weight:500}",
  "button.link:hover{background:var(--well);color:var(--text)}",
  "button:focus-visible,a.button:focus-visible,.legal-out a:focus-visible{outline:2px solid var(--text);outline-offset:2px}",
  ".action{margin-top:20px}",
  ".error{margin:0;color:var(--red);font-size:13px;line-height:1.45}",
  ".error.standalone{margin-top:12px}",
  ".notice{margin:12px 0 0;color:var(--text);font-size:13px;line-height:1.45}",
  ".notice strong{font-weight:600}",
  ".links{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:8px;margin:14px 0 0}",
  "form .links{margin:2px 0 0}",
  // Zero-JS resend countdown matching devicePage (`--w` is seconds remaining).
  '@property --s{syntax:"<integer>";inherits:false;initial-value:0}',
  "button.link.wait{gap:0;counter-reset:s var(--s);animation:wait calc(var(--w)*1s) linear forwards}",
  'button.link.wait::after{content:"(" counter(s) "s)";margin-left:.25em;animation:waited 0s calc(var(--w)*1s) forwards}',
  "@keyframes wait{from{--s:var(--w);opacity:.5}99.9%{opacity:.5}to{--s:0;opacity:1}}",
  "@keyframes waited{to{font-size:0}}",
  ".scope-foot{display:flex;align-items:flex-start;gap:9px;padding:14px 28px;border-top:1px solid var(--line);background:var(--foot-bg);font-size:12px;line-height:1.55;color:var(--muted);text-wrap:balance}",
  ".scope-foot svg{flex:none;margin-top:2px;color:var(--muted)}",
  ".scope-foot strong{color:var(--text);font-weight:500}",
  ".legal-out{width:100%;max-width:400px;margin:18px 0 0;padding:0 8px;text-align:center;font-size:12px;line-height:1.6;color:var(--muted);text-wrap:balance}",
  ".legal-out a{color:var(--muted);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px;white-space:nowrap;transition:color .15s}",
  ".legal-out a:hover{color:var(--text)}",
  "@media(max-width:480px){body{padding:20px 16px 32px}.idp-bar{padding:13px 20px}.body{padding:22px 20px 20px}.scope-foot{padding:13px 20px}body:has(input:focus){justify-content:flex-start;padding-bottom:45vh}}",
  "@media(max-height:680px){body{justify-content:flex-start;padding-top:24px;padding-bottom:32px}}",
].join("");

export interface IdentityPageOptions {
  idpLabel: string;
  scopeFoot?: string;
  legalOut?: string;
  cookies?: string;
  returnTo?: string;
  status?: number;
}

/**
 * Centered IdP card page for third-party/ecosystem Monoid identity sign-in (`client !== null`).
 * Keeps the same zero-JS strict CSP as `devicePage` while separating its layout and visual tokens completely.
 */
export function identityPage(lang: Lang, title: string, body: string, options: IdentityPageOptions): Response {
  const foot = options.scopeFoot ? `<footer class="scope-foot">${LOCK_ICON}<div>${options.scopeFoot}</div></footer>` : "";
  const legal = options.legalOut ? `<p class="legal-out">${options.legalOut}</p>` : "";
  return new Response(
    `<!doctype html><html lang="${htmlLang(lang)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · ${escape(cloudProduct().name)}</title><style>${IDENTITY_STYLE}</style><main class="card"><header class="idp-bar">${MONOID_MARK}<span>${escape(options.idpLabel)}</span></header><div class="body">${body}</div>${foot}</main>${legal}</html>`,
    { status: options.status ?? 200, headers: pageHeaders(options.cookies, options.returnTo) },
  );
}
