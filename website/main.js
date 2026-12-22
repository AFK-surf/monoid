// monoid · official site. No framework, no dependencies: everything here runs after the page has painted (defer).
(() => {
  "use strict";
  const root = document.documentElement;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  // Words this script writes into the page: from #i18n-js, translated with the rest of the page.
  const say = (id) => $("#i18n-js")?.content.querySelector(`[data-js="${id}"]`)?.innerHTML ?? "";
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } },
  };

  // ---- A referral code this page was opened with (`?ref=CODE`, as the cloud's links name it) goes on to the app ----
  // It is read as the cloud reads it (directory/referrals.ts `normalizeReferral`), taken off the address (a link copied
  // from here is not the referrer's) and kept a while (a language or a later visit keeps it), then put on every link that
  // opens the web app, which claims it as the account that signs in there (web/src/app/referral.ts). One the cloud
  // would refuse is left alone.
  {
    const KEY = "monoid.ref", KEPT_MS = 30 * 24 * 60 * 60 * 1000;
    const normal = (v) => {
      const code = typeof v === "string" ? v.toUpperCase().replace(/[\s-]+/g, "") : "";
      return /^[A-HJ-NP-Z2-9]{8}$/.test(code) ? code : null;
    };
    const params = new URLSearchParams(location.search);
    let code = null;
    if (params.has("ref")) {
      code = normal(params.get("ref"));
      if (code) store.set(KEY, JSON.stringify({ code, at: Date.now() }));
      params.delete("ref");
      const search = params.toString();
      try { history.replaceState(history.state, "", location.pathname + (search ? `?${search}` : "") + location.hash); } catch { /* refused */ }
    }
    if (!code) {
      try {
        const kept = JSON.parse(store.get(KEY) || "null");
        if (kept && Date.now() - kept.at < KEPT_MS) code = normal(kept.code);
      } catch { /* none kept */ }
    }
    if (code) {
      for (const a of $$("a[data-app]")) {
        try { const u = new URL(a.href); u.searchParams.set("ref", code); a.href = u.href; } catch { /* not a link */ }
      }
    }
  }

  // ---- Language: one page per language, chosen in the footer's menu ----
  // A choice is remembered (the head script sends the reader back to it next time) and the reader taken to that page,
  // at the same place (hash). The menu is a popover (light dismiss, Escape); arrows, Home and End move between the
  // options, Enter or Space picks one, Tab closes it and moves on; a click with a modifier (or the middle button) opens
  // the page in a new tab as the browser would, the choice still remembered. Where CSS anchor positioning is missing,
  // it is placed here beside the button.
  {
    const trigger = $(".language-trigger"), menu = $("#languages");
    const items = menu ? $$(".language-option", menu) : [];
    const popover = menu && typeof menu.showPopover === "function";
    const anchored = window.CSS?.supports?.("anchor-name: --x");
    const isOpen = () => (popover ? menu.matches(":popover-open") : !menu.hidden);
    const place = () => {
      // Its layout size (offset*), not its box, which the entering scale shrinks.
      const gap = 8;
      menu.style.maxHeight = `${innerHeight - 2 * gap}px`;
      const r = trigger.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
      let top = r.top - gap - h;
      if (top < gap) top = Math.min(r.bottom + gap, innerHeight - h - gap);
      menu.style.top = `${Math.max(gap, top)}px`;
      menu.style.left = `${Math.max(gap, Math.min(r.right - w, innerWidth - w - gap))}px`;
      menu.dataset.placed = "";
    };
    const opened = (open) => {
      trigger.setAttribute("aria-expanded", String(open));
      if (!anchored) {
        if (open) { place(); addEventListener("resize", place); addEventListener("scroll", place, { passive: true }); }
        else { delete menu.dataset.placed; removeEventListener("resize", place); removeEventListener("scroll", place); }
      }
      if (open) {
        // The links carry the place on the page too, so a new tab opens there as well.
        for (const a of items) a.href = a.dataset.base + location.hash;
        (items.find((a) => a.getAttribute("aria-checked") === "true") || items[0]).focus({ preventScroll: true });
      }
    };
    const show = (open) => {
      if (open === isOpen()) return;
      if (popover) { if (open) menu.showPopover(); else menu.hidePopover(); }
      else { menu.hidden = !open; opened(open); }
    };
    // Where Tab goes from the menu: the next stop after the button (Shift+Tab: the button, just before the menu).
    const after = () => {
      const stops = $$("a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex='-1'])")
        .filter((el) => !menu.contains(el) && el.getClientRects().length && !el.closest("[inert], [hidden]"));
      return stops[stops.indexOf(trigger) + 1] || trigger;
    };
    if (trigger && menu) {
      for (const a of items) a.dataset.base = a.getAttribute("href");
      if (popover) menu.addEventListener("toggle", (e) => opened(e.newState === "open"));
      else {
        // No popover (Safari before 17): a plain toggle, closed by a click elsewhere.
        menu.hidden = true;
        Object.assign(menu.style, { position: "fixed", zIndex: 100 });
        trigger.addEventListener("click", () => show(menu.hidden));
        document.addEventListener("click", (e) => { if (!menu.hidden && !menu.contains(e.target) && !trigger.contains(e.target)) show(false); });
      }
      trigger.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); show(true); }
      });
      menu.addEventListener("keydown", (e) => {
        const i = items.indexOf(document.activeElement), n = items.length;
        const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: n - 1 }[e.key];
        if (to !== undefined) { e.preventDefault(); items[(to + n) % n].focus(); }
        else if (e.key === " " && i >= 0) { e.preventDefault(); items[i].click(); }
        else if (e.key === "Escape") { e.preventDefault(); show(false); trigger.focus(); }
        else if (e.key === "Tab") { e.preventDefault(); const next = e.shiftKey ? trigger : after(); show(false); next.focus(); }
      });
      const remember = (a) => store.set("monoid.site.locale", a.dataset.locale);
      for (const a of items) {
        a.addEventListener("click", (e) => {
          remember(a);
          // Ctrl/Cmd/Shift/Alt-click: the browser's own (a new tab or window); this tab stays as it is.
          if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          if (a.getAttribute("aria-checked") === "true") { show(false); trigger.focus(); return; }
          location.href = a.dataset.base + location.hash;
        });
        a.addEventListener("auxclick", (e) => { if (e.button === 1) remember(a); });
      }
    }
  }

  // ---- Theme: the system's, or the reader's own choice, remembered (the head script sets it before the first paint) ----
  {
    const KEY = "monoid.site.theme", metas = $$('meta[name="theme-color"]'), COLORS = ["#FFFFFF", "#08090A"];
    for (const input of $$('.theme input')) {
      input.checked = input.value === (root.dataset.theme || "system");
      input.addEventListener("change", () => {
        const to = input.value;
        if (to === "system") { delete root.dataset.theme; try { localStorage.removeItem(KEY); } catch { /* private window */ } }
        else { root.dataset.theme = to; store.set(KEY, to); }
        // The first is the light one's, the second the dark one's (index.html).
        const [light, dark] = COLORS;
        metas.forEach((m, i) => { m.content = to === "system" ? COLORS[i] : to === "dark" ? dark : light; });
      });
    }
  }

  // ---- GitHub's stars: the number the build wrote runs up from zero, on the first page of a visit ----
  for (const a of $$(".gh:not([data-stars=''])")) {
    const n = $(".gh-n", a), stars = +a.dataset.stars, said = (v) => v.toLocaleString(root.lang);
    let seen = matchMedia("(prefers-reduced-motion: reduce)").matches;
    try { seen ||= !!sessionStorage.getItem("stars"); sessionStorage.setItem("stars", "1"); } catch { /* no storage: it runs again */ }
    if (seen) continue;
    n.style.minWidth = `${n.getBoundingClientRect().width}px`;
    let from;
    const step = (now) => {
      const t = Math.min(1, (now - (from ??= now)) / 800);
      n.textContent = said(Math.round(stars * (1 - (1 - t) ** 3)));
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // ---- Motion (css/30-motion.css): each picture plays once, while it is in view ----
  // A reply comes word by word: its words are wrapped here, by the page's language (Chinese and Japanese have no spaces).
  if ("IntersectionObserver" in window) {
    const words = window.Intl?.Segmenter && new Intl.Segmenter(root.lang, { granularity: "word" });
    for (const p of $$("[data-play] .stream")) {
      const text = p.textContent;
      p.replaceChildren(...(words ? [...words.segment(text)].map((w) => w.segment) : text.split(/(?<= )/)).map((w, i) => {
        const el = document.createElement("i");
        el.textContent = w;
        el.style.setProperty("--i", i);
        return el;
      }));
    }
    const seen = new IntersectionObserver((entries) => {
      for (const e of entries) e.target.classList.toggle("on", e.isIntersecting);
    }, { threshold: .3 });
    root.classList.add("motion");
    for (const el of $$("[data-play]")) seen.observe(el);
  }

  // ---- Mobile menu: a list under the bar. Escape or a link closes it ----
  const nav = $("#nav"), menuBtn = $(".menu-btn", nav);
  const setMenu = (open) => { nav.toggleAttribute("data-open", open); menuBtn.setAttribute("aria-expanded", String(open)); };
  menuBtn.addEventListener("click", () => setMenu(!nav.hasAttribute("data-open")));
  for (const a of $$(".nav-list a", nav)) a.addEventListener("click", () => setMenu(false));
  matchMedia("(max-width: 720px)").addEventListener("change", () => setMenu(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && nav.hasAttribute("data-open")) { setMenu(false); menuBtn.focus(); } });
  document.addEventListener("click", (e) => { if (nav.hasAttribute("data-open") && !nav.contains(e.target)) setMenu(false); });

  // ---- The bar's Product panel: a details that a link, Escape or a press elsewhere closes ----
  const more = $(".nav-more", nav);
  for (const a of $$("a", more)) a.addEventListener("click", () => { more.open = false; });
  document.addEventListener("click", (e) => { if (more.open && !more.contains(e.target)) more.open = false; });
  more.addEventListener("focusout", (e) => { if (e.relatedTarget && !more.contains(e.relatedTarget)) more.open = false; });
  more.addEventListener("keydown", (e) => { if (e.key === "Escape" && more.open) { e.stopPropagation(); more.open = false; $("summary", more).focus(); } });

  // ---- Tabs (the install command's systems): one tab stop, arrow keys ----
  for (const group of $$("[data-tabs]")) {
    const tabs = $$('[role="tab"]', group);
    const pick = (i, focus) => tabs.forEach((t, k) => {
      const on = k === i;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
      if (on && focus) t.focus();
    });
    tabs.forEach((t, i) => {
      t.addEventListener("click", () => pick(i));
      t.addEventListener("keydown", (e) => {
        const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (to !== undefined) { e.preventDefault(); pick((to + tabs.length) % tabs.length, true); }
      });
    });
  }

  // ---- Copy the install command ----
  // The command of the tab shown (its code's data-cmd: up to the token, which only the app has) or the button's own
  // data-copy. The icon and label cross-fade to a check and "Copied" (.is-copied), and a status line tells a screen
  // reader. If the clipboard is refused, the command itself is selected so a keyboard copy works.
  for (const b of $$("[data-copy]")) {
    const term = b.closest(".term"), live = term && $(".copy-live", term);
    let t = 0;
    b.addEventListener("click", async () => {
      const shown = term && ($(".term-body:not([hidden]) code", term) || $("code", term));
      let ok = true;
      try { await navigator.clipboard.writeText(shown?.dataset.cmd ?? b.dataset.copy); } catch { ok = false; }
      if (!ok) {
        const code = shown;
        if (code) { const r = document.createRange(); r.selectNodeContents(code); getSelection().removeAllRanges(); getSelection().addRange(r); }
      }
      if (live) live.innerHTML = say(ok ? "copied" : "selected");
      b.classList.toggle("is-copied", ok);
      clearTimeout(t);
      t = setTimeout(() => { b.classList.remove("is-copied"); if (live) live.textContent = ""; }, 1800);
    });
  }

  // ---- Downloads: this device's comes first and is tagged ----
  const ua = navigator.userAgent;
  const platform = /Android/i.test(ua) ? "android"
    : /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "ios"
    : /Macintosh/.test(ua) ? "mac" : /Windows/.test(ua) ? "windows" : /Linux|X11|CrOS/.test(ua) ? "web" : "mac";
  const mine = $(`#dl [data-for="${platform}"]`);
  if (mine) {
    mine.parentElement.prepend(mine);
    const tags = $(".tags", mine);
    if (tags) tags.insertAdjacentHTML("afterbegin", `<span class="tag mine"><span>${say("this-device")}</span></span>`);
  }
  // The install command opens on this computer's system: PowerShell's on Windows.
  if (platform === "windows") $('.term-tab[data-os="windows"]')?.click();
})();
