// The web's answer for a fixed set of pushes, for the iOS notification extension's test to hold its own reading of the rule
// to (ios-notify-test.m, scripts/ios-product-test.sh): each case a kind, a code's JSON text, a language, an origin and
// `want`, what web/src/push-notice.ts says of them from the catalog's words (web/push-words.ts), null where it says none.
//   node pion/app/scripts/ios-notify-corpus.mjs --seed 14114 --n 2000   writes the JSON to the standard output
// The cases are made from the seed alone (a generator of its own, no clock, no `Math.random`): the same ones every run. The
// first are written by hand, each a trap in an ICU reading of a JavaScript rule (ICU's \s, \w, $, ., /i and /m are not
// JavaScript's); the rest are random codes of the catalog's keys with texts made of the marks the plain text takes out.
import { langOf, pushBody } from "../../../web/src/push-notice.ts";
import { pushWords } from "../../../web/push-words.ts";

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const seed = arg("seed", 14114);
const n = arg("n", 2000);

// mulberry32
let state = seed >>> 0;
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (k) => Math.floor(rand() * k);
const pick = (xs) => xs[int(xs.length)];

const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const words = Object.fromEntries(LANGS.map((l) => [l, pushWords(l)]));
const holes = (v) => [...new Set((typeof v === "string" ? [v] : Object.values(v)).flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1])))].sort();
const keys = Object.keys(words.en).filter((k) => k.startsWith("station.")).map((key) => ({ key, names: holes(words.en[key]) }));
const withNames = keys.filter((k) => k.names.length > 0);
const bare = keys.filter((k) => k.names.length === 0);

