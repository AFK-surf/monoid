// What of the accounts' stand-ins (station/test/accounts-fakes.ts) the tests outside station/ take too.

export const idToken = (claims: unknown) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

/// The stand-in `kiro-cli login --use-device-flow` (2.25.0's words): in a terminal it asks how to sign in and reads
/// the arrows and Enter key by key, says which way it took, prints that way's link and code, and signs in (writing
/// its data.sqlite3) once `approval` is written. Signed in already (a data.sqlite3 there), it says so and fails, as
/// the real one. `takes`: the way it says it took and links to whatever was chosen; `menu: false`: it asks nothing and
/// goes to AWS Builder ID, as with no terminal.
export const fakeKiro = (approval: string, o: { takes?: string; menu?: boolean; email?: string } = {}) => `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const db = path.join(process.env.KIRO_DATA_DIR, "data.sqlite3");
if (process.argv[2] === "whoami") {
  const email = ${JSON.stringify(o.email ?? null)};
  if (!fs.existsSync(db) || email === null) { console.log(JSON.stringify({ account: null })); process.exit(0); }
  const took = fs.readFileSync(db, "utf8");
  const accountType = took.includes("Google") ? "SocialGoogle" : took.includes("GitHub") ? "SocialGitHub" : "BuilderId";
  console.log(JSON.stringify({ accountType, email }));
  process.exit(0);
}
if (fs.existsSync(db)) { console.error("error: Already logged in, please logout with kiro-cli logout first"); process.exit(1); }
const WAYS = ["Builder ID", "Google", "GitHub", "Your Organization"];
let at = 0, keys = "";
const draw = () => process.stdout.write("? Select login method ›\\r\\n" + WAYS.map((w, i) => (i === at ? "❯ " : "  ") + "Use with " + w).join("\\r\\n") + "\\r\\n");
const chosen = (said) => {
  const took = ${JSON.stringify(o.takes ?? null)} ?? WAYS[at];
  if (said) process.stdout.write("\\u2714 Select login method \\u00b7 Use with " + took + "\\r\\n\\r\\n");
  if (took === "Builder ID") process.stdout.write("Confirm the following code in the browser\\r\\nCode: ABCD-EFGH\\r\\n\\r\\nOpen this URL: https://view.awsapps.com/start/#/device?user_code=ABCD-EFGH\\r\\n");
  else process.stdout.write("To sign in with " + took + ", visit:\\r\\n  https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=" + took + "\\r\\n\\r\\nAnd confirm the code: ABCD-EFGH\\r\\n\\r\\nWaiting for authorization...\\r\\n");
  fs.readFile(${JSON.stringify(approval)}, () => { fs.mkdirSync(path.dirname(db), { recursive: true }); fs.writeFileSync(db, "signed in with " + took); process.exit(0); });
};
if (${o.menu === false}) chosen(false);
else {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (d) => {
    keys += d;
    for (;;) {
      if (keys.startsWith("\\u001b[B")) { keys = keys.slice(3); at = Math.min(at + 1, WAYS.length - 1); draw(); continue; }
      if (keys.startsWith("\\r")) { process.stdin.pause(); return chosen(true); }
      return;
    }
  });
  draw();
}
`;
