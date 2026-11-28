// moonbit_init in its packages' pieces, and what a unit's functions need defined.

///|
priv struct Run {
  p : Bytes
  sts : Array[Bytes]
  locs : BSet
}

///|
fn subset(a : BSet, b : BSet) -> Bool {
  for k in a.t.keys {
    if !b.has(k) {
      return false
    }
  }
  true
}

///|
/// moonbit_init (moonc's names) in pieces, each a run of it that is one package's: [(package, declarations,
/// statements)], in its order, or None when it is not as this expects. A statement setting a global (moonc's
/// _M0F…, or its object's header) is the global's package's, with what came before it since the one before (its
/// temporaries); the locals moonc declares at the start go to the piece that uses them, and pieces between two that
/// share a local are one.
fn init_pieces(text : Bytes) -> Array[(Bytes, Bytes, Bytes)]? {
  let b = blank(text)
  let start = find_byte(b, b'{', 0)
  let end = rfind_byte(b, b'}')
  if start < 0 || end <= start {
    return None
  }
  let stmt_spans : Array[(Int, Int)] = []
  let mut depth = 0
  let mut paren = 0
  let mut s = start + 1
  let mut i = s
  while i < end {
    let c = b[i]
    if c == b'(' || c == b'[' {
      paren += 1
    } else if c == b')' || c == b']' {
      paren -= 1
    } else if c == b'{' {
      depth += 1
    } else if c == b'}' {
      depth -= 1
      if depth == 0 && paren == 0 {
        // (a block's end ends its statement, unless what follows goes on with it: else, a do's while, the ; of an
        // initialiser)
        let mut j = i + 1
        while j < end && is_space(b[j]) {
          j += 1
        }
        let mut w = j
        while w < imin(j + 8, b.length()) &&
          ((b[w] >= b'a' && b[w] <= b'z') ||
          (b[w] >= b'A' && b[w] <= b'Z') ||
          b[w] == b'_') {
          w += 1
        }
        let nxt = b[j:w]
        let go_on = b[j] == b';' ||
          b[j] == b',' ||
          b[j] == b')' ||
          nxt == b"else" ||
          (nxt == b"while" && starts(lstrip(sub(b, s, i)), b"do"))
        if !go_on {
          stmt_spans.push((s, i + 1))
          s = i + 1
        }
      }
    } else if c == b';' && depth == 0 && paren == 0 {
      stmt_spans.push((s, i + 1))
      s = i + 1
    }
    i += 1
  }
  if depth != 0 ||
    paren != 0 ||
    strip(sub(text, s, end)).length() > 0 ||
    stmt_spans.length() == 0 {
    return None
  }
  // the locals moonc declares (no initial value), and the statements in runs by the package they set
  // (each by the place it first came in: a merged piece's are written in that order)
  let floating : Map[Bytes, (Int, Bytes)] = Map([])
  let runs : Array[Run] = []
  let mut pending : Array[Bytes] = []
  let mut pending_locals = BSet::new()
  for sp in stmt_spans {
    let sa = sp.0
    let se = sp.1
    let st = sub(text, sa, se)
    let bst : BytesView = if sa == 0 || text[sa - 1] == b'\n' || !has_byte(st, b'#') {
      b[sa:se]
    } else {
      blank(st)[:]
    }
    match init_decl(bst) {
      Some(m) if is_local(m) && !has_byte(bst, b'=') => {
        floating[m] = match floating.get(m) {
          Some((o, _)) => (o, st)
          None => (floating.length(), st)
        }
        continue
      }
      _ => ()
    }
    let loc = BSet::new()
    let lraw = c_scan_locals(bst.data(), bst.start_offset(), bst.length())
    let mut li = 0
    while li < lraw.length() {
      let ls = lraw[li]
      let le = lraw[li + 1]
      loc.add_hashed(bst, ls, le, hash_range(bst, ls, le))
      li += 2
    }
    let o = init_owner(bst)
    if o is None &&
      pending.length() == 0 &&
      runs.length() > 0 &&
      subset(loc, runs[runs.length() - 1].locs) {
      // (right after a global set, what lets its temporaries go or goes on with it: the global's too)
      runs[runs.length() - 1].sts.push(st)
      continue
    }
    pending.push(st)
    pending_locals.add_all(loc)
    match o {
      Some(name) => {
        let p = package_of(name)
        if runs.length() > 0 && runs[runs.length() - 1].p == p {
          let r = runs[runs.length() - 1]
          for x in pending {
            r.sts.push(x)
          }
          r.locs.add_all(pending_locals)
        } else {
          runs.push({ p, sts: pending, locs: pending_locals })
        }
        pending = []
        pending_locals = BSet::new()
      }
      None => ()
    }
  }
  if pending.length() > 0 {
    if runs.length() == 0 {
      runs.push({ p: b"", sts: [], locs: BSet::new() })
    }
    let r = runs[runs.length() - 1]
    for x in pending {
      r.sts.push(x)
    }
    r.locs.add_all(pending_locals)
  }
  // pieces sharing a local are one, and the pieces between them (the order kept)
  let last : Map[Bytes, Int] = Map([])
  for k, r in runs {
    for n in r.locs.items() {
      last[n] = k
    }
  }
  let merged : Array[Run] = []
  let mut k = 0
  while k < runs.length() {
    let p = runs[k].p
    let sts = runs[k].sts.copy()
    let locs = runs[k].locs.copy()
    let mut reach = k
    for n in locs.items() {
      reach = imax(reach, last[n])
    }
    while k < reach {
      k += 1
      for x in runs[k].sts {
        sts.push(x)
      }
      locs.add_all(runs[k].locs)
      for n in runs[k].locs.items() {
        reach = imax(reach, last[n])
      }
    }
    if merged.length() > 0 && merged[merged.length() - 1].p == p {
      let m = merged[merged.length() - 1]
      for x in sts {
        m.sts.push(x)
      }
      m.locs.add_all(locs)
    } else {
      merged.push({ p, sts, locs })
    }
    k += 1
  }
  let out = []
  for m in merged {
    let decls = Buffer()
    // (the piece's locals that moonc declared, in the order they were declared: each piece looks up its own locals,
    // never every declaration)
    let mine : Array[(Int, Bytes)] = []
    for n in m.locs.t.keys {
      match floating.get(n) {
        Some(x) => mine.push(x)
        None => ()
      }
    }
    for x in stable_sort(mine, fn(a, b) { a.0 - b.0 }) {
      let d = x.1
      // (.strip('\n'))
      let mut a = 0
      let mut e = d.length()
      while a < e && d[a] == b'\n' {
        a += 1
      }
      while e > a && d[e - 1] == b'\n' {
        e -= 1
      }
      decls.write_bytesview(d[a:e])
      decls.write_byte(b'\n')
    }
    out.push((m.p, decls.to_bytes(), cat(m.sts)))
  }
  Some(out)
}

