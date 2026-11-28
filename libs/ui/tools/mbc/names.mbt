// The stable split's names: moonc numbers what it makes up across the whole program (locals, labels, anonymous
// functions and their types, constructors' objects); the stable split names them by what they are instead.

///|
/// The part of a name that says what it names (a string literal's, a layout's): 64 bits of its content's SHA-1.
fn content_hash(t : BytesView) -> Bytes {
  if same_hash.val {
    return b"0"
  }
  sha1_hex(t, 16)
}

///|
/// (a test's: every content the same hash, to see them named apart)
let same_hash : Ref[Bool] = { val: false }

///|
/// {content: name}, each named by its content_hash; contents whose hashes are the same numbered apart in the order
/// of their text.
fn by_content(contents : Array[Bytes], prefix : Bytes) -> BTab[Bytes] {
  let groups : BTab[Array[Bytes]] = BTab::with_capacity(imax(16, contents.length()))
  let seen = BSet::with_capacity(imax(16, contents.length()))
  for c in contents {
    let ch = hash_range(c, 0, c.length())
    if seen.t.find_hashed(c, 0, c.length(), ch) >= 0 {
      continue
    }
    seen.t.put_new(c, ch, ())
    let h = content_hash(c)
    let gi = groups.find(h)
    if gi >= 0 {
      groups.vals[gi].push(c)
    } else {
      groups.set(h, [c])
    }
  }
  let out : BTab[Bytes] = BTab::with_capacity(imax(16, seen.size()))
  for gi, h in groups.keys {
    let cs = groups.vals[gi]
    let ordered = if cs.length() > 1 { sort_bytes(cs) } else { cs }
    for k, c in ordered {
      out.set(c, cat([prefix, h, if k > 0 { cat([b"_", bint(k)]) } else { b"" }]))
    }
  }
  out
}

///|
fn fn_type_key(
  n : Bytes,
  defs : BTab[Bytes],
  keys : BTab[Bytes],
  stack : Array[Bytes],
  cyclic : BSet,
) -> Bytes {
  match keys.get(n) {
    Some(k) => {
      if cyclic.has(n) {
        cyclic.add_all(BSet::of(stack))
      }
      return k
    }
    None => ()
  }
  if stack.contains(n) {
    // (a key made through a cycle stands for more than one type: every type on the way to it is kept apart)
    cyclic.add_all(BSet::of(stack))
    return b"cycle"
  }
  stack.push(n)
  let t = fn_type_sub(defs.get(n).unwrap(), fn(m) {
    if m == n {
      b"self"
    } else if defs.contains(m) {
      fn_type_key(m, defs, keys, stack, cyclic)
    } else {
      m
    }
  })
  let _ = stack.pop()
  let k = content_hash(t)
  keys.set(n, k)
  k
}

///|
/// {name: its stable name} for moonc's function types (struct _M0TW…), by their definitions (in moonc's order).
/// Types whose definitions are the same (each other type they name taken as its own definition) are one type: one
/// name, its definition once (stable.mbt keeps a declaration once). Numbered apart in moonc's order, as they were, a
/// type new anywhere in the program moved the numbers of the same ones after it, and with them the text of every
/// unit that named one: an app's change of 20 files of its own made 666 of 1116 units new (main db433ae9 against
/// 7aba69f6, 2026-11-16), compiled again on every runner. Only those whose key went through a cycle (where "cycle"
/// stands for a type it does not say) are kept apart, numbered as before.
fn fn_type_names(defs : BTab[Bytes]) -> BTab[Bytes] {
  let keys : BTab[Bytes] = BTab::with_capacity(imax(16, defs.length()))
  let cyclic = BSet::new()
  for n in defs.keys {
    let _ = fn_type_key(n, defs, keys, [], cyclic)
  }
  let ns = defs.keys.copy()
  let named = by_content(sort_bytes(ns).map(fn(n) { keys.get(n).unwrap() }), b"_Mw")
  let order = stable_sort(ns, fn(a, b) {
    let c = bcmp(keys.get(a).unwrap(), keys.get(b).unwrap())
    if c != 0 {
      c
    } else {
      bcmp(a, b)
    }
  })
  let out : BTab[Bytes] = BTab::with_capacity(imax(16, ns.length()))
  let seen : BTab[Int] = BTab::new()
  for n in order {
    let w = named.get(keys.get(n).unwrap()).unwrap()
    if !cyclic.has(n) {
      out.set(n, w)
      continue
    }
    let c = seen.get_or_default(w, 0) + 1
    seen.set(w, c)
    out.set(n, cat([w, b"_c", bint(c)]))
  }
  out
}

