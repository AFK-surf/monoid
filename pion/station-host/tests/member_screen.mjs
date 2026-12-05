import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { adminCall } from "./e2e/member-door.ts";

export async function isolatedScreen(screenHelper) {
  const display = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "640x480x24", "-noreset", "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", "inherit", "pipe"],
  });
  const exited = once(display, "exit");
  const lines = createInterface({ input: display.stdio[3] });
  const { value: id } = await lines[Symbol.asyncIterator]().next();
  lines.close();
  assert.match(id, /^\d+$/);
  const env = { ...process.env, DISPLAY: ":" + id, XDG_SESSION_TYPE: "x11", STILLFAIL_SCREEN_LINUX: screenHelper };
  delete env.WAYLAND_DISPLAY;
  return {
    env,
    async close() {
      if (display.exitCode === null) display.kill("SIGTERM");
      await exited;
    },
  };
}

class FrameReader {
  buffer = Buffer.alloc(0);

  constructor(stream) { this.stream = stream; }

  async append() {
    const chunk = await this.stream.read();
    assert.ok(chunk, "the member screen stream closed unexpectedly");
    this.buffer = Buffer.concat([this.buffer, chunk]);
    assert.ok(this.buffer.length < 16777216, "the member screen response is too large");
  }

  async head() {
    while (this.buffer.indexOf(10) === -1) await this.append();
    const newline = this.buffer.indexOf(10);
    const head = JSON.parse(this.buffer.subarray(0, newline));
    this.buffer = this.buffer.subarray(newline + 1);
    return head;
  }

  async frame() {
    while (this.buffer.length < 5) await this.append();
    const length = this.buffer.readUInt32BE(1);
    while (this.buffer.length < length + 5) await this.append();
    const kind = this.buffer[0];
    const data = this.buffer.subarray(5, length + 5);
    this.buffer = this.buffer.subarray(length + 5);
    return { kind, data };
  }

  async until(kind, predicate = () => true) {
    for (let count = 0; count < 180; count++) {
      const frame = await this.frame();
      if (frame.kind === kind && predicate(frame.data)) return frame.data;
    }
    throw new Error("the expected screen frame did not arrive");
  }
}

function pointer(x, y) {
  const payload = Buffer.from(JSON.stringify({ t: "pointer", kind: "move", x, y, buttons: 0 }));
  const head = Buffer.alloc(5);
  head[0] = 16;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export async function verifyMemberScreen({ member, readonly, origin, token, env }) {
  const tool = async (name, args) => {
    const response = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const open = async conn => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({ method: "POST", path: "/admin/api/screens/desktop/view",
      screen: { codecs: ["jpeg"], control: true, self: "test-viewer", app: "desktop" } }) + "\n"));
    assert.deepEqual(await reader.head(), { status: 200, headers: { "content-type": "application/x-stillfail-screen" } });
    return { stream, reader };
  };
  const view = await open(member);
  const guest = await open(readonly);
  try {
    const config = JSON.parse(await view.reader.until(1));
    assert.deepEqual(config, { codec: "jpeg", width: 640, height: 480 });
    const image = await view.reader.until(2);
    assert.equal(image[0], 1);
    assert.deepEqual([...image.subarray(9, 11)], [255, 216]);
    await guest.reader.until(3, bytes => JSON.parse(bytes).control === false);
    const list = await adminCall(member, "GET", "/screens");
    assert.equal(list.status, 200, list.body);
    const [{ id, views }] = JSON.parse(list.body).screens;
    assert.equal(id, "desktop");
    assert.equal(views.length, 2);
    const driver = views.find(row => row.control);
    assert.ok(driver, list.body);
    assert.equal((await adminCall(readonly, "POST", "/screens/desktop/views/end")).status, 403);
    const refused = await tool("computer", { screen: "desktop", action: "move", x: 140, y: 155 });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /driving desktop/);
    const listed = await tool("screen", { id: "desktop" });
    assert.match(listed.content[0].text, new RegExp(driver.id));
    await guest.stream.write(pointer(0.12, 0.13));
    await guest.reader.until(2);
    const position = () => execFileSync("xdotool", ["getmouselocation"], { env, encoding: "utf8" });
    assert.doesNotMatch(position(), /x:76 y:62/);
    await view.stream.write(pointer(0.75, 0.5));
    await view.reader.until(2);
    for (let trial = 0; trial < 20 && !/x:479 y:240/.test(position()); trial++) await view.reader.until(2);
    assert.match(position(), /x:479 y:240/);
    const watched = await tool("screen", { id: "desktop", action: "take_control" });
    assert.match(watched.content[0].text, /^1 people's views/);
    await view.reader.until(3, bytes => JSON.parse(bytes).control === false);
    const response = await adminCall(member, "POST", "/screens/desktop/views/" + driver.id + "/end");
    assert.equal(response.status, 200, response.body);
    assert.match(JSON.parse(await view.reader.until(3, bytes => JSON.parse(bytes).ended)).ended, / ended this connection$/);
  } finally {
    await view.stream.finish().catch(() => {});
    await guest.stream.finish().catch(() => {});
  }
}

