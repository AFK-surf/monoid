// The splitter on made-up C: each kind of item, the stable names, what each unit declares, moonbit_init's pieces,
// each refusal. (scripts/mbc_test.sh builds programs with it.)

///|
let prelude_src : String =
  #|#include <stdint.h>
  #|#include <stdio.h>
  #|#ifdef __cplusplus
  #|extern "C" {
  #|#endif
  #|static inline int32_t helper(int32_t x) { return x + 1; }
  #|#define TWICE(x) ((x) * 2)
  #|#ifndef HAS_NO_SUCH_BUILTIN
  #|/* the prelude's own definitions that are not static (as its software clz without the builtins): data.c's */
  #|int32_t pre_twice(int32_t x) {
  #|  return x * 2;
  #|}
  #|const int32_t pre_tab[2] = {5, 6};
  #|#endif
  #|#ifdef __cplusplus
  #|}
  #|#endif
  #|

///|
let items_src : String =
  #|struct _M0TP1a1T;
  #|
  #|struct _M0TP1a1T {
  #|  int32_t x;
  #|  /* a comment with a } in it */
  #|  int32_t y;
  #|};
  #|
  #|typedef struct _M0TP1a1T _M0TP1a1Alias;
  #|
  #|int32_t _M0FP1a3add(
  #|  int32_t,
  #|  int32_t
  #|);
  #|
  #|#ifndef Moonbit_thing
  #|#define Moonbit_thing _M0FP1a3add
  #|#endif
  #|
  #|#define _M0FP1a3ffi puts
  #|
  #|int _M0FP1a3ffi(const char*);
  #|
  #|struct { int32_t rc; uint32_t meta; uint16_t const data[3]; } const _M0S1 =
  #|  { 1, 2, {104, 105, 0} };
  #|
  #|struct _M0TP1a1T _M0G1 = { 3, 4 };
  #|
  #|int32_t _M0G2;
  #|
  #|const char _M0G3[] = "a ; string } with { braces";
  #|
  #|static int32_t _M0FP1a6hidden(int32_t x) {
  #|  return x * 3;
  #|}
  #|
  #|int32_t _M0FP1a3add(int32_t a, int32_t b) {
  #|  #line 3 "/some/where/main.mbt"
  #|  if (a > b) {
  #|    return a - b + _M0FP1a6hidden(1);
  #|  }
  #|  return a + b + helper(0) - 1;
  #|}
  #|
  #|int32_t _M0FP1a3get() {
  #|  return _M0G1.x + _M0G2 + (int32_t)_M0S1.data[0] + TWICE(1) + Moonbit_thing(0, 0) + (_M0G3[0] == 'a')
  #|    + pre_twice(1) + pre_tab[1];
  #|}
  #|
  #|void moonbit_init() {
  #|  _M0G2 = _M0FP1a3add(1, 2);
  #|  goto join_2;
  #|  _M0G2 = -100;
  #|  join_2:;
  #|}
  #|
  #|int main(int argc, char** argv) {
  #|  moonbit_init();
  #|  printf("%d\n", _M0FP1a3get());
  #|  return 0;
  #|}
  #|

///|
/// The split's files (name: text) and what it made
fn sp(src : String, unit_bytes? : Int = 0) -> (Map[String, String], Split) raise SplitError {
  let dir = tmp_path("t")
  makedirs(dir)
  let s = {
    errdefer rmtree(dir)
    split(utf8(src), dir, unit_bytes~)
  }
  let out = Map([])
  for f in s.files {
    out[str(f.0)] = str(read_file(path_join(dir, f.0)).unwrap())
  }
  rmtree(dir)
  (out, s)
}

///|
fn occurs(hay : String, needle : String) -> Int {
  count(utf8(hay), utf8(needle))
}

///|
fn has(hay : String, needle : String) -> Bool {
  occurs(hay, needle) > 0
}

///|
fn stat_of(s : Split, name : String) -> Int {
  for x in s.stats {
    if x.0 == name {
      return x.1
    }
  }
  -1
}

///|
/// The functions' units
fn fn_units(files : Map[String, String]) -> Array[String] {
  let out = []
  for n, _ in files {
    if n.has_suffix(".c") && !n.has_prefix("data") && !n.has_prefix("init.") {
      out.push(n)
    }
  }
  out.sort()
  out
}

///|
test "data and selected units share compile commands across optimization levels" {
  let env_name = b"MBC_LIGHT_UNITS"
  let previous = getenv("MBC_LIGHT_UNITS").unwrap_or(b"")
  defer ignore(c_setenv(env_name, previous))
  assert_true(is_data(b"data.c"))
  assert_true(is_data(b"data_layout.c"))
  assert_false(is_data(b"database.c"))
  assert_false(is_data(b"init.c"))
  assert_eq(c_setenv(env_name, b" \t "), 1)
  assert_false(is_light_unit(b"fixture_4.c"))
  assert_eq(c_setenv(env_name, b"  demo_\tfixture_\tpkg_replay\n"), 1)
  assert_true(is_light_unit(b"demo_1.c"))
  assert_true(is_light_unit(b"fixture_4.c"))
  assert_false(is_light_unit(b"demo.c"))
  assert_false(is_light_unit(b"other_fixture_4.c"))
  assert_true(is_light_unit(b"pkg_replay.c"))
  assert_true(is_light_unit(b"pkg_replay_0.c"))
  assert_false(is_light_unit(b"pkg_replay2.c"))

  let c = prelude_src + "\n" + items_src
  let (files, _) = sp(c)
  let function_unit = utf8(fn_units(files)[0])
  assert_eq(c_setenv(env_name, function_unit), 1)
  let dir = tmp_path("light units")
  makedirs(dir)
  defer rmtree(dir)
  let src = path_join(dir, b"sample.c")
  let objs = path_join(dir, b"objects")
  assert_true(write_file(src, utf8(c)))
  makedirs(objs)
  let cc = [b"clang"]
  let flags0 = [b"-O2", b"-Wall"]
  let flags = [b"-Wall", b"-O0"]
  let gen_flags = [b"-DGEN=1"]
  let (main_jobs, _) = split_jobs(src, objs, cc, flags0, gen_flags, [b"-O0"], false, false)
  let (branch_jobs, _) = split_jobs(
    src, objs, cc, flags, gen_flags, [b"-O0"], false, false, alt_flags=Some(flags0),
  )
  let mut checked = 0
  for i, main_job in main_jobs {
    let name = basename(main_job.src)
    if is_data(name) || name == function_unit {
      let branch_job = branch_jobs[i]
      assert_eq(branch_job.src, main_job.src)
      assert_eq(
        main_job.argv,
        compile_args(cc, [b"-Wall", b"-O0", b"-DGEN=1"], main_job.src, main_job.obj, false).0,
      )
      assert_eq(branch_job.argv, main_job.argv)
      let fallback = compile_args(
        cc, [b"-O2", b"-Wall", b"-DGEN=1"], main_job.src, main_job.obj, false,
      ).0
      assert_eq(main_job.alt_argv, Some(fallback))
      assert_eq(branch_job.alt_argv, Some(fallback))
      checked += 1
    }
  }
  assert_true(checked >= 3)
  assert_eq(
    unopt_flags([b"/GL", b"/O2", b"-Os", b"/W4"], [b"/Od"], true),
    [b"/GL", b"/W4", b"/Od"],
  )
}

