// Strict-Transport-Security on what the cloud's Workers answer (the API, src/index.ts; the web app and the console,
// src/web.ts), only to a request that came over HTTPS: a self-hosted cloud behind a proxy that ends TLS sees http:
// and says nothing a browser would pin. No includeSubDomains and no preload: a zone's other hosts (a self-hosted or
// guest cloud's, a station's web service) are not this Worker's to pin. Moving http: to https: is the edge's
// (Cloudflare's Always Use HTTPS), never the Worker's: behind such a proxy it would answer every request with itself.

export const HSTS = "max-age=31536000";

/**
 * `answer` saying HSTS when `request` came over HTTPS (one that says it already as it is), and saying none when it came
 * over plain HTTP, though what it was forwarded to said one (RFC 6797 §7.2); a socket's opening (101) as it is.
 */
export function strictTransport(request: Request, answer: Response): Response {
  if (answer.status === 101) return answer;
  const secure = new URL(request.url).protocol === "https:";
  if (secure === answer.headers.has("strict-transport-security")) return answer;
  const change = (headers: Headers) => (secure ? headers.set("strict-transport-security", HSTS) : headers.delete("strict-transport-security"));
  try {
    // (in place where the headers can change: the answer keeps its body, its encoding and whatever else it carries)
    change(answer.headers);
    return answer;
  } catch {
    // (a fetched answer's, or Response.redirect's, headers are immutable)
    const copy = new Response(answer.body, answer);
    change(copy.headers);
    return copy;
  }
}
