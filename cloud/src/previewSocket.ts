// What makes a web service's WebSockets work in its preview, on the web (cloud/src/preview.ts; the Electron app had a
// host of its own): a script first in each of the service's pages gives it a WebSocket that, for the
// preview's own host (a dev server's live reload), goes to the station and on to the service's port; any other stays
// the browser's own. How it gets there is each host's `link`.
import { browserWords } from "./i18n.ts";

/**
 * The page's script. `link` is JavaScript for an expression that gives `(path, protocols, on) => ({ send, close })`,
 * or null to leave the page as it is: `on.open(protocol)`, `on.message(text | Uint8Array)`, `on.close(code, reason,
 * failed)` say what the socket does; `send(text | Uint8Array)` and `close(code, reason)` do it.
 */
export function socketScript(link: string): string {
  return `(() => {
  const link = ${link};
  if (!link) return;
  const Native = window.WebSocket;
  const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
  const isArrayBuffer = (value) => {
    if (value instanceof ArrayBuffer) return true;
    if (!abByteLength || typeof value !== "object" || value === null) return false;
    try { abByteLength.call(value); return true; } catch { return false; }
  };
  // The sockets still open: a page that goes (reloaded, left) closes them, as the browser's own would be.
  const live = new Set();
  class PreviewSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocols) {
      super();
      const to = new URL(url, location.href);
      if (to.protocol === "http:" || to.protocol === "https:") to.protocol = to.protocol === "http:" ? "ws:" : "wss:";
      if (to.protocol !== "ws:" && to.protocol !== "wss:") throw new DOMException(${browserWords("cloud.preview.socket.notWebSocket", { url: "url" })}, "SyntaxError");
      if (to.host !== location.host) return new Native(url, protocols);
      this.url = to.href;
      this.readyState = 0;
      this.protocol = "";
      this.extensions = "";
      this.bufferedAmount = 0;
      this.binaryType = "blob";
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
      this._sending = Promise.resolve();
      this._closed = null;
      const asked = protocols === undefined ? [] : [].concat(protocols).map(String);
      this._link = link(to.pathname + to.search, asked, {
        open: (protocol) => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.protocol = protocol || "";
          this._fire(new Event("open"));
        },
        message: (data) => {
          if (this.readyState !== 1) return;
          let got = data;
          if (typeof got !== "string") {
            const bytes = new Uint8Array(got.length);
            bytes.set(got);
            got = this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
          }
          this._fire(new MessageEvent("message", { data: got, origin: location.origin }));
        },
        close: (code, reason, failed) => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          this._closed = { code, reason, failed: !!failed };
          live.delete(this);
          if (failed) this._fire(new Event("error"));
          this._fire(new CloseEvent("close", { code, reason, wasClean: !failed }));
        },
      });
      if (this.readyState !== 3) live.add(this);
    }
    _fire(event) {
      const handler = this["on" + event.type];
      if (typeof handler === "function") {
        try { handler.call(this, event); } catch (err) { if (typeof reportError === "function") { try { reportError(err); } catch {} } }
      }
      try { this.dispatchEvent(event); } catch (err) { if (typeof reportError === "function") { try { reportError(err); } catch {} } }
    }
    send(data) {
      if (this.readyState === 0) throw new DOMException(${browserWords("cloud.preview.socket.notOpen")}, "InvalidStateError");
      if (this.readyState !== 1) return;
      let payload;
      if (typeof data === "string" || data instanceof Blob) payload = data;
      else if (ArrayBuffer.isView(data)) payload = data.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      else if (isArrayBuffer(data)) payload = data.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(data).slice();
      else payload = String(data);
      // In the order sent, a Blob read first; one failed read or send never poisons later ones or close().
      const step = async () => {
        if (this.readyState === 3) return;
        try {
          const out = payload instanceof Blob ? new Uint8Array(await payload.arrayBuffer()) : payload;
          if (this.readyState !== 3) this._link.send(out);
        } catch {}
      };
      this._sending = this._sending.then(step, step);
    }
    close(code, reason) {
      if (this.readyState >= 2) return;
      const connecting = this.readyState === 0;
      this.readyState = 2;
      const finish = () => {
        if (this.readyState !== 2) return;
        try { this._link.close(code ?? 1000, reason ?? ""); } catch {}
      };
      // Closing an open socket follows the messages it accepted, including a Blob still being read.
      if (connecting) finish();
      else this._sending = this._sending.then(finish, finish);
    }
  }
  Object.assign(PreviewSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  addEventListener("pagehide", () => { for (const socket of [...live]) socket.close(1001, ""); });
  window.WebSocket = PreviewSocket;

  // Workers the page makes from its own code (a blob: URL: a dev server's check that it is back up, in a shared
  // worker) get the same WebSocket: WORKER_SOCKET goes first in their code, and each is given a port to open its
  // sockets here through. A worker from a script of the service's (not blob:) keeps the browser's own.
  const shim = ${JSON.stringify(WORKER_SOCKET)};
  const relay = (port) => {
    const open = new Map();
    port.onmessage = ({ data }) => {
      if (data.open !== undefined) {
        let socket;
        try { socket = new PreviewSocket(data.url, data.protocols); } catch { return port.postMessage({ id: data.open, close: true, code: 1006, reason: "", failed: true }); }
        socket.binaryType = "arraybuffer";
        if (socket.readyState === 3) {
          const closed = socket._closed;
          return port.postMessage({ id: data.open, close: true, code: closed?.code ?? 1006, reason: closed?.reason ?? "", failed: closed ? closed.failed : true });
        }
        open.set(data.open, socket);
        socket.onopen = () => port.postMessage({ id: data.open, opened: true, protocol: socket.protocol });
        socket.onmessage = (event) => port.postMessage({ id: data.open, message: event.data });
        socket.onclose = (event) => {
          open.delete(data.open);
          port.postMessage({ id: data.open, close: true, code: event.code, reason: event.reason, failed: !event.wasClean });
        };
        if (socket.readyState === 1) port.postMessage({ id: data.open, opened: true, protocol: socket.protocol });
      } else if ("send" in data) {
        open.get(data.id)?.send(data.send);
      } else if (data.close) {
        open.get(data.id)?.close(data.close[0], data.close[1]);
      }
    };
    return () => {
      port.onmessage = null;
      for (const socket of [...open.values()]) socket.close(1001, "");
      open.clear();
      try { port.close?.(); } catch {}
    };
  };
  const withShim = (code) => {
    // A "use strict" directive only counts first: it stays first.
    const strict = /^\\s*(["'])use strict\\1;?/.exec(code);
    return strict ? strict[0] + "\\n" + shim + code.slice(strict[0].length) : shim + code;
  };
  const wrap = (Native, shared) => {
    const Wrapped = function (url, options) {
      const href = String(url);
      if (!new.target || !href.startsWith("blob:")) return new Native(url, options);
      let code;
      try {
        const read = new XMLHttpRequest();
        read.open("GET", href, false);
        read.send();
        if (read.status && (read.status < 200 || read.status >= 300)) return new Native(url, options);
        code = read.responseText;
      } catch {
        return new Native(url, options);
      }
      const shimUrl = URL.createObjectURL(new Blob([withShim(code)], { type: "text/javascript" }));
      let worker;
      try {
        worker = new Native(shimUrl, options);
      } catch (err) {
        try { URL.revokeObjectURL(shimUrl); } catch {}
        throw err;
      }
      const { port1, port2 } = new MessageChannel();
      const closeAll = relay(port1);
      if (!shared && typeof worker.terminate === "function") {
        const origTerminate = worker.terminate.bind(worker);
        worker.terminate = () => {
          closeAll();
          return origTerminate();
        };
      }
      try {
        (shared ? worker.port : worker).postMessage({ stillfailSockets: port2 }, [port2]);
      } catch (err) {
        closeAll();
        throw err;
      }
      return worker;
    };
    Wrapped.prototype = Native.prototype;
    return Wrapped;
  };
  if (window.Worker) window.Worker = wrap(window.Worker, false);
  if (window.SharedWorker) window.SharedWorker = wrap(window.SharedWorker, true);
})();
`;
}

