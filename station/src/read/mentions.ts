/// Upper bound on distinct member-mention emails collected from a single message.
export const MAX_MENTION_NOTICES = 20;

function isValidMemberEmail(raw: string): boolean {
  const m = raw.length;
  if (m < 5 || m > 200) return false;
  let at = -1;
  for (let i = 0; i < m; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 32 || c >= 127 || c === 63 || c === 35 || c === 40 || c === 41 || c === 91 || c === 92 || c === 93 || c === 34 || c === 39 || c === 44 || c === 59 || c === 60 || c === 62) return false;
    if (c === 64) {
      if (at >= 0) return false;
      at = i;
    }
  }
  if (at <= 0 || at + 3 > m) return false;
  let hasDot = false;
  let prevDot = false;
  for (let i = at + 1; i < m; i++) {
    if (raw.charCodeAt(i) === 46) {
      if (i === at + 1 || i === m - 1 || prevDot) return false;
      hasDot = true;
      prevDot = true;
    } else prevDot = false;
  }
  return hasDot;
}

/// Extracts up to `MAX_MENTION_NOTICES` deduplicated lowercased emails from `[@Name](mailto:email)` mentions,
/// skipping fenced code blocks (` ``` ` and `~~~`, incl. unclosed), inline code spans, image syntax, and backslash-escaped `\[` tokens.
/// 1:1 with `pion/station/packages/readops_chats/src/notices.pion` `member_mentions_in`.
export function memberMentionsIn(text: string, exclude: string | null = null): string[] {
  if (!text.includes("[@")) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const exLower = exclude ? exclude.toLowerCase() : null;
  const scanPlain = (chunk: string, base: number) => {
    let s = 0;
    while (s < chunk.length && out.length < MAX_MENTION_NOTICES) {
      if (chunk[s] === "[" && (base + s === 0 || text[base + s - 1] !== "!")) {
        let bs = 0;
        for (let p = base + s - 1; p >= 0 && text[p] === "\\"; p--) bs++;
        if (bs % 2 === 0 && chunk[s + 1] === "@") {
          const tLim = Math.min(s + 1 + 120, chunk.length);
          let t = s + 2;
          let ok = true;
          while (t < tLim && chunk[t] !== "]") {
            const c = chunk[t];
            if (c === "[" || c === "`" || c === "\n" || c === "\r") { ok = false; break; }
            t++;
          }
          if (ok && t > s + 2 && chunk[t] === "]" && chunk[t + 1] === "(") {
            const q = t + 2;
            if (chunk.slice(q, q + 7).toLowerCase() === "mailto:") {
              const es = q + 7;
              const eLim = Math.min(es + 200, chunk.length);
              let ee = es;
              while (ee < eLim && chunk.charCodeAt(ee) > 32 && chunk[ee] !== ")") ee++;
              if (ee < chunk.length && chunk[ee] === ")") {
                const raw = chunk.slice(es, ee);
                if (isValidMemberEmail(raw)) {
                  const email = raw.toLowerCase();
                  if (email !== exLower && !seen.has(email)) {
                    seen.add(email);
                    out.push(email);
                  }
                  s = ee + 1;
                  continue;
                }
              }
            }
          }
        }
      }
      s++;
    }
  };
  let i = 0;
  let plain = 0;
  const n = text.length;
  while (i < n && out.length < MAX_MENTION_NOTICES) {
    if (i === 0 || text[i - 1] === "\n") {
      let p = i;
      while (p < n && p - i < 3 && text[p] === " ") p++;
      if (p < n && (text[p] === "`" || text[p] === "~")) {
        const ch = text[p]!;
        let flen = 0;
        while (p + flen < n && text[p + flen] === ch) flen++;
        if (flen >= 3) {
          let q = p + flen;
          let infoOk = true;
          while (q < n && text[q] !== "\n") {
            if (ch === "`" && text[q] === "`") { infoOk = false; break; }
            q++;
          }
          if (infoOk) {
            let closed = n;
            if (q < n) {
              let e = q + 1;
              while (e < n) {
                if (e === q + 1 || text[e - 1] === "\n") {
                  let c = e;
                  while (c < n && c - e < 3 && text[c] === " ") c++;
                  let clen = 0;
                  while (c + clen < n && text[c + clen] === ch) clen++;
                  if (clen >= flen) {
                    let r = c + clen;
                    while (r < n && (text[r] === " " || text[r] === "\t")) r++;
                    if (r === n || text[r] === "\n") { closed = r; break; }
                  }
                }
                e++;
              }
            }
            if (i > plain) scanPlain(text.slice(plain, i), plain);
            i = closed;
            plain = closed;
            continue;
          }
        }
      }
    }
    if (text[i] === "`" && (i === 0 || text[i - 1] !== "`")) {
      let ticks = 0;
      while (i + ticks < n && text[i + ticks] === "`") ticks++;
      let e = i + ticks + 1;
      let closed = -1;
      while (e + ticks <= n) {
        if (text[e - 1] === "\n") break;
        if (text[e - 1] !== "`" && text.startsWith("`".repeat(ticks), e) && (e + ticks === n || text[e + ticks] !== "`")) {
          closed = e + ticks;
          break;
        }
        e++;
      }
      if (closed >= 0) {
        if (i > plain) scanPlain(text.slice(plain, i), plain);
        i = closed;
        plain = closed;
        continue;
      }
    }
    i++;
  }
  if (plain < n && out.length < MAX_MENTION_NOTICES) scanPlain(text.slice(plain, n), plain);
  return out;
}
