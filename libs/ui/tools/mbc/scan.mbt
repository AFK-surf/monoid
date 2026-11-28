// The passes over C text csplit makes, each written out as the regular expression it was (kept as comments: the
// comments) matched: the same matches, so the same files.

///|
/// The same with re.S, where a plain character is not a newline: "(?:\\.|[^"\\\n])*"
fn lit_end(t : BytesView, p : Int) -> Int {
  let n = t.length()
  let q = t[p]
  let mut k = p + 1
  while k < n {
    let c = t[k]
    if c == b'\\' {
      if k + 1 < n {
        k += 2
        continue
      }
      return -1
    }
    if c == q {
      return k + 1
    }
    if c == b'\n' {
      return -1
    }
    k += 1
  }
  -1
}

///|
fn eol(t : BytesView, p : Int) -> Int {
  let k = find_byte(t, b'\n', p)
  if k < 0 {
    t.length()
  } else {
    k
  }
}


///|
/// `out` (made for it alone, of the text's length: what blank and top_level make) as the text it is, not copied
fn made_text(out : FixedArray[Byte]) -> Bytes {
  out.unsafe_reinterpret_as_bytes()
}

///|
/// `text` with its comments, directives and what is inside its literals replaced by spaces (positions kept):
/// /\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|^[ \t]*#[^\n]* (re.S, re.M)
fn blank(t : BytesView) -> Bytes {
  let out : FixedArray[Byte] = FixedArray::make(t.length(), b'\x00')
  c_blank(t.data(), t.start_offset(), t.length(), out)
  made_text(out)
}

///|
/// Where each line starts (str.splitlines(keepends=True)'s line breaks), and the text's end last
fn line_starts(t : Bytes) -> FixedArray[Int] {
  c_line_starts_arr(t)
}

///|
/// The identifier (IDENT) that ends t[0:j] before whitespace (re.search(IDENT + r'\s*$')), as (start, end), or
/// (-1, -1): the run of identifier characters there from its first that may start one. `lo`: not before it.
fn last_ident(t : BytesView, j : Int, lo : Int) -> (Int, Int) {
  let mut e = j
  // ($ before a last newline, \s* the rest)
  while e > lo && is_space(t[e - 1]) {
    e -= 1
  }
  let mut s = e
  while s > lo && is_ident(t[s - 1]) {
    s -= 1
  }
  let mut k = s
  while k < e && !is_start(t[k]) {
    k += 1
  }
  if k >= e {
    (-1, -1)
  } else {
    (k, e)
  }
}

///|
/// The end of the run of identifier characters from i
fn ident_end(t : BytesView, i : Int) -> Int {
  let base = t.start_offset()
  c_ident_end(t.data(), base + i, base + t.length()) - base
}

///|
/// An IDENT at i: its end, or -1
fn ident_at(t : BytesView, i : Int) -> Int {
  if i < t.length() && is_start(t[i]) {
    ident_end(t, i)
  } else {
    -1
  }
}

///|
/// A word `w` at i followed by \b (re.match(w + r'\b')): the end, or -1
fn word_at(t : BytesView, i : Int, w : Bytes) -> Int {
  if starts_at(t, i, w) && boundary(t, i + w.length()) {
    i + w.length()
  } else {
    -1
  }
}

///|
/// A directive's name (re.match(r'#\s*(a|b|…)\b', d)): one of `names`
fn directive_is(d : BytesView, names : Array[Bytes]) -> Bool {
  if d.length() == 0 || d[0] != b'#' {
    return false
  }
  let i = lskip(d, 1)
  for w in names {
    if word_at(d, i, w) >= 0 {
      return true
    }
  }
  false
}

///|
/// struct|union|enum followed by \s+ at i: where what follows starts, or -1. `kws`: which of them.
fn tag_kw(t : BytesView, i : Int, kws : Array[Bytes]) -> Int {
  for w in kws {
    if starts_at(t, i, w) {
      let k = i + w.length()
      let e = lskip(t, k)
      if e > k {
        return e
      }
    }
  }
  -1
}

///|
let kw_sue : Array[Bytes] = [b"struct", b"union", b"enum"]

///|
/// A comment or literal at p as SCAN sees them: its end, or -1
fn skip_comment_lit(t : BytesView, p : Int) -> Int {
  let c = t[p]
  let n = t.length()
  if c == b'/' && p + 1 < n {
    if t[p + 1] == b'/' {
      return eol(t, p)
    }
    if t[p + 1] == b'*' {
      let e = find(t, b"*/", p + 2)
      return if e >= 0 { e + 2 } else { -1 }
    }
    return -1
  }
  if c == b'"' || c == b'\'' {
    return lit_end(t, p)
  }
  -1
}

///|
/// The identifiers outside comments and literals, as SCAN finds them:
/// //[^\n]*|/\*.*?\*/|"…"|'…'|([A-Za-z_$][A-Za-z0-9_$]*)|\d[A-Za-z0-9_.]*  (re.S)
/// `f` gets each one's start, end and hash_range.
fn scan(t : BytesView, f : (Int, Int, Int) -> Unit) -> Unit {
  let n = t.length()
  let mut p = 0
  while p < n {
    let c = t[p]
    if c == b'/' || c == b'"' || c == b'\'' {
      let e = skip_comment_lit(t, p)
      p = if e >= 0 { e } else { p + 1 }
    } else if is_start(c) {
      let e = ident_end(t, p)
      f(p, e, hash_range(t, p, e))
      p = e
    } else if is_digit(c) {
      let mut e = p + 1
      while e < n && (is_ident(t[e]) || t[e] == b'.') && t[e] != b'$' {
        e += 1
      }
      p = e
    } else {
      p += 1
    }
  }
}

