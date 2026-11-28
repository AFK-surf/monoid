// split_stable's regular expressions, each matched as Python's re did (its pattern above it).

///|
/// \s*\* at i
fn star_after(t : BytesView, i : Int) -> Bool {
  let k = lskip(t, i)
  k < t.length() && t[k] == b'*'
}

///|
/// TAG.findall: \b(?:struct|union|enum)\s+(IDENT)
fn tag_findall(t : BytesView) -> Array[Bytes] {
  let raw = c_tag_findall(t.data(), t.start_offset(), t.length())
  let out : Array[Bytes] = []
  let mut i = 0
  while i < raw.length() {
    out.push(t[raw[i]:raw[i + 1]].to_owned())
    i += 2
  }
  out
}

///|
/// BY_VALUE.findall (a member of a struct type that is not a pointer to it):
/// \b(?:struct|union|enum)\s+(IDENT)\b(?!\s*\*)
fn by_value_all(t : BytesView) -> Array[Bytes] {
  let raw = c_by_value_all(t.data(), t.start_offset(), t.length())
  let out : Array[Bytes] = []
  let mut i = 0
  while i < raw.length() {
    out.push(t[raw[i]:raw[i + 1]].to_owned())
    i += 2
  }
  out
}

///|
/// DECL_VAR.finditer, a variable of a struct type or a pointer to one where it is declared:
/// \b(?:struct|union)\s+(IDENT)\s*(\**)\s*(IDENT)\s*(?=[;,)=\[])  as (name, type, pointers)
fn decl_vars(t : BytesView) -> Array[(Bytes, Bytes, Int)] {
  let raw = c_decl_vars(t.data(), t.start_offset(), t.length())
  let out : Array[(Bytes, Bytes, Int)] = []
  let mut i = 0
  while i < raw.length() {
    out.push((t[raw[i]:raw[i + 1]].to_owned(), t[raw[i + 2]:raw[i + 3]].to_owned(), raw[i + 4]))
    i += 5
  }
  out
}

///|
/// LAYOUT_RE: (Moonbit_make_regular_object_header\(\s*MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED\s*,\s*)(\d+)(\s*,)
/// each as (the number's start, its end, the match's end)
fn layout_matches(t : BytesView) -> Array[(Int, Int, Int)] {
  let raw = c_layout_matches(t.data(), t.start_offset(), t.length())
  let out : Array[(Int, Int, Int)] = []
  let mut i = 0
  while i < raw.length() {
    out.push((raw[i], raw[i + 1], raw[i + 2]))
    i += 3
  }
  out
}

///|
fn parse_int(t : BytesView) -> Int {
  let mut v = 0
  for i in 0..<t.length() {
    if v < 100000000 {
      v = v * 10 + (t[i] - b'0').to_int()
    }
  }
  v
}

///|
/// LINE_FILE.search: ^\s*#\s*line\s+\d+\s+"([^"]*)"  (re.M)
fn line_file(t : BytesView) -> Bytes? {
  let n = t.length()
  let mut p = 0
  while p <= n {
    let q = lskip(t, p)
    if q < n && t[q] == b'#' {
      let a = lskip(t, q + 1)
      if starts_at(t, a, b"line") {
        let c = lskip(t, a + 4)
        if c > a + 4 {
          let mut d = c
          while d < n && is_digit(t[d]) {
            d += 1
          }
          if d > c {
            let e = lskip(t, d)
            if e > d && e < n && t[e] == b'"' {
              let close = find_byte(t, b'"', e + 1)
              if close >= 0 {
                return Some(t[e + 1:close].to_owned())
              }
            }
          }
        }
      }
    }
    // (the next line's start past q: those before it come to the same q)
    let nl = find_byte(t, b'\n', q)
    if nl < 0 {
      break
    }
    p = nl + 1
  }
  None
}

