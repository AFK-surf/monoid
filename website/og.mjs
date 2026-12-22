// The share cards:
//   - monoid.build / monoid.zone: assets/og/<code>.png (or og/monoid.zone/<code>.png), 1200 x 630, the first heading and the app's window under it
//   - still.fail / youdid.wtf: assets/og/<site>/og.png, 1200 x 630 classic dark hero
// Needs playwright-core (the repository's) and a Chrome: CHROME=<its executable>, else Playwright's own.
//   node website/og.mjs [site…]   (default: every site)
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { SITES, TEMPLATE_SITE, loadConfig } from "./build.mjs";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

const CARD = `
body > *:not(.nav):not(main), main > *:not(.hero), .nav-list, .nav-tools, .hero-row { display: none !important; }
.nav { position: absolute !important; top: 34px !important; left: 0; right: 0; border: 0 !important; background: none !important; backdrop-filter: none !important; }
.nav .w, .hero > .w { max-width: none !important; padding: 0 64px !important; }
.brand img { width: 34px !important; height: 34px !important; }
.brand .wordmark { font-size: 25px !important; }
.hero { height: 630px; padding: 128px 0 0 !important; border: 0 !important; overflow: hidden; }
.hero h1 { margin: 0 !important; font-size: 80px !important; line-height: 1.08 !important; }
.hero-win { height: 812px !important; margin-top: 40px !important; }`;

const CLASSIC_CARD = `
html, body, .page { background: #09090B !important; height: 630px !important; overflow: hidden !important; }
.nav, .eyebrow, .hero-sub, .hero-actions, .stage, .agents-band, .bento-band, .install-band, .footer { display: none !important; }
.chassis { max-width: none !important; border: 0 !important; }
.hero { height: 630px !important; padding: 0 !important; display: flex !important; align-items: center !important; justify-content: center !important; }
.hero > .inner { width: 100% !important; padding: 0 !important; }
.title { font-size: 164px !important; line-height: 0.92 !important; }
.dot-words { font-size: 17px !important; }`;

const TYPES = { ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2", ".js": "text/javascript" };
const sites = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SITES);
const cfg = loadConfig();
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const out = mkdtempSync(join(tmpdir(), "website-og-"));
try {
  for (const site of sites) {
    const root = join(out, site);
    const isClassic = SITES[site].style === "classic";
    execFileSync(process.execPath, [here("build.mjs"), "--site", site, "--out", root], { stdio: "ignore" });
    const inject = isClassic ? CLASSIC_CARD : CARD;
    const server = createServer((q, r) => {
      let f = join(root, decodeURIComponent(q.url.split("?")[0]));
      if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
      if (!existsSync(f)) { r.writeHead(404); r.end(); return; }
      r.writeHead(200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream" });
      r.end(f.endsWith(".html") ? readFileSync(f, "utf8").replace("</head>", `<style>${inject}</style></head>`) : readFileSync(f));
    }).listen(0, "127.0.0.1");
    await new Promise((ok) => server.on("listening", ok));
    const dir = site === TEMPLATE_SITE ? "assets/og" : `assets/og/${site}`;
    mkdirSync(here(dir), { recursive: true });
    if (isClassic) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: "reduce" });
      await page.goto(`http://127.0.0.1:${server.address().port}/?still=1`, { waitUntil: "networkidle" });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(200);
      await page.screenshot({ path: here(`${dir}/og.png`) });
      await page.close();
      console.log(`${dir}/og.png`);
    } else {
      for (const loc of cfg.locales) {
        const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: "reduce" });
        await page.goto(`http://127.0.0.1:${server.address().port}${loc.prefix}`, { waitUntil: "networkidle" });
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: here(`${dir}/${loc.code}.png`) });
        await page.close();
        console.log(`${dir}/${loc.code}.png`);
      }
    }
    server.close();
  }
} finally {
  await browser.close();
  rmSync(out, { recursive: true, force: true });
}
