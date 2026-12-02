// A run of a package's tests (scripts/test.sh's: its files, or a file and `--index FROM-TO`) on its test program built
// already (check-mbui's app-build job's sfapp program, the replay job's own flows program), not through moon test:
// moon, finding the sources of a fresh checkout newer than what it built, compiles every package again (28 s on
// Studio for nothing). The program is asked as moon asks it (the native test driver's argument: file:from-to, joined
// by /), and says each test's start and result between its markers. scripts/test.sh runs the programs (xargs -P, each
// taking the next part when done with one: dealt out beforehand, by name round four, one took 75 s while another took
// 21 on CI's four cores, 2026-11-01); this says what to run and what they said.
//
//   testexe parts INFO JOBS [--chunk N] FILE… | FILE --index FROM-TO
//       the driver's arguments, a line each ("K ARG"): a file each when JOBS > 1 and there are files, else one.
//       With --chunk N (N > 0) and JOBS > 1, files with more than N tests are split into balanced slices of at most N
//       tests and all parts are ordered by file test count descending so the largest files start first.
//   testexe said INFO DIR PKG
//       what the programs said (DIR/parts as parts wrote it, DIR/K.out, DIR/K.code: "EXIT SECONDS"), as moon says
//       it: their own output, each failure, then "Total tests: N, passed: P, failed: F."; exits 1 on a failure. A test
//       that ended its program (an abort) is said by name, and every test asked of it that said no result is failed.
//
// INFO: the program's tests' list moon wrote beside it (__whitebox_test_info.json, __blackbox_test_info.json).

///|
fn fail(why : String) -> Unit {
  @sys.eprintln("testexe: " + why)
  @sys.exit(2)
}

///|
fn parse_int(s : String) -> Int {
  let mut n = 0
  if s == "" {
    return -1
  }
  for c in s {
    if c < '0' || c > '9' {
      return -1
    }
    n = n * 10 + (c.to_int() - '0'.to_int())
  }
  n
}

///|
/// The tests' names by file and index, from INFO.
fn tests_of(info : String) -> Map[String, Array[String]] {
  let text = match @sys.read_text(info) {
    Some(t) => t
    None => {
      fail("no \{info}")
      ""
    }
  }
  let j = @json.parse(text) catch {
    _ => {
      fail("\{info} is not JSON")
      Json::null()
    }
  }
  let all : Map[String, Array[String]] = Map([])
  match j {
    Object(m) =>
      match m.get("tests") {
        Some(Object(files)) =>
          for f, ts in files {
            let names : Array[String] = []
            if ts is Array(list) {
              for t in list {
                if t is Object(o) {
                  let i = match o.get("index") {
                    Some(Number(n, ..)) => n.to_int()
                    _ => names.length()
                  }
                  while names.length() <= i {
                    names.push("?")
                  }
                  if o.get("name") is Some(String(s)) {
                    names[i] = s
                  }
                }
              }
            }
            all[f] = names
          }
        _ => fail("\{info} has no tests")
      }
    _ => fail("\{info} is not an object")
  }
  all
}

///|
fn base(p : String) -> String {
  @sys.basename(p)
}

///|
/// A driver argument back as its (file, from, to) parts.
fn parts_of(arg : String) -> Array[(String, Int, Int)] {
  let out : Array[(String, Int, Int)] = []
  for p in arg.split("/") {
    let p = p.to_owned()
    match p.rev_find(":") {
      Some(c) => {
        let f = p.exact_view(end=c).to_owned()
        let r = p.exact_view(start=c + 1).to_owned()
        match r.find("-") {
          Some(d) =>
            out.push(
              (
                f,
                parse_int(r.exact_view(end=d).to_owned()),
                parse_int(r.exact_view(start=d + 1).to_owned()),
              ),
            )
          None => fail("not file:from-to: \{p}")
        }
      }
      None => fail("not file:from-to: \{p}")
    }
  }
  out
}

///|
fn arg_of(parts : Array[(String, Int, Int)]) -> String {
  parts.map(fn(x) { "\{x.0}:\{x.1}-\{x.2}" }).join("/")
}