///|
/// LINE_DIRECTIVE removed: ^[ \t]*#[ \t]*line\b[^\n]*\n  (re.M)
fn drop_line_directives(t : Bytes) -> Bytes {
  let n = t.length()
  let buf = Buffer(capacity=n)
  let mut p = 0
  while p < n {
    let e = eol(t, p)
    let mut k = p
    while k < e && (t[k] == b' ' || t[k] == b'\t') {
      k += 1
    }
    let mut drop = false
    if k < e && t[k] == b'#' && e < n {
      k += 1
      while k < e && (t[k] == b' ' || t[k] == b'\t') {
        k += 1
      }
      drop = word_at(t[0:e], k, b"line") >= 0
    }
    if !drop {
      buf.write_bytesview(t[p:imin(e + 1, n)])
    }
    p = e + 1
  }
  buf.to_bytes()
}

///|
/// INIT_DECL.match, a local's declaration (its name):
/// \s*(?:const\s+)?(?:struct\s+|union\s+|enum\s+)?IDENT(?:\s*\*\s*|\s+)(?:\*\s*)*(IDENT)\s*;\s*$
fn init_decl(t : BytesView) -> Bytes? {
  let n = t.length()
  let i0 = lskip(t, 0)
  // A jump/return followed by a local-looking name has the same two-word shape as a declaration. It must stay
  // among the statements: hoisting a goto to the declarations skips the initialisation before its label.
  if word_at(t, i0, b"goto") >= 0 || word_at(t, i0, b"return") >= 0 {
    return None
  }
  for use_const in [true, false] {
    let mut i = i0
    if use_const {
      if !starts_at(t, i, b"const") {
        continue
      }
      let j = lskip(t, i + 5)
      if j == i + 5 {
        continue
      }
      i = j
    }
    for use_kw in [true, false] {
      let mut k = i
      if use_kw {
        let kk = tag_kw(t, k, kw_sue)
        if kk < 0 {
          continue
        }
        k = kk
      }
      let e = ident_at(t, k)
      if e < 0 {
        continue
      }
      let mut q = lskip(t, e)
      if q < n && t[q] == b'*' {
        q = lskip(t, q + 1)
      } else if q == e {
        continue
      }
      while q < n && t[q] == b'*' {
        q = lskip(t, q + 1)
      }
      let e2 = ident_at(t, q)
      if e2 < 0 {
        continue
      }
      let r = lskip(t, e2)
      if r < n && t[r] == b';' && lskip(t, r + 1) == n {
        return Some(t[q:e2].to_owned())
      }
    }
  }
  None
}

///|
/// INIT_OWNER.match: \s*(?:Moonbit_object_header\s*\(\s*)?(_M0F[A-Za-z0-9_$]*)
fn init_owner(t : BytesView) -> Bytes? {
  let n = t.length()
  let i = lskip(t, 0)
  let w = b"Moonbit_object_header"
  if starts_at(t, i, w) {
    let j = lskip(t, i + w.length())
    if j < n && t[j] == b'(' {
      let k = lskip(t, j + 1)
      if starts_at(t, k, b"_M0F") {
        return Some(t[k:ident_end(t, k + 4)].to_owned())
      }
    }
  }
  if starts_at(t, i, b"_M0F") {
    return Some(t[i:ident_end(t, i + 4)].to_owned())
  }
  None
}

///|
/// FWD.match: \s*(?:struct|union|enum)\s+IDENT\s*;\s*$
fn is_fwd(t : BytesView) -> Bool {
  let n = t.length()
  let j = tag_kw(t, lskip(t, 0), kw_sue)
  if j < 0 {
    return false
  }
  let e = ident_at(t, j)
  if e < 0 {
    return false
  }
  let k = lskip(t, e)
  k < n && t[k] == b';' && lskip(t, k + 1) == n
}

///|
/// (IDENT)\s*;\s*$ searched, from `lo` on: the name before the last `;`
fn ident_before_semi(t : BytesView, lo : Int) -> Bytes? {
  let k = rskip(t, t.length())
  if !(k > lo && t[k - 1] == b';') {
    return None
  }
  let (s, e) = last_ident(t, k - 1, lo)
  if s < 0 {
    None
  } else {
    Some(t[s:e].to_owned())
  }
}