///|
test "units MBC_LIGHT_KEEP names stay at the program's level in a light program" {
  let env_name = b"MBC_LIGHT_KEEP"
  let previous = getenv("MBC_LIGHT_KEEP").unwrap_or(b"")
  defer ignore(c_setenv(env_name, previous))
  assert_eq(c_setenv(env_name, b" \t "), 1)
  assert_false(is_light_keep(b"view_1.c"))
  assert_eq(c_setenv(env_name, b"  view_\tflex_\n"), 1)
  assert_true(is_light_keep(b"view_1.c"))
  assert_true(is_light_keep(b"flex_4.c"))
  assert_false(is_light_keep(b"page_view_1.c"))
  let c = prelude_src + "\n" + items_src
  let (files, _) = sp(c)
  let kept_unit = utf8(fn_units(files)[0])
  let dir = tmp_path("light keep")
  makedirs(dir)
  defer rmtree(dir)
  let src = path_join(dir, b"sample.c")
  let objs = path_join(dir, b"objects")
  assert_true(write_file(src, utf8(c)))
  makedirs(objs)
  let cc = [b"clang"]
  let flags0 = [b"-O2", b"-Wall"]
  let flags = [b"-Wall", b"-O0"]
  let (main_jobs, _) = split_jobs(src, objs, cc, flags0, [], [b"-O0"], false, false)
  // (the function unit named, then not: at -O2 with nothing behind it, then at -O0 with -O2 tried first)
  for keep in [kept_unit, b"other_"] {
    assert_eq(c_setenv(env_name, keep), 1)
    let (light_jobs, _) = split_jobs(
      src, objs, cc, flags, [], [b"-O0"], false, false, alt_flags=Some(flags0),
    )
    // (without a light program, MBC_LIGHT_KEEP changes nothing)
    let (plain_jobs, _) = split_jobs(src, objs, cc, flags, [], [b"-O0"], false, false)
    let mut checked = 0
    for i, main_job in main_jobs {
      let name = basename(main_job.src)
      if name != kept_unit {
        continue
      }
      let job = light_jobs[i]
      let optimized = compile_args(cc, flags0, main_job.src, main_job.obj, false).0
      let unoptimized = compile_args(cc, flags, main_job.src, main_job.obj, false).0
      assert_eq(main_job.argv, optimized)
      assert_eq(plain_jobs[i].argv, unoptimized)
      if keep == kept_unit {
        // at -O2, the store's key main's own
        assert_eq(job.argv, optimized)
        assert_eq(job.alt_argv, None)
      } else {
        assert_eq(job.argv, unoptimized)
        assert_eq(job.alt_argv, Some(optimized))
      }
      checked += 1
    }
    assert_eq(checked, 1)
  }
  // (data and init units are never kept, whatever is named)
  assert_eq(c_setenv(env_name, b"data init"), 1)
  let (light_jobs, _) = split_jobs(
    src, objs, cc, flags, [], [b"-O0"], false, false, alt_flags=Some(flags0),
  )
  for job in light_jobs {
    let name = basename(job.src)
    if is_data(name) || is_init(name) {
      assert_true(job.alt_argv is Some(_))
    }
  }
}

///|
/// A package's own function, its whitebox test's and its blackbox test's, by their #line's files
let tests_src : String =
  #|struct _M0TP1a1T;
  #|
  #|struct _M0TP1a1T {
  #|  int32_t x;
  #|};
  #|
  #|int32_t _M0FP1a3one(int32_t x) {
  #|  #line 1 "/w/src/a/foo.mbt"
  #|  return x + 1;
  #|}
  #|
  #|int32_t _M0FP1a3two(int32_t x) {
  #|  #line 1 "/w/src/a/foo_wbtest.mbt"
  #|  return _M0FP1a3one(x) * 2;
  #|}
  #|
  #|int32_t _M0FP1a5three(int32_t x) {
  #|  #line 1 "/w/src/a/bar_test.mbt"
  #|  return _M0FP1a3two(x) - 3;
  #|}
  #|
  #|void moonbit_init() {
  #|}
  #|
  #|int main(int argc, char** argv) {
  #|  moonbit_init();
  #|  return _M0FP1a5three(1);
  #|}
  #|

///|
test "a test's functions in a unit of their own, test.<unit>, compiled at MBC_TEST_OPT" {
  let c = prelude_src + "\n" + tests_src
  let (files, _) = sp(c)
  let units = fn_units(files)
  let own = units.filter(fn(n) { has(files[n], "foo.mbt") })
  let tests = units.filter(fn(n) {
    has(files[n], "foo_wbtest.mbt") || has(files[n], "bar_test.mbt")
  })
  assert_eq(own.length(), 1)
  assert_eq(tests.length(), 1)
  // (both tests' in it, none of the package's own; in the unit the package's own is in, named test.<that>)
  assert_true(has(files[tests[0]], "foo_wbtest.mbt") && has(files[tests[0]], "bar_test.mbt"))
  assert_false(has(files[tests[0]], "foo.mbt\""))
  assert_false(has(files[own[0]], "_test.mbt"))
  assert_eq(tests[0], "test." + own[0])
  assert_true(is_test_unit(utf8(tests[0])))
  assert_false(is_test_unit(utf8(own[0])))
  assert_eq(with_level([b"-O2", b"-Wall", b"-Os"], [b"-O1"]), [b"-O1", b"-Wall"])
  assert_eq(with_level([b"-Wall"], [b"-O1"]), [b"-Wall", b"-O1"])

  let env_name = b"MBC_TEST_OPT"
  let previous = getenv("MBC_TEST_OPT")
  defer ignore(c_setenv(env_name, previous.unwrap_or(b"")))
  let dir = tmp_path("test units")
  makedirs(dir)
  defer rmtree(dir)
  let src = path_join(dir, b"sample.c")
  let objs = path_join(dir, b"objects")
  assert_true(write_file(src, utf8(c)))
  makedirs(objs)
  let cc = [b"clang"]
  let flags = [b"-O2", b"-Wall"]
  let test_flags = [b"-O1", b"-Wall"]
  let light = [b"-Wall", b"-O0"]
  let own_c = utf8(own[0])
  let test_c = utf8(tests[0])
  let job_of = fn(jobs : Array[Job], name : Bytes) -> Job {
    jobs.search_by(fn(j) { basename(j.src) == name }).map(fn(i) { jobs[i] }).unwrap()
  }
  // (unset, and only blanks: every unit at the program's level)
  for v in [b"", b" \t "] {
    assert_eq(c_setenv(env_name, v), 1)
    let (jobs, _) = split_jobs(src, objs, cc, flags, [], [b"-O0"], false, false)
    for name in [own_c, test_c] {
      let j = job_of(jobs, name)
      assert_eq(j.argv, compile_args(cc, flags, j.src, j.obj, false).0)
      assert_eq(j.alt_argv, None)
    }
  }
  assert_eq(c_setenv(env_name, b" -O1 "), 1)
  let (jobs, _) = split_jobs(src, objs, cc, flags, [], [b"-O0"], false, false)
  let o = job_of(jobs, own_c)
  assert_eq(o.argv, compile_args(cc, flags, o.src, o.obj, false).0)
  assert_eq(o.alt_argv, None)
  let t = job_of(jobs, test_c)
  assert_eq(t.argv, compile_args(cc, test_flags, t.src, t.obj, false).0)
  assert_eq(t.alt_argv, Some(compile_args(cc, flags, t.src, t.obj, false).0))
  for j in jobs {
    let name = basename(j.src)
    if is_data(name) || is_init(name) {
      assert_false(j.argv.contains(b"-O1"))
    }
  }
  // (said the program's own level, nothing to fall back on)
  assert_eq(c_setenv(env_name, b"-O2"), 1)
  let (same, _) = split_jobs(src, objs, cc, flags, [], [b"-O0"], false, false)
  assert_eq(job_of(same, test_c).argv, compile_args(cc, flags, t.src, t.obj, false).0)
  assert_eq(job_of(same, test_c).alt_argv, None)
  // (a program of MBC_LIGHT_TESTS keeps its lighter level; LTO and MSVC are left as they are)
  assert_eq(c_setenv(env_name, b"-O1"), 1)
  let (lj, _) = split_jobs(
    src, objs, cc, light, [], [b"-O0"], false, false, alt_flags=Some(flags),
  )
  let l = job_of(lj, test_c)
  assert_eq(l.argv, compile_args(cc, light, l.src, l.obj, false).0)
  assert_eq(l.alt_argv, Some(compile_args(cc, flags, l.src, l.obj, false).0))
  let (tj, _) = split_jobs(src, objs, cc, flags, [], [b"-O0"], false, true)
  assert_false(job_of(tj, test_c).argv.contains(b"-O1"))
  // a test unit's object stays as the units are split again; one of a unit gone goes
  let kept = path_join(objs, cat([b"u_", sub(test_c, 0, test_c.length() - 2), b".o"]))
  let gone = path_join(objs, b"u_test.gone.o")
  for f in [kept, cat([kept, b".d"]), cat([kept, b".mbc"]), gone, cat([gone, b".mbc"])] {
    assert_true(write_file(f, b"x"))
  }
  let _ = split_jobs(src, objs, cc, flags, [], [b"-O0"], false, false)
  assert_true(is_file(kept))
  assert_true(is_file(cat([kept, b".d"])))
  assert_true(is_file(cat([kept, b".mbc"])))
  assert_false(is_file(gone))
  assert_false(is_file(cat([gone, b".mbc"])))
}