// First in the code of a worker a service's page makes (see socketScript): its WebSockets to the preview's own host
// go through the page, over the port the page hands it first (a message it never sees).
const WORKER_SOCKET = `(() => {
  const Native = self.WebSocket;
  const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
  const isArrayBuffer = (value) => {
    if (value instanceof ArrayBuffer) return true;
    if (!abByteLength || typeof value !== "object" || value === null) return false;
    try { abByteLength.call(value); return true; } catch { return false; }
  };
  let relay = null;
  const queued = [];
  const sockets = new Map();
  let next = 0;
  const post = (message) => (relay ? relay.postMessage(message) : queued.push(message));
  const take = (event) => {
    if (!(event.data && event.data.stillfailSockets instanceof MessagePort)) return;
    event.stopImmediatePropagation();
    if (relay) return;
    relay = event.data.stillfailSockets;
    relay.onmessage = ({ data }) => sockets.get(data.id)?._on(data);
    for (const message of queued.splice(0)) relay.postMessage(message);
  };
  if (typeof SharedWorkerGlobalScope !== "undefined" && self instanceof SharedWorkerGlobalScope) {
    self.addEventListener("connect", (event) => {
      const port = event.ports[0];
      port.addEventListener("message", take);
      port.start();
    });
  } else {
    self.addEventListener("message", take);
  }
  class WorkerSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocols) {
      super();
      // A blob: worker's own location has no host: the page's origin is its.
      const here = new URL(location.origin);
      const to = new URL(url, location.protocol === "blob:" ? here : location.href);
      if (to.protocol === "http:" || to.protocol === "https:") to.protocol = to.protocol === "http:" ? "ws:" : "wss:";
      if (to.protocol !== "ws:" && to.protocol !== "wss:") throw new DOMException(${browserWords("cloud.preview.socket.notWebSocket", { url: "url" })}, "SyntaxError");
      if (to.host !== here.host) return new Native(url, protocols);
      this.url = to.href;
      this.readyState = 0;
      this.protocol = "";
      this.extensions = "";
      this.bufferedAmount = 0;
      this.binaryType = "blob";
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
      this._id = ++next;
      sockets.set(this._id, this);
      post({ open: this._id, url: to.href, protocols: protocols === undefined ? [] : [].concat(protocols).map(String) });
    }
    _on(data) {
      if (data.opened && this.readyState === 0) {
        this.readyState = 1;
        this.protocol = data.protocol || "";
        this._fire(new Event("open"));
      } else if (data.message !== undefined && this.readyState === 1) {
        const got = typeof data.message === "string" || this.binaryType === "arraybuffer" ? data.message : new Blob([data.message]);
        this._fire(new MessageEvent("message", { data: got }));
      } else if (data.close && this.readyState !== 3) {
        this.readyState = 3;
        sockets.delete(this._id);
        if (data.failed) this._fire(new Event("error"));
        this._fire(new CloseEvent("close", { code: data.code, reason: data.reason, wasClean: !data.failed }));
      }
    }
    _fire(event) {
      const handler = this["on" + event.type];
      if (typeof handler === "function") {
        try { handler.call(this, event); } catch (err) { if (typeof reportError === "function") { try { reportError(err); } catch {} } }
      }
      try { this.dispatchEvent(event); } catch (err) { if (typeof reportError === "function") { try { reportError(err); } catch {} } }
    }
    send(data) {
      if (this.readyState === 0) throw new DOMException(${browserWords("cloud.preview.socket.notOpen")}, "InvalidStateError");
      if (this.readyState !== 1) return;
      let payload;
      if (typeof data === "string" || data instanceof Blob) payload = data;
      else if (ArrayBuffer.isView(data) || isArrayBuffer(data)) payload = data.byteLength === 0 ? new Uint8Array(0) : data;
      else payload = String(data);
      post({ id: this._id, send: payload });
    }
    close(code, reason) {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      post({ id: this._id, close: [code ?? 1000, reason ?? ""] });
    }
  }
  Object.assign(WorkerSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  self.WebSocket = WorkerSocket;
})();
`;

