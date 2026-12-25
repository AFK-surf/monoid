import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ScreenRefused } from "../src/screens/hub.ts";
import { LinuxNativeDesktop, type LinuxNativeStart, parseNativeCodecs } from "../src/screens/linux-native.ts";

function frame(kind: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function fakeNativeStart(
  getStatus: () => Record<string, unknown>,
  onAsk?: (ask: Record<string, unknown>) => void,
): LinuxNativeStart {
  return (_binary, args) => {
    const child = new EventEmitter() as any;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      child.exitCode = 0;
      child.stdout.end();
      child.emit("close", 0, null);
    };
    if (args[0] === "status") {
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify(getStatus()) + "\n");
        child.stdout.end();
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
    } else if (args[0] === "view") {
      let asked = false;
      child.stdin.on("data", (chunk: Buffer) => {
        if (!asked) {
          asked = true;
          const ask = JSON.parse(chunk.toString("utf8").trim());
          onAsk?.(ask);
          child.stdout.write(
            frame(
              1,
              Buffer.from(
                JSON.stringify({
                  width: 1920,
                  height: 1080,
                  encoder: ask.codec === "h265" ? "NVENC H.265" : "OpenH264 (software)",
                  codec: ask.codec,
                  regions: true,
                }),
              ),
            ),
          );
        } else {
          const cfg = Buffer.alloc(12);
          cfg.writeUInt32BE(1920, 0);
          cfg.writeUInt32BE(1080, 4);
          cfg[8] = 1;
          const pkt = Buffer.alloc(12);
          pkt[0] = 1;
          pkt.writeBigUInt64BE(1000n, 1);
          pkt[9] = 0x26;
          child.stdout.write(Buffer.concat([frame(2, cfg), frame(3, pkt)]));
        }
      });
    }
    return child;
  };
}

test("parseNativeCodecs intersects with [h265, h264, jpeg] and defaults to [h264, jpeg]", () => {
  assert.deepEqual(parseNativeCodecs(undefined), ["h264", "jpeg"]);
  assert.deepEqual(parseNativeCodecs(null), ["h264", "jpeg"]);
  assert.deepEqual(parseNativeCodecs([]), ["h264", "jpeg"]);
  assert.deepEqual(parseNativeCodecs(["vp9", "av1"]), ["h264", "jpeg"]);
  assert.deepEqual(parseNativeCodecs(["jpeg", "h264"]), ["h264", "jpeg"]);
  assert.deepEqual(parseNativeCodecs(["h265", "h264", "jpeg"]), ["h265", "h264", "jpeg"]);
  assert.deepEqual(parseNativeCodecs(["jpeg", "vp9", "h265"]), ["h265", "jpeg"]);
});

test("LinuxNativeDesktop refuses h265-only on CPU-only status and negotiates h265 when GPU status advertises it", async (t) => {
  let statusReply: Record<string, unknown> = {
    ok: true,
    backend: "x11",
    display: { id: 0, width: 1920, height: 1080 },
    capture: true,
    codecs: ["h264", "jpeg"],
    hwEncoder: null,
  };
  const asked: Record<string, unknown>[] = [];
  const desktop = new LinuxNativeDesktop({
    binary: "/fake/stillfail-screen-linux",
    env: { DISPLAY: ":99" },
    changed: () => {},
    start: fakeNativeStart(() => statusReply, (ask) => asked.push(ask)),
  });
  t.after(() => desktop.close());

  // CPU-only host: h265-only viewer is refused with 415.
  await assert.rejects(
    desktop.open({ maxWidth: 1920, maxHeight: 1080, codecs: ["h265"] }),
    (err: unknown) => err instanceof ScreenRefused && err.status === 415,
  );

  // GPU host advertising h265: viewer offering [h265, h264, jpeg] negotiates h265 automatically.
  statusReply = {
    ok: true,
    backend: "x11",
    display: { id: 0, width: 1920, height: 1080 },
    capture: true,
    codecs: ["h265", "h264", "jpeg"],
    hwEncoder: "nvenc",
  };
  await desktop.refresh(true);
  const view = await desktop.open({ maxWidth: 1920, maxHeight: 1080, codecs: ["h265", "h264", "jpeg"], fps: 120 });
  assert.equal(asked.at(-1)?.codec, "h265");
  assert.equal("overlayCursor" in (asked.at(-1) ?? {}), false);
  assert.equal(view.video?.().encoder, "NVENC H.265");
  const f1 = await view.next();
  assert.equal(f1?.config?.codec, "h265");
  assert.equal(f1?.key, true);
  view.close();

  // Preview (`peek: true`) and agent (`agent: true`) views forward `overlayCursor: true` so JPEG snapshots include the cursor.
  const peekView = await desktop.open({ maxWidth: 640, maxHeight: 360, codecs: ["jpeg"], peek: true });
  assert.equal(asked.at(-1)?.codec, "jpeg");
  assert.equal(asked.at(-1)?.overlayCursor, true);
  peekView.close();

  const agentView = await desktop.open({ maxWidth: 1280, maxHeight: 1280, codecs: ["jpeg"], agent: true });
  assert.equal(asked.at(-1)?.codec, "jpeg");
  assert.equal(asked.at(-1)?.overlayCursor, true);
  agentView.close();
});
