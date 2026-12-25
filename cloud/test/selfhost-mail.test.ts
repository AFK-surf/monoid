// Deterministic zero-sleep unit tests for selfhost/mail.ts: RFC 5322 display-name quoting,
// large base64 bodies, 76-col line wrapping without trailing CRLF, RFC 2047 folding, and streaming UTF-8 SMTP replies.
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import type { MailMessage } from "../src/mail.ts";

type FakeSocket = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  startTls: () => FakeSocket;
  close: () => Promise<void>;
};

type ConnectHook = (
  address: { hostname: string; port: number },
  options: { secureTransport: string; allowHalfOpen: boolean },
) => FakeSocket;

async function loadMailBundle(): Promise<{
  encodedWord: (text: string) => string;
  mime: (message: MailMessage, id: string, date: Date) => string;
  sendSmtp: (url: URL, helo: string, message: MailMessage, id: string, date?: Date) => Promise<void>;
  setConnect: (fn: ConnectHook) => void;
}> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const selfhostDir = resolve(testDir, "../selfhost");
  const cfStubPlugin: esbuild.Plugin = {
    name: "cf-mail-stubs",
    setup(build) {
      build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
        path: args.path,
        namespace: "cf-stub",
      }));
      build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
        if (args.path === "cloudflare:workers") {
          return {
            loader: "js",
            contents: `export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
          };
        }
        return {
          loader: "js",
          contents: `
            let impl = () => { throw new Error("connect stub not configured"); };
            export function __setConnect(fn) { impl = fn; }
            export function connect(address, options) { return impl(address, options); }
          `,
        };
      });
    },
  };
  const built = await esbuild.build({
    stdin: {
      contents: `
        export { encodedWord, mime, sendSmtp } from "./mail.ts";
        export { __setConnect as setConnect } from "cloudflare:sockets";
      `,
      resolveDir: selfhostDir,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [cfStubPlugin],
  });
  const code = built.outputFiles[0]!.text;
  const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return (await import(url)) as Awaited<ReturnType<typeof loadMailBundle>>;
}

const FIXED_DATE = new Date("2026-12-25T12:00:00Z");

test("mime quotes RFC 5322 special characters (such as dots in still.fail) in ASCII From display names", async () => {
  const { mime } = await loadMailBundle();
  const fromLine = (name: string) =>
    mime(
      { from: { email: "noreply@cloud.example", name }, to: "alice@example.test", subject: "Hi", text: "ok", html: "<p>ok</p>" },
      "id1",
      FIXED_DATE,
    ).split("\r\n")[0];

  assert.equal(fromLine("still.fail"), 'From: "still.fail" <noreply@cloud.example>');
  assert.equal(fromLine("Acme, Inc."), 'From: "Acme, Inc." <noreply@cloud.example>');
  assert.equal(fromLine('Bob "The" \\ Boss'), 'From: "Bob \\"The\\" \\\\ Boss" <noreply@cloud.example>');
  assert.equal(fromLine("monoid"), "From: monoid <noreply@cloud.example>");
  assert.equal(fromLine("Example Cloud"), "From: Example Cloud <noreply@cloud.example>");
  assert.match(fromLine("极米记得"), /^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <noreply@cloud\.example>$/);
});

test("mime encodes large bodies without call-stack overflow", async () => {
  const { mime } = await loadMailBundle();
  const bigText = "A".repeat(260_000);
  const bigHtml = `<p>${"中".repeat(90_000)}</p>`;
  const rawBig = mime(
    { from: { email: "noreply@cloud.example", name: "monoid" }, to: "alice@example.test", subject: "Big", text: bigText, html: bigHtml },
    "id-big",
    FIXED_DATE,
  );
  const parts = rawBig.split("--b-id-big");
  assert.equal(parts.length, 4);
  const decodedText = Buffer.from(parts[1]!.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""), "base64").toString("utf8");
  const decodedHtml = Buffer.from(parts[2]!.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""), "base64").toString("utf8");
  assert.equal(decodedText, bigText);
  assert.equal(decodedHtml, bigHtml);
});

test("mime avoids trailing CRLF on 76-char base64 multiples", async () => {
  const { mime } = await loadMailBundle();
  const exact57 = "a".repeat(57);
  const exact114 = "b".repeat(114);
  const rawExact = mime(
    { from: "noreply@cloud.example", to: "alice@example.test", subject: "Exact", text: exact57, html: exact114 },
    "id-76",
    FIXED_DATE,
  );
  const body = rawExact.slice(rawExact.indexOf("\r\n\r\n") + 4);
  assert.ok(
    !body.includes("\r\n\r\n--b-id-76"),
    `base64 multiple of 76 must not leave an extra blank line before boundary:\n${body}`,
  );
  assert.ok(body.includes(`${"YWFh".repeat(19)}\r\n--b-id-76\r\n`));
  assert.ok(body.includes(`${"YmJi".repeat(19)}\r\n${"YmJi".repeat(19)}\r\n--b-id-76--\r\n`));
  for (const line of rawExact.split("\r\n")) {
    if (/^[A-Za-z0-9+/=]+$/.test(line)) {
      assert.ok(line.length <= 76, `base64 line exceeded 76 chars: ${line.length}`);
    }
  }
});

test("encodedWord folds long non-ASCII headers into <= 75-char RFC 2047 words without splitting UTF-8 code points", async () => {
  const { encodedWord } = await loadMailBundle();
  const longSubject = "你被邀请加入「超长测试工作空间名称一二三四五六七八九十」并开始协作";
  const encoded = encodedWord(longSubject);
  const words = encoded.split("\r\n ");
  assert.ok(words.length > 1, "long UTF-8 subject should fold into multiple RFC 2047 words");
  for (const word of words) {
    assert.ok(word.length <= 75, `RFC 2047 encoded-word exceeded 75 chars (${word.length}): ${word}`);
    assert.match(word, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  }
  const roundTripped = words
    .map((w) => Buffer.from(w.slice("=?UTF-8?B?".length, -2), "base64").toString("utf8"))
    .join("");
  assert.equal(roundTripped, longSubject);
});

test("sendSmtp decodes multibyte UTF-8 replies split across TCP chunks without corruption and releases stream locks", async () => {
  const { sendSmtp, setConnect } = await loadMailBundle();

  // Build an SMTP error reply "550 邮箱不存在\r\n" split right across the 3-byte UTF-8 sequence for "邮" (E9 82 AE).
  const errBytes = Buffer.from("550 邮箱不存在\r\n", "utf8");
  const chunkA = new Uint8Array(errBytes.subarray(0, 6)); // "550 " (4 bytes) + E9 82
  const chunkB = new Uint8Array(errBytes.subarray(6)); // AE + "箱不存在\r\n"

  let closed = false;
  let released = false;
  setConnect(() => {
    let stage = 0;
    let pullController!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        pullController = controller;
        controller.enqueue(new TextEncoder().encode("220 smtp.example ESMTP\r\n"));
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        const text = new TextDecoder().decode(chunk);
        stage++;
        if (stage === 1 && text.startsWith("EHLO ")) {
          pullController.enqueue(new TextEncoder().encode("250-smtp.example\r\n250 AUTH PLAIN\r\n"));
        } else if (text.startsWith("MAIL FROM:")) {
          pullController.enqueue(new TextEncoder().encode("250 ok\r\n"));
        } else if (text.startsWith("RCPT TO:")) {
          // Deliver the multibyte UTF-8 error split mid-character across two chunks.
          pullController.enqueue(chunkA);
          pullController.enqueue(chunkB);
        }
      },
    });
    const sock: FakeSocket = {
      readable,
      writable,
      startTls: () => sock,
      close: async () => {
        released = !readable.locked && !writable.locked;
        closed = true;
      },
    };
    return sock;
  });

  await assert.rejects(
    sendSmtp(
      new URL("smtps://smtp.example:465"),
      "cloud.example",
      { from: { email: "noreply@cloud.example", name: "still.fail" }, to: "bad@example.test", subject: "Test", text: "hi", html: "<p>hi</p>" },
      "id-utf8",
      FIXED_DATE,
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as Error & { code?: string }).code, "E_SMTP");
      assert.ok(err.message.includes("550 邮箱不存在"), `expected intact UTF-8 reply, got: ${err.message}`);
      assert.ok(!err.message.includes("\uFFFD"), `reply must not contain replacement chars: ${err.message}`);
      return true;
    },
  );
  assert.equal(closed, true);
  assert.equal(released, true, "stream locks must be released before socket.close()");
});