///|
fn idents(t : BytesView) -> BSet {
  let s = BSet::new()
  scan(t, fn(i, j, h) { s.add_hashed(t, i, j, h) })
  s
}

///|
/// Never a local: the runtime's names, and moonc's own but _M0L's (a global named like a temporary, sf's `space_5` as
/// _M0FP29stillfail2sf8space__5, was taken for a local, and moonbit_init's pieces from its first use to its last
/// one, 437 runs of 478, were one piece: a 3.4 MB function compiled again whatever changed in it, 14-23 s of every
/// Windows build on the runner, 2026-10-24)
let local_not : Array[Bytes] = [b"moonbit", b"Moonbit", b"MOONBIT", b"_M0"]

///|
/// LOCAL: _M0L[A-Za-z0-9_$]*\d$|(?!moonbit|Moonbit|MOONBIT|_M0)[A-Za-z_][A-Za-z0-9_$]*_\d+$  (re.match on a name)
fn is_local(t : BytesView) -> Bool {
  let n = t.length()
  if n == 0 {
    return false
  }
  for i in 0..<n {
    if !is_ident(t[i]) {
      return false
    }
  }
  if n >= 5 && starts(t, b"_M0L") && is_digit(t[n - 1]) {
    return true
  }
  for w in local_not {
    if starts(t, w) {
      return false
    }
  }
  if !(is_start(t[0]) && t[0] != b'$') {
    return false
  }
  let mut k = n
  while k > 0 && is_digit(t[k - 1]) {
    k -= 1
  }
  k < n && k - 1 >= 1 && t[k - 1] == b'_'
}

///|
/// moonc's names and what each is renamed to, the new names in one text (as BTab's keys: what a job's process
/// writes of them it reads there, not from objects of its parent's)
struct Renames {
  tab : BTab[Int] // a name: its new name's index
  vals : FixedArray[Int] // flat copy of tab.vals for zero-copy C access
  text : Bytes // the new names one after another
  at : FixedArray[Int] // where each starts in `text`, and where the last ends
  hash : FixedArray[Int] // each one's hash_range
}

///|
fn Renames::new(names : BTab[Bytes]) -> Renames {
  let n = names.length()
  let tab : BTab[Int] = BTab::with_capacity(n)
  let vals = FixedArray::make(n, 0)
  let at = FixedArray::make(n + 1, 0)
  let hash = FixedArray::make(n, 0)
  for i in 0..<n {
    let k = names.keys[i]
    let v = names.vals[i]
    tab.put_new(k, names.hashes[i], i)
    vals[i] = i
    at[i + 1] = at[i] + v.length()
    hash[i] = hash_range(v, 0, v.length())
  }
  { tab, vals, text: concat(names.vals.map(fn(v) { v[:] })), at, hash }
}

///|
let empty_fa_int : FixedArray[Int] = []

///|
let empty_fa_byte : FixedArray[Byte] = []

///|
/// Fast C rename: `mode` bit 0 accumulates into C `g_used` (0 resets per call), bit 1 also adds to C `g_file_ids`.
fn rename_c(
  t : BytesView,
  names : Renames,
  local_ok? : BSet? = None,
  plain? : BSet? = None,
  mode? : Int = 0,
) -> Bytes {
  let (ok_slots, ok_hashes, ok_key_at, ok_bytes) = match local_ok {
    Some(ok) => (ok.t.slots, ok.t.hashes, ok.t.key_at, ok.t.bytes)
    None => (empty_fa_int, empty_fa_int, empty_fa_int, empty_fa_byte)
  }
  let (pl_slots, pl_hashes, pl_key_at, pl_bytes) = match plain {
    Some(p) => (p.t.slots, p.t.hashes, p.t.key_at, p.t.bytes)
    None => (empty_fa_int, empty_fa_int, empty_fa_int, empty_fa_byte)
  }
  c_rename_text(
    t.data(),
    t.start_offset(),
    t.length(),
    names.tab.slots,
    names.tab.hashes,
    names.tab.key_at,
    names.tab.bytes,
    names.vals,
    names.text,
    names.at,
    names.hash,
    ok_slots,
    ok_hashes,
    ok_key_at,
    ok_bytes,
    pl_slots,
    pl_hashes,
    pl_key_at,
    pl_bytes,
    mode,
  )
}

///|
/// rename returning (renamed text, packed used identifiers).
fn rename_packed(
  t : BytesView,
  names : Renames,
  local_ok? : BSet? = None,
  plain? : BSet? = None,
  add_file_ids? : Bool = false,
) -> (Bytes, Bytes) {
  let mode = if add_file_ids { 2 } else { 0 }
  let out = rename_c(t, names, local_ok~, plain~, mode~)
  (out, c_used_finish())
}
