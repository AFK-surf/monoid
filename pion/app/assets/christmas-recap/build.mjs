#!/usr/bin/env node
// Build script for the 2026 Christmas Recap HTML asset, a file of the site's share looks
// (web/public/share-looks/2026/) the apps fetch on demand.
// Applies Monoid host bridge, strips the unused 95 KB desktop screenshot backdrop,
// injects visual polish CSS, and enables real data injection via
// `window.__MONOID_RECAP_DATA__` / `window.__MONOID_RECAP_IS_EXAMPLE__`.
//
// Usage:
//   node pion/app/assets/christmas-recap/build.mjs <source.html> [--out-gz <path>] [--out-html <path>]

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const defaultOutGz = path.join(
  repoRoot,
  "web/public/share-looks/2026/christmas-recap-v2.html.gz",
);

const args = process.argv.slice(2);
let srcPath = "";
let outGz = defaultOutGz;
let outHtml = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out-gz" && args[i + 1]) {
    outGz = path.resolve(args[++i]);
  } else if (args[i] === "--out-html" && args[i + 1]) {
    outHtml = path.resolve(args[++i]);
  } else if (!srcPath) {
    srcPath = path.resolve(args[i]);
  }
}

if (!srcPath || !fs.existsSync(srcPath)) {
  console.error("Usage: node build.mjs <source.html> [--out-gz <path>] [--out-html <path>]");
  process.exit(1);
}

let html = fs.readFileSync(srcPath, "utf8");
const polishCss = fs.readFileSync(path.join(here, "host-polish.css"), "utf8");

function replaceExact(str, target, replacement, label) {
  const idx = str.indexOf(target);
  if (idx === -1) {
    throw new Error(`christmas-recap build: failed to find patch target (${label})`);
  }
  if (str.indexOf(target, idx + 1) !== -1) {
    throw new Error(`christmas-recap build: ambiguous patch target (${label})`);
  }
  return str.slice(0, idx) + replacement + str.slice(idx + target.length);
}

// 1. Strip the unused 95 KB desktop screenshot webp (embedded mode uses clean night sky #0a1022, uStage=0).
const tinyNightPixel =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const webpRe = /var Vu=g0\(\(E3,mx\)=>\{mx\.exports="data:image\/webp;base64,[A-Za-z0-9+/=]+"\}\);/;
if (!webpRe.test(html)) {
  throw new Error("christmas-recap build: failed to find embedded desktop webp payload");
}
html = html.replace(webpRe, `var Vu=g0((E3,mx)=>{mx.exports="${tinyNightPixel}"});`);

// 2. Append host-embedded CSS polish before </style>, and add Skip pill label inside #end.
html = replaceExact(html, "</style>", `\n${polishCss}</style>`, "polish CSS");
html = replaceExact(
  html,
  `<button id="end" type="button" title="关闭 (Esc)" aria-label="关闭年度回顾"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>`,
  `<button id="end" type="button" title="跳过 (Esc)" aria-label="跳过"><span class="skip-label">跳过</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>`,
  "skip pill label inside #end",
);

