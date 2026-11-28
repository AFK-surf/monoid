// csplit: the one C file moonc generates for a program, split into translation units that compile in parallel
// (mbc.mbt), as the same program: its stable split (moonc's made-up names made stable, a package's functions
// a unit, each unit with only the declarations it uses):
//
//  decls.h the prelude and every declaration (types, prototypes, #defines), in moonc's order
//  externs.h an `extern` declaration of each global
//  data.c decls.h and the globals' definitions (it alone sees each global's definition)
//  init.c moonbit_init, calling its packages' pieces (init.<package>.c; small ones together, init.s<k>.c)
//   <pkg>.c    a package's functions (a big package's in pieces by source file, <pkg>_<k>.c; small packages
//              together, s<k>.c), with the prelude and only the declarations and externs they use (a struct they
//              only pass by pointer declared, not defined), in an order of their own
//
// `static` on moonc's items becomes CSPLIT_INTERNAL (hidden visibility), so that what one unit defines the others
// can call. Files whose text did not change keep their mtime, so a build can skip the units it compiled already.
//
// Anything this does not recognise stops it rather than guess: an item it cannot classify, a #if among moonc's
// items, a #define after a function body, an item that does not end its line, a name defined twice, an empty result.

///|
suberror SplitError {
  SplitError(String)
}

///|
fn repr(t : BytesView, n : Int) -> String {
  let s = str(t[0:imin(n, t.length())])
  "'" + s.replace_all(old="\n", new="\\n") + "'"
}

///|
/// moonc's file-scope item: kind 0 a preprocessor line, 1 a function definition, 2 anything ending in `;`
struct Item {
  kind : Int
  text : BytesView // (of the C file: copied once, as what the split keeps of it is made)
}

///|
/// C-accelerated items_of returning flat [kind, start, end, line, ...]
fn items_of_raw(
  src : Bytes,
  ls : FixedArray[Int],
  lo : Int,
  hi : Int,
  lnbase : Int,
) -> FixedArray[Int] raise SplitError {
  let raw = c_items_of(src, ls, lo, hi, lnbase)
  if raw.length() >= 4 && raw[0] < 0 {
    let code = -raw[0]
    let line = raw[1]
    if code == 1 {
      raise SplitError("line \{line}: a literal that does not end on its line")
    } else if code == 2 {
      raise SplitError("line \{line}: an unmatched }")
    } else if code == 3 {
      raise SplitError("line \{line}: an unmatched \{str(src[raw[2]:raw[3]])}")
    } else if code == 4 {
      raise SplitError(
        "line \{line}: an item that does not end its line (\{repr(src[raw[2]:raw[3]], 40)} after it)",
      )
    } else if code == 5 {
      raise SplitError("line \{line}: the file ends inside an item")
    } else {
      raise SplitError("the file ends inside a comment")
    }
  }
  raw
}

///|
/// moonc's file-scope items in lines [lo, hi) (`ls`: line_starts); a line's number is its index + 1 - lnbase
fn items_of(
  src : Bytes,
  ls : FixedArray[Int],
  lo : Int,
  hi : Int,
  lnbase : Int,
) -> Array[Item] raise SplitError {
  let raw = items_of_raw(src, ls, lo, hi, lnbase)
  let out : Array[Item] = []
  let mut i = 0
  while i < raw.length() {
    out.push({ kind: raw[i], text: src[raw[i + 1]:raw[i + 2]] })
    i += 4
  }
  out
}

///|
/// Span of leading `static`/`inline` in `text`: (first non-space `a`, end of stripped keywords `i`, changed).
fn strip_static_span(text : BytesView) -> (Int, Int, Bool) {
  let a = lskip(text, 0)
  let mut i = a
  let mut changed = false
  while true {
    let mut e = word_at(text, i, b"static")
    if e < 0 {
      e = word_at(text, i, b"inline")
    }
    if e < 0 {
      break
    }
    i = lskip(text, e)
    changed = true
  }
  (a, i, changed)
}

///|
/// `text` without its leading `static`/`inline` (`mark` in their place), and whether it had them.
fn strip_static(text : BytesView, mark : Bytes) -> (Bytes, Bool) {
  let (a, i, changed) = strip_static_span(text)
  if !changed {
    return (text.to_owned(), false)
  }
  let buf = Buffer(capacity=text.length() + mark.length())
  buf.write_bytesview(text[0:a])
  buf.write_bytesview(mark)
  buf.write_bytesview(text[i:])
  (buf.to_bytes(), true)
}

