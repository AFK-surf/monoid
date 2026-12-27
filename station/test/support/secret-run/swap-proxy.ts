// A proxy that puts a secret in for its placeholder, as the one a station runs a command with a grant behind does
// (pion/station-host `host_vault`): for a test of a program that is to work there, given the placeholder and never the
// secret. HTTPS alone (CONNECT), opened with a certificate of the proxy's own CA; one run, one host.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { TLSSocket, createSecureContext, rootCertificates } from "node:tls";
import { makeCa, makeLeaf, pem } from "./x509.ts";

const CA_NAME = "still.fail station vault";

export type SwapProxy = {
  /// What stands for the secret, and the environment a program is run with: the proxy, and the roots it is to trust.
  placeholder: string;
  env: Record<string, string>;
  /// The hosts the secret was put in for, one a request.
  used: string[];
  close(): void;
};

/// A proxy for one run whose secret `value` may go to `host`, whose own certificate is `trust`'s; its files in `dir`.
export async function swapProxy(dir: string, host: string, value: string, trust: string): Promise<SwapProxy> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const ca = makeCa(now, CA_NAME);
  const bundle = join(dir, "ca-bundle.pem");
  writeFileSync(bundle, [...rootCertificates, pem(ca.cert)].join("\n"));
  const leaf = makeLeaf(ca, CA_NAME, host, now);
  const secureContext = createSecureContext({ key: leaf.key.export({ format: "pem", type: "pkcs8" }), cert: pem(leaf.cert) + pem(ca.cert) });
  const placeholder = `stillfail-secret:r_${randomBytes(6).toString("hex")}`;
  const token = randomBytes(24).toString("base64url");
  const credentials = `Basic ${Buffer.from(`run:${token}`).toString("base64")}`;
  const used: string[] = [];

  const server = createServer((_req, res) => res.writeHead(405).end());
  server.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    if (req.headers["proxy-authorization"] !== credentials) return void socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    const target = /^([^:]+):(\d+)$/.exec(req.url ?? "");
    if (target?.[1] !== host) return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    const tls = new TLSSocket(socket, { isServer: true, secureContext, ALPNProtocols: ["http/1.1"] });
    tls.on("error", () => tls.destroy());
    const inner = createServer((asked, res) => {
      const headers = Object.fromEntries(Object.entries(asked.headers).filter(([name]) => name !== "connection"));
      const given = asked.headers.authorization;
      if (given?.includes(placeholder)) {
        headers.authorization = given.split(placeholder).join(value);
        used.push(host);
      }
      const out = httpsRequest({ host, port: Number(target[2]), servername: host, method: asked.method, path: asked.url, headers, ca: [trust] }, (answer) => {
        const { connection: _hop, "transfer-encoding": _framing, ...back } = answer.headers;
        res.writeHead(answer.statusCode ?? 502, back);
        answer.pipe(res);
      });
      out.on("error", (e) => (res.headersSent ? res.destroy() : res.writeHead(502).end(e.message)));
      asked.pipe(out);
    });
    inner.emit("connection", tls);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://run:${token}@127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    placeholder,
    env: {
      HTTPS_PROXY: url, https_proxy: url, NO_PROXY: "", no_proxy: "",
      NODE_EXTRA_CA_CERTS: bundle, SSL_CERT_FILE: bundle, REQUESTS_CA_BUNDLE: bundle, CURL_CA_BUNDLE: bundle, GIT_SSL_CAINFO: bundle,
    },
    used,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
