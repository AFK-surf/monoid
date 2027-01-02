// RFC 5322 From display-name quoting and RFC 2047 Subject folding in selfhost/mail.ts,
// tested with the real MailMessages emitted by src/mail.ts across all shipped locales and products.
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import type { Env } from "../src/env.ts";
import { LANGS, setCloud, type Lang } from "../src/i18n.ts";
import { sendAdded, sendCode, type MailMessage } from "../src/mail.ts";

type SelfhostMail = {
  encodedWord: (text: string) => string;
  mime: (message: MailMessage, id: string, date: Date) => string;
};

let mailBundle: Promise<SelfhostMail> | null = null;
function loadSelfhostMail(): Promise<SelfhostMail> {
  if (!mailBundle) {
    mailBundle = (async () => {
      const selfhostDir = resolve(dirname(fileURLToPath(import.meta.url)), "../selfhost");
      const built = await esbuild.build({
        stdin: {
          contents: `export { encodedWord, mime } from "./mail.ts";`,
          resolveDir: selfhostDir,
          loader: "ts",
        },
        bundle: true,
        write: false,
        platform: "node",
        format: "esm",
        plugins: [
          {
            name: "cloudflare-stubs",
            setup(build) {
              build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
              build.onLoad({ filter: /.*/, namespace: "cf-stub" }, () => ({
                loader: "js",
                contents: `export class WorkerEntrypoint {}; export function connect() { throw new Error("unused"); }`,
              }));
            },
          },
        ],
      });
      const code = built.outputFiles[0]!.text;
      return (await import(`data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`)) as SelfhostMail;
    })();
  }
  return mailBundle;
}

const FIXED_DATE = new Date("2026-12-26T00:00:00Z");

function captureEnv(origin: string): { env: Env; sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  const env = {
    PUBLIC_ORIGIN: origin,
    EMAIL_FROM: "noreply@cloud.example",
    EMAIL: {
      async send(message: MailMessage) {
        sent.push(message);
        return { messageId: `msg-${sent.length}` };
      },
    },
  } as unknown as Env;
  return { env, sent };
}

/** Extracts a header's raw wire block (including any CRLF-SPACE continuation lines) from a MIME message. */
function rawHeader(rawMime: string, name: string): string {
  const head = rawMime.split("\r\n\r\n", 1)[0]!;
  const lines = head.split("\r\n");
  const prefix = `${name}: `;
  const start = lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(start >= 0, `missing ${name} header`);
  const block = [lines[start]!];
  for (let i = start + 1; i < lines.length && /^[ \t]/.test(lines[i]!); i++) block.push(lines[i]!);
  return block.join("\r\n");
}

/** Strict RFC 2047 UTF-8 Base64 decoder that verifies every encoded-word <= 75 chars, every header line <= 76 chars, and valid UTF-8 per word. */
function decodeStrictRfc2047Header(headerBlock: string, headerName: string): string {
  const headerLines = headerBlock.split("\r\n");
  for (const line of headerLines) {
    assert.ok(line.length <= 76, `${headerName} line exceeds 76 chars (${line.length}): ${line}`);
  }
  const value = headerBlock.slice(`${headerName}: `.length);
  if (!value.includes("=?")) return value;
  const words = value.split("\r\n ");
  const fatalUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let decoded = "";
  for (const word of words) {
    assert.ok(word.length <= 75, `RFC 2047 encoded-word exceeds 75 chars (${word.length}): ${word}`);
    const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
    assert.ok(m, `unexpected RFC 2047 token: ${word}`);
    const bytes = Uint8Array.from(Buffer.from(m[1]!, "base64"));
    // Each encoded-word must independently decode as valid UTF-8 (RFC 2047 §5: never split multibyte characters across words).
    decoded += fatalUtf8.decode(bytes);
  }
  return decoded;
}