///|
fn plan_parts(
  tests : Map[String, Array[String]],
  jobs : Int,
  chunk : Int,
  rest : Array[String],
) -> Array[String] {
  let asked : Array[(String, Int, Int, Int)] = []
  if rest.length() == 3 && rest[1] == "--index" {
    let r = parts_of("x:" + rest[2])
    asked.push((base(rest[0]), r[0].1, r[0].2, r[0].2 - r[0].1))
  } else {
    for p in rest {
      let f = base(p)
      let n = match tests.get(f) {
        Some(ts) => ts.length()
        None => 0
      }
      if n > 0 {
        if chunk > 0 && jobs > 1 && n > chunk {
          let parts_n = (n + chunk - 1) / chunk
          for i = 0; i < parts_n; i = i + 1 {
            let a = i * n / parts_n
            let b = (i + 1) * n / parts_n
            if b > a {
              asked.push((f, a, b, n))
            }
          }
        } else {
          asked.push((f, 0, n, n))
        }
      }
    }
  }
  if asked.is_empty() {
    return []
  }
  if chunk > 0 && jobs > 1 {
    asked.sort_by(fn(a, b) {
      if b.3 != a.3 {
        b.3 - a.3
      } else if a.0 != b.0 {
        a.0.compare(b.0)
      } else {
        a.1 - b.1
      }
    })
  }
  if jobs > 1 {
    let out : Array[String] = []
    for k, x in asked {
      out.push("\{k} \{arg_of([(x.0, x.1, x.2)])}")
    }
    out
  } else {
    ["0 \{arg_of(asked.map(fn(x) { (x.0, x.1, x.2) }))}"]
  }
}

///|
fn aggregate_times(raw : Array[(String, Int)]) -> Array[(String, Int)] {
  let sums : Map[String, Int] = Map([])
  for entry in raw {
    let prev = sums.get(entry.0).unwrap_or(0)
    sums[entry.0] = prev + entry.1
  }
  let out : Array[(String, Int)] = []
  for f, secs in sums {
    out.push((f, secs))
  }
  out.sort_by(fn(a, b) {
    if b.1 != a.1 {
      b.1 - a.1
    } else {
      a.0.compare(b.0)
    }
  })
  out
}

///|
fn cmd_parts(args : Array[String]) -> Unit {
  if args.length() < 2 {
    fail("parts INFO JOBS [--chunk N] FILE… | FILE --index FROM-TO")
  }
  let tests = tests_of(args[0])
  let jobs = parse_int(args[1])
  let mut start = 2
  let mut chunk = 0
  if args.length() >= 3 && args[2] == "--chunk" {
    if args.length() < 4 {
      fail("missing value for --chunk")
    }
    chunk = parse_int(args[3])
    if chunk < 0 {
      fail("bad --chunk: \{args[3]}")
    }
    start = 4
  }
  for line in plan_parts(tests, jobs, chunk, args[start:].to_owned()) {
    @sys.println_out(line)
  }
}

///|
let begin_mark = "----- BEGIN MOON TEST RESULT -----"

///|
let end_mark = "----- END MOON TEST RESULT -----"