///|
/// A name's digit-collapsed stem: re.sub(r'\d+', '#', name) without allocating digit slices
fn digits_stem_only(name : Bytes) -> Bytes {
  let n = name.length()
  let out : FixedArray[Byte] = FixedArray::make(n, b'\x00')
  let mut w = 0
  let mut i = 0
  while i < n {
    if is_digit(name[i]) {
      while i < n && is_digit(name[i]) {
        i += 1
      }
      out[w] = b'#'
      w += 1
    } else {
      out[w] = name[i]
      w += 1
      i += 1
    }
  }
  if w == n {
    made_text(out)
  } else {
    made_text(out)[0:w].to_owned()
  }
}

///|
/// A name's digit runs (used only when a stem group has > 1 member)
fn digits_nums(name : Bytes) -> Array[Bytes] {
  let n = name.length()
  let nums = []
  let mut i = 0
  while i < n {
    if is_digit(name[i]) {
      let s = i
      while i < n && is_digit(name[i]) {
        i += 1
      }
      nums.push(sub(name, s, i))
    } else {
      i += 1
    }
  }
  nums
}

///|
/// Fast single-pass '#' -> '0' replacement for stem -> flat
fn stem_to_flat(stem : Bytes) -> Bytes {
  let n = stem.length()
  let out : FixedArray[Byte] = FixedArray::make(n, b'\x00')
  for i in 0..<n {
    let c = stem[i]
    out[i] = if c == b'#' { b'0' } else { c }
  }
  made_text(out)
}

///|
/// Two numbers written in digits, as ints
fn num_cmp(a : Bytes, b : Bytes) -> Int {
  let mut i = 0
  while i < a.length() - 1 && a[i] == b'0' {
    i += 1
  }
  let mut j = 0
  while j < b.length() - 1 && b[j] == b'0' {
    j += 1
  }
  let la = a.length() - i
  let lb = b.length() - j
  if la != lb {
    return la - lb
  }
  bcmp(a[i:], b[j:])
}

///|
/// {name: its stable name} for moonc's globals `names` (in moonc's order): those whose names differ only in their
/// numbers in one group, numbered in the order of their numbers; a string literal by its content.
fn stable_names(
  names : Array[Bytes],
  lit_data_text : BTab[Bytes],
  fn_defs : BTab[Bytes],
) -> BTab[Bytes] {
  let groups : BTab[Array[Bytes]] = BTab::with_capacity(
    imax(16, names.length() / 2),
  )
  let out : BTab[Bytes] = BTab::with_capacity(imax(16, names.length()))
  let literals : Array[(Bytes, Bytes)] = []
  for name in names {
    if starts(name, b"moonbit_string_literal_") {
      let di = lit_data_text.find(name)
      if di >= 0 {
        let dt = lit_data_text.vals[di]
        let k = find(dt, name, 0)
        let stripped = if k >= 0 && find(dt, name, k + name.length()) < 0 {
          concat([dt[0:k], dt[k + name.length():]])
        } else {
          replace_all(dt, name, b"")
        }
        literals.push((name, stripped))
        continue
      }
    }
    let stem = digits_stem_only(name)
    let sh = hash_range(stem, 0, stem.length())
    let gi = groups.find_hashed(stem, 0, stem.length(), sh)
    if gi >= 0 {
      groups.vals[gi].push(name)
    } else {
      groups.put_new(stem, sh, [name])
    }
  }
  for gi, stem in groups.keys {
    let members = groups.vals[gi]
    let flat = stem_to_flat(stem)
    if members.length() == 1 {
      out.set(members[0], cat([b"_Mz0_", flat]))
    } else {
      let keyed = members.map(fn(m) { (m, digits_nums(m)) })
      let sorted = stable_sort(keyed, fn(x, y) {
        let (_, a) = x
        let (_, b) = y
        for i in 0..<imin(a.length(), b.length()) {
          let c = num_cmp(a[i], b[i])
          if c != 0 {
            return c
          }
        }
        a.length() - b.length()
      })
      for k, m in sorted {
        out.set(m.0, cat([b"_Mz", bint(k), b"_", flat]))
      }
    }
  }
  // (moonc's function types by their definitions)
  if fn_defs.length() > 0 {
    let defs : BTab[Bytes] = BTab::with_capacity(imax(16, fn_defs.length()))
    for i, n in fn_defs.keys {
      if out.contains(n) {
        defs.set(n, fn_defs.vals[i])
      }
    }
    let ftn = fn_type_names(defs)
    for i, n in ftn.keys {
      out.set(n, ftn.vals[i])
    }
  }
  // a string literal by its content (two the same, which moonc does not make: numbered apart, in its order)
  let named = by_content(literals.map(fn(x) { x.1 }), b"_Ms")
  let seen : BTab[Int] = BTab::with_capacity(imax(16, literals.length()))
  for x in literals {
    let n = named.get(x.1).unwrap()
    let c = seen.get_or_default(n, 0) + 1
    seen.set(n, c)
    out.set(x.0, if c == 1 { n } else { cat([n, b"_x", bint(c)]) })
  }
  out
}