///|
test "the store prefers an optimized object and falls back to the light object" {
  let dir = tmp_path("store optimization levels")
  makedirs(dir)
  defer rmtree(dir)
  let src = path_join(dir, b"unit.c")
  let header = path_join(dir, b"unit.h")
  let obj = path_join(dir, b"unit.o")
  let store = path_join(dir, b"store")
  assert_true(write_file(src, b"#include \"unit.h\"\n"))
  assert_true(write_file(header, b"#define VALUE 1\n"))
  let cc = [b"clang"]
  let (argv, depfile) = compile_args(cc, [b"-O0"], src, obj, false)
  let (alt, _) = compile_args(cc, [b"-O2"], src, obj, false)
  let job = Job::new(src, obj, argv, depfile, 1L, cc, alt_argv=Some(alt))
  let light = job.store_dir(store)
  let optimized = job.store_dir_of(store, alt)
  let deps = deps_text([header]).unwrap()
  for entry in [(light, b"light"), (optimized, b"optimized")] {
    let (path, contents) = entry
    makedirs(path)
    assert_true(write_file(path_join(path, b"obj"), contents))
    assert_true(write_file(path_join(path, b"deps"), deps))
  }
  assert_true(job.from_store(store))
  assert_eq(read_file(obj), Some(b"optimized"))
  rmtree(optimized)
  assert_true(job.from_store(store))
  assert_eq(read_file(obj), Some(b"light"))
}

///|
test "kinds" {
  let (files, m) = sp(prelude_src + "\n" + items_src)
  assert_eq(m.functions, 5)
  assert_eq(m.globals, 4)
  assert_eq(stat_of(m, "types"), 3)
  assert_eq(stat_of(m, "statics_dropped"), 1)
  assert_eq(stat_of(m, "prelude_definitions"), 2)
  let decls = files["decls.h"]
  assert_true(has(decls, "#ifdef CSPLIT_DEFS\n/* the prelude"))
  assert_true(
    has(
      decls, "  return x * 2;\n}\n#else\nint32_t pre_twice(int32_t x);\n#endif",
    ),
  )
  assert_true(has(decls, "#else\nextern const int32_t pre_tab[2];\n#endif"))
  let data = files["data.c"]
  assert_true(has(data, "#define CSPLIT_DEFS"))
  // (none twice)
  assert_false(has(data, "_M0G1"))
  let globals = one_data(files)
  for g in ["_M0G1 =", "_M0G2;", "_M0G3[] =", "const _M0S1 ="] {
    assert_eq(occurs(globals, g), 1)
  }
  assert_true(m.made_global.contains(b"_M0FP1a6hidden"))
  assert_true(has(decls, "#define _M0FP1a3ffi puts"))
  assert_true(has(decls, "static inline int32_t helper"))
  let externs = files["externs.h"]
  assert_true(
    has(
      externs, "extern struct { int32_t rc; uint32_t meta; uint16_t const data[3]; } const _M0S1;",
    ),
  )
  assert_true(has(externs, "extern int32_t _M0G2;"))
  assert_true(has(externs, "extern const char _M0G3[];"))
  assert_true(has(files["init.c"], "void moonbit_init()"))
  // every function in exactly one unit, and static no more
  let body = fn_units(files).map(fn(n) { files[n] }).fold(init="", fn(a, b) { a + b })
  for name in ["_M0FP1a3add(int32_t a", "_M0FP1a3get() {", "int main("] {
    assert_eq(occurs(body, name), 1)
  }
  assert_false(has(body, "static int32_t"))
  assert_true(has(body, "CSPLIT_INTERNAL int32_t _Mz"))
  assert_true(
    has(
      decls, "#define CSPLIT_INTERNAL __attribute__((visibility(\"hidden\")))",
    ),
  )
  // a prototype for the function moonc defined without one
  assert_true(has(decls, "void moonbit_init();"))
  assert_false(has(decls + externs, "_M0G1 = {"))
}

///|
fn prog_stable(n : Int, extra : String) -> String {
  let n1 = n + 1
  let n7 = n + 7
  prelude_src +
  "\n" +
  (
    $|struct _M0TP11a1T;
    $|
    $|struct _M0TP11a1T {
    $|  int32_t x;
    $|};
    $|
    $|struct _M0TP11b1U {
    $|  int32_t y;
    $|};
    $|
    $|static struct { int32_t rc; uint16_t const data[2]; } const moonbit_string_literal_\{n} =
    $|  { 1, {104, 0} };
    $|
    $|int32_t _M0FP11a3add(int32_t, int32_t);
    $|
    $|static int32_t _M0FP11a4callC\{n}l9(int32_t);
    $|
    $|static int32_t _M0FP11b4only(int32_t);
    $|
    $|#define _M0FP11b3ffi b_real
    $|
    $|#ifndef Moonbit_unused
    $|#define Moonbit_unused _M0FP11c3zzz
    $|#endif
    $|
    $|int32_t b_real(int32_t);
    $|
    $|\{extra}
    $|static int32_t _M0FP11a4callC\{n}l9(int32_t _M0L1xS\{n}) {
    $|  int32_t _M0L6_2atmpS\{n1} = _M0L1xS\{n} + (int32_t)moonbit_string_literal_\{n}.data[0];
    $|  goto joinlet_\{n};
    $|  joinlet_\{n}:
    $|  return _M0L6_2atmpS\{n1};
    $|}
    $|
    $|int32_t _M0FP11a3add(int32_t a, int32_t b) {
    $|  struct _M0TP11a1T t = { .x = a };
    $|  return t.x + b + _M0FP11a4callC\{n}l9(0);
    $|}
    $|
    $|static int32_t _M0FP11b4only(int32_t _M0L1yS\{n7}) {
    $|  struct _M0TP11b1U u = { _M0L1yS\{n7} };
    $|  return u.y + _M0FP11b3ffi(0);
    $|}
    $|
    $|void moonbit_init() {
    $|}
    $|
    $|int main(int argc, char** argv) {
    $|  moonbit_init();
    $|  printf("%d", _M0FP11a3add(1, 2) + _M0FP11b4only(3));
    $|  return 0;
    $|}
    $|
  )
}

