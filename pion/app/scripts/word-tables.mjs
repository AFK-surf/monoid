// The word tables of the app's packages (src/words_tables.pion) as they are written: read by gen-carried.mjs, which
// writes them, and by web-words.mjs, which makes the web's files of them. It reads nothing but them, so a sparse checkout
// that builds the web without the catalog can.

export const PACKAGES = ["packages/sfbase", "packages/settings"];

/** Where a package's tables are, from the app's directory. */
export const tablesOf = (pkg) => `${pkg}/src/words_tables.pion`;

const [QUOTE, BACKSLASH] = [34, 92];

// a Pion string literal's body (from just after its opening quote): [text, index after its closing quote]
export function unquote(s, i) {
  let out = "";
  for (;;) {
    const from = i;
    let c = s.charCodeAt(i);
    while (c !== QUOTE && c !== BACKSLASH && i < s.length) c = s.charCodeAt(++i);
    if (i >= s.length) throw new Error("a string literal not closed");
    if (i > from) out += s.slice(from, i);
    if (c === QUOTE) return [out, i + 1];
    const e = s[i + 1];
    if (e === "u" && s[i + 2] === "{") {
      const end = s.indexOf("}", i);
      out += String.fromCodePoint(parseInt(s.slice(i + 3, end), 16));
      i = end + 1;
    } else {
      out += { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"' }[e] ?? (() => { throw new Error(`escape \\${e}`); })();
      i += 2;
    }
  }
}

// A table (`let <ident> : String =`, then each entry's line `"<entry>\u{1e}" +`, then a line `""`): `at` its
// declaration's line (-1: none), `end` its `""` line (-1: none after it but entry lines), `entries` each line's entry,
// undefined where a line between is not one entry so (`bad`: the first such line).
const ENTRY_END = '\\u{1e}" +';
export const tableAt = (ls, ident, decode = true) => {
  const at = ls.indexOf(`let ${ident} : String =`);
  if (at < 0) return { at, end: -1 };
  let end = at + 1;
  while (end < ls.length && ls[end] !== '""' && ls[end].startsWith('"')) end++;
  if (ls[end] !== '""') return { at, end: -1 };
  if (!decode) return { at, end };
  return readEntries(ls, at, end);
};
// A packed table needs decoding only for the diagnostic when its text differs.
export function readEntries(ls, at, end) {
  const entries = [];
  for (let i = at + 1; i < end; i++) {
    const l = ls[i];
    let entry;
    if (l.endsWith(ENTRY_END)) {
      try {
        const [text, after] = unquote(l, 1);
        if (after === l.length - 2 && text.endsWith("\u{1e}") && !text.slice(0, -1).includes("\u{1e}")) entry = text.slice(0, -1);
      } catch {}
    }
    if (entry === undefined) return { at, end, bad: i };
    entries.push(entry);
  }
  return { at, end, entries };
}
