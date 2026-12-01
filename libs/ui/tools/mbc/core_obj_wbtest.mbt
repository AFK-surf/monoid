///|
fn set_old_mtime(path : Bytes) -> Unit raise {
  let (code, _) = run_capture([b"touch", b"-t", b"202001010000", path])
  assert_eq(code, 0)
}

///|
test "c_include_dirs extracts -I, -isystem, -iquote, and -include forms" {
  let (dirs, forced) = c_include_dirs([
    b"-O2",
    b"-I/inc1",
    b"-I",
    b"/inc2",
    b"-isystem/sys1",
    b"-isystem",
    b"/sys2",
    b"-iquote/q1",
    b"-iquote",
    b"/q2",
    b"-include/f1.h",
    b"-include",
    b"/f2.h",
    b"-DFOO=1",
  ])
  assert_eq(dirs, [b"/inc1", b"/inc2", b"/sys1", b"/sys2", b"/q1", b"/q2"])
  assert_eq(forced, [b"/f1.h", b"/f2.h"])
}

///|
test "core_obj fast path hits on unchanged inputs, touches out and MBC_STORE, and invalidates on any change" {
  if windows {
    return
  }
  let cc = match which(b"cc") {
    Some(p) => p
    None => return
  }
  let top = tmp_path("core-obj-fast")
  let inc_dir = path_join(top, b"inc")
  let forced_dir = path_join(top, b"forced")
  let store = path_join(top, b"store")
  let core_dir = path_join(top, b"__moonbit_link_core__")
  let log_file = path_join(top, b"mbc.log")
  makedirs(inc_dir)
  makedirs(forced_dir)
  makedirs(store)
  makedirs(core_dir)

  let hdr = path_join(inc_dir, b"val.h")
  let forced_hdr = path_join(forced_dir, b"extra.h")
  let c_file = path_join(top, b"prog.c")
  let out = path_join(core_dir, b"prog.o")
  let stamp = cat([out, b".mbc-core"])
  let objdir = cat([sub(out, 0, out.length() - 2), b".mbc"])

  let make_prog_c = fn(delta : Int) -> Bytes {
    utf8(
      "#include \"val.h\"\n" +
      prelude_src +
      "struct _M0TP1a1T;\n" +
      "struct _M0TP1a1T { int32_t x; };\n" +
      "int32_t _M0FP1a3add(int32_t a, int32_t b) { return a + b + VAL + EXTRA + \{delta}; }\n" +
      "void moonbit_init() {}\n" +
      "int main(int argc, char** argv) { (void)argc; (void)argv; return _M0FP1a3add(1, 2); }\n",
    )
  }

  assert_true(write_file(hdr, b"#define VAL 1\n"))
  assert_true(write_file(forced_hdr, b"#define EXTRA 10\n"))
  assert_true(write_file(c_file, make_prog_c(0)))

  let prev_store = getenv("MBC_STORE")
  let prev_log = getenv("MBC_LOG")
  let _ = c_setenv(b"MBC_STORE", store)
  let _ = c_setenv(b"MBC_LOG", log_file)

  let run_core = fn(extra_flag : String?) -> (Int, Bytes) {
    let _ = write_file(log_file, b"")
    hash_cache.clear()
    let args = [
      "--real",
      str(cc),
      "--",
      "-O1",
      "-I",
      str(inc_dir),
      "-include",
      str(forced_hdr),
    ]
    match extra_flag {
      Some(f) => args.push(f)
      None => ()
    }
    args.push("-c")
    args.push(str(c_file))
    args.push("-o")
    args.push(str(out))
    let code = run_wrap(args)
    (code, read_file(log_file).unwrap_or(b""))
  }

  // 1. Cold build: produces out, <out>.mbc-core with store_rels, and populates MBC_STORE.
  let (c1, log1) = run_core(None)
  assert_eq(c1, 0)
  assert_true(is_file(out))
  assert_true(is_file(stamp))
  assert_true(!contains(log1, b"built already from the same C and flags"))
  let stamp_lines = lines(read_file(stamp).unwrap())
  assert_true(stamp_lines.length() >= 2)
  let rels = stamp_lines[1:].to_owned().filter(fn(r) { r.length() > 0 })
  assert_true(rels.length() >= 1)
  for rel in rels {
    assert_true(is_dir(path_join(store, rel)))
  }

  // 2. Warm fast-path hit: remove objdir to prove split_jobs is skipped, backdate out & store entries,
  //    then verify fast path logs hit, does not recreate objdir, and refreshes mtimes of out & store entries.
  rmtree(objdir)
  assert_true(!is_dir(objdir))
  set_old_mtime(out)
  let old_out_mtime = stat(out).unwrap().1
  let old_store_mtimes = []
  for rel in rels {
    let d = path_join(store, rel)
    set_old_mtime(d)
    old_store_mtimes.push(stat(d).unwrap().1)
  }
  let (c2, log2) = run_core(None)
  assert_eq(c2, 0)
  assert_true(contains(log2, b"built already from the same C and flags"))
  assert_true(!is_dir(objdir))
  assert_true(stat(out).unwrap().1 > old_out_mtime)
  for i, rel in rels {
    let d = path_join(store, rel)
    assert_true(stat(d).unwrap().1 > old_store_mtimes[i])
  }

  // 3a. Negative: change c_file content -> must miss & rebuild.
  assert_true(write_file(c_file, make_prog_c(2)))
  let (c3, log3) = run_core(None)
  assert_eq(c3, 0)
  assert_true(!contains(log3, b"built already from the same C and flags"))
  assert_true(is_dir(objdir))
  // Immediate re-run hits fast path again.
  let (c3b, log3b) = run_core(None)
  assert_eq(c3b, 0)
  assert_true(contains(log3b, b"built already from the same C and flags"))

  // 3b. Negative: change #include header content -> must miss & rebuild.
  assert_true(write_file(hdr, b"#define VAL 2\n"))
  let (c4, log4) = run_core(None)
  assert_eq(c4, 0)
  assert_true(!contains(log4, b"built already from the same C and flags"))

  // 3b2. Negative: change -include header content -> must miss & rebuild.
  assert_true(write_file(forced_hdr, b"#define EXTRA 20\n"))
  let (c4b, log4b) = run_core(None)
  assert_eq(c4b, 0)
  assert_true(!contains(log4b, b"built already from the same C and flags"))

  // 3c. Negative: change compile flag -> must miss & rebuild.
  let (c5, log5) = run_core(Some("-DFLAG_CHANGED=1"))
  assert_eq(c5, 0)
  assert_true(!contains(log5, b"built already from the same C and flags"))
  // Re-run with same flag hits fast path.
  let (c5b, log5b) = run_core(Some("-DFLAG_CHANGED=1"))
  assert_eq(c5b, 0)
  assert_true(contains(log5b, b"built already from the same C and flags"))

  // 3d. Negative: tamper/truncate out file -> must miss & rebuild out.
  assert_true(write_file(out, b"corrupted"))
  let (c6, log6) = run_core(Some("-DFLAG_CHANGED=1"))
  assert_eq(c6, 0)
  assert_true(!contains(log6, b"built already from the same C and flags"))
  assert_true(read_file(out).unwrap() != b"corrupted")

  // 3e. Negative: delete one recorded unit dir from MBC_STORE -> must miss & repopulate MBC_STORE.
  let cur_rels = lines(read_file(stamp).unwrap())[1:]
    .to_owned()
    .filter(fn(r) { r.length() > 0 })
  assert_true(cur_rels.length() >= 1)
  let missing_dir = path_join(store, cur_rels[0])
  rmtree(missing_dir)
  assert_true(!is_dir(missing_dir))
  let (c7, log7) = run_core(Some("-DFLAG_CHANGED=1"))
  assert_eq(c7, 0)
  assert_true(!contains(log7, b"built already from the same C and flags"))
  assert_true(is_dir(missing_dir))

  // 4. Built without MBC_STORE first, then run with MBC_STORE -> must not skip populating MBC_STORE.
  let store2 = path_join(top, b"store2")
  makedirs(store2)
  let _ = c_setenv(b"MBC_STORE", b"")
  let (c8, log8) = run_core(Some("-DNO_STORE_FIRST=1"))
  assert_eq(c8, 0)
  assert_true(!contains(log8, b"built already from the same C and flags"))
  let stamp8 = lines(read_file(stamp).unwrap())
  assert_eq(stamp8.length(), 1)
  let _ = c_setenv(b"MBC_STORE", store2)
  let (c9, log9) = run_core(Some("-DNO_STORE_FIRST=1"))
  assert_eq(c9, 0)
  assert_true(!contains(log9, b"built already from the same C and flags"))
  let stamp9 = lines(read_file(stamp).unwrap())
  assert_true(stamp9.length() >= 2)
  let (c10, log10) = run_core(Some("-DNO_STORE_FIRST=1"))
  assert_eq(c10, 0)
  assert_true(contains(log10, b"built already from the same C and flags"))

  // 5. alt_argv hit (MBC_LIGHT_TESTS) records alt_argv's store_rel and touches it on fast-path hit.
  let prev_light = getenv("MBC_LIGHT_TESTS")
  let pkg_dir = path_join(top, b"pkg")
  let light_core_dir = path_join(pkg_dir, b"__moonbit_link_core__")
  let light_out = path_join(light_core_dir, b"prog.o")
  let light_stamp = cat([light_out, b".mbc-core"])
  let light_objdir = cat([sub(light_out, 0, light_out.length() - 2), b".mbc"])
  makedirs(light_core_dir)
  let store_alt = path_join(top, b"store-alt")
  makedirs(store_alt)
  let _ = c_setenv(b"MBC_STORE", store_alt)
  let _ = c_setenv(b"MBC_LIGHT_TESTS", b"")
  let run_light = fn() -> (Int, Bytes) {
    let _ = write_file(log_file, b"")
    hash_cache.clear()
    let code = run_wrap([
      "--real",
      str(cc),
      "--",
      "-O1",
      "-I",
      str(inc_dir),
      "-include",
      str(forced_hdr),
      "-c",
      str(c_file),
      "-o",
      str(light_out),
    ])
    (code, read_file(log_file).unwrap_or(b""))
  }
  // Populate store_alt at -O1.
  let (ca1, _) = run_light()
  assert_eq(ca1, 0)
  let o1_rels = lines(read_file(light_stamp).unwrap())[1:]
    .to_owned()
    .filter(fn(r) { r.length() > 0 })
  assert_true(o1_rels.length() >= 1)
  // Clear local outputs and rebuild as MBC_LIGHT_TESTS -> should take -O1 units via alt_argv.
  rmtree(light_objdir)
  let _ = c_remove(light_out)
  let _ = c_remove(light_stamp)
  let _ = c_remove(cat([light_out, b".mbc-link"]))
  let _ = c_setenv(b"MBC_LIGHT_TESTS", b"pkg/prog")
  let (ca2, log_a2) = run_light()
  assert_eq(ca2, 0)
  assert_true(contains(log_a2, b"from MBC_STORE"))
  let light_rels = lines(read_file(light_stamp).unwrap())[1:]
    .to_owned()
    .filter(fn(r) { r.length() > 0 })
  assert_eq(light_rels, o1_rels)
  // Fast-path hit under MBC_LIGHT_TESTS touches those alt_argv store dirs.
  for rel in light_rels {
    set_old_mtime(path_join(store_alt, rel))
  }
  let (ca3, log_a3) = run_light()
  assert_eq(ca3, 0)
  assert_true(contains(log_a3, b"built already from the same C and flags"))
  for rel in light_rels {
    assert_true(stat(path_join(store_alt, rel)).unwrap().1 > 1600000000000000000L)
  }

  // Restore env & cleanup.
  let _ = c_setenv(b"MBC_LIGHT_TESTS", prev_light.unwrap_or(b""))
  let _ = c_setenv(b"MBC_STORE", prev_store.unwrap_or(b""))
  let _ = c_setenv(b"MBC_LOG", prev_log.unwrap_or(b""))
  rmtree(top)
}