///|
/// what a static of moonc's becomes: a global hidden from outside the program (as a static was), so that the link
/// can still drop or inline it (moonc 0.10.16 makes most functions static)
let internal : Bytes = b"#if defined(__GNUC__) || defined(__clang__)\n#define CSPLIT_INTERNAL __attribute__((visibility(\"hidden\")))\n#else\n#define CSPLIT_INTERNAL\n#endif\n"

///|
fn func_name(text : BytesView, line : Int) -> Bytes raise SplitError {
  let sp = c_func_name_span(text.data(), text.start_offset(), text.length())
  if sp[0] >= 0 {
    return text[sp[0]:sp[1]].to_owned()
  }
  let k = find_byte(text, b'{', 0)
  let head = if k >= 0 { text[0:k] } else { text }
  if sp[0] == -1 {
    raise SplitError("line \{line}: no parameter list in \{repr(head, 60)}")
  }
  raise SplitError("line \{line}: no function name in \{repr(head, 60)}")
}

///|
/// What a 'decl' item is
enum Decl {
  Type
  Proto(Bytes)
  Data(Bytes, Bytes) // its name, its extern declaration
}

///|
/// A prototype moonc wrote for a C library function an `extern "C"` names, as the units have it: `fflush` (mbui's
/// halt, its `fflush(NULL)` before it stops: #5419) is <stdio.h> in its place. moonc's own, `int32_t
/// fflush(uint64_t);`, is refused (`conflicting types for 'fflush'`) by a unit that has the header, and on x86_64
/// every unit has it on Android: the prelude's moonbit_simd.h brings immintrin.h, mm_malloc.h, stdlib.h and, in
/// bionic's, stdio.h (mbui-ci's android-oldest, android-devices, android-streams-real; arm64 has no such chain). The
/// call stays moonc's, `fflush(0ull)`, a null pointer constant that `FILE *` takes; should moonc ever pass it
/// otherwise (a variable), that call fails to compile (an integer for a pointer), never a halt's words lost.
fn libc_declared(name : Bytes, text : Bytes) -> Bytes {
  if name == b"fflush" {
    b"#include <stdio.h>\n"
  } else {
    text
  }
}

///|
fn classify(text : Bytes, line : Int) -> Decl raise SplitError {
  let r = c_classify(text, 0, text.length())
  let kind = r[0]
  if kind == 0 {
    return Type
  }
  if kind == 1 {
    return Proto(sub(text, r[1], r[2]))
  }
  if kind == 2 {
    return Data(
      sub(text, r[1], r[2]),
      concat([b"extern "[:], text[r[3]:r[4]], b";\n"[:]]),
    )
  }
  let a = lskip(text, 0)
  let t = text[a:imax(a, rskip(text, text.length()))]
  if kind == -1 {
    raise SplitError(
      "line \{line}: more than one declarator in \{repr(t, 80)}",
    )
  }
  if kind == -2 {
    raise SplitError(
      "line \{line}: a prototype without a name: \{repr(t, 80)}",
    )
  }
  raise SplitError("line \{line}: a global without a name: \{repr(t, 80)}")
}

///|
/// The package in a name moonc mangled (_M0FP24mbui2ui3run: mbui/ui; _M0MPC15array…: core/array; …PB…: the
/// builtins), empty when it has none: _M0[A-Z]*?P(B|C\d|\d), then that many length-prefixed parts.
fn package_of(name : BytesView) -> Bytes {
  let n = name.length()
  if !starts(name, b"_M0") {
    return b""
  }
  let mut k = 3
  let mut count = 0
  let mut core = false
  let mut i = 0
  while true {
    if k + 1 < n && name[k] == b'P' {
      let g = name[k + 1]
      if g == b'B' {
        return b"core/builtin"
      }
      if g == b'C' && k + 2 < n && is_digit(name[k + 2]) {
        count = (name[k + 2] - b'0').to_int()
        core = true
        i = k + 3
        break
      }
      if is_digit(g) {
        count = (g - b'0').to_int()
        i = k + 2
        break
      }
    }
    if k < n && name[k] >= b'A' && name[k] <= b'Z' {
      k += 1
    } else {
      return b""
    }
  }
  let buf = Buffer()
  if core {
    buf.write_bytesview(b"core/")
  }
  for c in 0..<count {
    let mut d = i
    let mut len = 0
    while d < n && is_digit(name[d]) {
      if len < 100000000 {
        len = len * 10 + (name[d] - b'0').to_int()
      }
      d += 1
    }
    if d == i {
      return b""
    }
    i = d
    if c > 0 {
      buf.write_byte(b'/')
    }
    buf.write_bytesview(name[imin(i, n):imin(i + len, n)])
    i += len
  }
  buf.to_bytes()
}

