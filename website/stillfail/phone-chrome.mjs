#!/usr/bin/env node
// The iPhone's own status bar and home indicator over a 440x956 @3x capture of the app (phone.sh), as a screenshot of a
// page at that size. Usage: node phone-chrome.mjs <app.png> <screen.png> <dark|light>
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [, , app, out, theme] = process.argv;
if (!app || !out || !theme) {
  console.error("Usage: phone-chrome.mjs <app.png> <screen.png> <dark|light>");
  process.exit(1);
}
const ink = theme === "dark" ? "#FFFFFF" : "#1C1B1A";

function statusIcons(scale, ink) {
  return `<svg width="${Math.round(74 * scale)}" height="${Math.round(16 * scale)}" viewBox="0 0 74 16" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect x="0" y="9" width="3" height="5" rx="1" fill="${ink}"/>
    <rect x="4.5" y="7" width="3" height="7" rx="1" fill="${ink}"/>
    <rect x="9" y="4.5" width="3" height="9.5" rx="1" fill="${ink}"/>
    <rect x="13.5" y="2" width="3" height="12" rx="1" fill="${ink}"/>
    <path d="M23.5 11.2a1.6 1.6 0 1 1 3.2 0 1.6 1.6 0 0 1-3.2 0ZM21.2 8.7a5.5 5.5 0 0 1 7.8 0l-1.3 1.3a3.7 3.7 0 0 0-5.2 0l-1.3-1.3ZM18.8 6.3a9 9 0 0 1 12.6 0L30.1 7.6a7.1 7.1 0 0 0-10 0L18.8 6.3Z" fill="${ink}"/>
    <rect x="38" y="2.5" width="25" height="11.5" rx="3.2" stroke="${ink}" stroke-opacity="0.45" stroke-width="1.3"/>
    <rect x="40.2" y="4.6" width="19.5" height="7.3" rx="1.6" fill="${ink}"/>
    <path d="M64.5 6.2v4.1a1.5 1.5 0 0 0 1.2-1.5V7.7a1.5 1.5 0 0 0-1.2-1.5Z" fill="${ink}" fill-opacity="0.45"/>
  </svg>`;
}

const font = `system-ui, -apple-system, 'SF Pro Text', 'Inter', sans-serif`;
const html = `<!doctype html><html><body style="margin:0;width:440px;height:956px;overflow:hidden;position:relative;font-family:${font};color:${ink};">
  <img src="file://${path.resolve(app)}" style="display:block;width:440px;height:956px;">
  <span style="position:absolute;left:0;top:22px;width:157px;line-height:22px;text-align:center;font-size:17px;font-weight:600;">9:41</span>
  <span style="position:absolute;right:0;top:22px;width:157px;height:22px;display:flex;align-items:center;justify-content:center;">${statusIcons(1.04, ink)}</span>
  <span style="position:absolute;left:148px;bottom:8px;width:144px;height:5px;border-radius:3px;background:${ink};"></span>
</body></html>`;
const dir = mkdtempSync(path.join(tmpdir(), "phone-chrome-"));
try {
  const page = path.join(dir, "page.html");
  writeFileSync(page, html);
  execFileSync(process.env.CHROMIUM_BIN || "chromium", [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--allow-file-access-from-files",
    "--window-size=440,956", "--force-device-scale-factor=3", `--screenshot=${path.resolve(out)}`, `file://${page}`,
  ]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