///|
test "native sha1_hex, sha1_pair_hex, and streaming file_hash match RFC 3174 vectors and boundaries" {
  // Standard FIPS 180-4 / RFC 3174 test vectors + prefix truncation
  assert_eq(sha1_hex(b""[:], 40), b"da39a3ee5e6b4b0d3255bfef95601890afd80709")
  assert_eq(sha1_hex(b""[:], 16), b"da39a3ee5e6b4b0d")
  assert_eq(sha1_hex(b"abc"[:], 40), b"a9993e364706816aba3e25717850c26c9cd0d89d")
  assert_eq(
    sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"[:], 40),
    b"84983e441c3bd26ebaae4aa1f95129e5e54670f1",
  )
  // Slice offset (non-zero BytesView start_offset)
  let padded = b"xxabcyy"
  assert_eq(sha1_hex(padded[2:5], 40), b"a9993e364706816aba3e25717850c26c9cd0d89d")

  // Block-boundary lengths (55, 56, 63, 64, 65, 128) and sha1_pair_hex splits across boundaries
  let payload = FixedArray::make(200, b'\x00')
  for i in 0..<200 {
    payload[i] = ((i * 31 + 7) & 0xFF).to_byte()
  }
  let full = made_text(payload)
  for n in [0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 200] {
    let whole = sha1_hex(full[0:n], 40)
    assert_eq(sha1_hex(full[0:n], 16), sub(whole, 0, 16))
    for split in [0, 1, n / 2, n] {
      if split <= n {
        assert_eq(sha1_pair_hex(full[0:split], full[split:n], 40), whole)
      }
    }
  }
  // Multi-chunk (> 64 KiB) streaming file_hash matches in-memory sha1_hex
  let big_arr = FixedArray::make(150000, b'\x00')
  for i in 0..<150000 {
    big_arr[i] = ((i * 17 + 3) & 0xFF).to_byte()
  }
  let big = made_text(big_arr)
  let top = tmp_path("sha1-file")
  makedirs(top)
  let empty_f = path_join(top, b"empty.bin")
  let big_f = path_join(top, b"big.bin")
  let missing_f = path_join(top, b"missing.bin")
  assert_true(write_file(empty_f, b""))
  assert_true(write_file(big_f, big))
  hash_cache.clear()
  assert_eq(file_hash(empty_f), Some(b"da39a3ee5e6b4b0d3255bfef95601890afd80709"))
  assert_eq(file_hash(big_f), Some(sha1_hex(big[:], 40)))
  assert_eq(file_hash(missing_f), None)
  assert_eq(file_hash(top), None)
  rmtree(top)
}