///|
/// The prelude with each definition of its own that is not static (the software clz/ctz/popcnt, sqrt… a compiler
/// without the builtins gets: MSVC) made `#ifdef CSPLIT_DEFS` (which defines it) `#else` a declaration:
/// defined once, declared in every unit. Its #ifdef __cplusplus blocks stay as they are.
fn prelude_definitions(prelude : Bytes) -> (Bytes, Int) {
  let ls = line_starts(prelude)
  let nl = ls.length() - 1
  let out = Buffer()
  let mut count = 0
  let mut seg_lo = -1
  let flush = fn(lo : Int, hi : Int) {
    if lo < 0 || lo >= hi {
      return
    }
    let items = try items_of(prelude, ls, lo, hi, lo) catch {
      _ => {
        // as it was: a definition twice is the link's to find (mbc check)
        out.write_bytesview(prelude[ls[lo]:ls[hi]])
        return
      }
    }
    for it in items {
      let text = it.text
      let b = blank(text)
      let li = lskip(b, 0)
      let lead = b[li:]
      if it.kind == 0 ||
        starts(lead, b"static") ||
        starts(lead, b"typedef") ||
        starts(lead, b"extern") ||
        starts(lead, b"#") {
        out.write_bytesview(text)
        continue
      }
      let code = text[li:].to_owned() // past the comments before it
      let decl = if it.kind == 1 {
        cat([rstrip(sub(code, 0, find_byte(code, b'{', 0))), b";\n"])
      } else {
        let what = try classify(code, 0) catch {
          _ => {
            out.write_bytesview(text)
            continue
          }
        }
        match what {
          Data(_, ext) => ext
          _ => {
            out.write_bytesview(text)
            continue
          }
        }
      }
      count += 1
      out.write_bytesview(b"#ifdef CSPLIT_DEFS\n")
      out.write_bytesview(text)
      if !ends(text, b"\n") {
        out.write_bytesview(b"\n")
      }
      out.write_bytesview(b"#else\n")
      out.write_bytesview(decl)
      out.write_bytesview(b"#endif\n")
    }
  }
  let mut depth = 0 // inside #ifdef __cplusplus … #endif
  for i in 0..<nl {
    let line = prelude[ls[i]:ls[i + 1]]
    let d = strip(line.to_owned())
    if depth > 0 {
      out.write_bytesview(line)
      if directive_is(d, [b"if", b"ifdef", b"ifndef"]) {
        depth += 1
      } else if directive_is(d, [b"endif"]) {
        depth -= 1
      }
      continue
    }
    if ifdef_cplusplus(d) {
      flush(seg_lo, i)
      seg_lo = -1
      out.write_bytesview(line)
      depth = 1
      continue
    }
    if seg_lo < 0 {
      seg_lo = i
    }
  }
  flush(seg_lo, nl)
  (out.to_bytes(), count)
}

///|
/// #\s*ifdef\s+__cplusplus\b
fn ifdef_cplusplus(d : Bytes) -> Bool {
  if d.length() == 0 || d[0] != b'#' {
    return false
  }
  let i = lskip(d, 1)
  if !starts_at(d, i, b"ifdef") {
    return false
  }
  let k = lskip(d, i + 5)
  k > i + 5 && word_at(d, k, b"__cplusplus") >= 0
}

///|
struct Func {
  name : Bytes
  text : BytesView // (all the functions' in one text: a job's process reads them without making their pages its own)
}

///|
/// What split made: the files it wrote, in their order, and the manifest's numbers
struct Split {
  files : Array[(Bytes, Int)] // (name, characters), written already
  changed : Int // how many of them were written (the others were as they are)
  functions : Int
  globals : Int
  stats : Array[(String, Int)]
  init_bytes : Int
  unit_loads : Array[Int]
  largest_function : Bytes
  made_global : Array[Bytes]
}

