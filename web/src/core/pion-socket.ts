// WebSockets for the browser worker. Cloud events (`cloud_events_ws.pion`) and Hub links (`hub_wire.pion`)
// send their own heartbeats from the core, so the host adds no extra pings.
import type { NetworkCall } from "./pion-network.ts";

type Data = string | Uint8Array<ArrayBuffer>;
export type Socket = {
  next(call: NetworkCall): void;
  send(data: Data): void;
  close(): void;
};

const encoder = new TextEncoder();
const maxBytes = 16 * 1024 * 1024;
const end = '{"end":true}';

function size(data: Data) {
  return typeof data === "string" ? encoder.encode(data).byteLength : data.byteLength;
}

export function openSocket(args: Record<string, unknown>, call: NetworkCall, opened: (socket: Socket) => void) {
  const { url, protocols = [], headers = [] } = args;
  if (typeof url !== "string") throw new Error("missing url");
  if (!Array.isArray(protocols) || !protocols.every(p => typeof p === "string")) throw new Error("invalid protocols");
  if (!Array.isArray(headers) || headers.length || args.control || args.caPem || args.entry != null ||
      args.dscp != null || args.race || args.hedgeMs != null) {
    throw new Error("unsupported browser websocket options");
  }
  const binary = args.binary === true;
  // Hub requests binary=true without the native duplex flag. Match the WebHost duplex inbox.
  const maxFrames = binary ? 1024 : 256;
  const queue: { data: Data; bytes: number }[] = [];
  const waiting = new Set<NetworkCall>();
  let queuedBytes = 0;
  let terminal: string | Error | undefined;
  let live = false;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, protocols);
  } catch {
    // Browser exceptions can include the URL or a credential carried in the protocol list.
    throw new Error("websocket refused");
  }

  function deliver(read: NetworkCall) {
    if (!read.active()) return;
    const item = queue.shift();
    if (item) {
      queuedBytes -= item.bytes;
      if (typeof item.data === "string") read.answer(JSON.stringify({ text: item.data }));
      else read.answer('{"binary":true}', item.data);
    } else if (terminal) {
      const result = terminal;
      terminal = end;
      if (result instanceof Error) read.fail(result);
      else read.answer(result);
    } else {
      waiting.add(read);
      read.dispose = () => { waiting.delete(read) };
    }
  }

  function finish(result: string | Error) {
    if (terminal) return;
    terminal = result;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      if (ws.readyState < WebSocket.CLOSING) ws.close();
    } catch {}
    const readers = Array.from(waiting);
    waiting.clear();
    for (const read of readers) deliver(read);
  }

  const socket: Socket = {
    next: deliver,
    send(data) {
      if (terminal || ws.readyState !== WebSocket.OPEN) throw new Error("websocket not open");
      if (ws.bufferedAmount + size(data) > maxBytes) {
        throw new Error(`websocket: outgoing buffer limit exceeded (${maxBytes} bytes)`);
      }
      // Like WebHost, acknowledge browser acceptance only. There is no per-frame flush event.
      try { ws.send(data) } catch {
        const error = new Error("websocket send failed");
        finish(error);
        throw error;
      }
    },
    close() {
      queue.length = queuedBytes = 0;
      finish(end);
    },
  };
  call.dispose = socket.close;
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    if (terminal || live) return;
    live = true;
    opened(socket);
  };
  ws.onmessage = event => {
    if (!live || terminal) return;
    let data: Data;
    if (typeof event.data === "string") data = event.data;
    else if (binary && event.data instanceof ArrayBuffer) data = new Uint8Array(event.data);
    else return;
    const bytes = size(data);
    if (queue.length >= maxFrames || queuedBytes + bytes > maxBytes) {
      finish(new Error("websocket incoming queue overflow"));
      return;
    }
    queue.push({ data, bytes });
    queuedBytes += bytes;
    while (waiting.size) {
      const read = waiting.values().next().value!;
      waiting.delete(read);
      if (read.active()) {
        deliver(read);
        break;
      }
    }
  };
  ws.onclose = event => {
    if (terminal) return;
    if (!live) {
      finish(end);
      call.fail(new Error(`websocket refused (${event.code})`));
    } else {
      finish(event.code === 1005 ? end : JSON.stringify({ end: true, code: event.code, reason: event.reason }));
    }
  };
  ws.onerror = () => {
    if (terminal) return;
    if (!live) {
      finish(end);
      call.fail(new Error("websocket refused"));
    } else {
      finish(new Error("websocket error"));
    }
  };
}
