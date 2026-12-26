import assert from "node:assert/strict";
import test from "node:test";
import {
  errorCode,
  errorMessage,
  finishL4es,
  finishSlack,
  finishVaultOauth,
  planL4esCallback,
  planSlackCallback,
  planVaultOauthCallback,
  type OAuthAccount,
  type OAuthDeps,
} from "../web/src/pages/oauth-callbacks.ts";

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function makeDeps(overrides: Partial<OAuthDeps> = {}): OAuthDeps {
  return {
    takeSignedIn: async () => {},
    accounts: async () => [{ sub: "sub-1", email: "user@example.com" }],
    call: async () => ({ ok: true }),
    ...overrides,
  };
}

test("errorMessage and errorCode guard null-prototype objects, throwing getters, and blank fields", async () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  assert.equal(errorMessage(nullProto), "");
  assert.equal(errorCode(nullProto), "");

  const throwingMessage = {
    get message(): string {
      throw new Error("unreadable message");
    },
    code: "fallback_code",
  };
  assert.equal(errorMessage(throwingMessage), "fallback_code");
  assert.equal(errorCode(throwingMessage), "fallback_code");

  const throwingCode = {
    get code(): string {
      throw new Error("unreadable code");
    },
    message: "readable error",
  };
  assert.equal(errorCode(throwingCode), "readable error");
  assert.equal(errorMessage(throwingCode), "readable error");

  const throwingToString = {
    toString(): string {
      throw new Error("unreadable string");
    },
  };
  assert.equal(errorMessage(throwingToString), "");
  assert.equal(errorCode(throwingToString), "");

  assert.equal(errorMessage({ message: "   ", code: "rate_limited" }), "rate_limited");
  assert.equal(errorCode({ code: "   ", message: "upstream timeout" }), "upstream timeout");
  assert.equal(errorMessage("  temporary failure  "), "temporary failure");

  const l4esRes = await finishL4es(
    { kind: "finish", workspace: "ws1", code: "c1", state: "s1", iss: null },
    makeDeps({ call: async () => { throw nullProto; } }),
  );
  assert.deepEqual(l4esRes, { error: "" });

  const slackRes = await finishSlack(
    { kind: "install", code: "c1", state: "ws1/st1~n1", target: { station: "ws1/st1" } },
    makeDeps({ call: async () => { throw throwingToString; } }),
  );
  assert.deepEqual(slackRes, { error: "" });

  const vaultRes = await finishVaultOauth(
    { kind: "web", workspace: "ws1", query: "code=c1&state=s1" },
    makeDeps({ call: async () => { throw nullProto; } }),
  );
  assert.deepEqual(vaultRes, { error: "" });
});

test("planSlackCallback rejects empty targets and blank params, and finishSlack normalizes blank team names", async () => {
  for (const search of [
    "?code=c1&state=~nonce",
    "?code=c1&state=%20~nonce",
    "?code=c1&state=/hub~nonce",
    "?code=c1&state=%20/hub~nonce",
    "?code=%20%20&state=ws1/st1~nonce",
    "?code=c1&state=%20%20",
  ]) {
    assert.deepEqual(planSlackCallback(search), { kind: "notInstalled" }, search);
  }

  assert.deepEqual(planSlackCallback("?error=%20&code=c1&state=ws1/st1~nonce"), {
    kind: "install",
    code: "c1",
    state: "ws1/st1~nonce",
    target: { station: "ws1/st1" },
  });

  const blankTeam = await finishSlack(
    { kind: "install", code: "c1", state: "ws1/st1~nonce", target: { station: "ws1/st1" } },
    makeDeps({ call: async () => ({ team: "   " }) }),
  );
  assert.deepEqual(blankTeam, { team: null });
});

test("planL4esCallback rejects blank code and ignores blank error or iss values", () => {
  assert.deepEqual(planL4esCallback("?workspace=ws1&state=s1&code=%20%20"), {
    kind: "error",
    error: "l4es_refused",
  });
  assert.deepEqual(planL4esCallback("?error=%20"), {
    kind: "error",
    error: "l4es_refused",
  });
  assert.deepEqual(planL4esCallback("?error=%20&workspace=ws1&state=s1&code=c1&iss=%20"), {
    kind: "finish",
    workspace: "ws1",
    code: "c1",
    state: "s1",
    iss: null,
  });
});

test("finish helpers return signedOut on non-array accounts and skip invalid account entries", async () => {
  const nonArrayDeps = makeDeps({
    accounts: async () => null as unknown as OAuthAccount[],
  });

  assert.equal(
    await finishL4es({ kind: "finish", workspace: "ws1", code: "c1", state: "s1", iss: null }, nonArrayDeps),
    "signedOut",
  );
  assert.equal(
    await finishSlack({ kind: "install", code: "c1", state: "ws1/st1~n1", target: { station: "ws1/st1" } }, nonArrayDeps),
    "signedOut",
  );
  assert.equal(
    await finishVaultOauth({ kind: "web", workspace: "ws1", query: "code=c1&state=s1" }, nonArrayDeps),
    "signedOut",
  );

  const blankOnlyDeps = makeDeps({
    accounts: async () => [
      null as unknown as OAuthAccount,
      { sub: "   ", email: "blank@example.com" },
    ],
  });
  assert.equal(
    await finishL4es({ kind: "finish", workspace: "ws1", code: "c1", state: "s1", iss: null }, blankOnlyDeps),
    "signedOut",
  );

  const tried: string[] = [];
  const mixedRes = await finishL4es(
    { kind: "finish", workspace: "ws1", code: "c1", state: "s1", iss: null },
    makeDeps({
      accounts: async () => [
        null as unknown as OAuthAccount,
        { sub: "  ", email: "blank@example.com" },
        { sub: "sub-valid", email: "ok@example.com" },
      ],
      call: async (_method, params) => {
        tried.push(String(params.account));
        return { ok: true };
      },
    }),
  );
  assert.equal(mixedRes, "connected");
  assert.deepEqual(tried, ["sub-valid"]);
});

test("planVaultOauthCallback rejects web state with empty or whitespace-only workspace", () => {
  for (const w of ["", "   "]) {
    const search = `?code=c1&state=${b64urlJson({ n: "n1", w, b: "web" })}`;
    assert.deepEqual(planVaultOauthCallback(search), { kind: "notOurs" }, JSON.stringify(w));
  }
});
