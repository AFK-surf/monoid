import assert from "node:assert/strict";
import test from "node:test";
import { appScheme, handoffTarget, isAppLinkPath, planLinkHandoff } from "../web/src/app/link-handoff.ts";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

test("appScheme matches product and beta channel", () => {
  assert.equal(appScheme("app.still.fail", false), "stillfail");
  assert.equal(appScheme("app.youdid.wtf", true), "stillfail-beta");
  assert.equal(appScheme("app.monoid.build", false), "monoid");
  assert.equal(appScheme("app.monoid.zone", true), "monoid-beta");
});

test("an external link is offered to the desktop app, never opened there unasked", () => {
  const beta = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "?service=j-web",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
  });
  assert.deepEqual(beta, {
    appLink: "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web",
    replaceUrl: null,
    saveStay: null,
    desktopUrl: null,
    offerUrl: "stillfail-beta://o/ws1/st1/s-c1?service=j-web",
  });

  const stable = planLinkHandoff({
    href: "https://app.still.fail/o/ws1/st1/s-c1?service=j-web",
    hostname: "app.still.fail",
    pathname: "/o/ws1/st1/s-c1",
    search: "?service=j-web",
    hash: "",
    beta: false,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
  });
  assert.equal(stable.desktopUrl, null);
  assert.equal(stable.offerUrl, "stillfail://o/ws1/st1/s-c1?service=j-web");

  // an invitation in a browser that never had the desktop app: opened here, the app only offered
  const invite = planLinkHandoff({
    href: "https://app.monoid.build/invite#tok1",
    hostname: "app.monoid.build",
    pathname: "/invite",
    search: "",
    hash: "#tok1",
    beta: false,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: null,
  });
  assert.equal(invite.desktopUrl, null);
  assert.equal(invite.offerUrl, "monoid://invite#tok1");

  // a monoid.link chat's link: its key stays after the "#", all the way to the app of the page's own channel
  const join = planLinkHandoff({
    href: "https://app.monoid.zone/join#made-up-key",
    hostname: "app.monoid.zone",
    pathname: "/join",
    search: "",
    hash: "#made-up-key",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: null,
  });
  assert.equal(join.desktopUrl, null);
  assert.equal(join.offerUrl, "monoid-beta://join#made-up-key");
});

test("the offer once taken, this browser hands links over at once", () => {
  const chosen = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "?service=j-web",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: "app",
  });
  assert.equal(chosen.desktopUrl, "stillfail-beta://o/ws1/st1/s-c1?service=j-web");
  assert.equal(chosen.offerUrl, null);
  // (anything else kept there is no choice)
  const other = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: "web",
  });
  assert.equal(other.desktopUrl, null);
  assert.equal(other.offerUrl, "stillfail-beta://o/ws1/st1/s-c1");
});

test("a page loaded again, come back to, or at an entry the app made offers nothing and hands nothing over", () => {
  for (const linkOpens of [null, "app"]) {
    const again = planLinkHandoff({
      href: "https://app.youdid.wtf/o/ws1/st1/s-c1",
      hostname: "app.youdid.wtf",
      pathname: "/o/ws1/st1/s-c1",
      search: "",
      hash: "",
      beta: true,
      initial: true,
      webdriver: false,
      userAgent: DESKTOP_UA,
      linkOpens,
      revisit: true,
    });
    assert.equal(again.appLink, "https://app.youdid.wtf/o/ws1/st1/s-c1");
    assert.equal(again.desktopUrl, null);
    assert.equal(again.offerUrl, null);
  }
});

test("web=1 strips the query flag, saves stay state, and skips desktop launch", () => {
  const service = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web&web=1",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "?service=j-web&web=1",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
  });
  assert.deepEqual(service, {
    appLink: "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web",
    replaceUrl: "/o/ws1/st1/s-c1?service=j-web",
    saveStay: "/o/ws1/st1/s-c1?service=j-web",
    desktopUrl: null,
    offerUrl: null,
  });

  const invite = planLinkHandoff({
    href: "https://app.youdid.wtf/invite?web=1#tok1",
    hostname: "app.youdid.wtf",
    pathname: "/invite",
    search: "?web=1",
    hash: "#tok1",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
  });
  assert.deepEqual(invite, {
    appLink: "https://app.youdid.wtf/invite#tok1",
    replaceUrl: "/invite#tok1",
    saveStay: "/invite",
    desktopUrl: null,
    offerUrl: null,
  });
});

