import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import type { Frame } from "../src/screens/source.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { FarviewScreen } from "../src/browser/farview-screen.ts";
import type { BrowserVideoEncoder } from "../src/browser/video-encode.ts";
import {
  DETACH_CHECK_MS,
  Tabs,
} from "../src/browser/tabs.ts";
import { CaptureStrikes, RESTARTS_MOST, STEADY } from "../src/screens/strikes.ts";
import { ScreenHub } from "../src/screens/hub.ts";
import {
  H264_AUTO_MAX_HEIGHT,
  H264_AUTO_MAX_WIDTH,
  H264_SOURCE_QUALITY,
  JPEG_MIN_QUALITY,
  JPEG_RECAST_COOLDOWN_MS,
  JPEG_SUSTAINED_CONGESTION_MS,
  QUALITY,
  TabView,
  screencastBase,
} from "../src/browser/view.ts";

class FakeCdp implements Cdp {
  sent: { method: string; params: any; sessionId?: string }[] = [];
  answers: Record<string, (params: any) => any> = {};
  #listeners = new Set<(e: CdpEvent) => void>();
  #end!: () => void;
  closed = new Promise<void>((r) => (this.#end = r));
  gone = false;

  async send(method: string, params: object = {}, sessionId?: string) {
    if (this.gone) throw new Error("closed");
    this.sent.push({ method, params, sessionId });
    return this.answers[method]?.(params) ?? {};
  }

  on(listener: (e: CdpEvent) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(method: string, params: any, sessionId?: string) {
    for (const l of [...this.#listeners]) l({ method, params, sessionId });
  }

  close() {
    this.gone = true;
    this.#end();
  }

  of(method: string) {
    return this.sent.filter((s) => s.method === method);
  }
}

function fakeJpeg(width: number, height: number, fill = 0): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Uint8Array.from([0xff, 0xd8, ...app0, ...sof, fill, 0xff, 0xd9]);
}

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

function makeMockEncoder() {
  const pushed: { bytes: number; ts: number }[] = [];
  const bitrates: number[] = [];
  let keyframeRequests = 0;
  let closed = false;
  let lastTs = 0;
  let sentConfig = false;
  const queue: Frame[] = [];
  let waiter: ((f: Frame | null) => void) | null = null;
  const avcc = Uint8Array.from([1, 0x64, 0x00, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 2, 0x68, 0xee]);

  const emit = (key: boolean, ts: number) => {
    const frame: Frame = {
      ...(!sentConfig ? { config: { codec: "h264" as const, width: 1280, height: 720, description: avcc } } : {}),
      key,
      ts,
      data: Uint8Array.from([0, 0, 0, 3, key ? 0x65 : 0x41, 0x88, ts & 0xff]),
    };
    sentConfig = true;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(frame);
    } else {
      queue.push(frame);
    }
  };

  const encoder: BrowserVideoEncoder = {
    pushJpeg(data, ts) {
      if (closed) return;
      pushed.push({ bytes: data.length, ts });
      lastTs = ts;
      emit(pushed.length === 1, ts);
    },
    setBitrate(bps) {
      bitrates.push(bps);
    },
    requestKeyframe() {
      keyframeRequests++;
      if (lastTs > 0 && !closed) {
        lastTs += 1;
        emit(true, lastTs);
      }
    },
    next() {
      const f = queue.shift();
      if (f) return Promise.resolve(f);
      if (closed) return Promise.resolve(null);
      return new Promise((r) => (waiter = r));
    },
    info: () => ({ encoder: "VideoToolbox H.264 (hardware, low latency)", hardware: true }),
    close() {
      closed = true;
      const w = waiter;
      waiter = null;
      w?.(null);
    },
  };

  return { encoder, pushed, bitrates, getKeyframes: () => keyframeRequests, isClosed: () => closed, avcc };
}

test("TabView in H.264 mode: outputs H.264 AVCC, pipelines acks, forwards rate() without recasting, and emits static IDR", async () => {
  const cdp = new FakeCdp();
  const mock = makeMockEncoder();
  let now = 10_000;
  const v = new TabView({
    cdp,
    session: "S",
    targetId: "T",
    now: () => now,
    createEncoder: async () => mock.encoder,
  });

  await v.start({ maxWidth: 2560, maxHeight: 1600, codecs: ["h264", "jpeg"], bitrate: 4_000_000, fps: 30 }, { width: 1440, height: 900 });

  // Captures crisp source quality (88) at high bounds instead of locking to 1280x900
  const casts = cdp.of("Page.startScreencast");
  assert.equal(casts.length, 1);
  assert.deepEqual(casts[0]!.params, {
    format: "jpeg",
    quality: H264_SOURCE_QUALITY,
    maxWidth: H264_AUTO_MAX_WIDTH,
    maxHeight: H264_AUTO_MAX_HEIGHT,
    everyNthFrame: 1,
  });
  assert.deepEqual(v.video(), {
    capture: "Chrome screencast",
    encoder: "VideoToolbox H.264 (hardware, low latency)",
    hardware: true,
  });

  // Emit CDP frame BEFORE calling next(): ack must be pipelined immediately!
  cdp.emit("Page.screencastFrame", { data: b64(fakeJpeg(1280, 720, 1)), sessionId: 11, metadata: { deviceWidth: 1440, deviceHeight: 900, timestamp: 1 } }, "S");
  assert.deepEqual(cdp.of("Page.screencastFrameAck").map((s) => s.params.sessionId), [11], "CDP ack is pipelined immediately");

  const f1 = (await v.next())!;
  assert.equal(f1.key, true);
  assert.equal(f1.config?.codec, "h264");
  assert.deepEqual(f1.config?.description, mock.avcc);

  // rate(bps) forwards smoothly to H.264 encoder and NEVER restarts Page.startScreencast
  v.rate(1_500_000);
  now += 3_000;
  v.rate(300_000);
  now += 10_000;
  v.rate(5_000_000);
  assert.deepEqual(mock.bitrates, [1_500_000, 300_000, 5_000_000]);
  assert.equal(cdp.of("Page.startScreencast").length, 1, "H.264 mode must never restart CDP screencast on rate()");

  // Static page keyframe() emits IDR immediately without any new CDP frame
  v.keyframe();
  const fKey = (await v.next())!;
  assert.equal(fKey.key, true);
  assert.equal(mock.getKeyframes(), 1);

  v.close();
  assert.equal(mock.isClosed(), true);
  assert.equal(await v.next(), null);
});

test("TabView in JPEG fallback mode: pipelines acks, avoids 2s quality=45/960x675 storm, and gently steps down only after >=5s congestion", async () => {
  const cdp = new FakeCdp();
  let now = 10_000;
  const v = new TabView({
    cdp,
    session: "S",
    targetId: "T",
    now: () => now,
    createEncoder: async () => null, // force JPEG fallback
  });

  await v.start({ maxWidth: 2560, maxHeight: 1800, codecs: ["h264", "jpeg"] }, { width: 1280, height: 900 });
  const casts = () => cdp.of("Page.startScreencast").map((c) => ({ q: c.params.quality, w: c.params.maxWidth, h: c.params.maxHeight }));
  assert.deepEqual(casts(), [{ q: QUALITY, w: 1280, h: 900 }]);
  assert.deepEqual(v.video(), { capture: "Chrome screencast", encoder: "JPEG" });

  // Pipelined ack immediately on frame arrival (before next() is called)
  cdp.emit("Page.screencastFrame", { data: b64(fakeJpeg(1280, 900, 1)), sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 900, timestamp: 1 } }, "S");
  assert.deepEqual(cdp.of("Page.screencastFrameAck").map((s) => s.params.sessionId), [1]);
  const f1 = (await v.next())!;
  assert.equal(f1.config?.codec, "jpeg");

  // Brief congestion (< 5s): must NOT restart screencast!
  v.rate(300_000);
  now += 2_000;
  v.rate(300_000);
  now += 2_500;
  v.rate(300_000);
  assert.equal(casts().length, 1, "no recast during brief < 5s congestion");

  // Sustained severe congestion >= 5s: steps down gently ONCE to quality=72, keeping full 1280x900 bounds (never 45, never 960x675)
  now += JPEG_SUSTAINED_CONGESTION_MS - 4_500;
  v.rate(300_000);
  assert.equal(casts().length, 2);
  assert.deepEqual(casts().at(-1), { q: JPEG_MIN_QUALITY, w: 1280, h: 900 });

  // Recovery before 8s cooldown: does NOT flap
  now += 4_000;
  v.rate(2_000_000);
  assert.equal(casts().length, 2, "cooldown >= 8s prevents flapping");

  // Recovery after >= 8s cooldown: restores baseQuality
  now += JPEG_RECAST_COOLDOWN_MS - 4_000;
  v.rate(2_000_000);
  assert.equal(casts().length, 3);
  assert.deepEqual(casts().at(-1), { q: QUALITY, w: 1280, h: 900 });

  v.close();
});

test("TabView JPEG fallback delivers the final throttled frame once pacing interval elapses after page stops scrolling", async () => {
  const cdp = new FakeCdp();
  let now = 10_000;
  const scheduled: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const v = new TabView({
    cdp,
    session: "S",
    targetId: "T",
    now: () => now,
    createEncoder: async () => null,
    later: (ms, fn) => {
      const entry = { ms, fn, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });

  await v.start({ maxWidth: 1280, maxHeight: 900, codecs: ["jpeg"] }, { width: 1280, height: 900 });
  // Trigger smooth throttling: 400kbps -> 125ms min interval.
  v.rate(400_000);

  // Frame 1 arrives and is delivered immediately.
  cdp.emit("Page.screencastFrame", { data: b64(fakeJpeg(1280, 900, 1)), sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 900, timestamp: 1 } }, "S");
  const f1 = (await v.next())!;
  assert.equal(f1.data[f1.data.length - 3], 1);

  // Viewer waits for next frame; page emits final frame 2 only 30ms later, then stops scrolling forever.
  let resolved: Frame | null | undefined;
  const pending = v.next().then((f) => (resolved = f));
  now += 30;
  cdp.emit("Page.screencastFrame", { data: b64(fakeJpeg(1280, 900, 2)), sessionId: 2, metadata: { deviceWidth: 1280, deviceHeight: 900, timestamp: 2 } }, "S");
  await Promise.resolve();
  assert.equal(resolved, undefined, "throttled before 125ms interval elapses");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.ms, 95, "timer scheduled for remaining 95ms");

  // Once the 95ms timer fires with no further CDP frames, the final frame 2 must be delivered!
  now += 95;
  scheduled[0]!.fn();
  const f2 = (await pending)!;
  assert.equal(f2.data[f2.data.length - 3], 2, "final throttled frame must never hang");

  v.close();
});

test("TabView peek mode always stays on JPEG and never starts H.264 encoder", async () => {
  const cdp = new FakeCdp();
  let factoryCalled = false;
  const v = new TabView({
    cdp,
    session: "S",
    targetId: "T",
    now: () => 0,
    createEncoder: async () => {
      factoryCalled = true;
      return makeMockEncoder().encoder;
    },
  });
  await v.start({ maxWidth: 480, maxHeight: 270, codecs: ["h264", "jpeg"], peek: true }, { width: 1280, height: 900 });
  assert.equal(factoryCalled, false);
  assert.deepEqual(v.video(), { capture: "Chrome screencast", encoder: "JPEG" });
  v.close();
});

test("screencastBase scales bounds appropriately for H.264 vs JPEG modes", () => {
  const h264Auto = screencastBase({ maxWidth: 3840, maxHeight: 2160 }, true);
  assert.deepEqual(h264Auto, { bounds: { maxWidth: 2560, maxHeight: 1600 }, quality: 88 });
  const jpegAuto = screencastBase({ maxWidth: 3840, maxHeight: 2160 }, false);
  assert.deepEqual(jpegAuto, { bounds: { maxWidth: 1280, maxHeight: 900 }, quality: 82 });
});

test("FarviewScreen upgrades to H.264 when available and falls back to JPEG for peek or no encoder", async () => {
  const picture = Buffer.from(fakeJpeg(640, 450, 7));
  const heard: any[] = [];
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        heard.push(m);
        if (m.frame) {
          s.write(`${JSON.stringify({ frame: { seq: 1, width: 640, height: 450, format: "jpeg", bytes: picture.length } })}\n`);
          s.write(picture);
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  try {
    // 1. H.264 mode
    const mock = makeMockEncoder();
    const screen = new FarviewScreen({ session: "chat:c-fv", port, createEncoder: async () => mock.encoder });
    const view = await screen.open({ maxWidth: 1920, maxHeight: 1080, codecs: ["h264", "jpeg"], bitrate: 3_000_000 });
    const f1 = (await view.next())!;
    assert.equal(f1.config?.codec, "h264");
    assert.deepEqual(f1.config?.description, mock.avcc);
    assert.deepEqual(view.video?.(), { capture: "Farview", encoder: "VideoToolbox H.264 (hardware, low latency)", hardware: true });
    assert.equal(heard.find((m) => m.frame)?.frame.quality, 88);

    view.rate?.(1_200_000);
    assert.deepEqual(mock.bitrates, [1_200_000]);
    view.keyframe();
    const fKey = (await view.next())!;
    assert.equal(fKey.key, true);
    assert.equal(mock.getKeyframes(), 1);
    view.close();
    assert.equal(mock.isClosed(), true);

    // 2. Peek mode -> JPEG fallback
    const peekView = await screen.open({ maxWidth: 480, maxHeight: 270, codecs: ["h264", "jpeg"], peek: true });
    const fp = (await peekView.next())!;
    assert.equal(fp.config?.codec, "jpeg");
    assert.deepEqual(peekView.video?.(), { capture: "Farview" });
    peekView.close();

    screen.close();
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("TabView direct-touch drag sends synthetic hover mouseMoved before mousePressed and clears buttons on mouseReleased", async () => {
  const cdp = new FakeCdp();
  let now = 10_000;
  const v = new TabView({
    cdp,
    session: "S",
    targetId: "T",
    now: () => now,
    createEncoder: async () => null,
  });
  await v.start({ maxWidth: 1280, maxHeight: 900, codecs: ["jpeg"], control: true }, { width: 1000, height: 500 });

  // Direct-touch drag: down(buttons=1) without prior move, move(buttons=1), up(buttons=1) (mobile wire sends released button bit).
  await v.input({ t: "pointer", kind: "down", x: 0.2, y: 0.4, buttons: 1 });
  await v.input({ t: "pointer", kind: "move", x: 0.6, y: 0.4, buttons: 1 });
  await v.input({ t: "pointer", kind: "up", x: 0.6, y: 0.4, buttons: 1 });

  // Follow-up move + click at the exact same spot: no extra synthetic hover move before mousePressed.
  await v.input({ t: "pointer", kind: "move", x: 0.3, y: 0.5, buttons: 0 });
  await v.input({ t: "pointer", kind: "down", x: 0.3, y: 0.5, buttons: 1 });
  await v.input({ t: "pointer", kind: "up", x: 0.3, y: 0.5, buttons: 0 });

  const mouse = cdp.of("Input.dispatchMouseEvent").map((e) => e.params);
  assert.deepEqual(
    mouse.map((m) => [m.type, m.x, m.y, m.button, m.buttons]),
    [
      ["mouseMoved", 200, 200, "none", 0],
      ["mousePressed", 200, 200, "left", 1],
      ["mouseMoved", 600, 200, "left", 1],
      ["mouseReleased", 600, 200, "left", 0],
      ["mouseMoved", 300, 250, "none", 0],
      ["mousePressed", 300, 250, "left", 1],
      ["mouseReleased", 300, 250, "left", 0],
    ],
  );
  v.close();
});

test("TabView FitSlot preserves newer orientation override across overlapping reopens and clears override before layout metrics on desktop switch", async () => {
  const cdp1 = new FakeCdp();
  const cdp2 = new FakeCdp();
  const cdp3 = new FakeCdp();
  cdp3.answers["Page.getLayoutMetrics"] = () => ({ cssVisualViewport: { clientWidth: 1280, clientHeight: 900 } });
  let owner = 0;
  let seq = 0;
  const fitSlot = {
    claim: () => (owner = ++seq),
    releaseIfOwner: (token: number) => {
      if (owner !== token) return false;
      owner = 0;
      return true;
    },
    clearActive: () => {
      if (owner === 0) return false;
      owner = 0;
      return true;
    },
  };

  // 1) Portrait fit view opens (desktop UA stays aligned with mobile: false by default)
  const v1 = new TabView({ cdp: cdp1, session: "S1", targetId: "T", now: () => 0, fitSlot, createEncoder: async () => null });
  await v1.start({ maxWidth: 1080, maxHeight: 2200, codecs: ["jpeg"], control: true, fit: { width: 390, height: 740, scale: 3 } });
  assert.equal(cdp1.of("Emulation.setDeviceMetricsOverride")[0]?.params?.mobile, false, "fit defaults to mobile: false to match desktop UA / Sec-CH-UA");

  // 2) Overlapping landscape fit view opens BEFORE v1 closes; v1.close() must NOT clear v2's override!
  const v2 = new TabView({ cdp: cdp2, session: "S2", targetId: "T", now: () => 0, fitSlot, createEncoder: async () => null });
  await v2.start({ maxWidth: 2200, maxHeight: 1080, codecs: ["jpeg"], control: true, fit: { width: 844, height: 390, scale: 3 } });
  v1.close();
  assert.equal(cdp1.of("Emulation.clearDeviceMetricsOverride").length, 0, "stale portrait close must not wipe active landscape fit");

  // 3) Switching to desktop ratio (control: true, no fit) clears override BEFORE Page.getLayoutMetrics
  const v3 = new TabView({ cdp: cdp3, session: "S3", targetId: "T", now: () => 0, fitSlot, createEncoder: async () => null });
  await v3.start({ maxWidth: 1920, maxHeight: 1080, codecs: ["jpeg"], control: true });
  v2.close();

  const s3Calls = cdp3.sent.map((c) => c.method);
  const clearIdx = s3Calls.indexOf("Emulation.clearDeviceMetricsOverride");
  const metricsIdx = s3Calls.indexOf("Page.getLayoutMetrics");
  assert.ok(clearIdx >= 0 && metricsIdx > clearIdx, `expected clearDeviceMetricsOverride before getLayoutMetrics, got ${s3Calls.join(", ")}`);
  assert.equal(cdp2.of("Emulation.clearDeviceMetricsOverride").length, 0, "v2.close() does not double-clear after desktop switch");
  v3.close();
});

test("FarviewScreen direct-touch drag sends prior hover move and clears buttons on up", async () => {
  const picture = Buffer.from(fakeJpeg(640, 450, 7));
  const heard: any[] = [];
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        heard.push(m);
        if (m.frame) {
          s.write(`${JSON.stringify({ frame: { seq: 1, width: 640, height: 450, format: "jpeg", bytes: picture.length } })}\n`);
          s.write(picture);
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const screen = new FarviewScreen({ session: "chat:c-fv-drag", port, createEncoder: async () => null });
    const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["jpeg"], control: true });
    await view.next();
    await view.input({ t: "pointer", kind: "down", x: 0.25, y: 0.5, buttons: 1 });
    await view.input({ t: "pointer", kind: "move", x: 0.5, y: 0.5, buttons: 1 });
    await view.input({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 1 });
    for (let i = 0; i < 200 && heard.filter((m) => m.pointer).length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ptrs = heard.filter((m) => m.pointer).map((m) => [m.pointer.type, m.pointer.buttons]);
    assert.deepEqual(ptrs, [
      ["move", 0],
      ["down", 1],
      ["move", 1],
      ["up", 0],
    ]);
    view.close();
    screen.close();
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("TabView detach checks browser target: destroyed target sends gone, surviving/timeout/error triggers reopen, encoder EOF reopens when !allowJpeg", async () => {
  // 1. Destroyed target: view WS detaches before main WS gets Target.targetDestroyed; verifyTarget gets explicit missing error -> drops tab from ScreenHub.
  {
    const hub = new ScreenHub();
    const browserCdp = new FakeCdp();
    const viewCdps: FakeCdp[] = [];
    browserCdp.answers["Target.getTargetInfo"] = () => Promise.reject(new Error("No target with given id"));
    const tabs = new Tabs({
      cdp: browserCdp,
      screens: hub,
      connect: async () => {
        const c = new FakeCdp();
        c.answers["Target.attachToTarget"] = () => ({ sessionId: "S-DEAD" });
        viewCdps.push(c);
        return c;
      },
      now: () => 1_000,
      activity: () => {},
    });
    await tabs.start();
    browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: "T-DEAD", type: "page", title: "Gone", url: "https://example.com" } });
    assert.ok(hub.get("browser:T-DEAD"));
    const beforeDead = viewCdps.length;
    const view = await hub.get("browser:T-DEAD")!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
    const pending = view.next();
    viewCdps[beforeDead]!.emit("Target.detachedFromTarget", { sessionId: "S-DEAD" });
    assert.equal(await pending, null);
    assert.equal(hub.get("browser:T-DEAD"), undefined, "explicit target-missing reply removes tab from ScreenHub so stream sends gone");
    assert.equal(view.reopen?.(), undefined);
    tabs.close();
  }

  // 2. Surviving target: first RESTARTS_MOST quick detaches reopen cleanly; next ends with failed reason; steady >= 30s resets.
  {
    let now = 10_000;
    const hub = new ScreenHub();
    const browserCdp = new FakeCdp();
    let seq = 0;
    let lastCdp!: FakeCdp;
    let lastSid = "";
    browserCdp.answers["Target.getTargetInfo"] = (p) => ({ targetInfo: { targetId: p.targetId } });
    const tabs = new Tabs({
      cdp: browserCdp,
      screens: hub,
      connect: async () => {
        const c = new FakeCdp();
        c.answers["Target.attachToTarget"] = () => {
          const sid = `S-${++seq}`;
          lastCdp = c;
          lastSid = sid;
          return { sessionId: sid };
        };
        return c;
      },
      now: () => now,
      activity: () => {},
    });
    await tabs.start();
    browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: "T-LIVE", type: "page", title: "Live", url: "https://example.com" } });
    const detachOnce = async (livedMs: number, how: "detach" | "inspector" | "close") => {
      now += 10;
      const view = await hub.get("browser:T-LIVE")!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
      const pending = view.next();
      const c = lastCdp;
      const sid = lastSid;
      now += livedMs;
      if (how === "detach") c.emit("Target.detachedFromTarget", { sessionId: sid });
      else if (how === "inspector") c.emit("Inspector.detached", {}, sid);
      else c.close();
      assert.equal(await pending, null);
      assert.ok(hub.get("browser:T-LIVE"), "surviving tab stays in ScreenHub");
      const reopen = view.reopen?.();
      view.close();
      return reopen;
    };
    for (let i = 0; i < RESTARTS_MOST; i++) {
      assert.equal(await detachOnce(1_000, i === 0 ? "detach" : i === 1 ? "inspector" : "close"), true);
    }
    assert.equal(await detachOnce(1_000, "detach"), false);
    assert.equal(await detachOnce(STEADY, "detach"), true);
    assert.equal(await detachOnce(1_000, "detach"), true);
    tabs.close();
  }

  // 3. Hung Target.getTargetInfo hits DETACH_CHECK_MS deadline and treats target as alive (reopen=true, no hang).
  {
    const armed: { ms: number; fire: () => void; off: boolean }[] = [];
    const hub = new ScreenHub();
    const browserCdp = new FakeCdp();
    const viewCdps: FakeCdp[] = [];
    browserCdp.answers["Target.getTargetInfo"] = () => new Promise(() => {});
    const tabs = new Tabs({
      cdp: browserCdp,
      screens: hub,
      connect: async () => {
        const c = new FakeCdp();
        c.answers["Target.attachToTarget"] = () => ({ sessionId: "S-HANG" });
        viewCdps.push(c);
        return c;
      },
      now: () => 1_000,
      activity: () => {},
      later: (ms, fire) => {
        const entry = { ms, fire, off: false };
        armed.push(entry);
        return () => { entry.off = true; };
      },
    });
    await tabs.start();
    browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: "T-HANG", type: "page", title: "Hang", url: "https://example.com" } });
    const view = await hub.get("browser:T-HANG")!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
    const pending = view.next();
    const viewCdp = viewCdps.find((x) => x.of("Target.attachToTarget").length > 0 && !x.gone)!;
    viewCdp.emit("Target.detachedFromTarget", { sessionId: "S-HANG" });
    const checkTimer = armed.findLast((a) => !a.off && a.ms === DETACH_CHECK_MS);
    assert.ok(checkTimer, "detach verification arms DETACH_CHECK_MS deadline");
    assert.equal(DETACH_CHECK_MS, 2_000);
    checkTimer.fire();
    assert.equal(await pending, null);
    assert.equal(view.reopen?.(), true);
    assert.ok(hub.get("browser:T-HANG"));
    tabs.close();
  }