///|
test "stable" {
  // moonc's made-up numbers (locals, labels, anonymous functions, string literals) another build numbers otherwise
  // give the same units; a package's functions in its unit, with only what they use
  let (one, m) = sp(prog_stable(12, ""))
  let (two, _) = sp(prog_stable(345, "int32_t _M0FP11c5otherC9l9(int32_t);\n"))
  let units = fn_units(one)
  assert_eq(units, ["s0.c"]) // (two small packages: together)
  for n in units {
    assert_eq(one[n], two[n])
  }
  let u = one["s0.c"]
  assert_false(has(u, "S12"))
  assert_false(has(u, "joinlet_12"))
  assert_false(has(u, "moonbit_string_literal_12"))
  assert_true(has(u, "t.x")) // a member stays
  assert_true(has(u, "int32_t _M0FP11a3add(int32_t a")) // not static: its name kept
  assert_true(stat_of(m, "renamed") > 0)
  // a unit has what it uses only (a's functions over half a unit: a unit of its own; b's under: with the small ones)
  let (apart, _) = sp(prog_stable(12, ""), unit_bytes=600)
  assert_eq(fn_units(apart), ["a.c", "s0.c"])
  assert_true(has(apart["s0.c"], "int32_t y;"))
  assert_false(has(apart["s0.c"], "int32_t x;"))
  assert_true(has(apart["a.c"], "int32_t x;"))
  assert_false(has(apart["a.c"], "int32_t y;"))
  assert_true(has(apart["s0.c"], "int32_t b_real(int32_t);")) // what an FFI name stands for
  // a directive group in the units that use what it defines only (the test driver's FFI name is each program's)
  assert_true(has(apart["s0.c"], "#define _M0FP11b3ffi b_real"))
  assert_false(has(apart["a.c"], "#define _M0FP11b3ffi"))
  assert_false(has(apart["a.c"] + apart["s0.c"], "Moonbit_unused"))
}

///|
let by_content_src : String =
  #|struct _M0TP11a1T;
  #|
  #|static struct { int32_t rc; uint16_t const data[2]; } const moonbit_string_literal_3 = { 1, {104, 0} };
  #|
  #|static struct { int32_t rc; uint16_t const data[2]; } const moonbit_string_literal_9 = { 1, {105, 0} };
  #|
  #|static uint32_t const moonbit_layout_table_data[7] = { 1, 0, 2, 1, 2, 1, 0 };
  #|
  #|int32_t _M0FP11a3add(int32_t, int32_t);
  #|
  #|int32_t _M0FP11a3add(int32_t a, int32_t b) {
  #|  uint32_t x = Moonbit_make_regular_object_header(MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED, 0, 0);
  #|  uint32_t y = Moonbit_make_regular_object_header(MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED, 2, 0);
  #|  uint32_t z = Moonbit_make_regular_object_header(MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED, 5, 0);
  #|  return (int32_t)(x + y + z) + moonbit_string_literal_3.data[0] + moonbit_string_literal_9.data[0];
  #|}
  #|
  #|void moonbit_init() {
  #|}
  #|
  #|int main(int argc, char** argv) {
  #|  moonbit_init();
  #|  return _M0FP11a3add(1, 2);
  #|}
  #|

///|
/// (the layouts' names in the order they come, the literals' names sorted)
fn layout_names_in(files : Map[String, String]) -> (Array[String], Array[String], String) {
  let u = fn_units(files).map(fn(n) { files[n] }).fold(init="", fn(a, b) { a + b })
  let ub = utf8(u)
  let lay = []
  let mut p = 0
  while true {
    let k = find(ub, b"INDEXED, ", p)
    if k < 0 {
      break
    }
    let e = ident_end(ub, k + 9)
    lay.push(str(ub[k + 9:e]))
    p = e
  }
  let lit = BSet::new()
  p = 0
  while true {
    let k = find(ub, b"_Ms", p)
    if k < 0 {
      break
    }
    let e = ident_end(ub, k)
    if starts_at(ub, e, b".data") {
      lit.add(sub(ub, k, e))
    }
    p = e
  }
  (lay, lit.sorted().map(fn(b) { str(b) }), files["data_layout.c"])
}

///|
test "by content, apart" {
  // string literals and layouts named by their content: two contents whose hashes are the same named apart, the
  // same each time; two layouts the same, one name (and the first's offset)
  let src = prelude_src + "\n" + by_content_src
  let (lay, lit, data) = layout_names_in(sp(src).0)
  assert_eq(lay[0], lay[2]) // offsets 0 and 5: the same words
  assert_true(lay[0] != lay[1])
  assert_eq(lit.length(), 2)
  assert_true(has(data, "const uint32_t \{lay[0]} = 0;")) // (the first of the two)
  same_hash.val = true
  let apart = {
    errdefer {
      same_hash.val = false
    }
    let r = [layout_names_in(sp(src).0), layout_names_in(sp(src).0)]
    same_hash.val = false
    r
  }
  for x in apart {
    let (lay2, lit2, data2) = x
    assert_eq(lay2[0], lay2[2])
    assert_true(lay2[0] != lay2[1])
    let first2 = [lay2[0], lay2[1]]
    first2.sort()
    assert_eq(first2, ["csplit_layout_0", "csplit_layout_0_1"])
    assert_eq(lit2, ["_Ms0", "_Ms0_1"])
    assert_true(has(data2, "const uint32_t \{lay2[1]} = 2;"))
  }
}

///|
fn init_text(n : Int, b_value : Int) -> String {
  let n1 = n + 1
  let n2 = n + 2
  let n3 = n + 3
  (
    $|void moonbit_init() {
    $|  moonbit_layout_table = moonbit_layout_table_data;
    $|  int32_t _M0L6_2atmpS\{n};
    $|  int32_t _M0L6_2atmpS\{n1};
    $|  int32_t _M0L1iS\{n2};
    $|  struct _M0TP11a1T _M0L6_2atmpS\{n3};
    $|  _M0L6_2atmpS\{n} = 7;
    $|  _M0FP11a1x = _M0L6_2atmpS\{n} + 1;
    $|  moonbit_decref(_M0L6_2atmpS\{n});
    $|  _M0L6_2atmpS\{n3} = (struct _M0TP11a1T){
    $|    .x = 1
    $|  };
    $|  Moonbit_object_header(_M0FP11a1y)->meta = _M0L6_2atmpS\{n3}.x;
    $|  _M0L1iS\{n2} = 0;
    $|  while (1) {
    $|    if (_M0L1iS\{n2} < 3) {
    $|      _M0FP11b1z[_M0L1iS\{n2}] = \{b_value};
    $|    } else {
    $|      break;
    $|    }
    $|    _M0L1iS\{n2} += 1;
    $|  }
    $|  _M0FP11b1w = 0;
    $|  do {
    $|    _M0FP11b1w += 1;
    $|  } while (_M0FP11b1w < 2);
    $|  _M0L6_2atmpS\{n1} = 5;
    $|  _M0FP11a1v = _M0L6_2atmpS\{n1};
    $|  _M0FP11b1u = _M0L6_2atmpS\{n1};
    $|  _M0FP11c1t = 1;
    $|}
    $|
  )
}

///|
/// The init program of scripts/mbc_test.sh too (it prints 8 5 4 2 5 1 1)
fn prog_init(n : Int, b_value : Int) -> String {
  prelude_src +
  "\n" +
  (
    #|struct _M0TP11a1T;
    #|
    #|struct _M0TP11a1T {
    #|  int32_t x;
    #|};
    #|
    #|static uint32_t const moonbit_layout_table_data[1] = { 0 };
    #|
    #|uint32_t const* moonbit_layout_table;
    #|
    #|int32_t _M0FP11a1x;
    #|
    #|int32_t _M0FP11a1v;
    #|
    #|int32_t _M0FP11b1z[3];
    #|
    #|int32_t _M0FP11b1w;
    #|
    #|int32_t _M0FP11b1u;
    #|
    #|int32_t _M0FP11c1t;
    #|
    #|struct { uint32_t meta; } _M0FP11a1y_obj;
    #|
    #|#define Moonbit_object_header(p) (&_M0FP11a1y_obj)
    #|#define _M0FP11a1y 0
    #|#define moonbit_decref(x) ((void)(x))
    #|
    #|
  ) +
  init_text(n, b_value) +
  (
    #|
    #|int main(int argc, char** argv) {
    #|  moonbit_init();
    #|  printf("%d %d %d %d %d %d %u\n", _M0FP11a1x, _M0FP11a1v, _M0FP11b1z[2], _M0FP11b1w, _M0FP11b1u,
    #|         _M0FP11c1t, _M0FP11a1y_obj.meta);
    #|  return 0;
    #|}
    #|
  )
}