test("remembered stay suppresses desktop launch across reload and login round-trip", () => {
  const afterLogin = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "?service=j-web",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    storedStay: "/o/ws1/st1/s-c1?service=j-web",
    linkOpens: "app",
  });
  assert.equal(afterLogin.desktopUrl, null);
  assert.equal(afterLogin.offerUrl, null);
  assert.equal(afterLogin.replaceUrl, null);
  assert.equal(afterLogin.appLink, "https://app.youdid.wtf/o/ws1/st1/s-c1?service=j-web");

  const otherRoute = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c2",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c2",
    search: "",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    storedStay: "/o/ws1/st1/s-c1?service=j-web",
    linkOpens: "app",
  });
  assert.equal(otherRoute.desktopUrl, "stillfail-beta://o/ws1/st1/s-c2");
});

test("root pages, popstate, mobile, and webdriver never launch desktop app", () => {
  assert.equal(isAppLinkPath("/o/ws1/st1/s-c1"), true);
  assert.equal(isAppLinkPath("/w/ws1/s/st1/chats/c1"), true);
  assert.equal(isAppLinkPath("/invite"), true);
  assert.equal(isAppLinkPath("/join"), true);
  assert.equal(isAppLinkPath("/joining"), false);
  assert.equal(isAppLinkPath("/"), false);

  const root = planLinkHandoff({
    href: "https://app.youdid.wtf/",
    hostname: "app.youdid.wtf",
    pathname: "/",
    search: "",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: "app",
  });
  assert.equal(root.appLink, null);
  assert.equal(root.desktopUrl, null);
  assert.equal(root.offerUrl, null);

  const popstate = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "",
    hash: "",
    beta: true,
    initial: false,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: "app",
  });
  assert.equal(popstate.desktopUrl, null);
  assert.equal(popstate.offerUrl, null);

  const mobile = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "",
    hash: "",
    beta: true,
    initial: true,
    webdriver: false,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
  });
  assert.equal(mobile.desktopUrl, null);
  assert.equal(mobile.offerUrl, null);

  const ipod = planLinkHandoff({
    href: "https://app.still.fail/o/ws1/st1/s-c1",
    hostname: "app.still.fail",
    pathname: "/o/ws1/st1/s-c1",
    search: "",
    hash: "",
    beta: false,
    initial: true,
    webdriver: false,
    userAgent: "Mozilla/5.0 (iPod; U; CPU like Mac OS X; en-us) AppleWebKit/605.1.15",
    linkOpens: "app",
  });
  assert.equal(ipod.desktopUrl, null);
  assert.equal(ipod.offerUrl, null);

  for (const linkOpens of [null, "app"]) {
    const ipados = planLinkHandoff({
      href: "https://app.still.fail/o/ws1/st1/s-c1",
      hostname: "app.still.fail",
      pathname: "/o/ws1/st1/s-c1",
      search: "",
      hash: "",
      beta: false,
      initial: true,
      webdriver: false,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      maxTouchPoints: 5,
      linkOpens,
    });
    assert.equal(ipados.desktopUrl, null);
    assert.equal(ipados.offerUrl, null);
  }

  for (const maxTouchPoints of [0, 1]) {
    const macDesktop = planLinkHandoff({
      href: "https://app.still.fail/o/ws1/st1/s-c1",
      hostname: "app.still.fail",
      pathname: "/o/ws1/st1/s-c1",
      search: "",
      hash: "",
      beta: false,
      initial: true,
      webdriver: false,
      userAgent: DESKTOP_UA,
      maxTouchPoints,
    });
    assert.equal(macDesktop.desktopUrl, null);
    assert.equal(macDesktop.offerUrl, "stillfail://o/ws1/st1/s-c1");
  }

  const winTouchDesktop = planLinkHandoff({
    href: "https://app.still.fail/o/ws1/st1/s-c1",
    hostname: "app.still.fail",
    pathname: "/o/ws1/st1/s-c1",
    search: "",
    hash: "",
    beta: false,
    initial: true,
    webdriver: false,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
    maxTouchPoints: 10,
  });
  assert.equal(winTouchDesktop.desktopUrl, null);
  assert.equal(winTouchDesktop.offerUrl, "stillfail://o/ws1/st1/s-c1");

  const webdriver = planLinkHandoff({
    href: "https://app.youdid.wtf/o/ws1/st1/s-c1",
    hostname: "app.youdid.wtf",
    pathname: "/o/ws1/st1/s-c1",
    search: "",
    hash: "",
    beta: true,
    initial: true,
    webdriver: true,
    userAgent: DESKTOP_UA,
  });
  assert.equal(webdriver.desktopUrl, null);
  assert.equal(webdriver.offerUrl, null);
});

