// scripts/check-listeners.ts: each listening call is read with its arguments, so a socket on every interface fails
// whatever else its line says, and this machine's own (127.0.0.1, a Unix socket, the launcher's fd) passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { listenClasses, scanFile, scanTunnels } from "../scripts/check-listeners.ts";

const ts = (body: string) => scanFile("station/src/x.ts", body);
const rs = (body: string) => scanFile("station/native/x/src/lib.rs", body);
const DGRAM = 'import dgram from "node:dgram";\n';

const REFUSED: [string, string][] = [
  ["a port alone", "server.listen(8080);"],
  ["a port and a callback", "server.listen(8080, () => ready());"],
  ["options by name", "server.listen(opts);"],
  ["options by name with a callback", "server.listen(opts, () => ready());"],
  ["no arguments", "server.listen();"],
  ["every interface by name", 'server.listen(getPort(), "0.0.0.0");'],
  ["every IPv6 interface", 'server.listen(port, "::");'],
  ["a host computed with a local fallback", 'server.listen({ host: env.H ?? "127.0.0.1", port });'],
  ["a host computed on a line naming 127.0.0.1", 'server.listen(port, env.H ?? "127.0.0.1");'],
  ["an object without a host", "server.listen({ port: 0 }, () => ready());"],
  ["an object with 0.0.0.0", 'server.listen({ host: "0.0.0.0", port });'],
  ["a numeric string is a port", 'server.listen("8080");'],
  ["a line that only says fd in a comment", "server.listen(port); // fd"],
  ["a line that only says path in a word", "server.listen(port, () => log(path));"],
  ["a WebSocketServer on a port", "const wss = new WebSocketServer({ port });"],
  ["a WebSocketServer on every interface", 'const wss = new WebSocketServer({ port: 9000, host: "0.0.0.0" });'],
  ["a UDP bind to every interface", `${DGRAM}sock.bind(0);`],
  ["a UDP bind with a callback", `${DGRAM}sock.bind(0, () => send());`],
  ["a UDP bind to 0.0.0.0", `${DGRAM}sock.bind({ port: 0, address: "0.0.0.0" });`],
  ["a listen split over lines", "server.listen(\n  port,\n  () => ready(),\n);"],
];

const PASSED: [string, string][] = [
  ["127.0.0.1 after a port", 'server.listen(0, "127.0.0.1", () => resolve());'],
  ["::1 after a port", 'server.listen(port, "::1");'],
  ["localhost after a port", "server.listen(port, 'localhost');"],
  ["127.0.0.1 in options", 'door.listen({ host: "127.0.0.1", port: 0 }, () => {});'],
  ["127.0.0.1 in options over lines", 'server.listen({\n  host: "127.0.0.1",\n  port,\n  exclusive: true,\n}, cb);'],
  ["the launcher's fd", "server.listen({ fd: control.loopbackFd });"],
  ["a Unix socket in options", "server.once(\"error\", reject).listen({ path: streamsPath, backlog: 8 }, () => resolve());"],
  ["a Unix socket by a path's name", "server.listen(path, () => {});"],
  ["a Unix socket by a name ending in Path", "server.listen(socketPath);"],
  ["a Unix socket a line says is a path", "s.server.listen(own, () => resolve()); // path: a Unix socket in the data directory"],
  ["a Unix socket as a string", 'server.listen("/run/x.sock");'],
  ["an event's listen with an arrow", "const off = cloud.listen(() => f());"],
  ["an event's listen with a callback name", "const off = cloud.listen(look);"],
  ["an event's listen with a declared function", "function look() {}\nconst off = config.listen(look, true);"],
  ["a WebSocketServer without a server of its own", "new WebSocketServer({ noServer: true, maxPayload: 1 });"],
  ["a WebSocketServer sharing a server", "new WebSocketServer({ server });"],
  ["a UDP bind to loopback", `${DGRAM}sock.bind(0, "127.0.0.1");`],
  ["a function's bind where dgram is not imported", "const f = g.bind(this);"],
  ["a listen named only in a comment", "// server.listen(8080)\nconst x = 1;"],
  ["a listen named only in a string", 'const s = "server.listen(8080)";'],
];

for (const [name, body] of REFUSED) {
  test(`refused: ${name}`, () => assert.notDeepEqual(ts(body), [], body));
}
for (const [name, body] of PASSED) {
  test(`passed: ${name}`, () => assert.deepEqual(ts(body), [], body));
}