///|
test "init jumps stay after the values they use" {
  let src =
    #|void moonbit_init() {
    #|  int32_t value_1;
    #|  value_1 = 7;
    #|  goto join_2;
    #|  value_1 = -100;
    #|  join_2:;
    #|  _M0FP11a1x = value_1;
    #|}
  let pieces = init_pieces(utf8(src)).unwrap()
  assert_eq(pieces.length(), 1)
  assert_eq(str(strip(pieces[0].1)), "int32_t value_1;")
  assert_true(has(str(pieces[0].2), "value_1 = 7;\n  goto join_2;"))
  assert_true(init_decl(b"goto join_2;") is None)
  assert_true(init_decl(b"return value_1;") is None)
}

///|
test "a global named like a temporary is not a local: the pieces between its uses stay apart" {
  // (sf's space_5: _M0FP11a7space__5 ends as moonc's temporaries do, _\d+; read as a local, every piece from its
  // set to its last use was one)
  let src =
    #|void moonbit_init() {
    #|  _M0FP11a7space__5 = 4;
    #|  _M0FP11b1x = 1;
    #|  _M0FP11c1y = _M0FP11a7space__5;
    #|}
  let pieces = init_pieces(utf8(src)).unwrap()
  assert_eq(pieces.map(fn(p) { str(p.0) }), ["a", "b", "c"])
  assert_false(is_local(b"_M0FP11a7space__5"))
  assert_true(is_local(b"_M0L6_2atmpS10"))
  assert_true(is_local(b"_tmp_610671"))
}

///|
test "init pieces" {
  // moonbit_init in its packages' pieces: a global's temporaries and what lets them go with it, a local two share
  // keeping them one, blocks whole; package b changed, package a's unit the same
  let pieces = init_pieces(utf8(init_text(10, 4))).unwrap()
  assert_eq(pieces.map(fn(p) { str(p.0) }), ["a", "b", "a", "c"])
  let a = pieces[0]
  let b = pieces[1]
  let ab = pieces[2]
  let c = pieces[3]
  assert_true(str(lstrip(a.2)).has_prefix("moonbit_layout_table ="))
  assert_true(has(str(a.2), "moonbit_decref(_M0L6_2atmpS10)")) // (with the global its temporary was for)
  assert_true(has(str(a.1), "int32_t _M0L6_2atmpS10;"))
  assert_true(has(str(a.1), "struct _M0TP11a1T _M0L6_2atmpS13;"))
  assert_true(has(str(b.2), "_M0L1iS12 = 0;")) // (before the global it is for)
  assert_true(has(str(b.2), "} else {"))
  assert_true(has(str(b.2), "} while (_M0FP11b1w < 2);"))
  assert_true(has(str(ab.2), "_M0FP11b1u =")) // a local two packages' globals share: one piece, the first's
  assert_eq(str(strip(c.2)), "_M0FP11c1t = 1;")
  assert_true(init_pieces(b"void moonbit_init() {\n  if (x) {\n}\n") is None)
  let (one, m) = sp(prog_init(10, 4))
  assert_eq(stat_of(m, "init_pieces"), 4)
  let inits = []
  for n, _ in one {
    if n.has_prefix("init.") && n != "init.c" {
      inits.push(n)
    }
  }
  assert_eq(inits, ["init.s0.c"]) // (small: together)
  init_small.val = 0
  let (x, y) = {
    errdefer {
      init_small.val = 16 * 1024
    }
    let r = (sp(prog_init(10, 4)).0, sp(prog_init(90, 6)).0)
    init_small.val = 16 * 1024
    r
  }
  let xi = []
  for n, _ in x {
    if n.has_prefix("init.") && n != "init.c" {
      xi.push(n)
    }
  }
  xi.sort()
  assert_eq(xi, ["init.a.c", "init.b.c", "init.c.c"])
  assert_eq(x["init.a.c"], y["init.a.c"]) // (its locals numbered apart from moonc's)
  assert_eq(x["init.c.c"], y["init.c.c"])
  assert_true(x["init.b.c"] != y["init.b.c"])
  assert_eq(x["init.c"], y["init.c"])
}

///|
fn prog_declared(members : String, fn_name : String) -> String {
  prelude_src +
  "\n" +
  (
    $|struct _M0TP11a3Big;
    $|
    $|struct \{fn_name};
    $|
    $|struct _M0TP11a3Big {
    $|  \{members}
    $|};
    $|
    $|struct \{fn_name} {
    $|  int32_t(* code)(struct \{fn_name}*, int32_t);
    $|};
    $|
    $|int32_t _M0FP11a3get(struct _M0TP11a3Big*);
    $|
    $|int32_t _M0FP11b4pass(struct _M0TP11a3Big*, struct \{fn_name}*);
    $|
    $|int32_t _M0FP11a3get(struct _M0TP11a3Big* _M0L1bS3) {
    $|  return _M0L1bS3->$0;
    $|}
    $|
    $|int32_t _M0FP11b4pass(struct _M0TP11a3Big* _M0L1bS5, struct \{fn_name}* _M0L1fS6) {
    $|  return _M0FP11a3get(_M0L1bS5) + _M0L1fS6->code(_M0L1fS6, 1);
    $|}
    $|
    $|void moonbit_init() {
    $|}
    $|
    $|int main(int argc, char** argv) {
    $|  moonbit_init();
    $|  return 0;
    $|}
    $|
  )
}

///|
fn unit_named(files : Map[String, String], p : String) -> String {
  for n, t in files {
    if n == p + ".c" || (n.has_prefix(p + "_") && n.has_suffix(".c")) {
      return t
    }
  }
  abort("no unit \{p}")
}

///|
test "declared only" {
  // a struct a unit only passes by pointer is declared there, not defined: its members changed, that unit is the
  // same; a function type is named by its definition, not by the name moonc gave it
  let (one, _) = sp(prog_declared("int32_t $0;", "_M0TWuEu"), unit_bytes=2)
  let (two, _) = sp(
    prog_declared("int32_t $0;\n  int32_t $1;", "_M0TWiEu"),
    unit_bytes=2,
  )
  let a = unit_named(one, "a")
  let b = unit_named(one, "b")
  assert_true(has(a, "int32_t $0;")) // (a reaches a member: defined)
  assert_false(has(b, "int32_t $0;")) // (b passes it on: declared)
  assert_true(has(b, "struct _Mz0__M0TP0a0Big;"))
  assert_true(has(b, "(* code)")) // (b calls through the function type: defined)
  assert_false(has(b, "TWuEu"))
  assert_eq(b, unit_named(two, "b"))
  assert_true(a != unit_named(two, "a"))
}

///|
fn refused(src : String, words : String) -> Unit raise {
  let said = try {
    let _ = sp(src)
    "(not refused)"
  } catch {
    SplitError(e) => e
  }
  assert_true(has(said, words), msg="\{said}: not \{words}")
}

