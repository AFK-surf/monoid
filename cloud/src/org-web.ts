import { strictTransport } from "./hsts.ts";
import { serveAdmin } from "./web.ts";

const policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'";

export async function serveOrg(request: Request, assets: (r: Request) => Promise<Response>): Promise<Response> {
  const response = await serveAdmin(request, assets);
  if (/\.(?:m?js|wasm)$/i.test(new URL(request.url).pathname) && /^text\/html/i.test(response.headers.get("content-type") ?? "")) {
    void response.body?.cancel();
    return strictTransport(request, new Response("Not found", { status: 404, headers: {
      "cache-control": "no-store", "content-security-policy": policy,
      "content-type": "text/plain; charset=utf-8", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    } }));
  }
  response.headers.set("content-security-policy", policy);
  return response;
}

export default {
  fetch(request: Request, env: { ASSETS: Fetcher }): Promise<Response> {
    return serveOrg(request, (r) => env.ASSETS.fetch(r));
  },
};
