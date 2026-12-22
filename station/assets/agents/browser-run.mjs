#!/usr/bin/env node
// Zero-dependency high-speed Code-Act CLI for Monoid's built-in Chrome (CDP) and Farview browsers.
// Connects directly to the chat's gated wsEndpoint (preserving per-chat isolation, vault sign-ins,
// and human takeover refusal) or drives a Farview tab via its agent executable.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function defaultStateDir() {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  if (process.env.XDG_RUNTIME_DIR) {
    return join(process.env.XDG_RUNTIME_DIR, "stillfail-browser-run");
  }
  return join(tmpdir(), `stillfail-browser-run-${uid}`);
}

const DEFAULT_STATE_DIR = defaultStateDir();
const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
const DEFAULT_GOTO_TIMEOUT_MS = 15_000;
const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 20_000;
const DEFAULT_GLOBAL_TIMEOUT_MS = 120_000;
const DOM_IDLE_FAIL_MS = 800;
const POLL_INTERVAL_MS = 50;

export class TakeoverError extends Error {
  constructor(message) {
    super(message);
    this.name = "TakeoverError";
    this.isTakeover = true;
  }
}

export function isTakeoverMessage(msg) {
  return /(?:is|are) controlling browser:|took control|took the tab|接管|person.*driving|person.*control/i.test(String(msg ?? ""));
}

/// Parse unified target syntax into a structured descriptor.
/// Supports: e12 / @12, text=... / text="...", role=button[name="..."] / loc=role:...,
/// css=... / loc=css:..., loc=href:... / href=..., and bare CSS selectors.
export function parseTarget(raw) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error("Empty target selector");
  if (/^(?:e|@)\d+$/.test(s)) {
    return { kind: "ref", ref: s.startsWith("@") ? `e${s.slice(1)}` : s };
  }
  if (s.startsWith("loc=")) {
    const inner = s.slice(4);
    if (inner.startsWith("role:")) return parseRoleSpec(inner.slice(5));
    if (inner.startsWith("css:")) return { kind: "css", selector: inner.slice(4) };
    if (inner.startsWith("href:")) return { kind: "href", href: inner.slice(5) };
    return { kind: "css", selector: inner };
  }
  if (s.startsWith("role=") || s.startsWith("role:")) {
    return parseRoleSpec(s.slice(5));
  }
  if (s.startsWith("css=") || s.startsWith("css:")) {
    return { kind: "css", selector: s.slice(4) };
  }
  if (s.startsWith("href=") || s.startsWith("href:")) {
    return { kind: "href", href: s.slice(5) };
  }
  if (s.startsWith("text=")) {
    const val = s.slice(5);
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      return { kind: "text", text: unquote(val), exact: true };
    }
    return { kind: "text", text: val, exact: false };
  }
  return { kind: "css", selector: s };
}

function unquote(s) {
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/\\'/g, "'");
  }
  return s;
}

function parseRoleSpec(spec) {
  const m = /^([a-zA-Z0-9_-]+)(?:\[\s*name\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\]]+)\s*\])?$/.exec(spec.trim());
  if (!m) return { kind: "css", selector: spec };
  return {
    kind: "role",
    role: m[1].toLowerCase(),
    name: m[2] !== undefined ? unquote(m[2].trim()) : null,
  };
}

/// Reconcile persisted tab labels with live CDP page targets.
export function reconcileTabs(saved, livePages) {
  const prevLabels = saved?.labels && typeof saved.labels === "object" ? saved.labels : {};
  let nextSeq = Number.isInteger(saved?.nextSeq) && saved.nextSeq >= 1 ? saved.nextSeq : 1;
  const liveById = new Map();
  for (const t of livePages) {
    if (t && typeof t.targetId === "string") liveById.set(t.targetId, t);
  }
  const labels = {};
  const idToLabel = new Map();
  for (const [label, targetId] of Object.entries(prevLabels)) {
    if (typeof targetId === "string" && liveById.has(targetId) && !idToLabel.has(targetId)) {
      labels[label] = targetId;
      idToLabel.set(targetId, label);
      const m = /^p(\d+)$/.exec(label);
      if (m) nextSeq = Math.max(nextSeq, Number(m[1]) + 1);
    }
  }
  const hadPrior = Object.keys(prevLabels).length > 0;
  const entries = [];
  for (const [label, targetId] of Object.entries(labels)) {
    const t = liveById.get(targetId);
    entries.push({ label, targetId, title: t.title || "", url: t.url || "", newFrom: null, isNew: false });
  }
  for (const t of livePages) {
    if (!t || typeof t.targetId !== "string" || idToLabel.has(t.targetId)) continue;
    const label = `p${nextSeq++}`;
    labels[label] = t.targetId;
    idToLabel.set(t.targetId, label);
    const openerLabel = typeof t.openerId === "string" ? (idToLabel.get(t.openerId) ?? null) : null;
    entries.push({
      label,
      targetId: t.targetId,
      title: t.title || "",
      url: t.url || "",
      newFrom: openerLabel,
      isNew: hadPrior && !openerLabel,
    });
  }
  entries.sort((a, b) => {
    const na = Number(/^p(\d+)$/.exec(a.label)?.[1] ?? 0);
    const nb = Number(/^p(\d+)$/.exec(b.label)?.[1] ?? 0);
    return na - nb;
  });
  return { labels, nextSeq, entries };
}

export function formatReadyFooter(entries) {
  if (!entries.length) return "[ready: (no open tabs)]";
  const parts = entries.map((e) => {
    const title = e.title ? ` ${JSON.stringify(e.title)}` : e.url ? ` ${JSON.stringify(e.url)}` : "";
    const tag = e.newFrom ? ` (new from ${e.newFrom})` : e.isNew ? " (new)" : "";
    return `${e.label}${title}${tag}`;
  });
  return `[ready: ${parts.join(", ")}]`;
}

function stateFilePath(stateDir, wsUrl) {
  const hash = createHash("sha256").update(wsUrl).digest("hex").slice(0, 16);
  return join(stateDir, `${hash}.json`);
}

function loadState(file) {
  try {
    if (!existsSync(file)) return { labels: {}, nextSeq: 1, refs: {} };
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return {
      labels: parsed?.labels && typeof parsed.labels === "object" ? parsed.labels : {},
      nextSeq: Number.isInteger(parsed?.nextSeq) && parsed.nextSeq >= 1 ? parsed.nextSeq : 1,
      refs: parsed?.refs && typeof parsed.refs === "object" ? parsed.refs : {},
    };
  } catch {
    return { labels: {}, nextSeq: 1, refs: {} };
  }
}

