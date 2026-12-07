import assert from "node:assert/strict";
import test from "node:test";
import { appScheme, isAppLinkPath, planLinkHandoff } from "../web/src/mbui/link-handoff.ts";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

test("appScheme matches product and beta channel", () => {
  assert.equal(appScheme("app.still.fail", false), "stillfail");
  assert.equal(appScheme("app.youdid.wtf", true), "stillfail-beta");
  assert.equal(appScheme("app.monoid.build", false), "monoid");
  assert.equal(appScheme("app.monoid.zone", true), "monoid-beta");
});

test("external desktop link hands off to matching desktop scheme", () => {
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
    desktopUrl: "stillfail-beta://o/ws1/st1/s-c1?service=j-web",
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
  assert.equal(stable.desktopUrl, "stillfail://o/ws1/st1/s-c1?service=j-web");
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
  });
  assert.equal(afterLogin.desktopUrl, null);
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
  });
  assert.equal(otherRoute.desktopUrl, "stillfail-beta://o/ws1/st1/s-c2");
});

test("root pages, popstate, mobile, and webdriver never launch desktop app", () => {
  assert.equal(isAppLinkPath("/o/ws1/st1/s-c1"), true);
  assert.equal(isAppLinkPath("/w/ws1/s/st1/chats/c1"), true);
  assert.equal(isAppLinkPath("/invite"), true);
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
  });
  assert.equal(root.appLink, null);
  assert.equal(root.desktopUrl, null);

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
  });
  assert.equal(popstate.desktopUrl, null);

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
});