///|
test "refusals" {
  let p = prelude_src
  let i = items_src
  refused("int x;\n", "not the file moonc generates")
  refused(
    p + i.replace(old="void moonbit_init() {", new="void moonbit_init2() {"),
    "moonbit_init",
  )
  refused(p + i + "#define LATE 1\n", "after the first function definition")
  refused(
    p + i.replace(old="int32_t _M0G2;", new="#if X\nint32_t _M0G2;\n#endif"),
    "inside a #if",
  )
  refused(
    p + i.replace(old="int32_t _M0G2;", new="int32_t _M0G2, _M0G4;"),
    "more than one declarator",
  )
  refused(
    p + i.replace(old="int32_t _M0G2;", new="int32_t _M0G2; int32_t _M0G4;"),
    "does not end its line",
  )
  refused(p + i + "int32_t _M0G1 = 2;\n", "defined twice")
  refused(p + i + "int32_t f() {\n", "ends inside an item")
}

///|
/// The data units' texts together (data_*.c)
fn one_data(files : Map[String, String]) -> String {
  let names = []
  for n, _ in files {
    if n.has_prefix("data_") {
      names.push(n)
    }
  }
  names.sort()
  names.map(fn(n) { files[n] }).fold(init="", fn(a, b) { a + b })
}

///|
test "moonc's prototype of fflush is <stdio.h> in the units" {
  // halt's `extern "C" fn … = "fflush"`, as moonc writes it, in a program whose prelude has no <stdio.h>
  let src = prelude_src.replace(old="#include <stdio.h>\n", new="") +
    items_src
    .replace(
      old="#define _M0FP1a3ffi puts\n",
      new="#define _M0FP1a3ffi puts\n\n#define _M0FP1a5flush fflush\n\nint32_t fflush(uint64_t);\n",
    )
    .replace(old="+ pre_tab[1];", new="+ pre_tab[1] + _M0FP1a5flush(0ull);")
  let (files, _) = sp(src, unit_bytes=2)
  let mut calls = 0
  for n, text in files {
    assert_false(has(text, "fflush(uint64_t)"), msg="\{n}: moonc's prototype of fflush")
    if n.has_suffix(".c") && has(text, "_M0FP1a5flush(0ull)") {
      calls += 1
      assert_true(has(text, "#include <stdio.h>"), msg="\{n}: calls fflush without <stdio.h>")
    }
  }
  assert_eq(calls, 1)
}

///|
test "a generic's instances pieced by the types they are for" {
  let keys = b"_Mz0__M0MPB0Map0keysGiURP0mbui0view0ViewEE"
  assert_eq(type_args(keys), b"GiURP0mbui0view0ViewEE")
  assert_eq(type_args(b"_Mz0__M0MPB0Map0getGiURP0mbui0view0ViewEE"), type_args(keys))
  assert_eq(type_args(b"_Mz0__M0MPB0Map0keysGiURP0mbui0view0ViewEEC0l0"), type_args(keys))
  assert_eq(type_args(b"_M0TPB0IterGiE"), b"GiE")
  assert_eq(type_args(b"_M0FP0mbui0view0Grid0new"), b"_M0FP0mbui0view0Grid0new")
  assert_eq(type_args(b"_M0FPB10i16x8__add"), b"_M0FPB10i16x8__add")
}

///|
/// A program with one static object, its layout at `off` in moonc's table (`table` its words)
fn prog_object(table : String, off : Int) -> String {
  prelude_src +
  "\n" +
  (
    $|struct _M0TP11a1T;
    $|
    $|struct _M0TP11a1T {
    $|  int32_t x;
    $|};
    $|
    $|static uint32_t const moonbit_layout_table_data[] = { \{table} };
    $|
    $|uint32_t const* moonbit_layout_table;
    $|
    $|int32_t _M0FP11a1x;
    $|
    $|struct {
    $|  int32_t rc;
    $|  uint32_t meta;
    $|  struct _M0TP11a1T data;
    $|} _M0FP11a1o$object = {
    $|  Moonbit_make_static_rc(moonbit_BLOCK_KIND_REGULAR),
    $|  Moonbit_make_regular_object_header(MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED, \{off}, 3),
    $|  {.x = 9}
    $|};
    $|
    $|void moonbit_init() {
    $|  moonbit_layout_table = moonbit_layout_table_data;
    $|  _M0FP11a1x = 1;
    $|}
    $|
    $|int main(int argc, char** argv) {
    $|  moonbit_init();
    $|  return _M0FP11a1o$object.data.x + _M0FP11a1x;
    $|}
    $|
  )
}

///|
test "a global's object names its layout by its content, set as moonbit_init begins" {
  // (moonc's layouts numbered across the program: one put in before it renumbered the object's, and made its data
  // unit new text)
  let (x, _) = sp(prog_object("1, 0", 0))
  let (y, _) = sp(prog_object("2, 0, 1, 0", 2))
  let data_of = fn(files : Map[String, String]) {
    let mut d = ""
    for n, t in files {
      if n.has_prefix("data_p_") && has(t, "_object") {
        d = t
      }
    }
    d
  }
  let dx = data_of(x)
  assert_true(has(dx, "LAYOUT_CLASS_INDEXED, 0, 3)"))
  assert_eq(dx, data_of(y)) // the same text, the layout's number moved
  assert_true(has(x["data_layout.c"], "csplit_layout_fixes[1]"))
  assert_true(has(x["data_layout.c"], ".meta, &csplit_layout_"))
  assert_true(has(x["data_layout.c"], "void csplit_fix_layouts(void)"))
  let init = x["init.c"]
  assert_true(has(init, "void moonbit_init() {\ncsplit_fix_layouts();\n"))
}

///|
/// A program with moonc's function types `names`, all of one definition, b's function calling through the last
fn prog_same_fn_types(names : Array[String]) -> String {
  let buf = StringBuilder()
  buf.write_string(prelude_src + "\n")
  for n in names {
    buf.write_string("struct \{n};\n\n")
  }
  for n in names {
    buf.write_string("struct \{n} {\n  int32_t(* code)(struct \{n}*, int32_t);\n};\n\n")
  }
  let last = names[names.length() - 1]
  buf.write_string(
    (
      $|int32_t _M0FP11b4call(struct \{last}*);
      $|
      $|int32_t _M0FP11b4call(struct \{last}* _M0L1fS6) {
      $|  return _M0L1fS6->code(_M0L1fS6, 1);
      $|}
      $|
      $|void moonbit_init() {
      $|}
      $|
      $|int main(int argc, char** argv) {
      $|  moonbit_init();
      $|  return 0;
      $|}
      $|
    ),
  )
  buf.to_string()
}

///|
test "function types the same are one type, a new one beside them renaming none" {
  // (numbered apart in moonc's order, one more of them anywhere moved the names of those after it, and every unit
  // that named one was new: main db433ae9 against 7aba69f6, 2026-11-16)
  let (one, _) = sp(prog_same_fn_types(["_M0TWiE5", "_M0TWiE9"]), unit_bytes=2)
  let (two, _) = sp(prog_same_fn_types(["_M0TWiE5", "_M0TWiE7", "_M0TWiE9"]), unit_bytes=2)
  assert_eq(unit_named(one, "b"), unit_named(two, "b"))
  assert_false(has(unit_named(one, "b"), "_x"))
  assert_eq(occurs(one["decls.h"], "(* code)"), 1) // (defined once)
  assert_eq(occurs(two["decls.h"], "(* code)"), 1)
}

///|
fn may_blank(t : BytesView, p : Int) -> Bool {
  let c = t[p]
  c == b'/' || c == b'"' || c == b'\'' || p == 0 || t[p - 1] == b'\n'
}