///|
fn cmd_said(args : Array[String]) -> Unit {
  if args.length() != 3 {
    fail("said INFO DIR PKG")
  }
  let tests = tests_of(args[0])
  let dir = args[1]
  let pkg = args[2]
  let name = fn(f : String, i : Int) {
    match tests.get(f) {
      Some(ts) if i >= 0 && i < ts.length() => ts[i]
      _ => "?"
    }
  }
  let lines = @sys.read_text(@sys.join(dir, "parts")).unwrap_or("")
  let failed : Array[String] = []
  // (how many tests failed: `failed` holds as well the lines said under one that ended its program)
  let mut failures = 0
  let times : Array[(String, Int)] = []
  let mut total = 0
  let mut skipped = 0
  for line in lines.split("\n") {
    let line = line.to_owned()
    if line == "" {
      continue
    }
    let (k, arg) = match line.find(" ") {
      Some(s) => (line.exact_view(end=s).to_owned(), line.exact_view(start=s + 1).to_owned())
      None => {
        fail("not K ARG: \{line}")
        ("", "")
      }
    }
    let parts = parts_of(arg)
    let said = @sys.read_text(@sys.join(dir, k + ".out")).unwrap_or("")
    let code_line = @sys.read_text(@sys.join(dir, k + ".code")).unwrap_or("127 0").trim(chars=" \t\r\n").to_owned()
    let words = code_line.split(" ").map(fn(w) { w.to_owned() }).to_array()
    let code = parse_int(words[0])
    let secs = if words.length() > 1 { parse_int(words[1]) } else { 0 }
    times.push((parts[0].0, secs))
    // their markers' results, and what else they printed (passed through, as moon does)
    let done : Map[String, String] = Map([])
    let mut started = ""
    let rest = StringBuilder()
    // (what the program printed since the test that ended it began: a halt's words and the line that said them,
    // @halt.saying, said again under that test's failure, so they are there whatever else came after them)
    let mut since_start : Array[String] = []
    let mut in_mark = false
    for l in said.split("\n") {
      let l = l.to_owned()
      if in_mark {
        if l == end_mark {
          in_mark = false
          continue
        }
        let j = @json.parse(l) catch { _ => Json::null() }
        if j is Object(o) {
          let key = match (o.get("file"), o.get("index")) {
            (Some(String(f)), Some(Number(n, ..))) => "\{f}:\{n.to_int()}"
            _ => ""
          }
          match o.get("type") {
            Some(String("start")) => {
              started = key
              since_start = []
            }
            Some(String("result")) =>
              done[key] = match o.get("message") {
                Some(String(m)) => m
                _ => ""
              }
            _ => ()
          }
        }
        continue
      }
      if l.has_suffix(begin_mark) {
        in_mark = true
        let head = l.exact_view(end=l.length() - begin_mark.length()).to_owned()
        if head != "" {
          rest.write_string(head + "\n")
        }
        continue
      }
      rest.write_string(l + "\n")
      since_start.push(l)
    }
    let text = rest.to_string().trim(chars=" \t\r\n").to_owned()
    if text != "" {
      @sys.println_out(text)
    }
    for x in parts {
      let (f, a, b) = x
      for i = a; i < b; i = i + 1 {
        let key = "\{f}:\{i}"
        total = total + 1
        match done.get(key) {
          None => {
            let why = if key == started {
              "the program ended in it"
            } else {
              "not run: the program ended before it"
            }
            failed.push("[\{pkg}] test \{key} (\{name(f, i)}) failed: \{why} (exit \{code})")
            failures = failures + 1
            if key == started {
              for w in ended_words(since_start) {
                failed.push("  " + w)
              }
            }
          }
          Some("skipped test") => skipped = skipped + 1
          Some("") => ()
          Some(m) => {
            let m = m.replace_all(old="\n", new="\n  ")
            failed.push("[\{pkg}] test \{key} (\{name(f, i)}) failed: \{m}")
            failures = failures + 1
          }
        }
      }
    }
  }
  if times.length() > 1 {
    let by_file = aggregate_times(times)
    let top = by_file[0:@cmp.minimum(5, by_file.length())].to_owned()
    @sys.println_out("testexe: the slowest files: " + top.map(fn(t) { "\{t.0} \{t.1} s" }).join(", "))
    // (every file's, for scripts/page-seconds.sh: check-mbui deals sfapp's pages by them, scripts/page-seconds.txt;
    // the package said, as the small packages' programs beside them say theirs too)
    @sys.println_out("testexe: each file's seconds of \{pkg}: " + by_file.map(fn(t) { "\{t.0} \{t.1}" }).join(", "))
  }
  for f in failed {
    @sys.println_out(f)
  }
  let n = total - skipped
  @sys.println_out("Total tests: \{n}, passed: \{n - failures}, failed: \{failures}.")
  @sys.exit(if failed.is_empty() { 0 } else { 1 })
}

///|
fn main {
  let argv = @env.args()
  if argv.length() < 2 {
    fail("parts … | said …")
    return
  }
  let args = argv[2:].to_owned()
  match argv[1] {
    "parts" => cmd_parts(args)
    "said" => cmd_said(args)
    w => fail("no command \{w}")
  }
}

///|
/// The end of a stopped test's output for the failure summary. @halt.saying prints the reason and source location.
fn ended_words(lines : Array[String]) -> Array[String] {
  let kept = lines.filter(fn(l) { l.trim(chars=" \t\r").to_owned() != "" })
  let most = 12
  if kept.length() <= most {
    return kept
  }
  // The native runtime can print more stack frames than the whole summary holds. Keep those nearest the halt.
  let mut stack_frames : Int? = None
  let detail = kept.filter(fn(line) {
    if line.trim(chars="\r") == "PanicError" {
      stack_frames = Some(0)
    } else if stack_frames is Some(n) && line.has_prefix("    at ") {
      stack_frames = Some(n + 1)
      return n < 4
    } else {
      stack_frames = None
    }
    true
  })
  detail[@cmp.maximum(0, detail.length() - most):].to_owned()
}
