// Tokens of Pion, C and Rust sources, for the checks that read code rather than text (scripts/station-pion-sync.ts,
// scripts/test-sleeps.ts): comments gone, whitespace only between tokens (a C line spliced by `\` too), each string,
// char or raw string one literal token kept byte for byte (its whitespace is its own), each run of word characters one
// word, and each other character a token of its own (so `f(x)` and `f( x )` are the same code).
// - C: `//` and `/* */` comments, `"…"` and `'…'` literals, neither spanning a line.
// - Pion (its SPEC.md, Lexical Elements): `//` comments only (a `/*` is code), `"…"` with `\{…}` interpolations
//   holding code and strings of their own, `'…'` and `b'…'` chars, `#|` raw strings to the line's end; no literal
//   spans a line.
// - Rust: `//` and nested `/* */` comments, `"…"` (spanning lines), `r#"…"#` raw strings, `b`/`c`/`br` prefixes,
//   `'c'` chars, a lifetime's `'a` left as code.
export type Lang = "pion" | "c" | "rust";
export type Token = { text: string; line: number; kind: "word" | "lit" | "punct" };

export function lex(text: string, lang: Lang): Token[] {
  const out: Token[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  const push = (from: number, kind: Token["kind"], startLine: number) => out.push({ text: text.slice(from, i).replace(/\r$/, ""), line: startLine, kind });
  const step = () => { if (text[i] === "\n") line++; i++; };
  /// A quoted literal from `i` (its opening quote) to its closing quote, or the line's end where literals end there.
  const quoted = (q: string) => {
    step();
    while (i < n && text[i] !== q) {
      if (text[i] === "\n" && lang !== "rust") return;
      if (text[i] === "\\") {
        if (lang === "pion" && q === '"' && text[i + 1] === "{") {
          i += 2;
          let depth = 1;
          while (i < n && depth > 0 && text[i] !== "\n") {
            const c = text[i]!;
            if (c === '"' || c === "'") { quoted(c); continue; }
            if (c === "{") depth++;
            else if (c === "}") depth--;
            i++;
          }
          continue;
        }
        step();
        if (i < n) step();
        continue;
      }
      step();
    }
    if (i < n) step();
  };
  while (i < n) {
    const c = text[i]!;
    const at = i;
    const atLine = line;
    if (c === "\\" && lang === "c" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) { while (text[i] !== "\n") i++; step(); continue; }
    if (/\s/.test(c)) { step(); continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; continue; }
    if (c === "/" && text[i + 1] === "*" && lang !== "pion") {
      let depth = 0;
      while (i < n) {
        if (text[i] === "/" && text[i + 1] === "*") { depth++; i += 2; continue; }
        if (text[i] === "*" && text[i + 1] === "/") { depth--; i += 2; if (depth === 0 || lang === "c") break; continue; }
        step();
      }
      continue;
    }
    if (lang === "pion" && c === "#" && text[i + 1] === "|") { while (i < n && text[i] !== "\n") i++; push(at, "lit", atLine); continue; }
    if (lang === "rust" && /[rbc]/.test(c) && !/\w/.test(text[i - 1] ?? "")) {
      const m = /^(b|c)?r(#*)"/.exec(text.slice(i, i + 260));
      if (m) {
        const close = `"${m[2]}`;
        i += m[0].length;
        while (i < n && !text.startsWith(close, i)) step();
        i = Math.min(n, i + close.length);
        push(at, "lit", atLine);
        continue;
      }
      if ((c === "b" || c === "c") && (text[i + 1] === '"' || (c === "b" && text[i + 1] === "'"))) { i++; quoted(text[i]!); push(at, "lit", atLine); continue; }
    }
    if (lang === "pion" && c === "b" && text[i + 1] === "'" && !/\w/.test(text[i - 1] ?? "")) { i++; quoted("'"); push(at, "lit", atLine); continue; }
    if (c === '"') { quoted('"'); push(at, "lit", atLine); continue; }
    if (c === "'") {
      // Rust's lifetime (`'a`, `'static`) is code; a char closes within its escape or one character.
      if (lang === "rust" && !/^'(\\(u\{[0-9a-fA-F]{1,6}\}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/u.test(text.slice(i, i + 12))) { i++; push(at, "punct", atLine); continue; }
      quoted("'");
      push(at, "lit", atLine);
      continue;
    }
    if (/\w/.test(c)) { while (i < n && /\w/.test(text[i]!)) i++; push(at, "word", atLine); continue; }
    i++;
    push(at, "punct", atLine);
  }
  return out;
}