///|
test "streaming file_include_names matches include_names across 64 KiB chunk boundaries and long lines" {
  let top = tmp_path("file-includes")
  makedirs(top)
  let buf = Buffer()
  // Put an include right at start, a >64 KiB single non-directive line, then includes spanning the 65536 boundary,
  // and a final include with no trailing newline.
  buf.write_bytesview(b"#include \"first.h\"\n")
  // Pad so the next `#include` starts at byte 65532 (splitting `#include` across the 64 KiB fread boundary)
  let pad = 65532 - 19 - 1
  for _ in 0..<pad {
    buf.write_byte(b'a')
  }
  buf.write_bytesview(b"\n")
  buf.write_bytesview(b"  #  include \"split_boundary.h\"\n")
  buf.write_bytesview(b"// #include \"commented.h\"\n")
  buf.write_bytesview(b"int x; #include \"midline.h\"\n")
  buf.write_bytesview(b"#includes \"typo.h\"\n")
  buf.write_bytesview(b"\t#\timport <Cocoa/Cocoa.h>\n")
  // Another >70 KiB single line without newline before final include without trailing newline
  for _ in 0..<70000 {
    buf.write_byte(b'b')
  }
  buf.write_bytesview(b"\n#include<eof_no_nl.h>")
  let content = buf.to_bytes()
  let f = path_join(top, b"big.c")
  assert_true(write_file(f, content))
  let expected = [
    (b"first.h", true),
    (b"split_boundary.h", true),
    (b"Cocoa/Cocoa.h", false),
    (b"eof_no_nl.h", false),
  ]
  assert_eq(file_include_names(f), expected)
  assert_eq(file_include_names(path_join(top, b"missing.c")), [])
  assert_eq(file_include_names(top), [])
  rmtree(top)
}