  // 4. Non-missing transport error during Target.getTargetInfo waits for DETACH_CHECK_MS (or Tabs.close()) before treating target as alive.
  {
    const armed: { ms: number; fire: () => void; off: boolean }[] = [];
    const hub = new ScreenHub();
    const browserCdp = new FakeCdp();
    const viewCdps: FakeCdp[] = [];
    browserCdp.answers["Target.getTargetInfo"] = () => Promise.reject(new Error("socket busy"));
    const tabs = new Tabs({
      cdp: browserCdp,
      screens: hub,
      connect: async () => {
        const c = new FakeCdp();
        c.answers["Target.attachToTarget"] = () => ({ sessionId: "S-ERR" });
        viewCdps.push(c);
        return c;
      },
      now: () => 1_000,
      activity: () => {},
      later: (ms, fire) => {
        const entry = { ms, fire, off: false };
        armed.push(entry);
        return () => { entry.off = true; };
      },
    });
    await tabs.start();
    browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: "T-ERR", type: "page", title: "Err", url: "https://example.com" } });
    const view = await hub.get("browser:T-ERR")!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
    const pending = view.next();
    const viewCdp = viewCdps.find((x) => x.of("Target.attachToTarget").length > 0 && !x.gone)!;
    viewCdp.emit("Target.detachedFromTarget", { sessionId: "S-ERR" });
    await new Promise((r) => setImmediate(r));
    assert.equal(view.reopen?.(), undefined, "transport error must wait for Tabs.close() or deadline");
    const checkTimer = armed.findLast((a) => !a.off && a.ms === DETACH_CHECK_MS);
    assert.ok(checkTimer);
    checkTimer.fire();
    assert.equal(await pending, null);
    assert.equal(view.reopen?.(), true);
    view.close();
    tabs.close();
  }

  // 5. H.264 encoder EOF when !allowJpeg counts a strike and reopens instead of returning undefined (which sent gone).
  {
    const strikes = new CaptureStrikes();
    let now = 5_000;
    const cdp = new FakeCdp();
    const view = new TabView({
      cdp,
      session: "S-ENC",
      targetId: "T-ENC",
      now: () => now,
      strikes,
      createEncoder: async () => ({
        pushJpeg() {},
        setBitrate() {},
        requestKeyframe() {},
        next: async () => null,
        info: () => ({ encoder: "Fake", hardware: false }),
        close() {},
      }),
    });
    await view.start({ maxWidth: 1280, maxHeight: 720, codecs: ["h264"] });
    now += 1_000;
    assert.equal(await view.next(), null);
    assert.equal(view.reopen?.(), true);
    assert.match(view.why?.() ?? "", /H\.264 encoder stopped/);
  }

  // 6. Detach timestamp is captured when capture fails, not after verifyTarget completes (29.5s lived + 2s verify is still quick).
  {
    let now = 1_000;
    const strikes = new CaptureStrikes();
    // Pre-fill RESTARTS_MOST quick ends so the 4th quick end returns false; a steady end (>= 30s) would reset and return true.
    for (let i = 0; i < RESTARTS_MOST; i++) {
      const opened = now;
      now += 1_000;
      assert.equal(strikes.strike(now, opened, now - opened), true);
      now += 10;
    }
    const cdp = new FakeCdp();
    let releaseVerify!: (v: "alive") => void;
    const view = new TabView({
      cdp,
      session: "S-TS",
      targetId: "T-TS",
      now: () => now,
      strikes,
      verifyTarget: () => new Promise((resolve) => { releaseVerify = resolve; }),
    });
    await view.start({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
    const pending = view.next();
    now += 29_500;
    cdp.emit("Target.detachedFromTarget", { sessionId: "S-TS" });
    now += 2_000;
    releaseVerify("alive");
    assert.equal(await pending, null);
    assert.equal(view.reopen?.(), false, "29.5s capture that took 2s to verify is still a quick end, not steady");
    view.close();
  }

  // 7. Target.targetCrashed keeps the tab in ScreenHub; subsequent Inspector.detached with target present reopens (never gone).
  {
    const hub = new ScreenHub();
    const browserCdp = new FakeCdp();
    let lastCdp!: FakeCdp;
    let lastSid = "";
    let seq = 0;
    browserCdp.answers["Target.getTargetInfo"] = (p) => ({ targetInfo: { targetId: p.targetId } });
    const tabs = new Tabs({
      cdp: browserCdp,
      screens: hub,
      connect: async () => {
        const c = new FakeCdp();
        c.answers["Target.attachToTarget"] = () => {
          lastCdp = c;
          lastSid = `SC-${++seq}`;
          return { sessionId: lastSid };
        };
        return c;
      },
      now: () => 1_000,
      activity: () => {},
    });
    await tabs.start();
    browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: "T-CRASH", type: "page", title: "Crash", url: "https://example.com" } });
    const view = await hub.get("browser:T-CRASH")!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
    const pending = view.next();
    browserCdp.emit("Target.targetCrashed", { targetId: "T-CRASH", status: "killed" });
    assert.ok(hub.get("browser:T-CRASH"), "crashed tab stays in ScreenHub");
    lastCdp.emit("Inspector.detached", { reason: "target_closed" }, lastSid);
    assert.equal(await pending, null);
    assert.equal(view.reopen?.(), true, "crashed tab with target still present reopens instead of saying gone");
    assert.ok(hub.get("browser:T-CRASH"));
    view.close();
    tabs.close();
  }
});

