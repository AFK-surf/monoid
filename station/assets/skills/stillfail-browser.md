---
name: stillfail-browser
description: "Use the station's own browser (this chat's own environment in it: Chrome, or Farview) for web work that needs a login or should look like a person's browser (sites, dashboards, consoles, anything behind a sign-in), ask a person to sign in or solve a captcha in it, and keep and reuse sign-ins through the vault."
---

# The station's browser

Each chat has a browser of its own on the station, its tabs, cookies and storage this chat's alone, gone when the chat
is archived; no other chat sees them, and you see nothing of another chat's. Get it with the `browser` tool (it starts
it if needed); what it answers says which of two engines this chat has:

- **Chrome** (a real Google Chrome with no window, this chat's environment in it, kept in memory only): the tool gives
  this chat's address (`ws://127.0.0.1:<port>/browser/<…>`) and the built-in zero-dependency `browser-run.mjs` command.
  **Prefer `browser-run.mjs <<'JS'` to batch multi-step flows in a single shell call** (persists tab labels `p1`, `p2` and
  refs `[e1]` across turns, supports cross-origin iframes, fast-fails after 500ms DOM idle, and stops immediately if a
  person takes control):
  ```sh
  <node> <browser-run.mjs> --ws <wsEndpoint> <<'JS'
  await page.goto("https://example.com");
  await page.fill("#email", "lin@example.com");
  await page.click('role=button[name="Sign in"]');
  await page.waitForSelector(".dashboard");
  console.log(await page.evaluate(() => ({ title: document.title, count: document.querySelectorAll(".item").length })));
  JS
  ```
  - Snapshot only when you need to inspect structure (`await page.snapshot({ scope: "viewport" | "full_page" | "subtree", interactiveOnly?: true })`); intermediate actions (`click`, `fill`, `press`, `selectOption`, `hover`, `scroll`, `setInputFiles`) never force a snapshot.
  - Extract lists/tables directly with `page.evaluate(...)` or `page.fetch(url)` instead of reading huge snapshots.
  - Run independent pages concurrently with `Promise.all([browser.newPage(u1), browser.newPage(u2)])`; target syntax accepts `e12` / `@12`, `role=button[name="..."]`, `text=...`, `css=...`, `loc=...`, or bare CSS.
  - Fallbacks when you specifically need them: `chrome-devtools-mcp --wsEndpoint <ws>` or Playwright `chromium.connectOverCDP("<ws>")` (`browser.contexts()[0].newPage()`).
  Through that address you reach this chat's environment only: what touches another chat's tabs or the browser as a
  whole is refused.
- **Farview** (a browser whose pages run on this station and draw on people's devices; its profile kept on disk until
  the chat is archived): no DevTools address, so Playwright and chrome-devtools-mcp do not drive it. Prefer
  `<node> <browser-run.mjs> --farview <agent.exe> --port <port> <<'JS' ... JS` to batch `page.goto`/`fill`/`click`/`evaluate`/`snapshot`/`waitForSelector`/`screenshot` in one turn without per-step outlines, or invoke `agent.exe 127.0.0.1 <port> <step>...` directly (`look`, `go:<address>`, `click:<selector>`, `fill:<selector>=<words>`, `submit:<selector>`, `key:<key>[@<selector>]`, `back`, `forward`, `reload`, `wait:<ms>`, `shot:<file.png>`, `eval:<js>`, `upload:<selector>=<file>[,<file>...]`, `downloads`). `browser` action `open` (with `url`) opens another tab, `close` (with `tab`) closes one, `tabs` lists them; a page's new window is a tab too.

A station gives Chrome unless its config says Farview; `browser {engine: "farview"}` or `{engine: "chrome"}`
switches this chat's browser from then on (the other's tabs end; each keeps its own sign-ins).
People see this chat's tabs in their app either way, and may close or drive them there.

`browser {proxy: "socks5://127.0.0.1:1080"}` sends this chat's Chrome through a proxy (what `--proxy-server` does for a
whole Chrome; http, https, socks4 or socks5) from then on, other chats' as they were; `proxy: ""` goes without again. A
change closes this chat's tabs and drops sign-ins made by hand: set it first, then connect again to the same address.
The machine's own addresses (`localhost`, `127.0.0.1`) go direct. Chrome takes no password in it: run a local forwarder
that adds one. Where the address a site sees matters, look at it (an IP echo page) before you sign in: if Chrome's
network process crashed, its open environments go direct until `browser {action: "stop"}` and a new start. Farview has
no proxy.