///|
/// struct _M0[A-Za-z0-9_$]*;\s*$ at a line's start
fn first_struct_line(line : BytesView) -> Bool {
  if !starts(line, b"struct _M0") {
    return false
  }
  let e = ident_end(line, 10)
  if !(e < line.length() && line[e] == b';') {
    return false
  }
  lskip(line, e + 1) == line.length()
}

///|
fn split(src : Bytes, outdir : Bytes, unit_bytes? : Int = 0) -> Split raise SplitError {
  let ls = line_starts(src)
  let nl = ls.length() - 1
  // the prelude: moonc's own text up to its first item, a declaration of one of its structs
  let mut start = -1
  for k in 0..<nl {
    if first_struct_line(src[ls[k]:ls[k + 1]]) {
      start = k
      break
    }
  }
  if start < 0 {
    raise SplitError(
      "no `struct _M0…;` declaration: not the file moonc generates (or its layout changed)",
    )
  }
  let prelude0 = sub(src, 0, ls[start])
  if count(prelude0, b"#if") != count(prelude0, b"#endif") {
    raise SplitError("the prelude ends inside a #if")
  }
  let (prelude, prelude_defs) = prelude_definitions(prelude0)
  tick("read, prelude")
  let raw_items = items_of_raw(src, ls, start, nl, 0)
  let nitems = raw_items.length() / 4
  tick("items")
  let decls : Array[Bytes] = []
  let externs : Array[Bytes] = []
  let data : Array[Bytes] = []
  // (function spans into src, copied once into `whole` below without intermediate 300 MB strip_static copies)
  let func_spans : Array[(Bytes, Int, Int, Int, Int, Bool)] = []
  // (for the stable split: what each declaration is (0 pp, 1 type, 2 proto: its name), each global's name, what
  // moonc made static by name)
  let decl_kinds : Array[(Int, Bytes)] = []
  let data_names : Array[Bytes] = []
  let static_names = BSet::with_capacity(imax(16, nitems))
  let seen : BTab[Int] = BTab::with_capacity(imax(16, nitems)) // 1 proto, 2 func, 3 data
  let protos = BSet::with_capacity(imax(16, nitems / 4))
  let mut statics_dropped = 0
  let mut npp = 0
  let mut ntypes = 0
  let mut nprotos = 0
  let mut first_func = -1
  let mut pp_open = 0
  let mark = b"CSPLIT_INTERNAL "
  let mut whole_len = 0
  let mut ri = 0
  while ri < raw_items.length() {
    let it_kind = raw_items[ri]
    let it_start = raw_items[ri + 1]
    let it_end = raw_items[ri + 2]
    let it_line = raw_items[ri + 3]
    ri += 4
    let it_text = src[it_start:it_end]
    if it_kind == 0 {
      let d = strip(it_text.to_owned())
      if directive_is(d, [b"if", b"ifdef", b"ifndef"]) {
        pp_open += 1
      } else if directive_is(d, [b"endif"]) {
        pp_open -= 1
      } else if !directive_is(d, [b"define", b"undef", b"line", b"pragma"]) &&
        !directive_is(d, [b"else"]) {
        raise SplitError(
          "line \{it_line}: a directive the split does not know: \{repr(d, 60)}",
        )
      }
      if first_func >= 0 {
        raise SplitError(
          "line \{it_line}: \{repr(d, 60)} after the first function definition (line \{first_func}): it would move before code that came before it",
        )
      }
      decls.push(it_text.to_owned())
      decl_kinds.push((0, b""))
      npp += 1
      continue
    }
    if pp_open != 0 {
      // only `#ifndef X / #define X Y / #endif` guards are allowed among moonc's items
      raise SplitError("line \{it_line}: an item inside a #if")
    }
    if it_kind == 1 {
      let (a, si, dropped) = strip_static_span(it_text)
      if dropped {
        statics_dropped += 1
      }
      let name = func_name(if dropped { it_text[si:] } else { it_text }, it_line)
      match seen.get(name) {
        Some(w) if w != 1 =>
          raise SplitError("line \{it_line}: \{str(name)} defined twice")
        _ => ()
      }
      seen.set(name, 2)
      if dropped {
        static_names.add(name)
      }
      func_spans.push((name, it_start, a, si, it_end, dropped))
      whole_len += if dropped {
        a + mark.length() + (it_end - it_start - si)
      } else {
        it_end - it_start
      }
      if first_func < 0 {
        first_func = it_line
      }
      continue
    }
    let (text, dropped) = strip_static(it_text, mark)
    if dropped {
      statics_dropped += 1
    }
    match classify(text, it_line) {
      Type => {
        decls.push(text)
        decl_kinds.push((1, b""))
        ntypes += 1
      }
      Proto(info) => {
        decls.push(libc_declared(info, text))
        decl_kinds.push((2, info))
        if dropped {
          static_names.add(info)
        }
        if !seen.contains(info) {
          seen.set(info, 1)
        }
        protos.add(info)
        nprotos += 1
      }
      Data(name, ext) => {
        match seen.get(name) {
          Some(w) if w == 3 || w == 2 =>
            raise SplitError("line \{it_line}: \{str(name)} defined twice")
          _ => ()
        }
        seen.set(name, 3)
        if dropped {
          static_names.add(name)
        }
        data.push(text)
        data_names.push(name)
        externs.push(ext)
      }
    }
  }
  if pp_open != 0 {
    raise SplitError("moonc's items end inside a #if")
  }
  if func_spans.length() == 0 {
    raise SplitError("no function definitions")
  }
  // the functions' texts in one: a process a job runs in shares its parent's memory till it writes to it, and
  // reading an object of its own (a text) counts a reference to it, a write: 100,000 texts were 100,000 pages copied
  // into each of them (J4 on a 483 MB program: 18 s of the system's against J1's 6)
  let whole_buf : FixedArray[Byte] = FixedArray::make(whole_len, b'\x00')
  let mut wpos = 0
  let func_ranges : Array[(Bytes, Int, Int)] = []
  for fs in func_spans {
    let (name, it_start, a, si, it_end, dropped) = fs
    let w0 = wpos
    if dropped {
      if a > 0 {
        whole_buf.blit_from_bytes(wpos, src, it_start, a)
        wpos += a
      }
      whole_buf.blit_from_bytes(wpos, mark, 0, mark.length())
      wpos += mark.length()
      let tail = it_end - it_start - si
      if tail > 0 {
        whole_buf.blit_from_bytes(wpos, src, it_start + si, tail)
        wpos += tail
      }
    } else {
      let n = it_end - it_start
      if n > 0 {
        whole_buf.blit_from_bytes(wpos, src, it_start, n)
        wpos += n
      }
    }
    func_ranges.push((name, w0, wpos))
  }
  let whole = made_text(whole_buf)
  let funcs : Array[Func] = func_ranges.map(fn(r) {
    { name: r.0, text: whole[r.1:r.2] }
  })
  // a function moonc defined before its callers without a prototype: one from its definition, for the other units
  let mut synth = 0
  for f in funcs {
    if !protos.has(f.name) && f.name != b"main" {
      decls.push(
        cat([rstrip(f.text[0:find_byte(f.text, b'{', 0)].to_owned()), b";\n"]),
      )
      decl_kinds.push((2, f.name))
      synth += 1
    }
  }
  let ninits = funcs.filter(fn(f) { f.name == b"moonbit_init" }).length()
  if ninits != 1 {
    raise SplitError("\{ninits} definitions of moonbit_init (expected 1)")
  }
  if !funcs.iter().any(fn(f) { f.name == b"main" }) {
    raise SplitError("no main")
  }
  let inits = funcs.filter(fn(f) { f.name == b"moonbit_init" })
  let rest = funcs.filter(fn(f) { f.name != b"moonbit_init" })
  let stats : Array[(String, Int)] = [
    ("statics_dropped", statics_dropped),
    ("pp", npp),
    ("types", ntypes),
    ("protos", nprotos),
    ("data", data.length()),
    ("funcs", funcs.length()),
    ("prelude_definitions", prelude_defs),
    ("prototypes_added", synth),
  ]
  split_stable(
    prelude,
    decls,
    decl_kinds,
    externs,
    data,
    data_names,
    funcs,
    inits[0],
    rest,
    static_names,
    stats,
    nitems,
    unit_bytes,
    outdir,
  )
}