test("N3: TabView self-end cleans up CDP once (stopScreencast, clearDeviceMetricsOverride, gamepads, detach, close) and never hangs or throws on dead CDP", async () => {
  // 1. Self-end via H.264 encoder EOF (!allowJpeg) while fitted with an active gamepad: full CDP cleanup runs once even if close() is called afterward.
  {
    const strikes = new CaptureStrikes();
    let now = 5_000;
    let released = 0;
    let closeCalls = 0;
    const cdp = new FakeCdp();
    const origClose = cdp.close.bind(cdp);
    cdp.close = () => {
      closeCalls++;
      origClose();
    };
    const fitSlot = {
      claim: () => 1,
      releaseIfOwner: (tok: number) => {
        if (tok === 1 && released === 0) {
          released++;
          return true;
        }
        return false;
      },
      clearActive: () => false,
    };
    const view = new TabView({
      cdp,
      session: "S-SELF",
      targetId: "T-SELF",
      now: () => now,
      strikes,
      fitSlot,
      createEncoder: async () => ({
        pushJpeg() {},
        setBitrate() {},
        requestKeyframe() {},
        next: async () => null,
        info: () => ({ encoder: "Fake", hardware: false }),
        close() {},
      }),
    });
    await view.start({ maxWidth: 1280, maxHeight: 720, codecs: ["h264"], fit: { width: 390, height: 844, scale: 2 } });
    await view.input({ t: "gamepad", index: 0, connected: true, buttons: 1, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0 });
    now += 1_000;
    assert.equal(await view.next(), null);
    await new Promise((r) => setImmediate(r));
    view.close();
    await new Promise((r) => setImmediate(r));
    assert.equal(cdp.of("Page.stopScreencast").length, 1, "self-ended TabView must stop screencast once");
    assert.equal(cdp.of("Emulation.clearDeviceMetricsOverride").length, 1, "self-ended TabView must clear viewport override once");
    assert.equal(released, 1, "fitSlot ownership released once");
    assert.equal(
      cdp.of("Runtime.evaluate").filter((s) => String(s.params.expression).includes('"connected":false')).length,
      1,
      "self-ended TabView must release active gamepads once",
    );
    assert.equal(cdp.of("Target.detachFromTarget").length, 1, "self-ended TabView must detach once");
    assert.equal(cdp.gone, true, "self-ended TabView must close its CDP connection");
    assert.equal(closeCalls, 1, "cdp.close() called once");
  }

  // 2. Self-end via Target.detachedFromTarget: closes leaked view CDP connection and releases fitSlot once.
  {
    let released = 0;
    let closeCalls = 0;
    const cdp = new FakeCdp();
    const origClose = cdp.close.bind(cdp);
    cdp.close = () => {
      closeCalls++;
      origClose();
    };
    const fitSlot = {
      claim: () => 2,
      releaseIfOwner: (tok: number) => {
        if (tok === 2 && released === 0) {
          released++;
          return true;
        }
        return false;
      },
      clearActive: () => false,
    };
    const view = new TabView({
      cdp,
      session: "S-DET",
      targetId: "T-DET",
      now: () => 1_000,
      strikes: new CaptureStrikes(),
      fitSlot,
      verifyTarget: async () => "alive",
    });
    await view.start({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"], fit: { width: 390, height: 844, scale: 2 } });
    const pending = view.next();
    cdp.emit("Target.detachedFromTarget", { sessionId: "S-DET" });
    assert.equal(await pending, null);
    view.close();
    await new Promise((r) => setImmediate(r));
    assert.equal(cdp.gone, true, "detached TabView must close its CDP connection");
    assert.equal(closeCalls, 1);
    assert.equal(released, 1);
  }

  // 3. Already-closed CDP whose send() throws synchronously: close and self-end never throw or hang.
  {
    let ended!: () => void;
    let closedCount = 0;
    let dead = false;
    const listeners = new Set<(e: CdpEvent) => void>();
    const brokenCdp: Cdp = {
      send(method: string) {
        if (dead) throw new Error(`sync send failure on dead socket: ${method}`);
        return Promise.resolve({});
      },
      on(l) {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      closed: new Promise<void>((r) => (ended = r)),
      close() {
        closedCount++;
        dead = true;
        ended();
      },
    };
    const view = new TabView({
      cdp: brokenCdp,
      session: "S-DEAD-WS",
      targetId: "T-DEAD-WS",
      now: () => 1_000,
      strikes: new CaptureStrikes(),
      verifyTarget: async () => "alive",
    });
    await view.start({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
    const pending = view.next();
    dead = true;
    ended();
    assert.equal(await pending, null);
    assert.doesNotThrow(() => view.close());
    await new Promise((r) => setImmediate(r));
    assert.equal(closedCount, 1);
  }
});

test("N4: browser Tab peek views use separate CaptureStrikes from regular views", async () => {
  let now = 10_000;
  const hub = new ScreenHub();
  const browserCdp = new FakeCdp();
  let seq = 0;
  let lastCdp!: FakeCdp;
  let lastSid = "";
  browserCdp.answers["Target.getTargetInfo"] = (p) => ({ targetInfo: { targetId: p.targetId } });
  const tabs = new Tabs({
    cdp: browserCdp,
    screens: hub,
    connect: async () => {
      const c = new FakeCdp();
      c.answers["Target.attachToTarget"] = () => {
        const sid = `SP-${++seq}`;
        lastCdp = c;
        lastSid = sid;
        return { sessionId: sid };
      };
      return c;
    },
    now: () => now,
    activity: () => {},
  });
  try {
    await tabs.start();
    browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: "T-PEEK", type: "page", title: "Peek", url: "https://example.com" } });
    const dropOnce = async (peek: boolean) => {
      now += 10;
      const view = await hub.get("browser:T-PEEK")!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"], ...(peek ? { peek: true } : {}) });
      const pending = view.next();
      const c = lastCdp;
      const sid = lastSid;
      now += 1_000;
      c.emit("Target.detachedFromTarget", { sessionId: sid });
      assert.equal(await pending, null);
      const reopen = view.reopen?.();
      view.close();
      return reopen;
    };

    // 3 quick peek drops leave peek counter at 3 — must NOT consume regular views' CaptureStrikes.
    for (let i = 0; i < RESTARTS_MOST; i++) assert.equal(await dropOnce(true), true, `peek quick end #${i + 1} reopens`);

    // Regular views still have their full RESTARTS_MOST = 3 budget untouched (fails if sharing strikes with peek).
    for (let i = 0; i < RESTARTS_MOST; i++) assert.equal(await dropOnce(false), true, `regular quick end #${i + 1} must still reopen`);

    // 4th quick drop on each counter independently stops reopening.
    assert.equal(await dropOnce(true), false, "4th quick peek end stops reopening on peek's own counter");
    assert.equal(await dropOnce(false), false, "4th regular quick end stops reopening");
  } finally {
    tabs.close();
  }
});

test("N5: Target.getTargetInfo returning empty or malformed shape treats target as unknown, not gone", async () => {
  const shapes: unknown[] = [{}, null, undefined, { targetInfo: null }, { targetInfo: {} }, { targetInfo: { targetId: "OTHER" } }];
  for (let i = 0; i < shapes.length; i++) {
    const hub = new ScreenHub();
    const browserCdp = new FakeCdp();
    let viewCdp!: FakeCdp;
    const tid = `T-SHAPE-${i}`;
    browserCdp.answers["Target.getTargetInfo"] = () => shapes[i];
    const tabs = new Tabs({
      cdp: browserCdp,
      screens: hub,
      connect: async () => {
        const c = new FakeCdp();
        c.answers["Target.attachToTarget"] = () => {
          viewCdp = c;
          return { sessionId: `S-SHAPE-${i}` };
        };
        return c;
      },
      now: () => 1_000,
      activity: () => {},
    });
    try {
      await tabs.start();
      browserCdp.emit("Target.targetCreated", { targetInfo: { targetId: tid, type: "page", title: "Shape", url: "https://example.com" } });
      const view = await hub.get(`browser:${tid}`)!.open({ maxWidth: 1280, maxHeight: 720, codecs: ["jpeg"] });
      const pending = view.next();
      viewCdp.emit("Target.detachedFromTarget", { sessionId: `S-SHAPE-${i}` });
      assert.equal(await pending, null);
      assert.ok(hub.get(`browser:${tid}`), `shape ${JSON.stringify(shapes[i])} must keep tab in ScreenHub`);
      assert.equal(view.reopen?.(), true, `shape ${JSON.stringify(shapes[i])} must be unknown (reopen=true), not gone`);
      view.close();
    } finally {
      tabs.close();
    }
  }
});
