import assert from "node:assert/strict";
import test from "node:test";
import type { Env } from "../src/env.ts";
import { mailConfigured, sendAdded, sendCode, type MailMessage } from "../src/mail.ts";

function makeMailEnv(overrides: Partial<Env> = {}) {
  const sent: MailMessage[] = [];
  const env = {
    PUBLIC_ORIGIN: "https://app.still.fail",
    EMAIL_FROM: "noreply@still.fail",
    EMAIL: {
      async send(message: MailMessage) {
        sent.push(message);
        return { messageId: `msg-${sent.length}` };
      },
    },
    ...overrides,
  } as unknown as Env;
  return { env, sent };
}

test("mailConfigured() rejects whitespace-only EMAIL_FROM values", () => {
  const { env } = makeMailEnv();
  assert.equal(mailConfigured(env), true);
  assert.equal(mailConfigured({ ...env, EMAIL_FROM: "   " }), false);
  assert.equal(mailConfigured({ ...env, EMAIL_FROM: "\r\n\t" }), false);
  assert.equal(mailConfigured({ ...env, EMAIL_FROM: "  noreply@still.fail  " }), true);
});

test("sendCode() trims EMAIL_FROM, to, and 6-digit code before formatting", async () => {
  const { env, sent } = makeMailEnv({ EMAIL_FROM: "  noreply@still.fail\n" });
  await sendCode(env, "en", "  alice@example.com  ", " 123456 ", "");
  assert.equal(sent.length, 1);
  const msg = sent[0]!;
  assert.deepEqual(msg.from, { email: "noreply@still.fail", name: "still.fail" });
  assert.equal(msg.to, "alice@example.com");
  assert.match(msg.text, /\n\n123 456\n\n/);
  assert.match(msg.html, />123 456<\/p>/);
});

test("sendCode() omits blank device names and trims padded device names", async () => {
  const { env, sent } = makeMailEnv();
  await sendCode(env, "en", "alice@example.com", "654321", "   ");
  await sendCode(env, "en", "alice@example.com", "654321", "");
  assert.equal(sent[0]!.text, sent[1]!.text);
  assert.equal(sent[0]!.html, sent[1]!.html);

  await sendCode(env, "en", "alice@example.com", "654321", "  MacBook Pro  ");
  assert.match(sent[2]!.text, /MacBook Pro/);
  assert.doesNotMatch(sent[2]!.text, /  MacBook Pro  /);
});

test("sendAdded() strips CR/LF and control characters from Subject header", async () => {
  const { env, sent } = makeMailEnv();
  await sendAdded(env, "en", "bob@example.com", false, "Alice\r\nAdmin", "Team\nAlpha\x00");
  assert.equal(sent.length, 1);
  const msg = sent[0]!;
  assert.equal(/[\r\n\x00-\x1f\x7f]/.test(msg.subject), false, `subject=${JSON.stringify(msg.subject)}`);
  assert.match(msg.subject, /Team Alpha/);
});

test("sendAdded() trims EMAIL_FROM, to, and PUBLIC_ORIGIN in headers and links", async () => {
  const { env, sent } = makeMailEnv({
    EMAIL_FROM: "  noreply@still.fail\n",
    PUBLIC_ORIGIN: "  https://app.still.fail///  ",
  });
  await sendAdded(env, "en", "  bob@example.com  ", true, "Alice", "Core");
  assert.equal(sent.length, 1);
  const msg = sent[0]!;
  assert.deepEqual(msg.from, { email: "noreply@still.fail", name: "still.fail" });
  assert.equal(msg.to, "bob@example.com");
  assert.match(msg.html, /href="https:\/\/app\.still\.fail"/);
  assert.doesNotMatch(msg.text, /app\.still\.fail\/+/);
  assert.match(msg.text, /https:\/\/app\.still\.fail\n/);
});