export async function verifyMemberBrowser({ member, readonly, url, clicked }) {
  const open = await adminCall(member, "POST", "/screens/browser", {}, Buffer.from(JSON.stringify({ url })));
  assert.equal(open.status, 200, open.body);
  const { screen } = JSON.parse(open.body);
  assert.match(screen, /^browser:u_[0-9a-f]{12}$/);
  const segment = encodeURIComponent(screen);
  const ask = async (conn, control) => {
    const stream = await conn.openBi();
    const reader = new FrameReader(stream);
    await stream.write(Buffer.from(JSON.stringify({
      method: "POST", path: "/admin/api/screens/" + segment + "/view",
      screen: { codecs: ["jpeg"], control, maxWidth: 640, maxHeight: 480 },
    }) + "\n"));
    const head = await reader.head();
    return { stream, reader, head };
  };
  const visible = await ask(member, true);
  try {
    if (visible.head.status !== 200) {
      const chunks = [visible.reader.buffer];
      for (;;) {
        const part = await visible.stream.read();
        if (!part) break;
        chunks.push(part);
      }
      assert.fail(JSON.stringify(visible.head) + " " + Buffer.concat(chunks));
    }
    assert.equal(visible.head.headers["content-type"], "application/x-stillfail-screen");
    const info = JSON.parse(await visible.reader.until(3));
    assert.equal(info.userTab, true);
    assert.equal(info.address, url);
    assert.equal(info.control, true);
    const config = JSON.parse(await visible.reader.until(1));
    assert.ok(config.width > 0 && config.width <= 640 && config.height > 0 && config.height <= 480, JSON.stringify(config));
    assert.deepEqual([...(await visible.reader.until(2)).subarray(9, 11)], [255, 216]);

    for (const [kind, buttons] of [["down", 1], ["up", 0]]) {
      const body = Buffer.from(JSON.stringify({ t: "pointer", kind, x: 0.5, y: 0.5, buttons }));
      const header = Buffer.alloc(5);
      header[0] = 16;
      header.writeUInt32BE(body.length, 1);
      await visible.stream.write(Buffer.concat([header, body]));
    }
    await clicked;
    assert.equal((await adminCall(member, "POST", "/screens/" + segment + "/views/end")).status, 200);
    assert.match(JSON.parse(await visible.reader.until(3, raw => JSON.parse(raw).ended)).ended, / ended this connection$/);
  } finally {
    await visible.stream.finish().catch(() => {});
  }
  assert.equal((await adminCall(member, "POST", "/screens/" + segment + "/sleep")).status, 200);
  const sleeping = await ask(readonly, true);
  try { assert.equal(sleeping.head.status, 403); }
  finally { await sleeping.stream.finish().catch(() => {}); }
  assert.equal((await adminCall(member, "POST", "/screens/" + segment + "/close")).status, 200);
}