// 3. Patch host detection, bridge messaging (invarHost + parent.postMessage), real data injection,
//    honest 30-day period badge, and live async update hook (`window.__MONOID_RECAP_UPDATE__`).
html = replaceExact(
  html,
  `Zc=!1,Qd=i=>{Zc&&parent.postMessage({source:"monoid-christmas",event:i},"*")};Zc&&qi.classList.add("embedded");var Yd=!0,qu=Yd&&location.hash==="#lights",Od=19.65;qu&&(ut("#start").lastChild.textContent="看小助手点灯",ut("#start").setAttribute("aria-label","从点灯前开始播放"));var Lx=zu,ci=Ou(Lx,Yd,jc)`,
  `Zc=Boolean(window.__MONOID_RECAP_HOST__||window.invarHost||Px.embedded==="1"),Qd=(i,e)=>{if(!Zc)return;let t=Object.assign({source:"monoid-christmas",event:i},e||{});try{window.invarHost&&window.invarHost.post(JSON.stringify(t))}catch{}try{parent&&parent!==window&&parent.postMessage(t,"*")}catch{}};Zc&&(qi.classList.add("embedded"),(()=>{let _sl=window.__MONOID_RECAP_SKIP_LABEL__,_eb=document.getElementById("end");if(typeof _sl=="string"&&_sl&&_eb){let _sp=_eb.querySelector(".skip-label");if(_sp)_sp.textContent=_sl;_eb.setAttribute("aria-label",_sl);_eb.setAttribute("title",_sl+" (Esc)")}})());var _applyBadge=(d,ex)=>{let b=document.getElementById("example");if(!b)return;if(ex){b.textContent="示例数据";b.hidden=!1}else if(d&&d.usagePeriod==="30d"){b.textContent="近 30 天";b.hidden=!1}else{b.hidden=!0}},_rd=window.__MONOID_RECAP_DATA__,_hasReal=_rd&&typeof _rd=="object"&&Object.keys(Mx(_rd)).length>0,Lx=_hasReal?_rd:zu,Yd=typeof window.__MONOID_RECAP_IS_EXAMPLE__=="boolean"?window.__MONOID_RECAP_IS_EXAMPLE__:!_hasReal,qu=Yd&&location.hash==="#lights",Od=19.65;qu&&(ut("#start").lastChild.textContent="看小助手点灯",ut("#start").setAttribute("aria-label","从点灯前开始播放"));var ci=Ou(Lx,Yd,jc);_applyBadge(Lx,Yd);window.__MONOID_RECAP_UPDATE__=(d,ex)=>{let hr=d&&typeof d=="object"&&Object.keys(Mx(d)).length>0;Lx=hr?d:zu;Yd=typeof ex=="boolean"?ex:!hr;ci=Ou(Lx,Yd,jc);_applyBadge(Lx,Yd);return Boolean(ci)}`,
  "host bridge, real data injection & live update hook",
);

// 4. Intercept #giftStar click in embedded host mode -> emit open-url event,
//    catch WebGL init errors -> emit error event, and emit ready after first frame.
html = replaceExact(
  html,
  `ut("#end").onclick=e0,ut("#replay").onclick=ut("#again").onclick=()=>li()`,
  `ut("#end").onclick=e0,ut("#giftStar").addEventListener("click",i=>{if(!Zc)return;i.preventDefault();Qd("open-url",{url:ut("#giftStar").href})}),ut("#replay").onclick=ut("#again").onclick=()=>li()`,
  "giftStar open-url bridge",
);

html = replaceExact(
  html,
  `Ta.addEventListener?.("change",Vd),Li=await Ju(va,Ax),va.addEventListener(`,
  `Ta.addEventListener?.("change",Vd);try{Li=await Ju(va,Ax)}catch(err){Qd("error",{reason:"webgl",message:String(err&&err.message||err)});return}va.addEventListener(`,
  "WebGL error bridge",
);

html = replaceExact(
  html,
  `ai(0,!0),Bn("card"),Wu=requestAnimationFrame(i0)`,
  `ai(0,!0),Bn("card"),Qd("ready"),Wu=requestAnimationFrame(i0)`,
  "ready event on first frame",
);

if (outHtml) {
  fs.mkdirSync(path.dirname(outHtml), { recursive: true });
  fs.writeFileSync(outHtml, html, "utf8");
}

// Deterministic gzip (mtime=0) so repeated runs produce identical bytes and SHA-256.
const gz = zlib.gzipSync(Buffer.from(html, "utf8"), { level: 9, mtime: 0 });
fs.mkdirSync(path.dirname(outGz), { recursive: true });
fs.writeFileSync(outGz, gz);

const sha = crypto.createHash("sha256").update(gz).digest("hex");
console.log(
  JSON.stringify({
    htmlBytes: Buffer.byteLength(html, "utf8"),
    gzBytes: gz.length,
    sha256: sha,
    outGz,
  }),
);