///|
fn blank_end(t : BytesView, p : Int) -> Int {
  let n = t.length()
  let c = t[p]
  if c == b'/' && p + 1 < n && t[p + 1] == b'*' {
    let e = find(t, b"*/", p + 2)
    if e >= 0 {
      return e + 2
    }
  }
  if c == b'/' && p + 1 < n && t[p + 1] == b'/' {
    return eol(t, p)
  }
  if c == b'"' || c == b'\'' {
    let q = lit_end(t, p)
    if q >= 0 {
      return q
    }
  }
  if p == 0 || t[p - 1] == b'\n' {
    let mut q = p
    while q < n && (t[q] == b' ' || t[q] == b'\t') {
      q += 1
    }
    if q < n && t[q] == b'#' {
      return eol(t, q)
    }
  }
  -1
}

///|
/// blank as it was written in MoonBit, a byte at a time: io.c's mbc_blank is held to it
fn blank_ref(t : BytesView) -> Bytes {
  let n = t.length()
  let out : FixedArray[Byte] = FixedArray::make(n, b'\x00')
  let mut last = 0
  let mut p = 0
  while p < n {
    let me = if may_blank(t, p) { blank_end(t, p) } else { -1 }
    if me < 0 {
      p += 1
      continue
    }
    let c = t[p]
    out.blit_from_bytesview(last, t[last:p])
    if c == b'"' || c == b'\'' {
      // (a literal: its quotes kept)
      out[p] = c
      write_spaces(out, t, p + 1, me - 1)
      out[me - 1] = t[me - 1]
    } else {
      write_spaces(out, t, p, me)
    }
    last = me
    p = me
  }
  out.blit_from_bytesview(last, t[last:n])
  made_text(out)
}

///|
/// (blank_ref's)
fn write_spaces(out : FixedArray[Byte], t : BytesView, i : Int, j : Int) -> Unit {
  for k in i..<j {
    out[k] = if t[k] == b'\n' { b'\n' } else { b' ' }
  }
}

///|
test "blank in C is blank_ref" {
  let texts = [
    prelude_src, items_src, "a /* b */ c // d\n  # e\nf", "x = \"a\\\"b\" + 'c' + \"un\nend\";", "/* open",
    "'\\", "#\n#x\n  #y", "s = \"\\\n\"", "/*/ x */ y", "\"\"''//", "", "a",
  ]
  for t in texts {
    let b = utf8(t)
    assert_eq(blank(b), blank_ref(b))
    // (a view not at its text's start: what a line or an item is)
    for k in 0..<imin(b.length(), 12) {
      assert_eq(blank(b[k:]), blank_ref(b[k:]))
      assert_eq(blank(b[0:b.length() - k]), blank_ref(b[0:b.length() - k]))
    }
  }
}

///|
/// line_starts as it was written in MoonBit: io.c's mbc_line_starts is held to it
fn line_starts_ref(t : Bytes) -> Array[Int] {
  let n = t.length()
  let out = [0]
  let mut i = 0
  while i < n {
    let c = t[i]
    let e = if c == b'\n' ||
      c == b'\x0b' ||
      c == b'\x0c' ||
      c == b'\x1c' ||
      c == b'\x1d' ||
      c == b'\x1e' {
      i + 1
    } else if c == b'\r' {
      if i + 1 < n && t[i + 1] == b'\n' {
        i + 2
      } else {
        i + 1
      }
    } else if c == b'\xc2' && i + 1 < n && t[i + 1] == b'\x85' {
      i + 2
    } else if c == b'\xe2' &&
      i + 2 < n &&
      t[i + 1] == b'\x80' &&
      (t[i + 2] == b'\xa8' || t[i + 2] == b'\xa9') {
      i + 3
    } else {
      -1
    }
    if e >= 0 {
      out.push(e)
      i = e
    } else {
      i += 1
    }
  }
  if out[out.length() - 1] != n {
    out.push(n)
  }
  out
}

///|
test "line_starts in C is line_starts_ref" {
  let texts : Array[Bytes] = [
    utf8(prelude_src),
    utf8(items_src),
    b"",
    b"a",
    b"\n",
    b"a\r\nb\rc\x0bd\x0ce\x1cf\x1dg\x1eh",
    b"x\xc2\x85y\xe2\x80\xa8z\xe2\x80\xa9",
    b"end\r",
    b"\xe2\x80",
    b"\xc2",
    b"no break at its end",
  ]
  for b in texts {
    let got = line_starts(b)
    assert_eq(Array::makei(got.length(), fn(i) { got[i] }), line_starts_ref(b))
  }
}

///|
test "clen in C is the characters" {
  let samples = [
    "",
    "abc",
    "\u{e9}t\u{e9}",
    "\u{1F600}x",
    "\u{4E2D}\u{6587}",
    "01234567\u{e9}89abcdef0123456\u{1F600}7890123456789\u{4E2D}end",
    "pure_ascii_longer_than_sixteen_bytes_0123456789",
  ]
  for t in samples {
    let b = utf8(t)
    assert_eq(clen(b), t.length() - (t.iter().filter(fn(c) { c.to_int() > 0xFFFF }).count()))
    for k in 0..<b.length() {
      let mut n = 0
      for i in k..<b.length() {
        if (b[i].to_int() & 0xC0) != 0x80 {
          n += 1
        }
      }
      assert_eq(clen(b[k:]), n)
    }
  }
}

///|
test "C accelerators: needs_blank, classify, func_name, flatten, layout_matches, str_lits" {
  // needs_blank: if 0, blank(b) must be byte-identical to b
  for s in [
    "struct _M0TP1a1T {\n  int32_t x;\n};\n",
    "extern const int32_t _M0G1;\n",
    "int a; /* comment */",
    "int a; // comment\n",
    "const char *s = \"hi\";",
    "char c = 'a';",
    "  #define X 1\n",
    "",
  ] {
    let b = utf8(s)
    if c_needs_blank(b, 0, b.length()) == 0 {
      assert_eq(blank(b), b)
    }
  }

  // classify: Type, Proto, Data, extern-as-Proto, errors
  assert_true(classify(b"typedef int32_t MyInt;\n", 1) is Type)
  assert_true(classify(b"struct _M0T1 { int x; };\n", 1) is Type)
  assert_true(classify(b"enum _M0E1;\n", 1) is Type)
  match classify(b"int32_t _M0F1(int32_t a, int32_t b);\n", 1) {
    Proto(n) => assert_eq(n, b"_M0F1")
    _ => fail("expected Proto")
  }
  match classify(b"extern int32_t _M0Ext;\n", 1) {
    Proto(n) => assert_eq(n, b"_M0Ext")
    _ => fail("expected extern Proto")
  }
  match classify(b"static inline const int32_t _M0Arr[2][3] = { {1,2,3}, {4,5,6} };\n", 1) {
    Data(n, ext) => {
      assert_eq(n, b"_M0Arr")
      assert_eq(ext, b"extern const int32_t _M0Arr[2][3];\n")
    }
    _ => fail("expected Data")
  }
  let mut err_multi = false
  try {
    let _ = classify(b"int a, b;\n", 7)
  } catch {
    SplitError(msg) => err_multi = msg.contains("more than one declarator")
  }
  assert_true(err_multi)
  let mut err_proto = false
  try {
    let _ = classify(b"(void);\n", 8)
  } catch {
    SplitError(msg) => err_proto = msg.contains("prototype without a name")
  }
  assert_true(err_proto)
  let mut err_glob = false
  try {
    let _ = classify(b"const;\n", 9)
  } catch {
    SplitError(msg) => err_glob = msg.contains("global without a name")
  }
  assert_true(err_glob)

  // func_name: normal, comment before '(', error cases
  assert_eq(func_name(b"static int32_t /* c */ _M0F9(int x) { return x; }", 1), b"_M0F9")
  let mut err_noparen = false
  try {
    let _ = func_name(b"int x { }", 2)
  } catch {
    SplitError(msg) => err_noparen = msg.contains("no parameter list")
  }
  assert_true(err_noparen)

  // flatten: joins non-directive lines, respects //, \, and #line
  assert_eq(
    flatten(b"  int a = 1;\n  int b = 2; // comment\n  int c = 3; \\\n  int d = 4;\n#line 5 \"f.mbt\"\n  return a;\n"),
    b"int a = 1; int b = 2; // comment\nint c = 3; \\\nint d = 4;\n#line 5 \"f.mbt\"\nreturn a;\n",
  )

  // layout_matches: handles 'j' decoys and real headers
  let lt = b"int obj = j; Moonbit_make_regular_object_header(MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED, 42, 0); Moonbit_make_regular_object_header(OTHER, 1, 0); Moonbit_make_regular_object_header( MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED , 107 , 1);"
  let lm = layout_matches(lt)
  assert_eq(lm.length(), 2)
  assert_eq(lt[lm[0].0:lm[0].1].to_owned(), b"42")
  assert_eq(lt[lm[1].0:lm[1].1].to_owned(), b"107")

  // find_str_lits: handles 'g' decoys, views, and short inputs
  let st = b"padding_g_moonbit_string_literal_12 + g + moonbit_string_literal_99_x;"
  let sl = c_find_str_lits(st, 10, st.length() - 10)
  assert_eq(sl.length(), 4)
  assert_eq(st[10 + sl[0]:10 + sl[1]].to_owned(), b"moonbit_string_literal_12")
  assert_eq(st[10 + sl[2]:10 + sl[3]].to_owned(), b"moonbit_string_literal_99_x")
  assert_eq(c_find_str_lits(b"short_g", 0, 7).length(), 0)
}