///|
/// \s*typedef\b.*?(IDENT)\s*;\s*$ (re.S): what a typedef names
fn typedef_name(t : BytesView) -> Bytes? {
  let te = word_at(t, lskip(t, 0), b"typedef")
  if te < 0 {
    return None
  }
  ident_before_semi(t, te)
}

///|
/// \s*(?:struct|union|enum)\s+(IDENT)
fn tag_name(t : BytesView) -> Bytes? {
  let j = tag_kw(t, lskip(t, 0), kw_sue)
  if j < 0 {
    return None
  }
  let e = ident_at(t, j)
  if e < 0 {
    None
  } else {
    Some(t[j:e].to_owned())
  }
}

///|
/// #\s*define\s+(IDENT)
fn define_name(d : BytesView) -> Bytes? {
  if d.length() == 0 || d[0] != b'#' {
    return None
  }
  let i = lskip(d, 1)
  if !starts_at(d, i, b"define") {
    return None
  }
  let k = lskip(d, i + 6)
  if k == i + 6 {
    return None
  }
  let e = ident_at(d, k)
  if e < 0 {
    None
  } else {
    Some(d[k:e].to_owned())
  }
}

///|
/// \bNAME\b(?!\s*\*) searched
fn named_not_ptr(t : BytesView, name : Bytes) -> Bool {
  let mut p = 0
  while true {
    let s = find(t, name, p)
    if s < 0 {
      return false
    }
    let e = s + name.length()
    if boundary(t, s) && boundary(t, e) && !star_after(t, e) {
      return true
    }
    p = s + 1
  }
  false
}

///|
/// FN_TYPE.sub: \b(_M0TW[A-Za-z0-9_$]*)\b, each replaced by f's answer
fn fn_type_sub(t : BytesView, f : (Bytes) -> Bytes) -> Bytes {
  let n = t.length()
  let buf = Buffer(capacity=n)
  let mut last = 0
  let mut p = 0
  while true {
    let s = find(t, b"_M0TW", p)
    if s < 0 {
      break
    }
    if boundary(t, s) {
      let e = ident_end(t, s + 5)
      let mut l = e
      let mut found = -1
      while l >= s + 5 {
        if boundary(t, l) {
          found = l
          break
        }
        l -= 1
      }
      if found >= 0 {
        buf.write_bytesview(t[last:s])
        buf.write_bytesview(f(t[s:found].to_owned()))
        last = found
        p = found
        continue
      }
    }
    p = s + 1
  }
  buf.write_bytesview(t[last:])
  buf.to_bytes()
}

///|
/// re.sub(r'[^A-Za-z0-9]+', '_', pkg).strip('_') or 'main'
fn unit_label(pkg : Bytes) -> Bytes {
  let buf = Buffer()
  let mut gap = false
  let mut wrote = 0
  for i in 0..<pkg.length() {
    let c = pkg[i]
    if (c >= b'a' && c <= b'z') || (c >= b'A' && c <= b'Z') || is_digit(c) {
      if gap && wrote > 0 {
        buf.write_byte(b'_')
      }
      gap = false
      wrote += 1
      buf.write_byte(c)
    } else {
      gap = true
    }
  }
  let t = buf.to_bytes()
  // (leading and trailing underscores: none written; a name's own underscores inside are not alphanumeric either)
  let mut a = 0
  while a < t.length() && t[a] == b'_' {
    a += 1
  }
  let r = sub(t, a, t.length())
  if r.length() == 0 {
    b"main"
  } else {
    r
  }
}

///|
/// re.sub(r'\s+', ' ', w)
fn collapse_space(t : BytesView) -> Bytes {
  let buf = Buffer()
  let mut i = 0
  let n = t.length()
  while i < n {
    if is_space(t[i]) {
      while i < n && is_space(t[i]) {
        i += 1
      }
      buf.write_byte(b' ')
    } else {
      buf.write_byte(t[i])
      i += 1
    }
  }
  buf.to_bytes()
}

///|
/// A function's text with its lines as moonc broke them joined (a directive and what ends in a // comment keep
/// theirs): moonc breaks a line by its length, which its made-up names' lengths changed.
fn flatten(t : Bytes) -> BytesView {
  c_flatten(t, 0, t.length())[:]
}
