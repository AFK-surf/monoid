import assert from "node:assert/strict";
import test from "node:test";
import {
  claimer, KEPT_MS, pending, PENDING, REFERRAL_CLAIM, ReferralClaimer, taken,
} from "../web/src/app/referral.ts";

class Storage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
}

const NOW = 1_800_000_000_000;
const snapshot = (conn: number, global: number) => ({
  id: 0,
  auth: { conn, global, aggregate: global, vaultGlobal: 1, scopes: {}, vaults: {} },
});

test("ReferralClaimer.reset() restores the auth_stale retry budget after rejoin or worker restart", () => {
  const s = new Storage();
  taken({ pathname: "/", search: "?ref=ABCD2345", hash: "" }, s, NOW);
  const posted: Array<{ auth?: { conn?: number; authGen?: number } }> = [];
  const c = new ReferralClaimer(() => s, [{ sub: "s1" }], (m) => posted.push(m as never), () => NOW);

  c.heard(snapshot(1, 1));
  c.want();
  assert.equal(posted.length, 1);

  // Exhaust both auth_stale retries on worker 1.
  const stale = { id: REFERRAL_CLAIM, error: { code: "auth_stale", message: "stale" } };
  c.heard({ id: 0, auth: { conn: 1, global: 2 } });
  c.heard(stale);
  c.heard({ id: 0, auth: { conn: 1, global: 3 } });
  c.heard(stale);
  c.heard({ id: 0, auth: { conn: 1, global: 4 } });
  c.heard(stale);
  assert.equal(posted.length, 3, "worker 1 used initial claim plus two retries");

  // Rejoin to worker 2: retry budget must reset so worker 2 can retry auth_stale cleanly.
  c.heard({ rejoin: true });
  c.heard(snapshot(2, 1));
  assert.equal(posted.length, 4, "worker 2 sends its initial claim");

  c.heard({ id: 0, auth: { conn: 2, global: 2 } });
  assert.equal(c.heard(stale), true);
  assert.equal(posted.length, 5, "worker 2 must retry after auth_stale with restored budget");
  assert.deepEqual(posted.at(-1)?.auth, { conn: 2, account: "s1", authGen: 2 });
});

test("ReferralClaimer survives throwing post() without wedging #sent or burning auth_stale retries", () => {
  const s = new Storage();
  taken({ pathname: "/", search: "?ref=ABCD2345", hash: "" }, s, NOW);
  let failPosts = 1;
  const posted: Array<{ auth?: { conn?: number; authGen?: number } }> = [];
  const c = new ReferralClaimer(
    () => s,
    [{ sub: "s1" }],
    (m) => {
      if (failPosts > 0) {
        failPosts--;
        throw new Error("worker terminated");
      }
      posted.push(m as never);
    },
    () => NOW,
  );

  // First send fails during want(): must not throw and must not wedge #sent.
  c.heard(snapshot(1, 1));
  assert.doesNotThrow(() => c.want());
  assert.equal(posted.length, 0);

  // Next auth update retries and delivers the initial claim.
  c.heard({ id: 0, auth: { conn: 1, global: 2 } });
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.auth?.authGen, 2);

  // Now fail during an auth_stale retry: must not throw out of heard() or burn retry budget.
  failPosts = 1;
  c.heard({ id: 0, auth: { conn: 1, global: 3 } });
  const stale = { id: REFERRAL_CLAIM, error: { code: "auth_stale" } };
  assert.doesNotThrow(() => c.heard(stale));
  assert.equal(posted.length, 1);

  // Subsequent auth update recovers and sends cleanly, and retry budget is still intact (2 retries left).
  c.heard({ id: 0, auth: { conn: 1, global: 4 } });
  assert.equal(posted.length, 2);
  c.heard({ id: 0, auth: { conn: 1, global: 5 } });
  c.heard(stale);
  c.heard({ id: 0, auth: { conn: 1, global: 6 } });
  c.heard(stale);
  assert.equal(posted.length, 4, "failed post must not consume auth_stale retry budget");
});

test("taken() keeps the newest valid ref across duplicate ref query parameters", () => {
  const s1 = new Storage();
  const r1 = taken({ pathname: "/o/w", search: "?ref=&ref=abcd-2345&x=1", hash: "#h" }, s1, NOW);
  assert.deepEqual(r1, { replaceUrl: "/o/w?x=1#h", code: "ABCD2345" });
  assert.deepEqual(pending(s1, NOW), { code: "ABCD2345", at: NOW });

  const s2 = new Storage();
  const r2 = taken({ pathname: "/", search: "?ref=nope&ref=ABCD2345&ref=WXYZ6789", hash: "" }, s2, NOW);
  assert.deepEqual(r2, { replaceUrl: "/", code: "WXYZ6789" });
  assert.deepEqual(pending(s2, NOW), { code: "WXYZ6789", at: NOW });

  const s3 = new Storage();
  const r3 = taken({ pathname: "/", search: "?ref=ABCD2345&ref=invalid", hash: "" }, s3, NOW);
  assert.deepEqual(r3, { replaceUrl: "/", code: "ABCD2345" });
  assert.deepEqual(pending(s3, NOW), { code: "ABCD2345", at: NOW });
});

test("claimer() skips trailing empty subs and pending() rejects corrupted far-future or non-finite timestamps", () => {
  const p = { code: "ABCD2345", at: NOW, account: "s0" };
  assert.equal(claimer(p, [{ sub: "s1" }, { sub: "" }]), "s1", "must find the newest non-empty handed sub");
  assert.equal(claimer(p, [{ sub: "  " }, { sub: "" }]), "s0");

  const s = new Storage();
  // Corrupted far-future timestamp (1e308) must be evicted rather than kept forever.
  s.setItem(PENDING, JSON.stringify({ code: "ABCD2345", at: 1e308 }));
  assert.equal(pending(s, NOW), null, "corrupted far-future timestamp must be dropped");
  assert.equal(s.getItem(PENDING), null);

  // Small backward NTP clock skew (within KEPT_MS) remains valid.
  s.setItem(PENDING, JSON.stringify({ code: "ABCD2345", at: NOW + 60_000 }));
  assert.deepEqual(pending(s, NOW), { code: "ABCD2345", at: NOW + 60_000 });

  // Beyond KEPT_MS in the future is treated as corrupt and cleared.
  s.setItem(PENDING, JSON.stringify({ code: "ABCD2345", at: NOW + KEPT_MS }));
  assert.equal(pending(s, NOW), null);
  assert.equal(s.getItem(PENDING), null);
});
