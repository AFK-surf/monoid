// Pool sign-in error classification when a runtime CLI is not installed on the station:
// covers direct spawn ENOENT, PTY/shell wrapper exit 127 without login URL/code, and anti-false-positive cases.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LoginManager, type LoginJob } from "../src/accounts/login.ts";
import { tr } from "../src/ops/i18n.ts";
import { WINDOWS } from "../src/platform/index.ts";
import { POOL_LOGIN_WORDS, PoolLogins, poolLoginWord, type PoolLoginDeps } from "../src/share/pool-login.ts";

const GOLDEN = "runtime CLI is not installed on this station";

function makePoolOver(login: LoginManager, root: string): PoolLogins {
  let seq = 0;
  const deps: PoolLoginDeps = {
    isPool: () => true,
    now: () => 1_700_000_000_000,
    profile: () => undefined,
    newLogin: async (input) => {
      const id = `login-${++seq}`;
      const runtime = typeof input.runtime === "string" ? input.runtime : "agy";
      const home = join(root, "homes", id);
      const job = await login.start({ id, runtime: runtime as "claude" | "codex" | "agy", home, pool: true }, "en");
      return { id, job };
    },
    startLogin: async () => {
      throw new Error("unused");
    },
    dropLogin: async (key) => login.cancel(key),
    cancel: (key) => login.cancel(key),
    job: (key) => login.get(key),
    pending: () => ({ created: null, error: null }),
    submitCode: (key, code) => login.submitCode(key, code),
    changes: (fn) => login.changes(() => fn()),
  };
  return new PoolLogins(deps);
}

async function waitTerminal(login: LoginManager, key: string): Promise<LoginJob> {
  const existing = login.get(key);
  if (existing && (existing.state === "done" || existing.state === "failed" || existing.state === "cancelled")) return existing;
  return new Promise((resolve) => {
    const off = login.changes((id) => {
      if (id !== key) return;
      const cur = login.get(key);
      if (cur && (cur.state === "done" || cur.state === "failed" || cur.state === "cancelled")) {
        off();
        resolve(cur);
      }
    });
  });
}

test("poolLoginWord accepts the exact cliMissing golden phrase", () => {
  assert.equal(POOL_LOGIN_WORDS.cliMissing, GOLDEN);
  assert.equal(poolLoginWord(GOLDEN), GOLDEN);
  assert.equal(poolLoginWord("runtime CLI is not installed on this station"), GOLDEN);
  assert.equal(poolLoginWord("ENOENT: spawn claude"), POOL_LOGIN_WORDS.failed);
});

test("pool login maps direct spawn ENOENT to cliMissing without breaking non-pool cannotRun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-pool-cli-enoent-"));
  const missingBin = join(dir, "definitely-missing-claude-cli");
  const login = new LoginManager(dir, { claude: missingBin, codex: missingBin }, () => ({ PATH: process.env.PATH ?? "" }));
  const pool = makePoolOver(login, dir);
  try {
    // Pool sign-in: direct ENOENT maps to fixed golden word and never leaks raw path/error.
    const snap = await pool.start({ id: "plg_enoent", runtime: "claude" });
    assert.equal(snap.state, "failed");
    assert.equal(snap.error, GOLDEN);
    assert.ok(!snap.error.includes(missingBin), "must not leak raw binary path");

    // Non-pool sign-in: station.login.cannotRun preserved and internal cliMissing flag absent.
    const normal = await login.start({ id: "normal-claude", runtime: "claude", home: join(dir, "homes", "normal-claude") }, "en");
    assert.equal(normal.state, "failed");
    assert.equal(normal.cliMissing, undefined);
    const cannotRunPrefix = tr("en", "station.login.cannotRun", { error: "" }).trim();
    assert.ok(normal.error?.includes(cannotRunPrefix), `expected cannotRun message, got ${normal.error}`);
  } finally {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pool login maps exit 127 before URL/code to cliMissing and avoids false positives", { skip: WINDOWS }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-pool-cli-127-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });

  const makeScript = (name: string, body: string): string => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };

  // Scenario B: shell/PTY wrapper exits 127 with stderr before any URL/code is emitted.
  const exit127 = makeScript("exit127", `echo "/bin/sh: 1: exec: claude: not found" >&2\nexit 127`);
  // Anti-false-positive 1: normal auth failure exiting 1.
  const exit1 = makeScript("exit1", `echo "secret-internal-stderr: auth failed" >&2\nexit 1`);
  // Anti-false-positive 2: emits valid authorize URL + prompt (reaching needs_code), then exits 127.
  const urlThen127 = makeScript(
    "url127",
    `echo "https://claude.ai/oauth/authorize?client_id=c&response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Foauth%2Fcode%2Fcallback&scope=s&state=st&code_challenge=ch&code_challenge_method=S256"\necho "Paste code here if prompted"\nexit 127`,
  );

  try {
    // 1. Exit 127 while starting with no URL/code -> cliMissing.
    {
      const login = new LoginManager(join(dir, "d1"), { claude: exit127, codex: exit127 }, () => ({ PATH: process.env.PATH ?? "" }));
      const pool = makePoolOver(login, join(dir, "d1"));
      try {
        await pool.start({ id: "plg_127", runtime: "claude" });
        await waitTerminal(login, "login-1");
        const snap = await pool.get("plg_127");
        assert.equal(snap.state, "failed");
        assert.equal(snap.error, GOLDEN);
      } finally {
        await pool.close();
      }
    }

    // 2. Exit 1 -> generic "sign-in failed", raw stderr not leaked.
    {
      const login = new LoginManager(join(dir, "d2"), { claude: exit1, codex: exit1 }, () => ({ PATH: process.env.PATH ?? "" }));
      const pool = makePoolOver(login, join(dir, "d2"));
      try {
        await pool.start({ id: "plg_1", runtime: "claude" });
        await waitTerminal(login, "login-1");
        const snap = await pool.get("plg_1");
        assert.equal(snap.state, "failed");
        assert.equal(snap.error, POOL_LOGIN_WORDS.failed);
        assert.ok(!snap.error.includes("secret-internal-stderr"));
      } finally {
        await pool.close();
      }
    }

    // 3. Exit 127 after reaching needs_code with a URL -> generic "sign-in failed" (not cliMissing).
    {
      const login = new LoginManager(join(dir, "d3"), { claude: urlThen127, codex: urlThen127 }, () => ({ PATH: process.env.PATH ?? "" }));
      const pool = makePoolOver(login, join(dir, "d3"));
      try {
        await pool.start({ id: "plg_url127", runtime: "claude" });
        await waitTerminal(login, "login-1");
        const snap = await pool.get("plg_url127");
        assert.equal(snap.state, "failed");
        assert.equal(snap.error, POOL_LOGIN_WORDS.failed);
      } finally {
        await pool.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