/** A number that JSON writes as it is given (`1.0`, `1E2`, `-0`): the text, standing for itself. */
class Raw {
  constructor(text) {
    this.text = text;
  }
}
const ser = (v) => {
  if (v instanceof Raw) return v.text;
  if (Array.isArray(v)) return `[${v.map(ser).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${ser(x)}`).join(",")}}`;
  return JSON.stringify(v);
};

const LOCALES = ["zh", "zh-TW", "en", "ja", "ko", "zh-Hans-CN", "zh-Hant-HK", "zh_TW", "zh-MO", "ja-JP", "ko-KR", "fr", "de-DE", "pt_BR", "", " ja ", "ZH-HANT", "Ko", "und", "x"];
const ORIGINS = ["https://still.fail", "https://app.still.fail", "https://monoid.build", "https://app.monoid.build", "https://app.monoid.zone:8443/x?y", "HTTPS://APP.MONOID.BUILD", "https://user:pw@api.monoid.build", "https://notmonoid.build", "https://monoid.build.evil.example", "app.monoid.build", "APP.MONOID.BUILD", "monoid.zone", "localhost:3000", "http://127.0.0.1:18900", "", "https://[::1]:1/", "ftp://files.monoid.zone/", "mailto:a@monoid.build", " https://monoid.build "];

// What the plain text takes out or keeps, and what a text that holds it makes of the rest of the words.
const PIECES = [
  "failed", "token runs out", "上游服务返回 500", "エラーが発生しました", "연결이 끊어졌습니다", "a b", "x", "still.fail", "stillfail", "~/.stillfail/run", "stillfail-station.service", "app.still.fail", "noreply@still.fail", "https://still.fail", "still.fail.app", "my-still.fail",
  "[docs](https://example.com/a)", "[](https://example.com/a)", "[ ](https://example.com/x.png)", "[a](www.example.com)", "[a](notes.txt)", "[a]( <https://example.com/a b> )", "![shot](https://example.com/a.png)", "![shot](a.PNG?x=1)", "![](file.bin)", "![x](<img.jpg>)",
  "[cut](https://example.com/very/long/pa", "![cut](http://example.com/img", "[cut](www.example.com/a b", "<https://example.com/a|label>", "<mailto:a@b.c>", "<https://example.com/a>", "<https://example.com/cut|lab", "<https://example.com/cut", "<HTTP://UP.EXAMPLE/x|Up>",
  "<@U123|bob>", "<@U123>", "<#C1|general>", "<!here>", "<!channel|x>", "<!everyone>", "https://example.com/a?b=c#d", "HTTP://UP.CASE/x", "http\u017f://x.y", "https://x.y/z", "http://", "https://\u017f.example/",
  "**bold**", "__under__", "~~gone~~", "**a `b` c**", "*em*", "_em_", "a*b*c", "snake_case_name", "2*3*4", "*not\nem*", "**", "__", "`code **x**`", "``a`b``", "`a", "` `", "```", "~~~", "``` js", "\\*kept\\*", "\\\\", "\\q", "&lt;tag&gt; &amp;amp; &amp;lt;",
  "# Heading", "###### six", "####### seven", "> quote", ">> deep", "  > spaced", "- item", "* star", "+ plus", "• dot", "1. one", "12) twelve", "- [x] done", "- [ ] todo", "-", "---", "***", "___", "- - -", "|---|---|", "| a | b |", "|a|b", "| a |", ":---: | ---:", "    code",
  "\t", "\v", "\f", "\r", "\r\n", "\n", "\n\n", "\n\n\n", "\u0085", "\ufeff", "\u00a0", "\u2028", "\u2029", "\u3000", "\u2003", "\u200b", "\u180e", "\u1680", "\u000b*em*\u000b", "\u0085- item", "\f*em*",
  "", "`x`", "\u{1F600}", "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "\u00e9", "e\u0301", "\u{20BB7}", "{text}", "{n}", "{why}", "{", "}", "$1", "$&", "$$", "%@", "%d", "\\u0041", "\"quoted\"", "'single'", "</b>", "\ue000", "\uf8ff", "\ue001`x`",
];
const text = () => {
  const parts = [];
  for (let i = 1 + int(6); i > 0; i--) parts.push(pick(PIECES));
  return parts.join(pick(["", " ", " ", "\n", "\n\n", "  ", "\t"]));
};

const NUMBERS = ["0", "-0", "1", "1.0", "-1", "2", "10", "100", "1E2", "1e2", "0.1e1", "100e-2", "0.5", "-1.5", "123.456", "0.000001", "0.0000001", "1e21", "1e-7", "1.5e21", "123456789012345680000", "100000000000000000000", "9007199254740992", "9007199254740993", "12345678901234567890", "1.7976931348623157e308", "5e-324", "4.35", "0.30000000000000004", "1e400", "-1e400", "1e-400", "99999999999999999999999"];
const number = () => {
  const r = rand();
  if (r < 0.35) return new Raw(pick(NUMBERS));
  if (r < 0.55) return new Raw(String(int(2000) - 100));
  // a double of random bits, one that is not NaN or infinite
  const bits = new BigUint64Array(1);
  for (;;) {
    bits[0] = (BigInt(int(2 ** 32)) << 32n) | BigInt(int(2 ** 32));
    const d = new Float64Array(bits.buffer)[0];
    if (Number.isFinite(d)) return new Raw(JSON.stringify(r < 0.8 ? d : Number(d.toPrecision(1 + int(17)))));
  }
  return new Raw("0");
};

const arg1 = (name, depth) => {
  const r = rand();
  if (name === "n" && r < 0.5) return pick([new Raw("1"), "1", " 1 ", " 1　", "2", "0", "01", "1.0", new Raw("1.0"), new Raw("2"), new Raw("0"), "one", ""]);
  if (r < 0.55) return text();
  if (r < 0.7) return number();
  if (r < 0.85) return { list: Array.from({ length: int(5) }, text) };
  if (depth < 3 && r < 0.97) return code(depth + 1);
  return pick(["", "x"]);
};

function code(depth = 1) {
  const k = rand() < 0.2 && bare.length ? pick(bare) : pick(withNames);
  if (k.names.length === 0) return { key: k.key };
  return { key: k.key, args: Object.fromEntries(k.names.map((name) => [name, arg1(name, depth)])) };
}

// A code as the cloud sends it (valid), or broken in one way.
function made() {
  const c = code();
  const r = rand();
  if (r < 0.78) return ser(c);
  const bad = [
    () => ser({ ...c, extra: 1 }),
    () => ser({ ...c, failed: true }),
    () => ser({ ...c, args: c.args === undefined ? { a: "x" } : { ...c.args, zz: "x" } }),
    () => ser(c.args === undefined ? { ...c, args: {} } : { ...c, args: Object.fromEntries(Object.entries(c.args).slice(1)) }),
    () => ser(c.args === undefined ? { ...c, args: null } : { ...c, args: Object.fromEntries(Object.entries(c.args).map(([k]) => [k, true])) }),
    () => ser(c.args === undefined ? c : { ...c, args: Object.fromEntries(Object.entries(c.args).map(([k], i) => [k, i === 0 ? null : "x"])) }),
    () => ser(c.args === undefined ? c : { ...c, args: Object.fromEntries(Object.entries(c.args).map(([k], i) => [k, i === 0 ? ["a"] : "x"])) }),
    () => ser(c.args === undefined ? c : { ...c, args: Object.fromEntries(Object.entries(c.args).map(([k], i) => [k, i === 0 ? { list: ["a"], more: 1 } : "x"])) }),
    () => ser(c.args === undefined ? c : { ...c, args: Object.fromEntries(Object.entries(c.args).map(([k], i) => [k, i === 0 ? { list: [1] } : "x"])) }),
    () => ser(c.args === undefined ? c : { ...c, args: Object.fromEntries(Object.entries(c.args).map(([k], i) => [k, i === 0 ? new Raw("1e400") : "x"])) }),
    () => ser({ ...c, key: c.key + "x" }),
    () => ser({ ...c, key: c.key.replace("station.", "cloud.") }),
    () => ser({ ...c, key: "station." }),
    () => ser({ ...c, key: c.key + "." }),
    () => ser([c]),
    () => {
      const s = ser(c);
      let cut = int(s.length);
      if (cut > 0 && (s.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut--;
      return s.slice(0, cut);
    },
    () => ser(c) + pick(["x", ",", " {}"]),
    () => " " + ser(c) + "\n",
    () => pick(["", "null", "[]", "{}", "1", '"x"', "true", "{not json", "{\"key\":}"]),
    () => {
      // a code nested past the depth the rule takes
      let deep = { key: "station.notice.failedWhy", args: { why: "x" } };
      for (let i = int(5); i > 0; i--) deep = { key: "station.notice.failedWhy", args: { why: deep } };
      return ser(deep);
    },
  ];
  return pick(bad)();
};

// ---- the hand-written traps ----
const FAILED_WHY = (why) => `{"key":"station.notice.failedWhy","args":{"why":${JSON.stringify(why)}}}`;
const traps = [];
const trap = (name, kind, codeText, lang = "en", origin = "https://still.fail") => traps.push({ name, kind, code: codeText, lang, origin });
for (const [name, why] of [
  ["vertical tab is space", "a\u000bb"], ["vertical tab around em", "\u000b*em*\u000b"], ["form feed before em", "x\n\f*em*\f"], ["U+0085 is not space", "a\u0085b"], ["U+0085 before bullet", "\u0085- item"],
  ["U+FEFF is space", "a\ufeffb"], ["U+FEFF edges", "\ufeff a \ufeff"], ["long s in https", "http\u017f://example.com/a and https://example.com/b"], ["Kelvin in mailto", "<mailto:a@b.c|name> <MAILTO:x@y.z> <mailto\u212a:x|y>"],
  ["long s as a link scheme", "[](http\u017f://x.y/z) [](HTTPS://X.Y) [](Www.x.y) [](MAILTO:a@b.c) [](http://a.png)"], ["long s as an image scheme", "![](http\u017f://x.y/z) ![](Http://x.y/a.JPG)"], ["Kelvin in image name", "[](a.\u212apg) [](b.PnG) [](c.JPEG?x=1 y)"], ["cut with long s", "[a](http\u017f://x.y/b c"],
  ["newline before end", "[a](https://x.y\n"], ["newline before end of image", "![a](https://x.y\n"], ["cut link then text", "[a](https://x.y/b c) tail"], ["cut link after newline", "line\n[a](https://x.y/b"],
  ["dollar in text", "cost $1 and $& and $$"], ["row with U+0085", "| a\u0085| b |"], ["row with form feed", "| a\f| b |"], ["row with CR inside", "| a\r b |"], ["line ends with CR", "- item\r"],
  ["fence with trailing", "```js\ncode\n```"], ["indented fence", "   ```\nx"], ["four-space fence", "    ```\nx"], ["table rule", "|---|:--:|\ntext"], ["hrule", "---\nafter"],
  ["em at line starts by CR", "x\r*em*\ry"], ["em after U+2028", "x\u2028*em*\u2028y"], ["em after VT", "x\u000b*em*"], ["em beside word chars", "a*b*c *d*e f*g*"], ["em across letters", "\u00e9*b*\u00e9"],
  ["bold in code", "**a `b` c**"], ["code with marks", "`**x**` and **y**"], ["private use in text", "x\ue000`y`\uf8ff"], ["many codes", Array.from({ length: 30 }, (_, i) => `\`c${i}\``).join(" ")],
  ["escaped marks", "\\*a\\* \\[b\\] \\\\ \\q"], ["entities", "&lt;&amp;lt;&gt; &amp;gt;"], ["slack", "<@U1|a> <@U2> <#C1|c> <!here> <!channel|x> <!subteam^S1>"], ["urls", "see https://a.b/c?d=(e) and (https://f.g/h)."],
  // (a letter or mark that joins the character before it: Foundation's default compares by composed characters, JavaScript by units)
  ["mark after a paragraph break", "summary\n\n\u0300detail"], ["variation selector after a paragraph break", "summary\n\n\ufe0fdetail"], ["voiced mark after a paragraph break", "summary\n\n\u3099detail"],
  ["mark after an entity", "&lt;\u0300 &gt;\u0300 &amp;\u0300"], ["mark after a cell bar", "| a|\u0300b |"], ["mark after a bar in a line", "a|\u0300b"], ["mark before a line break", "a\u0300\n- b\u0300\n\u0300c"],
  ["mark joins a bar's cells", "|\u0300| x |\u0300 y |"], ["mark after the underscore of a name", "snake_\u0300case"],
  ["list of items", "- a\n- b\n  - c\n1. d"], ["heading and quote", "# t\n> q\n>> r\ntext"], ["non-breaking spaces", "a\u00a0\u00a0b\u3000c\u2003d"], ["empty after marks", "```\n```"], ["rule only", "---"],
]) {
  // (the words the code says come before the text, so a rule of a line's start is tried on a later line too)
  trap(name + " (failed)", "failed", FAILED_WHY(why));
  trap(name + " (block)", "block", FAILED_WHY(why), "ja");
  trap(name + " (a line later)", "block", FAILED_WHY("t\n" + why), "ko");
}
// (a language or an origin whose letters a mark follows)
for (const lang of ["ja-\u0300", "ko-\u0300x", "zh-hans\u0300", "zh-hant\u0300", "zh-tw-\u0300", "zh\u0300", "ja\u0300", "zh_\u0300tw"]) trap(`language ${JSON.stringify(lang)}`, "failed", FAILED_WHY("still.fail"), lang);
for (const origin of ["https://app.\u0300monoid.build", "https://x.monoid.build\u0300", "https://\u0300@app.monoid.build", "https://[\u0300::1]/x", "https://a.monoid.\u0300zone"]) trap(`origin ${JSON.stringify(origin)}`, "failed", FAILED_WHY("still.fail and stillfail"), "en", origin);
trap("paragraph split on blank line", "failed", FAILED_WHY("first\n\nsecond"));
trap("paragraph split on three newlines", "failed", FAILED_WHY("first\n\n\nsecond"));
trap("paragraph split after spaces", "failed", FAILED_WHY("  first  \n\nsecond"));
trap("paragraph split on CR", "failed", FAILED_WHY("first\r\n\r\nsecond"));
trap("block keeps paragraphs", "block", FAILED_WHY("first\n\nsecond"));
trap("monoid brand in text is not changed", "failed", FAILED_WHY("still.fail and stillfail"), "en", "https://app.monoid.build");
trap("plural n with NBSP", "failed", '{"key":"station.notice.draining","args":{"n":" 1 ","what":"x"}}');
for (const [name, k] of [["numbers", 1e21], ["tiny", 1e-7]]) {
  trap(`number ${name}`, "failed", ser({ key: "station.notice.failedWhy", args: { why: new Raw(JSON.stringify(k)) } }));
}
for (const t of NUMBERS) trap(`number ${t}`, "failed", ser({ key: "station.notice.failedWhy", args: { why: new Raw(t) } }));
const cases = traps.map((t) => ({ ...t }));
while (cases.length < n) {
  const kind = pick(["failed", "failed", "block", "block", "block", "failed", "message", "done", "billed", ""]);
  cases.push({ name: `random ${cases.length}`, kind, code: made(), lang: pick(LOCALES), origin: pick(ORIGINS) });
}
cases.length = n;
for (const c of cases) c.want = pushBody(c.kind, c.code, words[langOf(c.lang)], langOf(c.lang), c.origin);
const said = cases.filter((c) => c.want !== null).length;
// (a corpus that says nothing, or nothing but, tests nothing)
if (said < n * 0.4 || said > n * 0.97) {
  console.error(`ios-notify-corpus: ${said} of ${n} say something: the generator no longer makes a mix`);
  process.exit(1);
}
// Number::toString: every power of two a double has (where the doubles to either side lie at unequal distances, the
// nearest decimal of the fewest digits may not read back), and random doubles (bits as hex, and String(d)).
const bitsOf = new DataView(new ArrayBuffer(8));
const hexOf = (d) => {
  bitsOf.setFloat64(0, d);
  return bitsOf.getBigUint64(0).toString(16).padStart(16, "0");
};
const fromBits = (b) => {
  bitsOf.setBigUint64(0, b);
  return bitsOf.getFloat64(0);
};
const numbers = [];
for (let e = -1074; e <= 1023; e++) {
  const d = e >= -1022 ? fromBits(BigInt(e + 1023) << 52n) : fromBits(1n << BigInt(e + 1074));
  numbers.push([hexOf(d), String(d)]);
}
for (let i = 0; i < 3000; i++) {
  const d = fromBits((BigInt(int(65536)) << 48n) | (BigInt(int(65536)) << 32n) | (BigInt(int(65536)) << 16n) | BigInt(int(65536)));
  if (Number.isFinite(d)) numbers.push([hexOf(d), String(d)]);
}
process.stdout.write(JSON.stringify({ about: "ios-notify-corpus.mjs", seed, n, cases, numbers }));