///|
test "copyfile clones or streams files, refreshes mtime, preserves +x, and handles overwrite/self-copy/symlinks safely" {
  let top = tmp_path("copyfile-cow")
  makedirs(top)

  // 1. Empty and multi-chunk (>150 KiB) files
  let empty_src = path_join(top, b"empty.bin")
  let empty_dst = path_join(top, b"empty-copy.bin")
  assert_true(write_file(empty_src, b""))
  assert_true(copyfile(empty_src, empty_dst))
  assert_eq(read_file(empty_dst), Some(b""))

  let big_arr = FixedArray::make(160000, b'\x00')
  for i in 0..<160000 {
    big_arr[i] = ((i * 29 + 11) & 0xFF).to_byte()
  }
  let big = made_text(big_arr)
  let src = path_join(top, b"src.bin")
  let dst = path_join(top, b"dst.bin")
  assert_true(write_file(src, big))
  if !windows {
    set_old_mtime(src)
  }
  let old_src_mtime = stat(src).unwrap().1
  assert_true(copyfile(src, dst))
  assert_eq(read_file(dst), Some(big))
  if !windows {
    assert_true(stat(dst).unwrap().1 > old_src_mtime)
  }

  // 2. Overwrite existing file + refresh mtime + preserve executable bit
  assert_true(write_file(dst, b"short"))
  if !windows {
    set_old_mtime(dst)
    assert_true(c_chmod(src, 0o755) != 0)
  }
  let old_dst_mtime = stat(dst).unwrap().1
  assert_true(copyfile(src, dst))
  assert_eq(read_file(dst), Some(big))
  if !windows {
    assert_true(stat(dst).unwrap().1 > old_dst_mtime)
    assert_true(c_executable(dst) != 0)
  }

  // 3. Self-copy never truncates or corrupts source
  assert_true(copyfile(src, src))
  assert_eq(read_file(src), Some(big))

  // 4. Symlink source & symlink destination safety (POSIX)
  if !windows {
    let other = path_join(top, b"other.bin")
    assert_true(write_file(other, b"replacement-bytes"))
    let sym_src = path_join(top, b"sym-to-src.bin")
    assert_true(c_symlink(src, sym_src) != 0)
    let from_sym = path_join(top, b"from-sym.bin")
    assert_true(copyfile(sym_src, from_sym))
    assert_eq(read_file(from_sym), Some(big))

    // Copying onto a symlink pointing at `src` replaces the symlink without mutating `src`
    assert_true(copyfile(other, sym_src))
    assert_eq(read_file(sym_src), Some(b"replacement-bytes"))
    assert_eq(read_file(src), Some(big))
  }

  // 5. Missing source and directory source/destination fail cleanly with write_error()
  let subdir = path_join(top, b"sub")
  makedirs(subdir)
  assert_true(!copyfile(path_join(top, b"missing-file"), path_join(top, b"out")))
  assert_true(write_error().length() > 0)
  assert_true(!copyfile(subdir, path_join(top, b"out2")))
  assert_true(!copyfile(src, subdir))

  rmtree(top)
}