///|
test "C accelerators: rename, decl_own_scan, extern_scan, ranks, defined_needed" {
  // rename_packed & rename_c: global rename, local _Ml0 renaming, member . / -> preservation, plain mode
  let rmap : BTab[Bytes] = BTab::new()
  rmap.set(b"_M0G1", b"_Mz0_G")
  let rt = Renames::new(rmap)
  let ok = BSet::of([b"keep_1"])
  let plain = BSet::of([b"plain_sym"])
  let src = b"int f(int x_1, int keep_1) { return _M0G1 + x_1 + p->x_1 + s . x_1 + plain_sym; /* x_1 */ }"
  let (out, used_p) = rename_packed(src, rt, local_ok=Some(ok), plain=Some(plain))
  assert_eq(
    out,
    b"int f(int _Ml0, int keep_1) { return _Mz0_G + _Ml0 + p->x_1 + s . x_1 + plain_sym; /* x_1 */ }",
  )
  let used_s = BSet::new()
  packed_add_to(used_p[:], b"", used_s)
  assert_true(used_s.has(b"_Mz0_G"))
  assert_true(used_s.has(b"_Ml0"))
  assert_true(used_s.has(b"keep_1"))
  assert_true(used_s.has(b"plain_sym"))

  // decl_own_scan: fn_type_def + struct tag + typedef + #define skipped
  let d1 = b"struct _M0TW12 { struct _M0T1 *p; };\n"
  let r1 = c_decl_own_scan(d1)
  assert_true(r1.length() == 6)
  assert_eq(d1[r1[0]:r1[1]].to_owned(), b"_M0TW12")
  assert_eq(d1[r1[2]:r1[3]].to_owned(), b"_M0TW12")
  assert_eq(d1[r1[4]:r1[5]].to_owned(), b"_M0T1")
  let d2 = b"typedef int32_t _M0TD1;\n"
  let r2 = c_decl_own_scan(d2)
  assert_eq(r2.length(), 4)
  assert_eq(r2[0], -1)
  assert_eq(d2[r2[2]:r2[3]].to_owned(), b"_M0TD1")
  assert_eq(c_decl_own_scan(b"#define _M0MAC struct _M0T2\n").length(), 0)

  // extern_scan: by_value + decl_vars (with and without comments)
  let e1 = b"extern struct _M0S1 _M0G1;\n"
  let er1 = c_extern_scan(e1)
  assert_eq(er1[0], 1)
  assert_eq(e1[er1[1]:er1[2]].to_owned(), b"_M0S1")
  assert_eq(e1[er1[3]:er1[4]].to_owned(), b"_M0G1")
  assert_eq(e1[er1[5]:er1[6]].to_owned(), b"_M0S1")
  assert_eq(er1[7], 0)
  let e2 = b"extern struct _M0S2 /* c */ *_M0P2;\n"
  let er2 = c_extern_scan(e2)
  assert_eq(er2[0], 0)
  assert_eq(e2[er2[1]:er2[2]].to_owned(), b"_M0P2")
  assert_eq(e2[er2[3]:er2[4]].to_owned(), b"_M0S2")
  assert_eq(er2[5], 1)
  // Edge case: `$` inside an enum tag followed by `struct` must still be scanned by decl_vars
  let e3 = b"enum a$struct bb cc;\n"
  let er3 = c_extern_scan(e3)
  assert_eq(er3[0], 1)
  let dv3 = 1 + er3[0] * 2
  assert_eq(e3[er3[dv3]:er3[dv3 + 1]].to_owned(), b"cc")
  assert_eq(e3[er3[dv3 + 2]:er3[dv3 + 3]].to_owned(), b"bb")
  assert_eq(er3[dv3 + 4], 0)

  // rank_pairs & rank_single: ordering + tie-breaking stability
  let k_text = b"bbba"
  let k_at : FixedArray[Int] = [0, 1, 2, 3, 4]
  let d_text = b"yxz"
  let d_at : FixedArray[Int] = [0, 1, 2, 2, 3]
  // items: 0=("b","y"), 1=("b","x"), 2=("b",""), 3=("a","z") -> sorted order: 3, 2, 1, 0
  let rp = c_rank_pairs(k_text, k_at, d_text, d_at, 4)
  assert_eq([rp[0], rp[1], rp[2], rp[3]], [3, 2, 1, 0])
  let rs = c_rank_single(b"baba", [0, 1, 2, 3, 4], 4)
  // items: 0="b", 1="a", 2="b", 3="a" -> sorted order: 1, 3, 0, 2
  assert_eq([rs[0], rs[1], rs[2], rs[3]], [2, 0, 3, 1])

  // defined_needed_packed: local/global chained access, sizeof, and bailout on ')->'
  let gtab : BTab[(Bytes, Int)] = BTab::new()
  gtab.set(b"g_box", (b"Box", 1))
  let ftab : BTab[BTab[(Bytes, Int)]] = BTab::new()
  let box_fields : BTab[(Bytes, Int)] = BTab::new()
  box_fields.set(b"inner", (b"Inner", 0))
  ftab.set(b"Box", box_fields)
  let fdn = FlatDN::build(gtab, ftab)
  let dn1 = defined_needed_packed(
    [b"void f(void) { int z = sizeof(struct Sz) + g_box->inner.val; }"[:]],
    fdn,
  ).unwrap()
  let dn_set = BSet::new()
  packed_add_to(dn1[:], b"", dn_set)
  assert_true(dn_set.has(b"Sz"))
  assert_true(dn_set.has(b"Box"))
  assert_true(dn_set.has(b"Inner"))
  let dn_cast = defined_needed_packed(
    [b"void f(void *p) { int z = ((struct CastT*)p)->x; }"[:]],
    fdn,
  ).unwrap()
  let dn_cast_set = BSet::new()
  packed_add_to(dn_cast[:], b"", dn_cast_set)
  assert_true(dn_cast_set.has(b"CastT"))
  assert_true(
    defined_needed_packed([b"void f(void) { int z = foo()->inner; }"[:]], fdn) is None,
  )
  assert_true(
    defined_needed_packed([b"void f(void) { int z = arr[0].inner; }"[:]], fdn) is None,
  )
  // Edge case: `sizeof(` or `(` right at EOF must not read past buffer end
  assert_true(defined_needed_packed([b"sizeof("[:], b"void f(void) { ("[:]], fdn) is Some(_))
}
