// A chat's own proxy in the station's one Chrome (the `browser` tool's `proxy`): what `--proxy-server` is to a whole
// Chrome, given as `proxyServer` to the chat's browser context when it is made. Pion: `chrome_chat_proxy.pion`.
const PROXY = /^(?:(https?|socks[45]):\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9._-]+):([0-9]{1,5})\/?$/i;

/// The proxy as Chrome is given it (`scheme://host:port`), "" for none. Chrome makes the context whatever it is told and
/// goes direct where it cannot read the proxy, so anything else is refused here.
export function proxyOf(raw: string): string {
  if (raw === "") return "";
  if (raw.includes("@")) throw new Error("proxy: Chrome takes no user name or password in a proxy's address. Run a local forwarder that adds them, and give its address.");
  const m = PROXY.exec(raw);
  const port = Number(m?.[3]);
  if (m === null || port < 1 || port > 65535) throw new Error("proxy: give one as scheme://host:port (http, https, socks4 or socks5), or \"\" for none");
  return `${(m[1] ?? "http").toLowerCase()}://${m[2]!.toLowerCase()}:${port}`;
}