///|
test "MBC_LIGHT_KEEP_OPT compiles kept units at the configured level while preferring alt_flags from MBC_STORE" {
  let top = tmp_path("light-keep-opt")
  let objdir = path_join(top, b"obj")
  makedirs(objdir)
  let c_file = path_join(top, b"prog.c")
  let src = utf8(
    prelude_src +
    "struct _M0TP1a1T;\n" +
    "struct _M0TP1a1T { int32_t x; };\n" +
    "int32_t _M0FP1a3add(int32_t a, int32_t b) { return a + b; }\n" +
    "void moonbit_init() {}\n" +
    "int main(int argc, char** argv) { (void)argc; (void)argv; return _M0FP1a3add(1, 2); }\n",
  )
  assert_true(write_file(c_file, src))

  let prev_keep = getenv("MBC_LIGHT_KEEP")
  let prev_keep_opt = getenv("MBC_LIGHT_KEEP_OPT")
  let cc = [b"clang"]
  let light_flags = [b"-O0"]
  let orig_flags = [b"-O2"]
  let init_flags = [b"-O0"]

  // 1. MBC_LIGHT_KEEP matching unit with MBC_LIGHT_KEEP_OPT=-O1:
  //    kept unit compiles at -O1 and tries -O2 (alt_flags) from MBC_STORE first.
  let _ = c_setenv(b"MBC_LIGHT_KEEP", b"s0")
  let _ = c_setenv(b"MBC_LIGHT_KEEP_OPT", b"-O1")
  let (jobs1, _) = split_jobs(
    c_file,
    objdir,
    cc,
    light_flags,
    [],
    init_flags,
    false,
    false,
    alt_flags=Some(orig_flags),
  )
  let fn_jobs1 = jobs1.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs1.length() >= 1)
  for j in fn_jobs1 {
    assert_true(starts(basename(j.src), b"s0"))
    assert_true(j.argv.contains(b"-O1"))
    assert_true(!j.argv.contains(b"-O2"))
    match j.alt_argv {
      Some(alt) => assert_true(alt.contains(b"-O2"))
      None => assert_true(false)
    }
  }
  let key_o1 = core_obj_key(cc, light_flags, init_flags, [], Some(orig_flags), c_file, path_join(top, b"out.o"))

  // 2. Non-matching MBC_LIGHT_KEEP with MBC_LIGHT_KEEP_OPT=-O1:
  //    unit stays at light_flags (-O0) and tries -O2 (alt_flags) from MBC_STORE first.
  let _ = c_setenv(b"MBC_LIGHT_KEEP", b"other_")
  let (jobs2, _) = split_jobs(
    c_file,
    objdir,
    cc,
    light_flags,
    [],
    init_flags,
    false,
    false,
    alt_flags=Some(orig_flags),
  )
  let fn_jobs2 = jobs2.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs2.length() >= 1)
  for j in fn_jobs2 {
    assert_true(j.argv.contains(b"-O0"))
    match j.alt_argv {
      Some(alt) => assert_true(alt.contains(b"-O2"))
      None => assert_true(false)
    }
  }

  // 3. MBC_LIGHT_KEEP matching unit with MBC_LIGHT_KEEP_OPT empty:
  //    kept unit stays at alt_flags (-O2) with no alt_argv; core_obj_key changes.
  let _ = c_setenv(b"MBC_LIGHT_KEEP", b"s0")
  let _ = c_setenv(b"MBC_LIGHT_KEEP_OPT", b"")
  let (jobs3, _) = split_jobs(
    c_file,
    objdir,
    cc,
    light_flags,
    [],
    init_flags,
    false,
    false,
    alt_flags=Some(orig_flags),
  )
  let fn_jobs3 = jobs3.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs3.length() >= 1)
  for j in fn_jobs3 {
    assert_true(j.argv.contains(b"-O2"))
    assert_true(j.alt_argv is None)
  }
  let key_unset = core_obj_key(cc, light_flags, init_flags, [], Some(orig_flags), c_file, path_join(top, b"out.o"))
  assert_true(key_o1 != key_unset)

  // 4. MBC_LIGHT_KEEP_OPT=-O2 matching alt_flags: no redundant alt_argv.
  let _ = c_setenv(b"MBC_LIGHT_KEEP_OPT", b"-O2")
  let (jobs4, _) = split_jobs(
    c_file,
    objdir,
    cc,
    light_flags,
    [],
    init_flags,
    false,
    false,
    alt_flags=Some(orig_flags),
  )
  let fn_jobs4 = jobs4.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs4.length() >= 1)
  for j in fn_jobs4 {
    assert_true(j.argv.contains(b"-O2"))
    assert_true(j.alt_argv is None)
  }

  let _ = c_setenv(b"MBC_LIGHT_KEEP", prev_keep.unwrap_or(b""))
  let _ = c_setenv(b"MBC_LIGHT_KEEP_OPT", prev_keep_opt.unwrap_or(b""))
  rmtree(top)
}