test("handoffTarget classifies each app link path and query, falling back to link", () => {
  assert.equal(handoffTarget("/invite"), "invite");
  assert.equal(handoffTarget("/invite/"), "invite");
  assert.equal(handoffTarget("/o/ws1/st1/s-c1"), "chat");
  assert.equal(handoffTarget("/o/ws1/st1/s-c1", "?message=42"), "chat");
  assert.equal(handoffTarget("/o/ws1/st1/s-c1", "?service=j-web"), "service");
  assert.equal(handoffTarget("/o/ws1/st1/profile:p1"), "profiles");
  assert.equal(handoffTarget("/o/ws1/st1/profile%3Ap1"), "profiles");
  assert.equal(handoffTarget("/o/ws1/st1/billed:p1"), "profiles");
  assert.equal(handoffTarget("/w/ws1/s/st1/chats/c-1"), "chat");
  assert.equal(handoffTarget("/w/ws1/s/st1/chats/c-1", "?service=j-web"), "service");
  assert.equal(handoffTarget("/w/ws1/s/st1/services/j-web"), "service");
  assert.equal(handoffTarget("/w/ws1/s/st1/services"), "service");
  assert.equal(handoffTarget("/w/ws1/chats", "?service=j-web"), "service");
  assert.equal(handoffTarget("/w/ws1/s/st1/screen/desktop"), "screen");
  assert.equal(handoffTarget("/w/ws1/s/st1/screen/desktop/"), "screen");
  assert.equal(handoffTarget("/w/ws1/s/st1/terminal/term-1"), "terminal");
  assert.equal(handoffTarget("/w/ws1/s/st1/profiles"), "profiles");
  assert.equal(handoffTarget("/w/ws1/s/st1/adb"), "adb");
  assert.equal(handoffTarget("/w/ws1/s/st1/adb/"), "adb");
  assert.equal(handoffTarget("/w/ws1/s/st1/login/req-1"), "login");
  assert.equal(handoffTarget("/w/ws1"), "link");
  assert.equal(handoffTarget("/w/ws1/s/st1"), "link");
  assert.equal(handoffTarget("/o/ws1"), "link");
  assert.equal(handoffTarget("/o/ws1/st1/%E0%A4%A"), "chat");
});

test("a workspace's AI colleague's onboarding stays in the browser it is opened in, whatever that browser chose for links", () => {
  for (const pathname of ["/onboarding", "/w/ws1/onboarding", "/w/ws1/onboarding/"]) {
    const plan = planLinkHandoff({
      href: `https://app.monoid.build${pathname}`,
      hostname: "app.monoid.build",
      pathname,
      search: "",
      hash: "",
      beta: false,
      initial: true,
      webdriver: false,
      userAgent: DESKTOP_UA,
      linkOpens: "app",
    });
    assert.deepEqual(plan, { appLink: `https://app.monoid.build${pathname}`, replaceUrl: null, saveStay: null, desktopUrl: null, offerUrl: null });
  }
  assert.equal(isAppLinkPath("/w/ws1/s/st1/chats/onboarding"), true);
});