function ensurePrivateDir(dir) {
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing unsafe state directory: ${dir}`);
    }
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
}

function saveState(file, state) {
  try {
    ensurePrivateDir(dirname(file));
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Non-fatal: state persistence failure should not break script execution.
  }
}

/// Pure JS source evaluated inside an isolated world to produce a compact DOM/ARIA snapshot
/// with short refs and strictly-unique `loc=` hints.
export const SNAPSHOT_FN_SOURCE = `function __sfSnapshot(opts) {
  opts = opts || {};
  var scope = opts.scope || "viewport";
  var interactiveOnly = !!opts.interactiveOnly;
  var maxChars = typeof opts.maxChars === "number" && opts.maxChars > 0 ? opts.maxChars : 12000;
  var startRef = typeof opts.startRef === "number" && opts.startRef >= 1 ? opts.startRef : 1;
  var rootSel = opts.root || null;

  var INTERACTIVE_TAGS = { A: 1, BUTTON: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, SUMMARY: 1, DETAILS: 1 };
  var INTERACTIVE_ROLES = {
    button: 1, link: 1, textbox: 1, checkbox: 1, radio: 1, combobox: 1, tab: 1,
    menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, switch: 1, option: 1,
    slider: 1, spinbutton: 1, searchbox: 1, treeitem: 1
  };
  var SEMANTIC_TAGS = {
    H1: "heading", H2: "heading", H3: "heading", H4: "heading", H5: "heading", H6: "heading",
    NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary",
    FORM: "form", TABLE: "table", TR: "row", TH: "columnheader", TD: "cell",
    UL: "list", OL: "list", LI: "listitem", DIALOG: "dialog", ARTICLE: "article",
    IMG: "img", IFRAME: "iframe"
  };

  function normText(s) {
    return String(s || "").replace(/\\s+/g, " ").trim();
  }

  function isVisible(el, win) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    var cs = win.getComputedStyle(el);
    if (!cs) return false;
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (parseFloat(cs.opacity) === 0 && !isInteractive(el)) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      if (cs.overflow === "hidden") return false;
      return el.childElementCount > 0;
    }
    return true;
  }

  function inViewport(el, win) {
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return true;
    var vh = win.innerHeight || 900;
    var vw = win.innerWidth || 1440;
    return r.bottom >= -80 && r.top <= vh + 80 && r.right >= -80 && r.left <= vw + 80;
  }

  function getRole(el) {
    var explicit = (el.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/)[0];
    if (explicit) return explicit;
    var tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "search") return "searchbox";
      if (type === "number") return "spinbutton";
      if (type === "hidden") return "";
      return "textbox";
    }
    return SEMANTIC_TAGS[tag] || "";
  }

  function isInteractive(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName;
    if (tag === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
    if (tag === "A" && !el.hasAttribute("href") && !el.hasAttribute("onclick") && !el.hasAttribute("role")) return false;
    if (INTERACTIVE_TAGS[tag]) return true;
    var role = getRole(el);
    if (INTERACTIVE_ROLES[role]) return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute("onclick")) return true;
    var ti = el.getAttribute("tabindex");
    if (ti !== null && ti !== "" && Number(ti) >= 0) return true;
    return false;
  }

  function accessibleName(el, doc) {
    var aria = normText(el.getAttribute("aria-label"));
    if (aria) return aria;
    var labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      var parts = labelledBy.trim().split(/\\s+/).map(function (id) {
        var n = doc.getElementById(id);
        return n ? normText(n.textContent) : "";
      }).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      if (el.id) {
        try {
          var lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) {
            var lt = normText(lbl.textContent);
            if (lt) return lt;
          }
        } catch {}
      }
      var parentLabel = el.closest && el.closest("label");
      if (parentLabel) {
        var clone = parentLabel.cloneNode(true);
        clone.querySelectorAll("input,select,textarea").forEach(function (n) { n.remove(); });
        var pt = normText(clone.textContent);
        if (pt) return pt;
      }
      var ph = normText(el.getAttribute("placeholder"));
      if (ph) return ph;
      if (el.tagName === "INPUT") {
        var type = (el.getAttribute("type") || "").toLowerCase();
        if (type === "submit" || type === "button" || type === "reset") {
          var v = normText(el.value);
          if (v) return v;
        }
      }
      var nm = normText(el.getAttribute("name"));
      if (nm) return nm;
    }
    if (el.tagName === "IMG") return normText(el.getAttribute("alt"));
    if (el.tagName === "IFRAME") return normText(el.getAttribute("title") || el.getAttribute("name"));
    var title = normText(el.getAttribute("title"));
    var txt = normText(el.innerText !== undefined ? el.innerText : el.textContent);
    if (txt) return txt.length > 120 ? txt.slice(0, 120) + "..." : txt;
    return title;
  }

  function buildUniqueLocator(el, doc, role, name, roleCounts) {
    if (role && name && name.length <= 80) {
      var key = role + "\\0" + name;
      if (roleCounts.get(key) === 1) {
        return "role:" + role + "[name=" + JSON.stringify(name) + "]";
      }
    }
    if (el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/.test(el.id)) {
      try {
        var idSel = "#" + CSS.escape(el.id);
        if (doc.querySelectorAll(idSel).length === 1) return "css:" + idSel;
      } catch {}
    }
    var testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) {
      var attr = el.hasAttribute("data-testid") ? "data-testid" : "data-test-id";
      var sel = "[" + attr + "=" + JSON.stringify(testId) + "]";
      try {
        if (doc.querySelectorAll(sel).length === 1) return "css:" + sel;
      } catch {}
    }
    var nameAttr = el.getAttribute("name");
    if (nameAttr && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA")) {
      var nsel = el.tagName.toLowerCase() + "[name=" + JSON.stringify(nameAttr) + "]";
      try {
        if (doc.querySelectorAll(nsel).length === 1) return "css:" + nsel;
      } catch {}
    }
    if (el.tagName === "A") {
      var href = el.getAttribute("href");
      if (href && href !== "#" && !href.startsWith("javascript:") && href.length <= 120) {
        var hsel = "a[href=" + JSON.stringify(href) + "]";
        try {
          if (doc.querySelectorAll(hsel).length === 1) return "href:" + href;
        } catch {}
      }
    }
    return null;
  }

  function cssPathOf(el) {
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== cur.ownerDocument.documentElement) {
      if (cur.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/.test(cur.id)) {
        parts.unshift("#" + CSS.escape(cur.id));
        break;
      }
      var tag = cur.tagName.toLowerCase();
      var idx = 1;
      var sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(tag + ":nth-of-type(" + idx + ")");
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  var refMap = window.__sfRefs = new Map();
  var refCounter = startRef;
  var refMeta = {};
  var lines = [];
  var charCount = 0;
  var truncated = false;

  function pushLine(line) {
    if (charCount + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    charCount += line.length + 1;
    return true;
  }

  function countRoles(rootEl, doc, win) {
    var counts = new Map();
    var all = rootEl.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!isInteractive(el) || !isVisible(el, win)) continue;
      var r = getRole(el);
      var n = accessibleName(el, doc);
      if (r && n && n.length <= 80) {
        var k = r + "\\0" + n;
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
    return counts;
  }

  function walkDoc(doc, win, rootEl, depth, frameSrc) {
    var roleCounts = countRoles(rootEl, doc, win);

    function walk(node, d) {
      if (truncated) return;
      if (node.nodeType === 3) {
        if (interactiveOnly) return;
        var t = normText(node.nodeValue);
        if (!t) return;
        var clipped = t.length > 160 ? t.slice(0, 160) + "..." : t;
        pushLine("  ".repeat(d) + "- text " + JSON.stringify(clipped));
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "SVG" && !isInteractive(node)) return;
      if (!isVisible(node, win)) return;
      if (scope === "viewport" && node !== rootEl && !inViewport(node, win)) {
        if (doc.activeElement !== node && (!node.contains || !node.contains(doc.activeElement))) return;
      }

      if (tag === "IFRAME") {
        var title = accessibleName(node, doc);
        var src = node.getAttribute("src") || "";
        pushLine("  ".repeat(d) + "- iframe" + (title ? " " + JSON.stringify(title) : "") + (src ? " " + src : ""));
        return;
      }

      var interactive = isInteractive(node);
      var role = getRole(node);

      if (interactive) {
        var ref = "e" + (refCounter++);
        refMap.set(ref, node);
        var name = accessibleName(node, doc);
        var loc = buildUniqueLocator(node, doc, role, name, roleCounts);
        var extra = [];
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          var itype = (node.getAttribute("type") || "").toLowerCase();
          if (itype === "checkbox" || itype === "radio") {
            extra.push(node.checked ? "checked" : "unchecked");
          } else if (itype === "password") {
            if (node.value) extra.push("value=" + JSON.stringify("*".repeat(Math.min(node.value.length, 8))));
          } else if (tag === "SELECT") {
            var opt = node.options && node.selectedIndex >= 0 ? node.options[node.selectedIndex] : null;
            if (opt) extra.push("value=" + JSON.stringify(normText(opt.textContent || opt.value)));
          } else if (node.value) {
            var val = String(node.value);
            extra.push("value=" + JSON.stringify(val.length > 60 ? val.slice(0, 60) + "..." : val));
          }
        }
        if (node.disabled || node.getAttribute("aria-disabled") === "true") extra.push("disabled");
        if (node.getAttribute("aria-expanded") !== null) extra.push("expanded=" + node.getAttribute("aria-expanded"));
        if (loc) extra.push("loc=" + loc);

        refMeta[ref] = {
          loc: loc,
          cssPath: cssPathOf(node),
          tag: tag.toLowerCase(),
          role: role,
          name: name,
          frameSrc: frameSrc || null
        };

        var label = role || tag.toLowerCase();
        var line = "  ".repeat(d) + "- " + label + (name ? " " + JSON.stringify(name) : "") + " [" + ref + "]" + (extra.length ? " " + extra.join(" ") : "");
        pushLine(line);
        return;
      }

      // Collapse non-semantic single-child wrappers and pure structural divs/spans.
      var children = node.childNodes;
      var meaningful = [];
      for (var i = 0; i < children.length; i++) {
        var c = children[i];
        if (c.nodeType === 3) {
          if (normText(c.nodeValue)) meaningful.push(c);
        } else if (c.nodeType === 1) {
          meaningful.push(c);
        }
      }

      var isHeading = /^H[1-6]$/.test(tag);
      if (isHeading && !interactiveOnly) {
        var ht = normText(node.innerText !== undefined ? node.innerText : node.textContent);
        if (ht) {
          pushLine("  ".repeat(d) + "- heading " + JSON.stringify(ht.length > 140 ? ht.slice(0, 140) + "..." : ht));
          return;
        }
      }

      if (role && !interactiveOnly) {
        var rname = normText(node.getAttribute("aria-label") || "");
        // Leaf semantic element (e.g. img, td, li with only text)
        var onlyText = meaningful.length > 0 && meaningful.every(function (c) { return c.nodeType === 3; });
        if (onlyText) {
          var st = normText(node.textContent);
          if (st) {
            pushLine("  ".repeat(d) + "- " + role + (rname ? " " + JSON.stringify(rname) : "") + " " + JSON.stringify(st.length > 160 ? st.slice(0, 160) + "..." : st));
          }
          return;
        }
        if (tag === "IMG") {
          var alt = accessibleName(node, doc);
          if (alt) pushLine("  ".repeat(d) + "- img " + JSON.stringify(alt));
          return;
        }
        // Only emit container wrapper if it has a label or multiple children.
        if (rname || meaningful.length > 1) {
          pushLine("  ".repeat(d) + "- " + role + (rname ? " " + JSON.stringify(rname) : ""));
          for (var j = 0; j < meaningful.length; j++) walk(meaningful[j], d + 1);
          return;
        }
      }

      // Transparent wrapper: flatten without incrementing depth.
      for (var k = 0; k < meaningful.length; k++) walk(meaningful[k], d);
    }

    walk(rootEl, depth);
  }

  var rootEl = document.body || document.documentElement;
  if (scope === "subtree" && rootSel) {
    var found = null;
    if (/^(?:e|@)\\d+$/.test(rootSel)) {
      var rk = rootSel.startsWith("@") ? "e" + rootSel.slice(1) : rootSel;
      found = window.__sfRefs && window.__sfRefs.get(rk);
    } else {
      try { found = document.querySelector(rootSel); } catch {}
    }
    if (!found) throw new Error("Snapshot root not found: " + rootSel);
    rootEl = found;
  }

  if (rootEl) walkDoc(document, window, rootEl, 0, null);
  return {
    title: document.title || "",
    url: location.href || "",
    lines: lines,
    truncated: truncated,
    nextRef: refCounter,
    refMeta: refMeta
  };
}`;

/// Pure JS helper evaluated inside an isolated world to resolve a parsed target,
/// install a MutationObserver idle probe, and inspect element geometry/actionability.
const RESOLVE_IN_FRAME_SOURCE = `function __sfResolve(spec, persistedMeta, opts) {
  opts = opts || {};
  var now = performance.now();
  if (!window.__sfBrowserDomActivity) {
    var probe = { lastMutation: now, observer: null };
    try {
      var mo = new MutationObserver(function () { probe.lastMutation = performance.now(); });
      if (document.documentElement) {
        mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      }
      probe.observer = mo;
    } catch {}
    window.__sfBrowserDomActivity = probe;
  }
  var idleMs = now - window.__sfBrowserDomActivity.lastMutation;

  function normText(s) {
    return String(s || "").replace(/\\s+/g, " ").trim();
  }

  function isVisible(el, win) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    var cs = win.getComputedStyle(el);
    if (!cs || cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  function getRole(el) {
    var explicit = (el.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/)[0];
    if (explicit) return explicit;
    var tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "search") return "searchbox";
      if (type === "number") return "spinbutton";
      if (type === "hidden") return "";
      return "textbox";
    }
    return "";
  }

  function accName(el, doc) {
    var aria = normText(el.getAttribute("aria-label"));
    if (aria) return aria;
    var labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      var parts = labelledBy.trim().split(/\\s+/).map(function (id) {
        var n = doc.getElementById(id);
        return n ? normText(n.textContent) : "";
      }).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      if (el.id) {
        try {
          var lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) { var lt = normText(lbl.textContent); if (lt) return lt; }
        } catch {}
      }
      var pl = el.closest && el.closest("label");
      if (pl) {
        var c = pl.cloneNode(true);
        c.querySelectorAll("input,select,textarea").forEach(function (n) { n.remove(); });
        var pt = normText(c.textContent);
        if (pt) return pt;
      }
      var ph = normText(el.getAttribute("placeholder"));
      if (ph) return ph;
      if (el.tagName === "INPUT") {
        var type = (el.getAttribute("type") || "").toLowerCase();
        if (type === "submit" || type === "button" || type === "reset") {
          var v = normText(el.value);
          if (v) return v;
        }
      }
      var nm = normText(el.getAttribute("name"));
      if (nm) return nm;
    }
    if (el.tagName === "IMG") return normText(el.getAttribute("alt"));
    var txt = normText(el.innerText !== undefined ? el.innerText : el.textContent);
    return txt || normText(el.getAttribute("title"));
  }

  function findInDoc(doc, win, sp) {
    if (sp.kind === "ref") {
      var cached = window.__sfRefs && window.__sfRefs.get(sp.ref);
      if (cached && cached.isConnected) return cached;
      if (persistedMeta) {
        if (persistedMeta.loc) {
          var locSpec = null;
          if (persistedMeta.loc.startsWith("role:")) {
            var m = /^([a-zA-Z0-9_-]+)(?:\\[name=(.*)\\])?$/.exec(persistedMeta.loc.slice(5));
            if (m) locSpec = { kind: "role", role: m[1], name: m[2] ? JSON.parse(m[2]) : null };
          } else if (persistedMeta.loc.startsWith("css:")) {
            locSpec = { kind: "css", selector: persistedMeta.loc.slice(4) };
          } else if (persistedMeta.loc.startsWith("href:")) {
            locSpec = { kind: "href", href: persistedMeta.loc.slice(5) };
          }
          if (locSpec) {
            var byLoc = findInDoc(doc, win, locSpec);
            if (byLoc) return byLoc;
          }
        }
        if (persistedMeta.cssPath) {
          try {
            var byPath = doc.querySelector(persistedMeta.cssPath);
            if (byPath) return byPath;
          } catch {}
        }
      }
      return null;
    }
    if (sp.kind === "css") {
      try { return doc.querySelector(sp.selector); } catch { return null; }
    }
    if (sp.kind === "href") {
      try {
        var exact = doc.querySelector("a[href=" + JSON.stringify(sp.href) + "]");
        if (exact) return exact;
      } catch {}
      var links = doc.querySelectorAll("a[href]");
      for (var i = 0; i < links.length; i++) {
        if (links[i].getAttribute("href") === sp.href || links[i].href === sp.href) return links[i];
      }
      return null;
    }
    if (sp.kind === "role") {
      var all = doc.querySelectorAll("*");
      var firstHidden = null;
      for (var j = 0; j < all.length; j++) {
        var el = all[j];
        if (getRole(el) !== sp.role) continue;
        if (sp.name !== null && accName(el, doc) !== sp.name) continue;
        if (isVisible(el, win)) return el;
        if (!firstHidden) firstHidden = el;
      }
      return firstHidden;
    }
    if (sp.kind === "text") {
      var want = normText(sp.text);
      var allNodes = doc.querySelectorAll("*");
      var best = null;
      for (var k = 0; k < allNodes.length; k++) {
        var n = allNodes[k];
        if (n.tagName === "SCRIPT" || n.tagName === "STYLE" || n.tagName === "HTML" || n.tagName === "BODY") continue;
        var t = normText(n.innerText !== undefined ? n.innerText : n.textContent);
        if (!t) continue;
        var matched = sp.exact ? (t === want) : t.includes(want);
        if (!matched) continue;
        if (!isVisible(n, win)) continue;
        if (!best || t.length < best.len) best = { el: n, len: t.length };
      }
      return best ? best.el : null;
    }
    return null;
  }

  function findRecursive(doc, win, sp, offsetX, offsetY) {
    var el = findInDoc(doc, win, sp);
    if (el) return { el: el, doc: doc, win: win, offsetX: offsetX, offsetY: offsetY };
    var frames = doc.querySelectorAll("iframe");
    for (var i = 0; i < frames.length; i++) {
      try {
        var fdoc = frames[i].contentDocument;
        var fwin = frames[i].contentWindow;
        if (!fdoc || !fwin) continue;
        var fr = frames[i].getBoundingClientRect();
        var sub = findRecursive(fdoc, fwin, sp, offsetX + fr.left, offsetY + fr.top);
        if (sub) return sub;
      } catch {}
    }
    return null;
  }

  var hit = findRecursive(document, window, spec, 0, 0);
  if (!hit) {
    return { found: false, visible: false, idleMs: idleMs, readyState: document.readyState };
  }
  var el = hit.el;
  var vis = isVisible(el, hit.win);
  if (opts.scroll && vis) {
    try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
  }
  var r = el.getBoundingClientRect();
  window.__sfLastEl = el;
  return {
    found: true,
    visible: vis,
    disabled: !!(el.disabled || el.getAttribute("aria-disabled") === "true"),
    tag: el.tagName.toLowerCase(),
    x: hit.offsetX + r.left + r.width / 2,
    y: hit.offsetY + r.top + r.height / 2,
    width: r.width,
    height: r.height,
    idleMs: idleMs,
    readyState: document.readyState
  };
}`;

const KEY_DEFS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function parseKeySpec(keySpec) {
  const parts = String(keySpec).split("+");
  let modifiers = 0;
  let mainKey = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i].toLowerCase();
    if (m === "alt") modifiers |= 1;
    else if (m === "control" || m === "ctrl") modifiers |= 2;
    else if (m === "meta" || m === "cmd" || m === "command") modifiers |= 4;
    else if (m === "shift") modifiers |= 8;
  }
  const def = KEY_DEFS[mainKey];
  if (def) {
    return {
      modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      text: modifiers === 0 ? def.text : undefined,
    };
  }
  const ch = mainKey.length === 1 ? mainKey : "";
  const upper = ch.toUpperCase();
  const keyCode = upper ? upper.charCodeAt(0) : 0;
  const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : mainKey;
  return {
    modifiers,
    key: mainKey,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    text: ch && (modifiers & ~8) === 0 ? ch : undefined,
  };
}

class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;
  #commandTimeoutMs;

  constructor(ws, commandTimeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS) {
    this.#ws = ws;
    this.#commandTimeoutMs = commandTimeoutMs;
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const p = this.#pending.get(msg.id);
        if (!p) return;
        this.#pending.delete(msg.id);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error) {
          const text = msg.error.message || JSON.stringify(msg.error);
          if (msg.error.data === "taken" || isTakeoverMessage(text)) {
            p.reject(new TakeoverError(`Human took control of this tab — stop operating it: ${text}`));
          } else {
            p.reject(new Error(`CDP ${p.method}: ${text}`));
          }
        } else {
          p.resolve(msg.result ?? {});
        }
        return;
      }
      if (typeof msg.method === "string") {
        const list = this.#listeners.get(msg.method);
        if (list) {
          for (const fn of [...list]) fn(msg.params ?? {}, msg.sessionId);
        }
        const any = this.#listeners.get("*");
        if (any) {
          for (const fn of [...any]) fn(msg.method, msg.params ?? {}, msg.sessionId);
        }
      }
    });
    ws.addEventListener("close", () => {
      this.#closed = true;
      for (const p of this.#pending.values()) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error("CDP connection closed"));
      }
      this.#pending.clear();
    });
  }

  static async connect(wsUrl, commandTimeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS) {
    let targetUrl = wsUrl;
    if (/^https?:\/\//i.test(wsUrl)) {
      const res = await fetch(`${wsUrl.replace(/\/+$/, "")}/json/version`);
      if (!res.ok) throw new Error(`Failed to fetch /json/version from ${wsUrl}: ${res.status}`);
      const info = await res.json();
      if (!info.webSocketDebuggerUrl) throw new Error(`No webSocketDebuggerUrl in ${wsUrl}/json/version`);
      targetUrl = info.webSocketDebuggerUrl;
    }
    const ws = new WebSocket(targetUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => {
        cleanup();
        try { ws.close(); } catch {}
        rej(new Error(`WebSocket connect timed out (${targetUrl})`));
      }, commandTimeoutMs);
      timer.unref?.();
      const onOpen = () => { cleanup(); res(); };
      const onErr = (e) => { cleanup(); rej(new Error(`WebSocket connect failed (${targetUrl}): ${e?.message || e}`)); };
      const onClose = (e) => { cleanup(); rej(new Error(`WebSocket closed before open (${e.code})`)); };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onErr);
        ws.removeEventListener("close", onClose);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onErr);
      ws.addEventListener("close", onClose);
    });
    return new CdpClient(ws, commandTimeoutMs);
  }

  get closed() {
    return this.#closed;
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = this.#commandTimeoutMs) {
    if (this.#closed) return Promise.reject(new Error(`CDP closed before ${method}`));
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId !== undefined) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.#pending.delete(id)) {
            reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        timer.unref?.();
      }
      this.#pending.set(id, { resolve, reject, method, sessionId, timer });
      try {
        this.#ws.send(JSON.stringify(payload));
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, fn) {
    let set = this.#listeners.get(method);
    if (!set) {
      set = new Set();
      this.#listeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  once(method, predicate, timeoutMs) {
    let timer = null;
    let off = () => {};
    const promise = new Promise((resolve, reject) => {
      off = this.on(method, (params, sid) => {
        if (!predicate || predicate(params, sid)) {
          if (timer) clearTimeout(timer);
          off();
          resolve({ params, sessionId: sid });
        }
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          off();
          reject(new Error(`Timed out waiting for ${method} after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
    });
    const cancel = () => {
      if (timer) clearTimeout(timer);
      off();
    };
    return Object.assign(promise, { cancel });
  }

  close() {
    this.#closed = true;
    for (const p of this.#pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("CDP connection closed"));
    }
    this.#pending.clear();
    try { this.#ws.close(); } catch {}
  }
}