test("mime quotes RFC 5322 special characters in From display-name for still.fail while keeping plain atext unquoted", async () => {
  const { mime } = await loadSelfhostMail();
  try {
    // Shipped still.fail product name contains `.` (RFC 5322 special): must be quoted.
    setCloud("https://cloud.example");
    const sf = captureEnv("https://cloud.example");
    await sendCode(sf.env, "en", "alice@example.test", "123456", "");
    assert.equal(rawHeader(mime(sf.sent[0]!, "id-sf", FIXED_DATE), "From"), 'From: "still.fail" <noreply@cloud.example>');

    // Shipped monoid product name is pure RFC 5322 atext: stays unquoted.
    setCloud("https://app.monoid.build");
    const mn = captureEnv("https://app.monoid.build");
    await sendCode(mn.env, "en", "alice@example.test", "123456", "");
    assert.equal(rawHeader(mime(mn.sent[0]!, "id-mn", FIXED_DATE), "From"), "From: monoid <noreply@cloud.example>");
  } finally {
    setCloud(undefined);
  }

  // Escapes quotes/backslashes inside ASCII quoted-string; encodes non-ASCII via RFC 2047 without outer quotes; omits empty name.
  const base = { to: "alice@example.test", subject: "Hi", text: "ok", html: "<p>ok</p>" };
  assert.equal(
    rawHeader(mime({ ...base, from: { email: "noreply@cloud.example", name: 'Acme "Ops" \\ Mail' } }, "id-esc", FIXED_DATE), "From"),
    'From: "Acme \\"Ops\\" \\\\ Mail" <noreply@cloud.example>',
  );
  assert.equal(
    rawHeader(mime({ ...base, from: "noreply@cloud.example" }, "id-bare", FIXED_DATE), "From"),
    "From: <noreply@cloud.example>",
  );
  const cjkFrom = rawHeader(mime({ ...base, from: { email: "noreply@cloud.example", name: "测试团队邮件通知系统" } }, "id-cjk", FIXED_DATE), "From");
  assert.ok(!cjkFrom.includes('"=?UTF-8?'), `RFC 2047 encoded-word must not be inside quotes: ${cjkFrom}`);
  assert.ok(cjkFrom.endsWith(" <noreply@cloud.example>"));
});

test("mime folds RFC 2047 Subject encoded-words <= 75 chars across all shipped locales and multibyte boundaries", async () => {
  const { mime } = await loadSelfhostMail();
  setCloud("https://cloud.example");
  try {
    for (const lang of LANGS as readonly Lang[]) {
      const { env, sent } = captureEnv("https://cloud.example");
      await sendCode(env, lang, "bob@example.test", "654321", "", "login");
      await sendCode(env, lang, "bob@example.test", "654321", "", "apple_link");
      await sendAdded(env, lang, "bob@example.test", false, "alice@example.com", "Engineering");
      await sendAdded(env, lang, "bob@example.test", true, "张伟", "🚀 核心研发团队与基础设施组");

      for (let i = 0; i < sent.length; i++) {
        const message = sent[i]!;
        const raw = mime(message, `id-${lang}-${i}`, FIXED_DATE);
        const subjectHeader = rawHeader(raw, "Subject");
        const decoded = decodeStrictRfc2047Header(subjectHeader, "Subject");
        assert.equal(decoded, message.subject, `round-trip mismatch for ${lang} #${i}`);
      }
    }

    // Plain ASCII subject stays unencoded.
    const { env, sent } = captureEnv("https://cloud.example");
    await sendCode(env, "en", "bob@example.test", "654321", "", "login");
    const asciiSubject = rawHeader(mime(sent[0]!, "id-ascii", FIXED_DATE), "Subject");
    assert.equal(asciiSubject, "Subject: Your still.fail sign-in code");
  } finally {
    setCloud(undefined);
  }
});

test("a code mail for a purpose of the caller's says the caller's subject and first line, the code and the rest as a sign-in's", async () => {
  setCloud("https://cloud.example");
  try {
    const { env, sent } = captureEnv("https://cloud.example");
    await sendCode(env, "en", "bob@example.test", "654321", "Lin's laptop", { subject: "Acme <code>", lead: "Confirm Acme & go on" });
    await sendCode(env, "en", "bob@example.test", "654321", "Lin's laptop", "login");
    const [own, login] = sent;
    assert.equal(own!.subject, "Acme <code>");
    assert.deepEqual(own!.text.split("\n\n"), ["Confirm Acme & go on", ...login!.text.split("\n\n").slice(1)]);
    assert.ok(own!.html.startsWith('<div style="font:16px/1.7 system-ui;color:#242424"><p>Confirm Acme &amp; go on</p>'), own!.html);
    assert.notEqual(login!.subject, own!.subject);
  } finally {
    setCloud(undefined);
  }
});
