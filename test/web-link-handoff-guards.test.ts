import assert from "node:assert/strict";
import test from "node:test";
import { appScheme, isAppLinkPath, LINK_OPENS_APP, planJoin, planLinkHandoff } from "../web/src/app/link-handoff.ts";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

test("isAppLinkPath and planJoin accept trailing slashes on /invite/ and /join/ without matching prefixes", () => {
  assert.equal(isAppLinkPath("/invite/"), true, "/invite/ must match handoffTarget('/invite/')");
  assert.equal(isAppLinkPath("/join/"), true, "/join/ must match /join");
  assert.equal(isAppLinkPath("/invite/extra"), false);
  assert.equal(isAppLinkPath("/join/extra"), false);
  assert.equal(isAppLinkPath("/joining"), false);

  const invite = planLinkHandoff({
    href: "https://app.still.fail/invite/#tok1",
    hostname: "app.still.fail",
    pathname: "/invite/",
    search: "",
    hash: "#tok1",
    beta: false,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
  });
  assert.equal(invite.offerUrl, "stillfail://invite/#tok1");

  const join = planJoin(
    { href: "https://app.monoid.zone/join/#key1", hostname: "app.monoid.zone", pathname: "/join/", hash: "#key1" },
    DESKTOP_UA,
  );
  assert.deepEqual(join, {
    openUrl: "monoid-beta://join#key1",
    downloadUrl: "https://app.monoid.build/releases/latest/mac-beta",
    copyUrl: null,
  });
});

test("planJoin rejects whitespace-only or non-hash fragments", () => {
  assert.equal(
    planJoin(
      { href: "https://app.monoid.zone/join#   ", hostname: "app.monoid.zone", pathname: "/join", hash: "#   " },
      DESKTOP_UA,
    ),
    null,
    "whitespace-only fragment is not a join key",
  );
  assert.equal(
    planJoin(
      { href: "https://app.monoid.zone/join", hostname: "app.monoid.zone", pathname: "/join", hash: "ab" },
      DESKTOP_UA,
    ),
    null,
    "fragment without leading # must be rejected",
  );
});

test("appScheme and planJoin match monoid hosts case-insensitively", () => {
  assert.equal(appScheme("App.Monoid.Build", false), "monoid");
  assert.equal(appScheme("APP.MONOID.ZONE", true), "monoid-beta");

  const join = planJoin(
    { href: "https://APP.MONOID.ZONE/join#k1", hostname: "APP.MONOID.ZONE", pathname: "/join", hash: "#k1" },
    "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0",
  );
  assert.deepEqual(join, {
    openUrl: "monoid-beta://join#k1",
    downloadUrl: "https://monoid.zone/",
    copyUrl: null,
  });
});

test("planLinkHandoff honors web=1 even when preceded by another web query parameter", () => {
  const result = planLinkHandoff({
    href: "https://app.still.fail/o/ws1/st1/s-c1?web=0&web=1&service=j-web#top",
    hostname: "app.still.fail",
    pathname: "/o/ws1/st1/s-c1",
    search: "?web=0&web=1&service=j-web",
    hash: "#top",
    beta: false,
    initial: true,
    webdriver: false,
    userAgent: DESKTOP_UA,
    linkOpens: LINK_OPENS_APP,
  });
  assert.deepEqual(result, {
    appLink: "https://app.still.fail/o/ws1/st1/s-c1?service=j-web#top",
    replaceUrl: "/o/ws1/st1/s-c1?service=j-web#top",
    saveStay: "/o/ws1/st1/s-c1?service=j-web",
    desktopUrl: null,
    offerUrl: null,
  });
});