class ChromePage {
  #cdp;
  #browser;
  #targetId;
  #label;
  #sessionId = null;
  #attachPromise = null;
  #mainFrameId = null;
  #worlds = new Map(); // `${sessionId}:${frameId}` -> executionContextId
  #oopifSessions = new Map(); // sessionId -> { targetId, url, title, frameId }
  #refLocations = new Map(); // ref -> { sessionId, frameId, meta }
  #openDialog = null;
  #queuedDialogAction = null;
  #dialogWaiters = [];
  #offListeners = [];

  constructor(cdp, browser, targetId, label, persistedRefs) {
    this.#cdp = cdp;
    this.#browser = browser;
    this.#targetId = targetId;
    this.#label = label;
    if (persistedRefs && typeof persistedRefs === "object") {
      for (const [ref, meta] of Object.entries(persistedRefs)) {
        this.#refLocations.set(ref, { sessionId: null, meta });
      }
    }
  }

  get label() { return this.#label; }
  get targetId() { return this.#targetId; }
  get sessionId() { return this.#sessionId; }

  async #ensureAttached() {
    if (this.#sessionId) return this.#sessionId;
    if (this.#attachPromise) return await this.#attachPromise;
    this.#attachPromise = this.#doAttach();
    try {
      return await this.#attachPromise;
    } catch (err) {
      this.#attachPromise = null;
      throw err;
    }
  }

  async #doAttach() {
    const { sessionId } = await this.#cdp.send("Target.attachToTarget", { targetId: this.#targetId, flatten: true });
    this.#sessionId = sessionId;

    this.#offListeners.push(
      this.#cdp.on("Page.javascriptDialogOpening", (params, sid) => {
        if (sid !== this.#sessionId) return;
        this.#openDialog = params;
        if (this.#queuedDialogAction) {
          const act = this.#queuedDialogAction;
          this.#queuedDialogAction = null;
          this.#cdp.send("Page.handleJavaScriptDialog", {
            accept: act.accept,
            ...(act.promptText !== undefined ? { promptText: act.promptText } : {}),
          }, this.#sessionId).then(() => {
            this.#openDialog = null;
            act.resolve(params);
          }, act.reject);
          return;
        }
        while (this.#dialogWaiters.length) {
          this.#dialogWaiters.shift()(params);
        }
      }),
      this.#cdp.on("Page.frameNavigated", (params, sid) => {
        if (sid === this.#sessionId && !params.frame?.parentId) {
          this.#mainFrameId = params.frame?.id ?? this.#mainFrameId;
          this.#worlds.clear();
        } else if (params.frame?.id) {
          this.#worlds.delete(`${sid}:${params.frame.id}`);
        }
      }),
      this.#cdp.on("Target.attachedToTarget", (params, sid) => {
        if (sid !== this.#sessionId && sid !== undefined) return;
        const info = params.targetInfo;
        if (info && info.type === "iframe" && typeof params.sessionId === "string") {
          this.#oopifSessions.set(params.sessionId, {
            targetId: info.targetId,
            url: info.url || "",
            title: info.title || "",
            frameId: info.targetId,
          });
          this.#cdp.send("Page.enable", {}, params.sessionId).catch(() => {});
        }
      }),
      this.#cdp.on("Target.detachedFromTarget", (params, sid) => {
        if ((sid === this.#sessionId || sid === undefined) && typeof params.sessionId === "string") {
          this.#oopifSessions.delete(params.sessionId);
          for (const k of this.#worlds.keys()) {
            if (k.startsWith(`${params.sessionId}:`)) this.#worlds.delete(k);
          }
        }
      }),
    );

    await Promise.all([
      this.#cdp.send("Page.enable", {}, sessionId),
      this.#cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {}),
    ]);
    const tree = await this.#cdp.send("Page.getFrameTree", {}, sessionId);
    this.#mainFrameId = tree?.frameTree?.frame?.id ?? null;
    return sessionId;
  }

  async #isolatedContext(sessionId, frameId = null) {
    let fid = frameId;
    if (!fid) {
      fid = sessionId === this.#sessionId ? this.#mainFrameId : null;
      if (!fid) {
        const tree = await this.#cdp.send("Page.getFrameTree", {}, sessionId);
        fid = tree?.frameTree?.frame?.id;
        if (sessionId === this.#sessionId) this.#mainFrameId = fid;
      }
    }
    const key = `${sessionId}:${fid}`;
    const existing = this.#worlds.get(key);
    if (existing) return existing;
    const res = await this.#cdp.send("Page.createIsolatedWorld", {
      frameId: fid,
      worldName: "stillfail-browser",
      grantUniveralAccess: true,
    }, sessionId);
    const ctxId = res.executionContextId;
    this.#worlds.set(key, ctxId);
    return ctxId;
  }

  async #evalIsolated(sessionId, expression, returnByValue = true, frameId = null) {
    let ctxId = await this.#isolatedContext(sessionId, frameId);
    const run = (contextId) =>
      this.#cdp.send("Runtime.evaluate", {
        expression,
        contextId,
        returnByValue,
        awaitPromise: true,
      }, sessionId);
    let res;
    try {
      res = await run(ctxId);
    } catch (err) {
      if (err instanceof TakeoverError) throw err;
      for (const k of this.#worlds.keys()) {
        if (k.startsWith(`${sessionId}:`)) this.#worlds.delete(k);
      }
      ctxId = await this.#isolatedContext(sessionId, frameId);
      res = await run(ctxId);
    }
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed";
      throw new Error(desc);
    }
    return returnByValue ? res.result?.value : res.result;
  }

  async #childFrames() {
    const out = [];
    const seenFrameIds = new Set();
    // 1. OOPIF iframe sessions
    for (const [sid, info] of this.#oopifSessions.entries()) {
      seenFrameIds.add(info.targetId);
      out.push({ sessionId: sid, frameId: info.frameId, url: info.url, title: info.title, isOopif: true });
    }
    // 2. Same-process child frames from Page.getFrameTree (handles same-origin and same-site cross-origin iframes)
    try {
      const tree = await this.#cdp.send("Page.getFrameTree", {}, this.#sessionId);
      const collect = (node) => {
        for (const child of node?.childFrames || []) {
          const f = child.frame;
          if (f && f.id && !seenFrameIds.has(f.id)) {
            seenFrameIds.add(f.id);
            out.push({ sessionId: this.#sessionId, frameId: f.id, url: f.url || "", title: f.name || "", isOopif: false });
          }
          collect(child);
        }
      };
      collect(tree?.frameTree);
    } catch {}
    return out;
  }

  async #frameViewportOffset(sessionId, frameId) {
    if (!frameId || sessionId !== this.#sessionId || frameId === this.#mainFrameId) {
      return { offsetX: 0, offsetY: 0 };
    }
    try {
      const { backendNodeId } = await this.#cdp.send("DOM.getFrameOwner", { frameId }, this.#sessionId);
      if (!backendNodeId) return { offsetX: 0, offsetY: 0 };
      const { model } = await this.#cdp.send("DOM.getBoxModel", { backendNodeId }, this.#sessionId);
      if (model?.content && model.content.length >= 2) {
        return { offsetX: model.content[0], offsetY: model.content[1] };
      }
    } catch {}
    return { offsetX: 0, offsetY: 0 };
  }

  async #allFrameTargets() {
    const list = [{ sessionId: this.#sessionId, frameId: this.#mainFrameId, isMain: true, isOopif: false, url: "" }];
    for (const f of await this.#childFrames()) {
      list.push({ ...f, isMain: false });
    }
    return list;
  }

  async goto(url, opts = {}) {
    const sessionId = await this.#ensureAttached();
    const waitUntil = opts.waitUntil || "domcontentloaded";
    const timeout = opts.timeout ?? DEFAULT_GOTO_TIMEOUT_MS;
    const eventName = waitUntil === "load" ? "Page.loadEventFired" : "Page.domContentEventFired";

    this.#worlds.clear();
    const waitEvent = this.#cdp.once(eventName, (_p, sid) => sid === sessionId, timeout);
    try {
      const nav = await this.#cdp.send("Page.navigate", { url }, sessionId);
      if (nav.errorText) {
        throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
      }
      try {
        await waitEvent;
      } catch (err) {
        if (err instanceof TakeoverError) throw err;
        await this.#cdp.send("Page.stopLoading", {}, sessionId).catch(() => {});
        throw new Error(`Navigation to ${url} timed out after ${timeout}ms`);
      }
    } finally {
      waitEvent.cancel();
    }
    // Re-enable auto-attach in case navigation swapped frames.
    await this.#cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {});
    const info = await this.evaluate(() => ({ url: location.href, title: document.title }));
    return info;
  }

  async snapshot(opts = {}) {
    await this.#ensureAttached();
    const maxChars = opts.maxChars ?? 12_000;
    const mainExpr = `(${SNAPSHOT_FN_SOURCE})(${JSON.stringify({ ...opts, startRef: 1, maxChars })})`;
    const main = await this.#evalIsolated(this.#sessionId, mainExpr);

    const out = [`page ${JSON.stringify(main.title)} ${main.url}`];
    for (const l of main.lines) out.push(l);

    this.#refLocations.clear();
    const persisted = {};
    for (const [ref, meta] of Object.entries(main.refMeta || {})) {
      this.#refLocations.set(ref, { sessionId: this.#sessionId, frameId: this.#mainFrameId, meta });
      persisted[ref] = { ...meta, frameUrl: null };
    }

    let nextRef = main.nextRef || 1;
    let remaining = maxChars - out.join("\n").length;

    // Include child frames (both OOPIF cross-origin targets and same-process iframes).
    if (opts.scope !== "subtree" && remaining > 200) {
      const children = await this.#childFrames();
      for (const child of children) {
        if (remaining <= 200) break;
        try {
          const subExpr = `(${SNAPSHOT_FN_SOURCE})(${JSON.stringify({
            ...opts,
            scope: "full_page",
            startRef: nextRef,
            maxChars: remaining,
          })})`;
          const sub = await this.#evalIsolated(child.sessionId, subExpr, true, child.isOopif ? null : child.frameId);
          if (!sub || !sub.lines?.length) continue;
          const hdr = `- iframe ${sub.title ? `${JSON.stringify(sub.title)} ` : ""}${sub.url || child.url}`;
          out.push(hdr);
          for (const l of sub.lines) out.push(`  ${l}`);
          remaining -= hdr.length + sub.lines.reduce((a, b) => a + b.length + 3, 0);
          nextRef = sub.nextRef || nextRef;
          for (const [ref, meta] of Object.entries(sub.refMeta || {})) {
            this.#refLocations.set(ref, { sessionId: child.sessionId, frameId: child.isOopif ? null : child.frameId, meta });
            persisted[ref] = { ...meta, frameUrl: sub.url || child.url };
          }
        } catch (err) {
          if (err instanceof TakeoverError) throw err;
          // Detached or inaccessible iframe; skip gracefully.
        }
      }
    }

    this.#browser._saveRefs(this.#targetId, persisted);
    if (main.truncated) out.push("... (truncated; pass { scope: 'full_page', maxChars: ... } or { scope: 'subtree', root: '...' })");
    return out.join("\n");
  }

  async #resolveTarget(target, opts = {}) {
    await this.#ensureAttached();
    const spec = parseTarget(target);
    const timeout = opts.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
    const requireVisible = opts.requireVisible !== false;
    const scroll = !!opts.scroll;
    const fastFailOnIdle = opts.fastFailOnIdle !== false;

    const deadline = Date.now() + timeout;
    const startMs = Date.now();

    const candidateFrames = async () => {
      const all = await this.#allFrameTargets();
      if (spec.kind === "ref") {
        const saved = this.#refLocations.get(spec.ref);
        if (saved?.sessionId && (saved.sessionId === this.#sessionId || this.#oopifSessions.has(saved.sessionId))) {
          return [{ sessionId: saved.sessionId, frameId: saved.frameId ?? null, meta: saved.meta }];
        }
        if (saved?.meta?.frameUrl) {
          const matching = all
            .filter((f) => f.url === saved.meta.frameUrl)
            .map((f) => ({ sessionId: f.sessionId, frameId: f.isOopif ? null : f.frameId, meta: saved.meta }));
          if (matching.length) return matching;
        }
        return all.map((f) => ({ sessionId: f.sessionId, frameId: f.isOopif ? null : f.frameId, meta: saved?.meta ?? null }));
      }
      return all.map((f) => ({ sessionId: f.sessionId, frameId: f.isOopif ? null : f.frameId, meta: null }));
    };

    for (;;) {
      let mainIdleMs = 0;
      let mainReady = false;
      for (const { sessionId, frameId, meta } of await candidateFrames()) {
        let info;
        try {
          const expr = `(${RESOLVE_IN_FRAME_SOURCE})(${JSON.stringify(spec)}, ${JSON.stringify(meta)}, ${JSON.stringify({ scroll })})`;
          info = await this.#evalIsolated(sessionId, expr, true, frameId);
        } catch (err) {
          if (err instanceof TakeoverError) throw err;
          continue;
        }
        if (sessionId === this.#sessionId && (!frameId || frameId === this.#mainFrameId)) {
          mainIdleMs = info.idleMs ?? 0;
          mainReady = info.readyState === "complete";
        }
        if (info.found && (!requireVisible || info.visible)) {
          const { offsetX, offsetY } = await this.#frameViewportOffset(sessionId, frameId);
          return { sessionId, frameId, info: { ...info, x: info.x + offsetX, y: info.y + offsetY } };
        }
      }
      const elapsed = Date.now() - startMs;
      if (Date.now() >= deadline) {
        throw new Error(`Target not found within ${timeout}ms: ${target}`);
      }
      if (fastFailOnIdle && mainReady && elapsed >= DOM_IDLE_FAIL_MS && mainIdleMs >= DOM_IDLE_FAIL_MS) {
        throw new Error(`Target not found after ${DOM_IDLE_FAIL_MS}ms DOM idle: ${target}`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async click(target, opts = {}) {
    const { sessionId, info } = await this.#resolveTarget(target, { ...opts, scroll: true });
    if (info.disabled) throw new Error(`Target is disabled: ${target}`);
    const button = opts.button || "left";
    const clickCount = opts.clickCount || 1;
    const base = { x: info.x, y: info.y, button, clickCount };
    await this.#cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y }, sessionId);
    await this.#cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base, buttons: 1 }, sessionId);
    await this.#cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, buttons: 0 }, sessionId);
  }

  async hover(target, opts = {}) {
    const { sessionId, info } = await this.#resolveTarget(target, { ...opts, scroll: true });
    await this.#cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y }, sessionId);
  }

  async fill(target, value, opts = {}) {
    const { sessionId, frameId, info } = await this.#resolveTarget(target, { ...opts, scroll: true });
    if (info.disabled) throw new Error(`Target is disabled: ${target}`);
    const text = String(value ?? "");
    // Focus and clear existing value, then set via native setter + input/change events (works for React/Vue/vanilla)
    // and also use CDP Input.insertText when empty/focusable so trusted input events fire cleanly.
    const focused = await this.#evalIsolated(sessionId, `(function() {
      var el = window.__sfLastEl;
      if (!el || !el.isConnected) return false;
      el.focus();
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && desc.set) desc.set.call(el, "");
        else el.value = "";
        return "input";
      }
      if (el.isContentEditable) {
        el.textContent = "";
        return "editable";
      }
      return "other";
    })()`, true, frameId);
    if (text.length > 0 && (focused === "input" || focused === "editable")) {
      await this.#cdp.send("Input.insertText", { text }, sessionId);
      await this.#evalIsolated(sessionId, `(function(val) {
        var el = window.__sfLastEl;
        if (!el || !el.isConnected) return;
        if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.value !== val) {
          var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          var desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && desc.set) desc.set.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        el.dispatchEvent(new Event("change", { bubbles: true }));
      })(${JSON.stringify(text)})`, true, frameId);
    } else if (focused === "input") {
      await this.#evalIsolated(sessionId, `(function() {
        var el = window.__sfLastEl;
        if (!el) return;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      })()`, true, frameId);
    }
  }

  async press(key, target = undefined, opts = {}) {
    let sessionId = await this.#ensureAttached();
    if (target !== undefined) {
      const resolved = await this.#resolveTarget(target, { ...opts, scroll: true });
      sessionId = resolved.sessionId;
      await this.#evalIsolated(sessionId, `window.__sfLastEl && window.__sfLastEl.focus()`, true, resolved.frameId);
    }
    const def = parseKeySpec(key);
    await this.#cdp.send("Input.dispatchKeyEvent", {
      type: def.text ? "keyDown" : "rawKeyDown",
      ...def,
    }, sessionId);
    await this.#cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: def.modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.nativeVirtualKeyCode,
    }, sessionId);
  }

  async selectOption(target, value, opts = {}) {
    const { sessionId, frameId } = await this.#resolveTarget(target, { ...opts, scroll: true });
    const vals = Array.isArray(value) ? value.map(String) : [String(value)];
    const ok = await this.#evalIsolated(sessionId, `(function(vals) {
      var el = window.__sfLastEl;
      if (!el || el.tagName !== "SELECT") return false;
      var matched = false;
      for (var i = 0; i < el.options.length; i++) {
        var o = el.options[i];
        var hit = vals.includes(o.value) || vals.includes((o.textContent || "").trim());
        o.selected = hit;
        if (hit) matched = true;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return matched;
    })(${JSON.stringify(vals)})`, true, frameId);
    if (!ok) throw new Error(`selectOption failed on ${target} for value ${JSON.stringify(value)}`);
  }

  async scroll(opts = {}) {
    const sessionId = await this.#ensureAttached();
    const dx = opts.dx ?? opts.x ?? 0;
    const dy = opts.dy ?? opts.y ?? (opts.direction === "up" ? -500 : opts.direction === "down" ? 500 : 0);
    if (opts.target) {
      const res = await this.#resolveTarget(opts.target, { scroll: true });
      if (dx || dy) {
        await this.#evalIsolated(res.sessionId, `window.__sfLastEl && window.__sfLastEl.scrollBy(${Number(dx)}, ${Number(dy)})`, true, res.frameId);
      }
      return;
    }
    await this.#evalIsolated(sessionId, `window.scrollBy(${Number(dx)}, ${Number(dy)})`);
  }

  async setInputFiles(target, paths, opts = {}) {
    const { sessionId, frameId } = await this.#resolveTarget(target, { ...opts, requireVisible: false });
    const absPaths = (Array.isArray(paths) ? paths : [paths]).map((p) => resolve(String(p)));
    const obj = await this.#evalIsolated(sessionId, `window.__sfLastEl`, false, frameId);
    if (!obj?.objectId) throw new Error(`Could not resolve input element for setInputFiles: ${target}`);
    const desc = await this.#cdp.send("DOM.describeNode", { objectId: obj.objectId }, sessionId);
    const backendNodeId = desc?.node?.backendNodeId;
    if (!backendNodeId) throw new Error(`Could not obtain backendNodeId for ${target}`);
    await this.#cdp.send("DOM.setFileInputFiles", { backendNodeId, files: absPaths }, sessionId);
  }

  async waitForSelector(target, opts = {}) {
    await this.#ensureAttached();
    const state = opts.state || "visible";
    const timeout = opts.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
    const spec = parseTarget(target);
    const deadline = Date.now() + timeout;

    for (;;) {
      let found = false;
      let visible = false;
      for (const f of await this.#allFrameTargets()) {
        try {
          const info = await this.#evalIsolated(
            f.sessionId,
            `(${RESOLVE_IN_FRAME_SOURCE})(${JSON.stringify(spec)}, null, { scroll: false })`,
            true,
            f.isOopif ? null : f.frameId,
          );
          if (info.found) {
            found = true;
            if (info.visible) visible = true;
          }
        } catch (err) {
          if (err instanceof TakeoverError) throw err;
        }
      }
      if (state === "visible" && visible) return true;
      if (state === "attached" && found) return true;
      if (state === "hidden" && !visible) return true;
      if (state === "detached" && !found) return true;
      if (Date.now() >= deadline) {
        throw new Error(`waitForSelector(${JSON.stringify(target)}, state=${state}) timed out after ${timeout}ms`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async waitForURL(matcher, opts = {}) {
    const timeout = opts.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeout;
    const match = (u) => {
      if (typeof matcher === "function") return !!matcher(u);
      if (matcher instanceof RegExp) return matcher.test(u);
      return u === matcher || u.includes(String(matcher));
    };
    for (;;) {
      const current = await this.evaluate(() => location.href);
      if (match(current)) return current;
      if (Date.now() >= deadline) {
        throw new Error(`waitForURL timed out after ${timeout}ms (current: ${current})`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async waitForFunction(fnOrExpr, arg = undefined, opts = {}) {
    if (arg && typeof arg === "object" && opts.timeout === undefined && typeof fnOrExpr === "string") {
      opts = arg;
      arg = undefined;
    }
    const timeout = opts.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeout;
    for (;;) {
      const val = await this.evaluate(fnOrExpr, arg);
      if (val) return val;
      if (Date.now() >= deadline) {
        throw new Error(`waitForFunction timed out after ${timeout}ms`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async waitForLoadState(state = "load", opts = {}) {
    const timeout = opts.timeout ?? DEFAULT_GOTO_TIMEOUT_MS;
    const wanted = state === "domcontentloaded" ? ["interactive", "complete"] : ["complete"];
    await this.waitForFunction((w) => w.includes(document.readyState), wanted, { timeout });
  }

  async evaluate(fnOrExpr, arg = undefined) {
    const sessionId = await this.#ensureAttached();
    const expression =
      typeof fnOrExpr === "function"
        ? `(${fnOrExpr.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`
        : String(fnOrExpr);
    const res = await this.#cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId);
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed";
      throw new Error(desc);
    }
    return res.result?.value;
  }

  async fetch(url, opts = {}) {
    return await this.evaluate(
      async ({ url, opts }) => {
        const res = await window.fetch(url, opts);
        const text = await res.text();
        const headers = {};
        res.headers.forEach((v, k) => { headers[k] = v; });
        let json = null;
        if ((headers["content-type"] || "").includes("json")) {
          try { json = JSON.parse(text); } catch {}
        }
        return { ok: res.ok, status: res.status, statusText: res.statusText, url: res.url, headers, text, json };
      },
      { url, opts },
    );
  }

  async screenshot(filePath = undefined, opts = {}) {
    const sessionId = await this.#ensureAttached();
    const format = opts.type || (filePath && /\.jpe?g$/i.test(filePath) ? "jpeg" : "png");
    const params = {
      format,
      ...(format === "jpeg" && opts.quality ? { quality: opts.quality } : {}),
      ...(opts.fullPage ? { captureBeyondViewport: true } : {}),
    };
    const { data } = await this.#cdp.send("Page.captureScreenshot", params, sessionId);
    const buf = Buffer.from(data, "base64");
    if (filePath) {
      mkdirSync(dirname(resolve(filePath)), { recursive: true });
      writeFileSync(filePath, buf);
      return resolve(filePath);
    }
    return buf;
  }

  async cdp(method, params = {}) {
    const sessionId = await this.#ensureAttached();
    return await this.#cdp.send(method, params, sessionId);
  }

  async acceptDialog(promptText = undefined) {
    return await this.#handleDialog(true, promptText);
  }

  async dismissDialog() {
    return await this.#handleDialog(false, undefined);
  }

  async #handleDialog(accept, promptText) {
    const sessionId = await this.#ensureAttached();
    if (this.#openDialog) {
      const d = this.#openDialog;
      await this.#cdp.send("Page.handleJavaScriptDialog", {
        accept,
        ...(promptText !== undefined ? { promptText } : {}),
      }, sessionId);
      this.#openDialog = null;
      return d;
    }
    // Pre-arm for the next dialog triggered by a subsequent click/evaluate.
    return new Promise((resolve, reject) => {
      this.#queuedDialogAction = { accept, promptText, resolve, reject };
    });
  }

  async close() {
    for (const off of this.#offListeners) off();
    this.#offListeners = [];
    this.#attachPromise = null;
    this.#sessionId = null;
    this.#worlds.clear();
    this.#oopifSessions.clear();
    await this.#cdp.send("Target.closeTarget", { targetId: this.#targetId });
    this.#browser._forgetPage(this.#targetId);
  }
}

class ChromeBrowser {
  #cdp;
  #stateFile;
  #state;
  #pages = new Map(); // label -> ChromePage
  #byTargetId = new Map(); // targetId -> ChromePage
  #nextSeq = 1;

  constructor(cdp, stateFile, state) {
    this.#cdp = cdp;
    this.#stateFile = stateFile;
    this.#state = state;
    this.#nextSeq = state.nextSeq || 1;
  }

  async init() {
    const live = await this.#livePageTargets();
    const rec = reconcileTabs(this.#state, live);
    this.#nextSeq = rec.nextSeq;
    for (const e of rec.entries) {
      const p = new ChromePage(this.#cdp, this, e.targetId, e.label, this.#state.refs?.[e.targetId]);
      this.#pages.set(e.label, p);
      this.#byTargetId.set(e.targetId, p);
    }
    if (this.#pages.size === 0) {
      await this.newPage("about:blank");
    }
  }

  async #livePageTargets() {
    const { targetInfos = [] } = await this.#cdp.send("Target.getTargets");
    return targetInfos.filter((t) =>
      t.type === "page" &&
      !String(t.url || "").startsWith("devtools://") &&
      !String(t.url || "").startsWith("chrome-extension://"),
    );
  }

  page(label) {
    const p = this.#pages.get(label);
    if (!p) throw new Error(`Unknown page label ${label}. Open tabs: ${[...this.#pages.keys()].join(", ") || "(none)"}`);
    return p;
  }

  pages() {
    return [...this.#pages.values()];
  }

  async tabs() {
    const live = await this.#livePageTargets();
    const rec = reconcileTabs(this.#currentSavedState(), live);
    this.#syncFromReconciled(rec);
    return rec.entries.map(({ label, targetId, title, url, newFrom }) => ({ label, targetId, title, url, ...(newFrom ? { newFrom } : {}) }));
  }

  async newPage(url = "about:blank") {
    const label = `p${this.#nextSeq++}`;
    const { targetId } = await this.#cdp.send("Target.createTarget", { url: "about:blank" });
    const p = new ChromePage(this.#cdp, this, targetId, label, null);
    this.#pages.set(label, p);
    this.#byTargetId.set(targetId, p);
    if (url && url !== "about:blank") {
      await p.goto(url);
    }
    return p;
  }

  async closeAll() {
    for (const p of [...this.#pages.values()]) {
      await p.close().catch(() => {});
    }
  }

  _saveRefs(targetId, refs) {
    if (!this.#state.refs) this.#state.refs = {};
    this.#state.refs[targetId] = refs;
  }

  _forgetPage(targetId) {
    const p = this.#byTargetId.get(targetId);
    if (p) {
      this.#pages.delete(p.label);
      this.#byTargetId.delete(targetId);
    }
    if (this.#state.refs) delete this.#state.refs[targetId];
  }

  #currentSavedState() {
    const labels = {};
    for (const [label, p] of this.#pages.entries()) labels[label] = p.targetId;
    return { labels, nextSeq: this.#nextSeq, refs: this.#state.refs || {} };
  }

  #syncFromReconciled(rec) {
    this.#nextSeq = rec.nextSeq;
    const liveIds = new Set(rec.entries.map((e) => e.targetId));
    for (const [tid, p] of [...this.#byTargetId.entries()]) {
      if (!liveIds.has(tid)) {
        this.#pages.delete(p.label);
        this.#byTargetId.delete(tid);
      }
    }
    for (const e of rec.entries) {
      if (!this.#byTargetId.has(e.targetId)) {
        const p = new ChromePage(this.#cdp, this, e.targetId, e.label, this.#state.refs?.[e.targetId]);
        this.#pages.set(e.label, p);
        this.#byTargetId.set(e.targetId, p);
      }
    }
  }

  async finalize() {
    if (this.#cdp.closed) return null;
    try {
      const live = await this.#livePageTargets();
      const rec = reconcileTabs(this.#currentSavedState(), live);
      const liveIds = new Set(rec.entries.map((e) => e.targetId));
      const cleanRefs = {};
      for (const [tid, r] of Object.entries(this.#state.refs || {})) {
        if (liveIds.has(tid)) cleanRefs[tid] = r;
      }
      saveState(this.#stateFile, { labels: rec.labels, nextSeq: rec.nextSeq, refs: cleanRefs });
      return formatReadyFooter(rec.entries);
    } catch {
      return null;
    }
  }
}

/// Farview mode driver: folds multi-step scripts over `agent.exe 127.0.0.1 <port> <step>`.
class FarviewPage {
  #agentExe;
  #port;
  #lastTitle = "";
  #lastUrl = "";

  constructor(agentExe, port) {
    this.#agentExe = agentExe;
    this.#port = String(port);
  }

  #exec(steps) {
    return new Promise((resolve, reject) => {
      execFile(this.#agentExe, ["127.0.0.1", this.#port, ...steps], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const trimmedOut = String(stdout || "").trim();
        const trimmedErr = String(stderr || "").trim();
        const isStandaloneTaken =
          /^(?:error:\s*)?(?:the person took the tab back|taken)$/i.test(trimmedOut) ||
          (err && /(?:the person took the tab back|\btaken\b)/i.test(`${trimmedErr}\n${trimmedOut}`));
        if (isStandaloneTaken) {
          reject(new TakeoverError(`Human took control of this Farview tab — stop operating it: ${trimmedErr || trimmedOut}`));
          return;
        }
        if (err) {
          reject(new Error(`Farview agent failed (${steps.join(" ")}): ${trimmedErr || err.message}`));
          return;
        }
        const mUrl = /^url:\s*(.+)$/m.exec(stdout);
        const mTitle = /^title:\s*(.+)$/m.exec(stdout);
        if (mUrl) this.#lastUrl = mUrl[1].trim();
        if (mTitle) this.#lastTitle = mTitle[1].trim();
        resolve(stdout);
      });
    });
  }

  get title() { return this.#lastTitle; }
  get url() { return this.#lastUrl; }

  async goto(url) {
    await this.#exec([`go:${url}`]);
    return { url: this.#lastUrl || url, title: this.#lastTitle };
  }

  async snapshot() {
    return (await this.#exec(["look"])).trim();
  }

  async click(selector) {
    await this.#exec([`click:${selector}`]);
  }

  async fill(selector, value) {
    await this.#exec([`fill:${selector}=${value}`]);
  }

  async press(key, selector = undefined) {
    await this.#exec([selector ? `key:${key}@${selector}` : `key:${key}`]);
  }

  async setInputFiles(selector, paths) {
    const list = (Array.isArray(paths) ? paths : [paths]).map((p) => resolve(String(p)));
    await this.#exec([`upload:${selector}=${list.join(",")}`]);
  }

  async evaluate(fnOrExpr, arg = undefined) {
    const js = typeof fnOrExpr === "function"
      ? `(${fnOrExpr.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`
      : String(fnOrExpr);
    const out = (await this.#exec([`eval:${js}`])).trim();
    const lines = out.split(/\r?\n/).filter(Boolean);
    const last = lines[lines.length - 1] ?? "";
    try {
      return JSON.parse(last);
    } catch {
      return out;
    }
  }

  async waitForSelector(selector, opts = {}) {
    const timeout = opts.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeout;
    for (;;) {
      const ok = await this.evaluate((s) => !!document.querySelector(s), selector);
      if (ok) return true;
      if (Date.now() >= deadline) throw new Error(`waitForSelector(${selector}) timed out after ${timeout}ms`);
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async waitForURL(matcher, opts = {}) {
    const timeout = opts.timeout ?? DEFAULT_ACTION_TIMEOUT_MS;
    const deadline = Date.now() + timeout;
    const match = (u) => typeof matcher === "function" ? !!matcher(u) : matcher instanceof RegExp ? matcher.test(u) : u === matcher || u.includes(String(matcher));
    for (;;) {
      const current = await this.evaluate(() => location.href);
      if (match(current)) return current;
      if (Date.now() >= deadline) throw new Error(`waitForURL timed out after ${timeout}ms (current: ${current})`);
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async screenshot(filePath) {
    const abs = resolve(String(filePath));
    mkdirSync(dirname(abs), { recursive: true });
    await this.#exec([`shot:${abs}`]);
    return abs;
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export async function runCodeAct({
  ws,
  stateDir = DEFAULT_STATE_DIR,
  farview,
  port,
  code,
  consoleObj = console,
  timeoutMs = DEFAULT_GLOBAL_TIMEOUT_MS,
  commandTimeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS,
}) {
  const withDeadline = (work) => {
    if (!(timeoutMs > 0)) return work();
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`browser-run timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([work(), timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  if (farview) {
    if (!port) throw new Error("--farview requires --port <port>");
    const page = new FarviewPage(farview, port);
    const browser = { page: () => page, pages: () => [page] };
    const fn = new AsyncFunction("browser", "page", "console", "sleep", code);
    const result = await withDeadline(() => fn(browser, page, consoleObj, sleep));
    if (result !== undefined) consoleObj.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    const footer = formatReadyFooter([{ label: "fv1", title: page.title, url: page.url, newFrom: null, isNew: false }]);
    consoleObj.log(footer);
    return { result, footer };
  }

  if (!ws) throw new Error("Missing --ws <wsUrl> or --farview <agent-exe> --port <port>");
  const stateFile = stateFilePath(stateDir, ws);
  const saved = loadState(stateFile);
  const cdp = await CdpClient.connect(ws, commandTimeoutMs);
  const browser = new ChromeBrowser(cdp, stateFile, saved);
  let footer = null;
  try {
    const result = await withDeadline(async () => {
      await browser.init();
      const page = browser.pages()[0];
      const fn = new AsyncFunction("browser", "page", "console", "sleep", code);
      return await fn(browser, page, consoleObj, sleep);
    });
    if (result !== undefined) {
      consoleObj.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    }
    return { result };
  } finally {
    footer = await browser.finalize();
    cdp.close();
    if (footer) consoleObj.log(footer);
  }
}

function parseArgs(argv) {
  const opts = { ws: null, stateDir: DEFAULT_STATE_DIR, farview: null, port: null, code: null, timeoutMs: DEFAULT_GLOBAL_TIMEOUT_MS, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ws") opts.ws = argv[++i];
    else if (a === "--state") opts.stateDir = argv[++i];
    else if (a === "--farview") opts.farview = argv[++i];
    else if (a === "--port") opts.port = argv[++i];
    else if (a === "--timeout") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --timeout value");
      opts.timeoutMs = n;
    }
    else if (a === "-e" || a === "--eval") opts.code = argv[++i];
    else if (a === "-h" || a === "--help") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage:\n  node browser-run.mjs --ws <wsUrl> [--state <dir>] [--timeout <ms>] [-e '<code>' | <<'JS' ... JS]\n  node browser-run.mjs --farview <agent-exe> --port <port> [--timeout <ms>] [-e '<code>' | <<'JS' ... JS]");
    return;
  }
  const code = opts.code ?? readFileSync(0, "utf8");
  if (!code.trim()) throw new Error("No script provided (pass -e '<code>' or pipe via stdin)");
  await runCodeAct({ ws: opts.ws, stateDir: opts.stateDir, farview: opts.farview, port: opts.port, code, timeoutMs: opts.timeoutMs });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err instanceof TakeoverError ? err.message : (err?.stack || err?.message || String(err)));
      process.exit(err instanceof TakeoverError ? 2 : 1);
    },
  );
}
