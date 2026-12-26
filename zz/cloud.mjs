// a cloud of this machine alone: its feed the one last named by /use?f=, its archives by the build asked for
import { createReadStream, readFileSync, statSync } from "node:fs"; import http from "node:http";
const dir = process.argv[2]; let now = "none";
http.createServer((q, s) => { const u = new URL(q.url, "http://x"), name = u.pathname.split("/").at(-1);
  console.log(new Date().toISOString(), now, q.method, q.url, q.headers.range ?? "");
  if (u.pathname === "/use") { now = u.searchParams.get("f"); return void s.end(now); }
  if (now !== "none" && /^station(-beta)?\.json$/.test(name)) return void s.end(readFileSync(`${dir}/${now}.json`));
  if (now !== "none" && /win32-(x64|arm64)\.zip$/.test(name)) { const f = `${dir}/${now}.zip`, size = statSync(f).size, m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? ""); const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    s.writeHead(m ? 206 : 200, { "content-length": to - from + 1, "accept-ranges": "bytes", ...(m ? { "content-range": `bytes ${from}-${to}/${size}` } : {}) }); if (q.method === "HEAD") return void s.end(); return void createReadStream(f, { start: from, end: to }).pipe(s); }
  s.writeHead(404).end("no"); }).listen(8099, "127.0.0.1", () => console.log("up"));