/**
 * What puts socketScript into a page of the service, first in its <head>: `withSocketTag(body)`, a page's body with the
 * script's tag in it. JavaScript, for the web's service worker (cloud/src/preview.ts) to carry as it is; the desktop app
 * runs it in its main process. The tag goes after the <head> tag, else after <html>, else after the doctype, else
 * first; the page's first bytes wait until <head> or <html> is there (or 4 KB, or the end), so it never goes before a
 * doctype cut in two. Tags are ASCII: the bytes are searched as they are, whatever the page's encoding.
 */
export const SOCKET_TAG_JS = `
const SOCKET_TAG = new TextEncoder().encode('<script src="/_stillfail/socket.js"></script>');
function socketTagAt(bytes, whole) {
  const len = Math.min(bytes.length, 4096);
  let text = "";
  for (let i = 0; i < len; i++) text += String.fromCharCode(bytes[i]);
  text = text.toLowerCase();
  // All there is to wait for: the doctype, or the very start (after any UTF-8 BOM), will do.
  const last = whole || bytes.length >= 4096;
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let htmlEnd = -1;
  let doctypeEnd = -1;
  let i = bom;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      const close = text.indexOf("-->", lt + 4);
      if (close < 0) return last ? (htmlEnd >= 0 ? htmlEnd : doctypeEnd >= 0 ? doctypeEnd : bom) : -1;
      i = close + 3;
      continue;
    }
    let quote = "";
    let gt = -1;
    for (let j = lt + 1; j < text.length; j++) {
      const ch = text[j];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") { gt = j; break; }
    }
    if (gt < 0) return last ? (htmlEnd >= 0 ? htmlEnd : doctypeEnd >= 0 ? doctypeEnd : bom) : -1;
    const slice = text.slice(lt, gt + 1);
    if (/^<head[\\s/>]/.test(slice)) return gt + 1;
    if (/^<html[\\s/>]/.test(slice)) { if (htmlEnd < 0) htmlEnd = gt + 1; }
    else if (/^<!doctype[\\s>]/.test(slice)) { if (doctypeEnd < 0) doctypeEnd = gt + 1; }
    else if (/^<(?:body|script)[\\s/>]/.test(slice)) return htmlEnd >= 0 ? htmlEnd : doctypeEnd >= 0 ? doctypeEnd : lt;
    i = gt + 1;
  }
  return last ? (htmlEnd >= 0 ? htmlEnd : doctypeEnd >= 0 ? doctypeEnd : bom) : -1;
}
function withSocketTag(body) {
  let head = new Uint8Array(0);
  let placed = false;
  const place = (out, whole) => {
    const at = socketTagAt(head, whole);
    if (at < 0) return;
    placed = true;
    const buf = head;
    head = new Uint8Array(0);
    if (at > 0) out.enqueue(buf.subarray(0, at));
    out.enqueue(SOCKET_TAG);
    if (at < buf.length) out.enqueue(buf.subarray(at));
  };
  return body.pipeThrough(new TransformStream({
    transform(chunk, out) {
      if (placed) return out.enqueue(chunk);
      const joined = new Uint8Array(head.length + chunk.length);
      joined.set(head);
      joined.set(chunk, head.length);
      head = joined;
      place(out, false);
    },
    flush(out) {
      if (!placed && head.length) place(out, true);
    },
  }));
}
`;

type WithSocketTag = (body: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>;
let made: WithSocketTag | null = null;

/** SOCKET_TAG_JS's `withSocketTag`, here (the desktop app's main process; made when first used). */
export function withSocketTag(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  made ??= new Function(`${SOCKET_TAG_JS}\nreturn withSocketTag;`)() as WithSocketTag;
  return made(body);
}