///|
test "MBC_TEST_OPT_UNITS compiles matching non-test units at MBC_TEST_OPT while preferring flags from MBC_STORE" {
  let top = tmp_path("test-opt-units")
  defer rmtree(top)
  let objdir = path_join(top, b"obj")
  makedirs(objdir)
  let c_file = path_join(top, b"prog.c")
  let src = utf8(
    prelude_src +
    "struct _M0TP1a1T;\n" +
    "struct _M0TP1a1T { int32_t x; };\n" +
    "int32_t _M0FP1a3add(int32_t a, int32_t b) { return a + b; }\n" +
    "void moonbit_init() {}\n" +
    "int main(int argc, char** argv) { (void)argc; (void)argv; return _M0FP1a3add(1, 2); }\n",
  )
  assert_true(write_file(c_file, src))

  let prev_opt = getenv("MBC_TEST_OPT")
  let prev_units = getenv("MBC_TEST_OPT_UNITS")
  defer ignore(c_setenv(b"MBC_TEST_OPT", prev_opt.unwrap_or(b"")))
  defer ignore(c_setenv(b"MBC_TEST_OPT_UNITS", prev_units.unwrap_or(b"")))
  let cc = [b"clang"]
  let orig_flags = [b"-O2"]
  let init_flags = [b"-O0"]

  // 1. Matching prefix compiles at MBC_TEST_OPT (-O1) and prefers flags (-O2) from MBC_STORE via alt_argv;
  //    init/data units stay unaffected.
  let _ = c_setenv(b"MBC_TEST_OPT", b"-O1")
  let _ = c_setenv(b"MBC_TEST_OPT_UNITS", b"s0")
  let (jobs1, _) = split_jobs(
    c_file,
    objdir,
    cc,
    orig_flags,
    [],
    init_flags,
    false,
    false,
  )
  let fn_jobs1 = jobs1.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  let special_jobs1 = jobs1.filter(fn(j) {
    let n = basename(j.src)
    is_init(n) || is_data(n)
  })
  assert_true(fn_jobs1.length() >= 1)
  assert_true(special_jobs1.length() >= 1)
  for j in fn_jobs1 {
    assert_true(j.argv.contains(b"-O1"))
    assert_true(!j.argv.contains(b"-O2"))
    match j.alt_argv {
      Some(alt) => {
        assert_true(alt.contains(b"-O2"))
        assert_true(!alt.contains(b"-O1"))
      }
      None => assert_true(false)
    }
  }
  for j in special_jobs1 {
    assert_true(!j.argv.contains(b"-O1"))
  }
  let key_with_units = core_obj_key(cc, orig_flags, init_flags, [], None, c_file, path_join(top, b"out.o"))

  // 2. Non-matching prefix keeps flags (-O2) with no alt_argv.
  let _ = c_setenv(b"MBC_TEST_OPT_UNITS", b"other_")
  let (jobs2, _) = split_jobs(
    c_file,
    objdir,
    cc,
    orig_flags,
    [],
    init_flags,
    false,
    false,
  )
  let fn_jobs2 = jobs2.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs2.length() >= 1)
  for j in fn_jobs2 {
    assert_true(j.argv.contains(b"-O2"))
    assert_true(!j.argv.contains(b"-O1"))
    assert_true(j.alt_argv is None)
  }

  // 3. Empty MBC_TEST_OPT_UNITS keeps non-test units at flags (-O2) and changes core_obj_key.
  let _ = c_setenv(b"MBC_TEST_OPT_UNITS", b"")
  let key_empty = core_obj_key(cc, orig_flags, init_flags, [], None, c_file, path_join(top, b"out.o"))
  assert_true(key_with_units != key_empty)

  // 4. LTO disables MBC_TEST_OPT / MBC_TEST_OPT_UNITS.
  let _ = c_setenv(b"MBC_TEST_OPT_UNITS", b"s0")
  let (jobs4, _) = split_jobs(
    c_file,
    objdir,
    cc,
    orig_flags,
    [],
    init_flags,
    false,
    true,
  )
  let fn_jobs4 = jobs4.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs4.length() >= 1)
  for j in fn_jobs4 {
    assert_true(j.argv.contains(b"-O2"))
    assert_true(!j.argv.contains(b"-O1"))
    assert_true(j.alt_argv is None)
  }

  // 5. MBC_LIGHT_TESTS program (alt_flags is Some): MBC_TEST_OPT_UNITS is inactive.
  let (jobs5, _) = split_jobs(
    c_file,
    objdir,
    cc,
    [b"-O0"],
    [],
    init_flags,
    false,
    false,
    alt_flags=Some(orig_flags),
  )
  let fn_jobs5 = jobs5.filter(fn(j) {
    let n = basename(j.src)
    !is_init(n) && !is_data(n)
  })
  assert_true(fn_jobs5.length() >= 1)
  for j in fn_jobs5 {
    assert_true(j.argv.contains(b"-O0"))
    assert_true(!j.argv.contains(b"-O1"))
    match j.alt_argv {
      Some(alt) => assert_true(alt.contains(b"-O2"))
      None => assert_true(false)
    }
  }

  // 6. matches_unit_label handles exact `.c` unit names, single-chunk (<label>.c), multi-chunk (<label>_*.c),
  //    trailing-underscore prefixes, and rejects partial-name false positives.
  assert_true(matches_unit_label(b"s0.c", b"s0.c"))
  assert_true(!matches_unit_label(b"s0_1.c", b"s0.c"))
  assert_true(matches_unit_label(b"pkg_replay.c", b"pkg_replay"))
  assert_true(matches_unit_label(b"pkg_replay_0.c", b"pkg_replay"))
  assert_true(!matches_unit_label(b"pkg_replay2.c", b"pkg_replay"))
  assert_true(matches_unit_label(b"pkg_pages_6.c", b"pkg_pages_"))
  assert_true(!matches_unit_label(b"pkg_pages.c", b"pkg_pages_"))
  assert_true(!matches_unit_label(b"s0.c", b""))
}