test("local-discovery: exempts the UDP bind on its own line, and no other", () => {
  const marked = `${DGRAM}sock.bind(0, () => { // local-discovery: an mDNS query's unicast answers\n  send();\n});\nother.bind(0);`;
  const hits = ts(marked);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.line, 5);
  // On the line before or after, it exempts nothing.
  assert.equal(ts(`${DGRAM}// local-discovery: the next line\nsock.bind(0);`).length, 1);
  assert.equal(ts(`${DGRAM}sock.bind(0);\n// local-discovery: the line before`).length, 1);
  // Nor does it exempt a TCP listener.
  assert.equal(ts("server.listen(8080); // local-discovery: not a discovery").length, 1);
});

test("Rust: TcpListener/UdpSocket bind a loopback literal, or are refused", () => {
  assert.equal(rs('let l = TcpListener::bind(("127.0.0.1", port))?;').length, 0);
  assert.equal(rs('let l = TcpListener::bind("127.0.0.1:0")?;').length, 0);
  assert.equal(rs('let l = tokio::net::UdpSocket::bind("[::1]:0").await?;').length, 0);
  assert.equal(rs("let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;").length, 0);
  assert.equal(rs("let l = UnixListener::bind(&socket)?;").length, 0);
  assert.equal(rs("let l = TcpListener::bind(addr)?;").length, 1);
  assert.equal(rs("let l = TcpListener::bind(sock_addr)?; // 127.0.0.1").length, 1);
  assert.equal(rs('let l = TcpListener::bind("0.0.0.0:8080")?;').length, 1);
  assert.equal(rs('let l = UdpSocket::bind(("::", 0))?;').length, 1);
  assert.equal(rs("let l = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?;").length, 1);
});

test("Rust: a #[cfg(test)] module's binds are the tests'", () => {
  const body = "fn real() {}\n#[cfg(all(test, target_os = \"linux\"))]\nmod tests {\n    fn f(ip: IpAddr) { let s = UdpSocket::bind((ip, 0)).unwrap(); { } }\n}\nfn after() { TcpListener::bind(addr); }";
  const hits = rs(body);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.line, 6);
  assert.equal(rs("#[cfg(not(test))]\nmod real {\n fn f() { TcpListener::bind(addr); }\n}").length, 1);
});

test("Swift and C: bind( names a Unix socket's address on its line", () => {
  assert.equal(scanFile("station/native/helper/x.swift", "bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))").length, 0);
  assert.equal(scanFile("station/native/helper/x.swift", "bind(server, $0, socklen_t(MemoryLayout<sockaddr_in>.size))").length, 1);
});

test("tunnels: named with any whitespace, as words, ordinary words left alone", () => {
  const t = (s: string) => scanTunnels("station/src/x.ts", s).length;
  assert.equal(t('spawn("ngrok", ["http", port])'), 1);
  assert.equal(t("// tailscale   funnel"), 1);
  assert.equal(t("// tailscale\n//   funnel 443"), 1);
  assert.equal(t('const url = "https://x.serveo.net"'), 1);
  assert.equal(t('spawn("bore", ["local", "8080", "--to", "bore.pub"])'), 1);
  assert.equal(t('spawn("frpc", ["-c", conf])'), 1);
  assert.equal(t("run(frp)"), 1);
  assert.equal(t("a zrok share"), 1);
  assert.equal(t("// the boredom of waiting; a borer; frappe; a server we serve over a tunnel of our own words"), 0);
  assert.equal(t("const ngrokish = 1"), 0);
  const where = scanTunnels("station/src/x.ts", "a\nb\n  c ngrok");
  assert.equal(where[0]!.line, 3);
});

test("a class's own listen(): its objects' calls are its, read inside it; another object's are not", () => {
  const proxy = 'class Proxy {\n  async listen(): Promise<void> {\n    this.#server.listen(this.socketPath);\n  }\n}\nclass Other { close() {} }';
  assert.deepEqual(listenClasses(proxy), ["Proxy"]);
  assert.deepEqual(scanFile("station/src/p.ts", proxy, new Set(["Proxy"])), []);
  const own = new Set(listenClasses(proxy));
  assert.deepEqual(scanFile("station/src/x.ts", "this.#proxy = new Proxy({ socketPath });\nawait this.#proxy.listen();", own), []);
  assert.notDeepEqual(scanFile("station/src/x.ts", "this.#proxy = new Other();\nawait this.#proxy.listen();", own), []);
  assert.notDeepEqual(scanFile("station/src/x.ts", "const server = createServer();\nserver.listen();", own), []);
  assert.notDeepEqual(scanFile("station/src/p.ts", "class Bad {\n  listen() {\n    this.#server.listen(8080);\n  }\n}", own), []);
});