///|
/// Flat read-only globals & struct fields tables for zero-CoW C defined_needed in forked workers.
struct FlatDN {
  tp : BTab[Int]
  g_slots : FixedArray[Int]
  g_hashes : FixedArray[Int]
  g_key_at : FixedArray[Int]
  g_bytes : FixedArray[Byte]
  g_tid : FixedArray[Int]
  g_ptrs : FixedArray[Int]
  f_at : FixedArray[Int]
  f_hash : FixedArray[Int]
  f_noff : FixedArray[Int]
  f_nlen : FixedArray[Int]
  f_nbytes : FixedArray[Byte]
  f_tid : FixedArray[Int]
  f_ptrs : FixedArray[Int]
}

///|
fn FlatDN::build(
  globals : BTab[(Bytes, Int)],
  fields : BTab[BTab[(Bytes, Int)]],
) -> FlatDN {
  let tp : BTab[Int] = BTab::with_capacity(imax(16, fields.length() * 2))
  let intern = fn(name : Bytes) -> Int {
    let h = hash_range(name, 0, name.length())
    let at = tp.find_hashed(name, 0, name.length(), h)
    if at >= 0 {
      at
    } else {
      let id = tp.length()
      tp.put_new(name, h, id)
      id
    }
  }
  let g_len = globals.vals.length()
  let g_tid = FixedArray::make(g_len, 0)
  let g_ptrs = FixedArray::make(g_len, 0)
  for i, v in globals.vals {
    g_tid[i] = intern(v.0)
    g_ptrs[i] = v.1
  }
  for fi, sname in fields.keys {
    let ftab = fields.vals[fi]
    let _ = intern(sname)
    for v in ftab.vals {
      let _ = intern(v.0)
    }
  }
  let ntypes = tp.length()
  let lists : Array[Array[(Int, Bytes, Int, Int)]] = Array::makei(ntypes, fn(_) { [] })
  let mut total_fields = 0
  let mut total_nbytes = 0
  for fi, sname in fields.keys {
    let ftab = fields.vals[fi]
    let sid = intern(sname)
    let flist = lists[sid]
    for i, fname in ftab.keys {
      let v = ftab.vals[i]
      let ftid = intern(v.0)
      flist.push((ftab.hashes[i], fname, ftid, v.1))
      total_nbytes += fname.length()
      total_fields += 1
    }
  }
  let f_at = FixedArray::make(ntypes + 1, 0)
  let f_hash = FixedArray::make(total_fields, 0)
  let f_noff = FixedArray::make(total_fields, 0)
  let f_nlen = FixedArray::make(total_fields, 0)
  let f_nbytes = FixedArray::make(total_nbytes, b'\x00')
  let f_tid = FixedArray::make(total_fields, 0)
  let f_ptrs = FixedArray::make(total_fields, 0)
  let mut w = 0
  let mut bpos = 0
  for sid in 0..<ntypes {
    for e in lists[sid] {
      let fname = e.1
      f_hash[w] = e.0
      f_noff[w] = bpos
      f_nlen[w] = fname.length()
      if fname.length() > 0 {
        f_nbytes.blit_from_bytes(bpos, fname, 0, fname.length())
        bpos += fname.length()
      }
      f_tid[w] = e.2
      f_ptrs[w] = e.3
      w += 1
    }
    f_at[sid + 1] = w
  }
  {
    tp,
    g_slots: globals.slots,
    g_hashes: globals.hashes,
    g_key_at: globals.key_at,
    g_bytes: globals.bytes,
    g_tid,
    g_ptrs,
    f_at,
    f_hash,
    f_noff,
    f_nlen,
    f_nbytes,
    f_tid,
    f_ptrs,
  }
}

///|
/// C-accelerated defined_needed returning packed needed struct names, or None when member_after_bracket triggers.
fn defined_needed_packed(texts : Array[BytesView], dn : FlatDN) -> Bytes? {
  c_dn_begin()
  for t in texts {
    let ok = c_dn_func(
      t.data(),
      t.start_offset(),
      t.length(),
      dn.tp.slots,
      dn.tp.hashes,
      dn.tp.key_at,
      dn.tp.bytes,
      dn.g_slots,
      dn.g_hashes,
      dn.g_key_at,
      dn.g_bytes,
      dn.g_tid,
      dn.g_ptrs,
      dn.f_at,
      dn.f_hash,
      dn.f_noff,
      dn.f_nlen,
      dn.f_nbytes,
      dn.f_tid,
      dn.f_ptrs,
    )
    if ok == 0 {
      return None
    }
  }
  Some(c_dn_finish())
}