///|
test "MBC_PASS_WAIT gates links and out/core compiles without blocking core_obj or unrelated stubs" {
  assert_true(pass_needs_gate(true, [b"-o", b"stillfail.exe", b"a.o"]))
  assert_true(!pass_needs_gate(false, [b"-O2", b"-c", b"host.c", b"-o", b"host.o"]))
  assert_true(
    pass_needs_gate(false, [
      b"-O2",
      b"-Iout/core/ghostty-vt/include",
      b"-c",
      b"terminal_ghostty.c",
      b"-o",
      b"terminal_ghostty.o",
    ]),
  )
  assert_true(
    pass_needs_gate(false, [
      b"-Iout\\core\\ghostty-vt\\include",
      b"-c",
      b"terminal_ghostty.c",
      b"-o",
      b"terminal_ghostty.o",
    ]),
  )
  if windows {
    return
  }
  let cc = match which(b"cc") {
    Some(p) => p
    None => return
  }
  let top = tmp_path("pass-wait")
  let core_dir = path_join(top, b"__moonbit_link_core__")
  let inc_dir = path_join(top, b"out/core/inc")
  makedirs(core_dir)
  makedirs(inc_dir)

  let gate = path_join(top, b"native-pending")
  let failed = cat([gate, b".failed"])
  let prog_c = path_join(top, b"prog.c")
  let prog_o = path_join(core_dir, b"prog.o")
  let plain_c = path_join(top, b"plain.c")
  let plain_o = path_join(top, b"plain.o")
  let stub_c = path_join(top, b"stub.c")
  let stub_o = path_join(top, b"stub.o")
  let delayed_h = path_join(inc_dir, b"delayed.h")

  assert_true(
    write_file(
      prog_c,
      utf8(
        prelude_src +
        "struct _M0TP1a1T;\n" +
        "int32_t _M0FP1a3one(void) { return 1; }\n" +
        "void moonbit_init(void) {}\n" +
        "int main(void) { return _M0FP1a3one(); }\n",
      ),
    ),
  )
  assert_true(write_file(plain_c, b"int plain_val(void) { return 7; }\n"))
  assert_true(
    write_file(
      stub_c,
      b"#include \"delayed.h\"\nint stub_val(void) { return DELAYED_VAL; }\n",
    ),
  )
  assert_true(write_file(delayed_h, b"#define DELAYED_VAL 42\n"))

  let prev_pass = getenv("MBC_PASS_WAIT")
  let prev_store = getenv("MBC_STORE")
  defer {
    let _ = c_setenv(b"MBC_PASS_WAIT", prev_pass.unwrap_or(b""))
    let _ = c_setenv(b"MBC_STORE", prev_store.unwrap_or(b""))
  }
  let _ = c_setenv(b"MBC_STORE", b"")
  let _ = c_setenv(b"MBC_PASS_WAIT", gate)

  // 1. Gate file present: core_obj and unrelated stub compiles proceed without waiting.
  assert_true(write_file(gate, b""))
  let c_core = run_wrap([
    "--real",
    str(cc),
    "--",
    "-O1",
    "-c",
    str(prog_c),
    "-o",
    str(prog_o),
  ])
  assert_eq(c_core, 0)
  assert_true(is_file(prog_o))
  let c_plain = run_wrap([
    "--real",
    str(cc),
    "--",
    "-O1",
    "-c",
    str(plain_c),
    "-o",
    str(plain_o),
  ])
  assert_eq(c_plain, 0)
  assert_true(is_file(plain_o))
  assert_true(exists(gate))

  // 2. Fail fast on .failed both while gate exists and after gate is removed.
  assert_true(write_file(failed, b""))
  assert_eq(
    wait_for_gate_result("MBC_PASS_WAIT", "MBC_PASS_WAIT_SECS"),
    Err("MBC_PASS_WAIT failed"),
  )
  let _ = c_remove(gate)
  assert_eq(
    wait_for_gate_result("MBC_PASS_WAIT", "MBC_PASS_WAIT_SECS"),
    Err("MBC_PASS_WAIT failed"),
  )
  let _ = c_remove(failed)
  assert_eq(
    wait_for_gate_result("MBC_PASS_WAIT", "MBC_PASS_WAIT_SECS"),
    Ok(()),
  )

  // 3. Once gate is cleared, an out/core-dependent pass-through compile succeeds.
  let c_stub = run_wrap([
    "--real",
    str(cc),
    "--",
    "-O1",
    "-I",
    str(inc_dir),
    "-c",
    str(stub_c),
    "-o",
    str(stub_o),
  ])
  assert_eq(c_stub, 0)
  assert_true(is_file(stub_o))
}