Rules:

- The vault's sign-ins go only into this browser.
- `sign_in`, `screen` and `computer` work the same on both engines.
- Close the tabs you are done with.
- `browser` with action `tabs` lists this chat's tabs; `stop` closes this chat's environment (its tabs and the
  cookies in it; sign-ins still granted go in again when you next ask).
- When your connection drops (the browser was restarted, the station restarted), connect again to the same address.
  A browser restarted gives this chat a new environment: sign-ins made in it by hand are gone, sign-ins still granted
  from the vault go in again.

## Sign-ins: one call, `sign_in`

To be signed in to a site in this chat's browser, open its sign-in page here and call `sign_in {site, reason}`. It
is the one way to ask:

- The vault keeps a sign-in for the site (kind `browser`: its cookies, and its passkeys): it is asked for, as
  `secret_use` does (a card the person approves); granted, it is put into this chat's browser for as long as the grant
  lasts, then taken out again (the site's newer cookies kept in the vault). You never get the cookies.
- None kept: a card asks the person to sign in. Their app fills the page from their own password manager (1Password,
  the system's autofill) and the station types it in, step by step (account, password, one-time code), and sends it;
  where only they can go on (a captcha, a code sent by mail), the card gives them the tab's screen. You never see what
  they typed. You are told in your session when the page has left its sign-in: look whether it is signed in, then call
  `sign_in {site, done: true, name, about}` (it is kept in their vault if they chose so on the card, with no other card;
  other chats then ask for it instead of signing in again; `name` and `about` as skill stillfail-vault says, so that they
  know what it is: 路由器后台登录态（经家里那台 Mac 转发到 127.0.0.1:8443）, not 127.0.0.1 登录态), or `sign_in {site, stuck: "what is left"}` in their language.
- It does not wait: go on with what does not need it, else end your turn need_human (about the card). Prefer the `sign_in` card over posting
  the tab's screen or asking for credentials in chat, so passwords stay in the person's password manager/vault.
- The vault's sign-in ran out (the site asks you to sign in although it was granted): sign in with the site's passkey if
  it offers one (below: the browser signs it), else `sign_in {site, again: true}`.
- Passkeys: both engines have a platform authenticator of their own (each tab of this chat's Chrome, and Farview's
  profile), so a site asking for a passkey already stored in that sign-in signs with it automatically, with no prompt,
  and one the site makes is kept with the sign-in. Ask the account owner before registering a new passkey on their
  account.
- A sign-in made before each chat had its own environment is still in the station's own profile: `secret_save {…,
  kind: "browser", browser: "station"}` reads it from there.

## Its tabs as screens (the `computer` tool)

The `computer` tool takes screenshots of a screen of the station and clicks, drags, scrolls, types and presses keys
on it, in the screenshot's pixels: a tab of this browser (`browser:<targetId>`, from `screen`) or the machine's display
(`desktop`). For web pages prefer DevTools (Playwright, chrome-devtools-mcp): they read and act on the page itself and
are faster and surer. Use `computer` for native apps on the desktop, and for what DevTools cannot reach (a browser
dialog, a canvas). A person watching sees you work; while one is driving the screen your input by coordinates is
refused (naming the device they hold it from) until they release it or approve you taking control. When a person needs
to interact directly, you can hand the tab over as below.

On the desktop prefer an app's accessibility tree to screenshots: `computer {action: "tree", app}` (no app: the apps
running) gives its window as text, an element a line with its ref (e12). `click`, `type`, `set` (replace a field's
value) and `scroll` with `ref` then act on that element without the pointer or the focus, also behind other windows
and while a person drives the screen; `key` with `app` sends keys to that app; each answers with the app's tree again.
A big window: `tree` with `skeleton: true` first, then `tree` with `ref` for one part. Screenshots are for what has no
tree (a canvas, a game, a picture); each says its size and how it maps to the screen, and every action returns a fresh
one unless `screenshot: false`. An iOS Simulator booted here is a screen too (`simulator:<udid>`), touched where you
click.

## When a person is needed

When a page needs a person to act directly (such as a captcha or consent; for a sign-in use `sign_in` above), the
`screen` tool returns a link that opens that tab in their still.fail app so they can view and type into it. Post that
link on a line of its own (it renders as the screen's card) with `need_human` and wait for their reply to continue in
the same tab.
