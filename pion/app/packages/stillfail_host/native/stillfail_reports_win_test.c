// Windows host preferences, crash records, watchdog, UTF-8 slices and Cloud Trace details.
// Built and run on any OS, e.g.
// `cc -Wall -Wextra -Werror -std=c11 pion/app/packages/stillfail_host/native/stillfail_reports_win_test.c`
// (CI: `pion-ui-check` on Linux, `pion-app-host-windows-arm64` with clang for x86_64-pc-windows-msvc).

#ifndef SF_REPORTS_PURE
#define SF_REPORTS_PURE
#endif
#ifdef _WIN32
#define SF_WIN_CAPTURE_TEST 1
#endif
#include "stillfail_reports_win.c"

static int bad = 0;

static void check(const char *what, int cond) {
  if (!cond) {
    printf("stillfail_reports_win_test: FAIL: %s\n", what);
    bad = 1;
  }
}

static void check_eq(const char *what, const char *got, const char *want) {
  if ((got == NULL) != (want == NULL) || (got && strcmp(got, want) != 0)) {
    printf("stillfail_reports_win_test: FAIL: %s\n  got : %s\n  want: %s\n", what, got ? got : "(null)", want ? want : "(null)");
    bad = 1;
  }
}

static void test_uuid_and_iso(void) {
  uint8_t z[16];
  memset(z, 0, sizeof z);
  char u1[37];
  sf_win_format_uuid(z, u1);
  check_eq("uuid zero bytes", u1, "00000000-0000-4000-8000-000000000000");

  uint8_t f[16];
  memset(f, 0xFF, sizeof f);
  char u2[37];
  sf_win_format_uuid(f, u2);
  check_eq("uuid 0xFF bytes", u2, "ffffffff-ffff-4fff-bfff-ffffffffffff");
  check("uuid length 36", strlen(u2) == 36);
  check("uuid version 4", u2[14] == '4');
  check("uuid variant rfc4122", u2[19] == '8' || u2[19] == '9' || u2[19] == 'a' || u2[19] == 'b');

  char ts[25];
  sf_win_format_iso_utc(2026, 11, 21, 5, 7, 9, 42, ts);
  check_eq("iso utc", ts, "2026-11-21T05:07:09.042Z");
}

static void test_reports_json_roundtrip(void) {
  int reporting = -1;
  int comma = -1;

  sf_win_parse_reports_json(NULL, &reporting, &comma);
  check("null defaults reporting=1", reporting == 1);
  check("null defaults commaLook=1 (on by default)", comma == 1);

  sf_win_parse_reports_json("{}", &reporting, &comma);
  check("empty obj defaults reporting=1", reporting == 1);

  sf_win_parse_reports_json(" { \"sent\" : [\"id1\", \"id2\"], \"reporting\" : false , \"account\" : \"user\\\"a\\\\b\" } ",
                            &reporting, &comma);
  check("parse reporting=false", reporting == 0);
  check("no commaLook kept: on (its default)", comma == 1);

  const char *fmt = sf_win_format_reports_json(0, 1);
  check_eq("only the preference persists", fmt, "{\"reporting\":false}");
  int r2 = 1;
  sf_win_parse_reports_json(fmt, &r2, NULL);
  check("roundtrip reporting=0", r2 == 0);
  check_eq("reporting enabled", sf_win_format_reports_json(1, 1), "{\"reporting\":true}");

  const char *off = sf_win_format_reports_json(1, 0);
  check_eq("Comma's look turned off kept beside it", off, "{\"reporting\":true,\"commaLook\":false}");
  int r3 = 0, c3 = 1;
  sf_win_parse_reports_json(off, &r3, &c3);
  check("roundtrip commaLook=0", r3 == 1 && c3 == 0);
  int r4 = 0, c4 = 0;
  sf_win_parse_reports_json("{\"reporting\":true,\"commaLook\":true}", &r4, &c4);
  check("an older build's commaLook=true read on", r4 == 1 && c4 == 1);
  int r5 = 0, c5 = 0;
  sf_win_parse_reports_json(sf_win_format_reports_json(0, 1), &r5, &c5);
  check("roundtrip commaLook=1 (none kept)", r5 == 0 && c5 == 1);
}

static void test_exception_names_and_crash_json(void) {
  char name[64];
  sf_win_format_exception_name(0xC0000005u, name, sizeof name);
  check_eq("access violation name", name, "EXCEPTION_ACCESS_VIOLATION");
  sf_win_format_exception_name(0xC00000FDu, name, sizeof name);
  check_eq("stack overflow name", name, "EXCEPTION_STACK_OVERFLOW");
  sf_win_format_exception_name(0xC0000409u, name, sizeof name);
  check_eq("stack buffer overrun name", name, "STATUS_STACK_BUFFER_OVERRUN");
  sf_win_format_exception_name(0xE06D7363u, name, sizeof name);
  check_eq("unknown exception fallback", name, "EXCEPTION_0xE06D7363");

  sf_win_crash_rec rec;
  memset(&rec, 0, sizeof rec);
  snprintf(rec.kind, sizeof rec.kind, "crash");
  snprintf(rec.uuid, sizeof rec.uuid, "11111111-2222-4333-8444-555555555555");
  snprintf(rec.at, sizeof rec.at, "2026-11-22T10:00:00.123Z");
  rec.exc_code = 0xC0000005u;
  snprintf(rec.exception_name, sizeof rec.exception_name, "EXCEPTION_ACCESS_VIOLATION");
  snprintf(rec.fault_module, sizeof rec.fault_module, "stillfail.exe");
  rec.fault_offset = 0x1234;
  rec.frame_count = 2;
  snprintf(rec.frames[0].module, sizeof rec.frames[0].module, "stillfail.exe");
  rec.frames[0].offset = 0x1234;
  snprintf(rec.frames[1].module, sizeof rec.frames[1].module, "stillfail_shell.dll");
  rec.frames[1].offset = 0x5678;

  char json_buf[2048];
  size_t n = sf_win_write_crash_json_buf(&rec, json_buf, sizeof json_buf);
  check("crash json written", n > 0);

  sf_win_crash_rec parsed;
  check("crash json parse ok", sf_win_parse_crash_json(json_buf, &parsed) == 1);
  check_eq("parsed kind", parsed.kind, "crash");
  check_eq("parsed uuid", parsed.uuid, "11111111-2222-4333-8444-555555555555");
  check_eq("parsed at", parsed.at, "2026-11-22T10:00:00.123Z");
  check("parsed exception_code", parsed.exc_code == 0xC0000005u);
  check_eq("parsed exception_name", parsed.exception_name, "EXCEPTION_ACCESS_VIOLATION");
  check_eq("parsed fault_module", parsed.fault_module, "stillfail.exe");
  check("parsed fault_offset", parsed.fault_offset == 0x1234);
  check("parsed frame_count", parsed.frame_count == 2);
  check_eq("parsed frame 0 mod", parsed.frames[0].module, "stillfail.exe");
  check("parsed frame 0 off", parsed.frames[0].offset == 0x1234);
  check_eq("parsed frame 1 mod", parsed.frames[1].module, "stillfail_shell.dll");
  check("parsed frame 1 off", parsed.frames[1].offset == 0x5678);

  sf_win_crash_rec wd;
  memset(&wd, 0, sizeof wd);
  snprintf(wd.kind, sizeof wd.kind, "watchdog_hang");
  snprintf(wd.uuid, sizeof wd.uuid, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  snprintf(wd.at, sizeof wd.at, "2026-11-22T10:05:00.000Z");
  wd.hang_ms = 3100;
  size_t wn = sf_win_write_crash_json_buf(&wd, json_buf, sizeof json_buf);
  check("watchdog json written", wn > 0);
  sf_win_crash_rec wp;
  check("watchdog json parse ok", sf_win_parse_crash_json(json_buf, &wp) == 1);
  check_eq("wd kind", wp.kind, "watchdog_hang");
  check("wd hang_ms", wp.hang_ms == 3100);

  sf_win_crash_rec wdf;
  memset(&wdf, 0, sizeof wdf);
  snprintf(wdf.kind, sizeof wdf.kind, "watchdog_hang");
  snprintf(wdf.uuid, sizeof wdf.uuid, "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff");
  snprintf(wdf.at, sizeof wdf.at, "2026-12-03T03:18:48.000Z");
  wdf.hang_ms = 2501;
  wdf.frame_count = 8;
  for (size_t i = 0; i < 8; i++) {
    snprintf(wdf.frames[i].module, sizeof wdf.frames[i].module, i == 0 ? "ntdll.dll" : "stillfail.exe");
    wdf.frames[i].offset = 0x1008u + (uint64_t)(i * 0x10u);
    wdf.frames[i].func_offset = 0x1000u + (uint64_t)(i * 0x10u);
  }
  size_t wfn = sf_win_write_crash_json_buf(&wdf, json_buf, sizeof json_buf);
  check("watchdog frames json written", wfn > 0);
  sf_win_crash_rec wfp;
  check("watchdog frames json parse ok", sf_win_parse_crash_json(json_buf, &wfp) == 1);
  check("wfp frame_count", wfp.frame_count == 8);
  check_eq("wfp frame 0 mod", wfp.frames[0].module, "ntdll.dll");
  check("wfp frame 7 off", wfp.frames[7].offset == 0x1078u);
  check("wfp frame 0 func_offset", wfp.frames[0].func_offset == 0x1000u);

  // Invalid crash JSON rejected
  check("reject bad kind", sf_win_parse_crash_json("{\"kind\":\"other\",\"uuid\":\"u\",\"at\":\"t\"}", &parsed) == 0);
  check("reject zero watchdog hang", sf_win_parse_crash_json("{\"kind\":\"watchdog_hang\",\"uuid\":\"u\",\"at\":\"t\",\"hang_ms\":0}", &parsed) == 0);
}

static void test_watchdog_state(void) {
  sf_win_wd_state st;
  memset(&st, 0, sizeof st);
  uint64_t hang_ms = 0;

  // Inactive window never triggers
  check("inactive ignored", sf_win_wd_on_probe(&st, 0, 1, 3000, 10000, &hang_ms) == 0);
  // Short timeout (<2500ms) never triggers
  check("short timeout ignored", sf_win_wd_on_probe(&st, 1, 1, 2400, 11000, &hang_ms) == 0);
  // Real >=2500ms foreground hang triggers once
  check("hang fires", sf_win_wd_on_probe(&st, 1, 1, 2600, 15000, &hang_ms) == 1);
  check("hang_ms reported", hang_ms == 2600);
  // Continued stall is deduplicated
  check("stall deduped", sf_win_wd_on_probe(&st, 1, 1, 2600, 18000, &hang_ms) == 0);
  // Recovery re-arms
  check("recovery resets", sf_win_wd_on_probe(&st, 1, 0, 5, 20000, &hang_ms) == 0);
  // 4 more stalls in 10 min fire (total 5)
  uint64_t t = 25000;
  for (int i = 0; i < 4; i++) {
    check("rate limit allows up to 5", sf_win_wd_on_probe(&st, 1, 1, 2700, t, &hang_ms) == 1);
    sf_win_wd_on_probe(&st, 1, 0, 5, t + 1000, &hang_ms);
    t += 5000;
  }
  // 6th within 10 min suppressed
  check("6th suppressed", sf_win_wd_on_probe(&st, 1, 1, 2800, t, &hang_ms) == 0);
  sf_win_wd_on_probe(&st, 1, 0, 5, t + 1000, &hang_ms);
  // After 10-minute window passes, allowed again
  check("after window fires", sf_win_wd_on_probe(&st, 1, 1, 2900, 15000 + SF_WIN_WD_WINDOW_MS + 1000, &hang_ms) == 1);
  check("after window hang_ms", hang_ms == 2900);
}

// The entry's slices: read by their lengths only, never past them, kept whole in UTF-8 (CJK, emoji), at the edges.
static void test_utf8_slices(void) {
  // not NUL-terminated: "hellohang" read as its first 5 bytes, then as its last 4
  const char glued[] = {'h', 'e', 'l', 'l', 'o', 'h', 'a', 'n', 'g'};
  char *d = sf_utf8_dup(glued, 5);
  check_eq("dup reads only len bytes", d, "hello");
  free(d);
  d = sf_utf8_dup(glued + 5, 4);
  check_eq("dup of an inner slice", d, "hang");
  free(d);
  check("is: exact slice", sf_utf8_is(glued, 5, "hello"));
  check("is: slice of hang", sf_utf8_is(glued + 5, 4, "hang"));
  check("is: prefix is not the word", !sf_utf8_is(glued, 4, "hello"));
  check("is: longer slice is not the word", !sf_utf8_is(glued, 6, "hello"));
  check("is: hang vs hang_summary", !sf_utf8_is("hang_summary", 12, "hang") && sf_utf8_is("hang_summary", 4, "hang"));
  const char nul_inside[] = {'h', 'e', 'l', 'l', 'o', '\0', 'x'};
  char *n = sf_utf8_dup(nul_inside, 7);
  check("dup with a NUL inside is cut there as a C string", n && strcmp(n, "hello") == 0);
  check("is: a NUL inside never matches the word", !sf_utf8_is(nul_inside, 7, n ? n : ""));
  free(n);

  // empty, negative, NULL: "" (never a read)
  d = sf_utf8_dup("ignored", 0);
  check_eq("dup len 0", d, "");
  free(d);
  d = sf_utf8_dup("ignored", -1);
  check_eq("dup negative len", d, "");
  free(d);
  d = sf_utf8_dup(NULL, 8);
  check_eq("dup NULL", d, "");
  free(d);
  check("is: NULL", !sf_utf8_is(NULL, 0, ""));
  check("is: negative", !sf_utf8_is("x", -1, "x"));
  check("is: empty word, empty slice", sf_utf8_is("x", 0, ""));

  // Multi-byte UTF-8 with CJK and emoji.
  const char *acct = "林@example.com 🚀";
  d = sf_utf8_dup(acct, (int64_t)strlen(acct));
  check_eq("dup CJK + emoji whole", d, acct);
  check("dup CJK + emoji length", d && strlen(d) == strlen(acct));
  free(d);
  // a slice ending inside the emoji keeps exactly the bytes asked for (the length is the caller's, never guessed)
  size_t cut = strlen(acct) - 2;
  d = sf_utf8_dup(acct, (int64_t)cut);
  check("dup of a cut slice keeps len bytes", d && strlen(d) == cut && memcmp(d, acct, cut) == 0);
  free(d);

  // what `crash_pending` answers of each crash file's kind
  check("crash mask", sf_win_crash_mask_for_kind("crash") == 1 && sf_win_crash_mask_for_kind("watchdog_hang") == 2 &&
                          sf_win_crash_mask_for_kind("memory_runaway") == 4 && sf_win_crash_mask_for_kind("hang") == 8 &&
                          sf_win_crash_mask_for_kind("hang_summary") == 0 && sf_win_crash_mask_for_kind(NULL) == 0);

  char big[300];
  memset(big, 'a', sizeof big);
  d = sf_utf8_dup(big, (int64_t)sizeof big);
  check("dup 300-byte slice whole", d && strlen(d) == sizeof big);
  free(d);
}

static void sf_test_frame(sf_win_crash_rec *r, const char *mod, uint64_t off) {
  if (r->frame_count >= SF_WIN_MAX_FRAMES) return;
  snprintf(r->frames[r->frame_count].module, sizeof r->frames[0].module, "%s", mod);
  r->frames[r->frame_count].offset = off;
  r->frame_count++;
}

static void sf_test_crash(sf_win_crash_rec *r, uint32_t code, const char *at_mod, uint64_t at_off) {
  memset(r, 0, sizeof *r);
  snprintf(r->kind, sizeof r->kind, "crash");
  snprintf(r->uuid, sizeof r->uuid, "11111111-2222-4333-8444-555555555555");
  snprintf(r->at, sizeof r->at, "2026-12-07T10:00:00.000Z");
  r->exc_code = code;
  sf_win_format_exception_name(code, r->exception_name, sizeof r->exception_name);
  if (at_mod) {
    snprintf(r->fault_module, sizeof r->fault_module, "%s", at_mod);
    r->fault_offset = at_off;
  }
}

static void test_trace_detail(void) {
  char out[SF_WIN_DETAIL_MAX + 1];
  sf_win_crash_rec r;

  // an access violation: the faulting frame first, the reporter's and the system's frames above it left out
  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);   // (the fault, put first by the filter)
  sf_test_frame(&r, "stillfail.exe", 0x99000);   // the filter itself
  sf_test_frame(&r, "KERNELBASE.dll", 0x1000);   // UnhandledExceptionFilter
  sf_test_frame(&r, "ntdll.dll", 0x2000);        // the dispatcher
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);   // the fault, walked to again
  sf_test_frame(&r, "d3d11.dll", 0x45f0);
  size_t n = sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail access violation", out,
           "exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x12ab0 frames=stillfail.exe+0x12ab0,d3d11.dll+0x45f0");
  check("detail length returned", n == strlen(out));

  // where the stack never reaches the fault again, from the first frame
  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x10);
  sf_test_frame(&r, "stillfail.exe", 0x10);
  sf_test_frame(&r, "ucrtbase.dll", 0x20);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail without a second fault frame", out,
           "exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x10 frames=stillfail.exe+0x10,ucrtbase.dll+0x20");

  // abort(), a pure virtual call, an invalid parameter and std::terminate: no fault address, the stack alone
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  sf_test_frame(&r, "stillfail.exe", 0x500);
  sf_test_frame(&r, "ucrtbase.dll", 0x7c);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail SIGABRT", out, "exc=SIGABRT(0xe05f0001) frames=stillfail.exe+0x500,ucrtbase.dll+0x7c");
  sf_test_crash(&r, SF_WIN_CODE_PURECALL, NULL, 0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail PURECALL (no frames)", out, "exc=PURECALL(0xe05f0002)");
  sf_test_crash(&r, SF_WIN_CODE_INVALID_PARAM, NULL, 0);
  sf_test_frame(&r, "stillfail.exe", 0x1);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail INVALID_PARAM", out, "exc=INVALID_PARAM(0xe05f0003) frames=stillfail.exe+0x1");
  sf_test_crash(&r, SF_WIN_CODE_TERMINATE, "KERNELBASE.dll", 0x3b0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail TERMINATE (the engine's, raised)", out, "exc=TERMINATE(0xe05f0004) at=KERNELBASE.dll+0x3b0");
  // STATUS_ names lose their head too; an unknown code is said by its number
  sf_test_crash(&r, 0xC0000409u, NULL, 0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail STATUS_ head", out, "exc=STACK_BUFFER_OVERRUN(0xc0000409)");
  sf_test_crash(&r, 0xC0001234u, NULL, 0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail unknown code", out, "exc=0XC0001234(0xc0001234)");

  // a main-thread hang
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  r.hang_ms = 5200;
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "user32.dll", 0x1f00);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail watchdog_hang", out, "hang_ms=5200 frames=stillfail.exe+0x12ab0,user32.dll+0x1f00");
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  r.hang_ms = 2600;
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail watchdog_hang without frames", out, "hang_ms=2600");

  // other kinds and no record: none
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "memory_runaway");
  check("detail none for another kind", sf_win_format_trace_detail(&r, out, sizeof out) == 0 && out[0] == '\0');
  check("detail none for no record", sf_win_format_trace_detail(NULL, out, sizeof out) == 0 && out[0] == '\0');

  // module names: base name alone, nothing but [A-Za-z0-9._+-], at most 48 bytes, "unknown" for none
  sf_test_crash(&r, 0xC0000005u, "C:\\Users\\lin\\AppData\\Local\\still.fail\\stillfail.exe", 0x10);
  sf_test_frame(&r, "C:/Users/lin/evil \"name\".dll", 0x20);
  sf_test_frame(&r, "", 0x30);
  sf_test_frame(&r, "\xe4\xb8\xad\xe6\x96\x87.dll", 0x40);
  sf_test_frame(&r, "a123456789b123456789c123456789d123456789e123456789f123456789.dll", 0x50);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail modules sanitized", out,
           "exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x10 frames=evil__name_.dll+0x20,unknown+0x30,"
           "______.dll+0x40,a123456789b123456789c123456789d123456789e1234567+0x50");
  check("detail has no path", strstr(out, "Users") == NULL && strstr(out, "lin") == NULL && strchr(out, '\\') == NULL &&
                                  strchr(out, '/') == NULL && strchr(out, '"') == NULL);

  // at most 6 frames
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  for (int i = 0; i < 20; i++) sf_test_frame(&r, "m.dll", (uint64_t)i);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail six frames", out, "exc=SIGABRT(0xe05f0001) frames=m.dll+0x0,m.dll+0x1,m.dll+0x2,m.dll+0x3,m.dll+0x4,m.dll+0x5");

  // at most SF_WIN_DETAIL_MAX bytes, frames left out whole; a smaller buffer is kept to too
  char longmod[64];
  memset(longmod, 'x', 47);
  memcpy(longmod + 47, ".dll", 5);
  sf_test_crash(&r, 0xC0000005u, longmod, 0xffffffffffffffffULL);
  for (int i = 0; i < 12; i++) sf_test_frame(&r, longmod, 0xffffffffffffff00ULL + (uint64_t)i);
  n = sf_win_format_trace_detail(&r, out, sizeof out);
  check("detail within 480 bytes", n <= SF_WIN_DETAIL_MAX && n == strlen(out));
  check("detail frames whole", n > 0 && out[n - 1] != ',' && strstr(out, " frames=") != NULL);
  {
    // every frame said is whole: the text ends right after a frame's last hex digit
    const char *last = strrchr(out, '+');
    check("detail last frame whole", last && strncmp(last, "+0xffffffffffffff", 17) == 0 && strlen(last) == 19);
  }
  char small[64];
  memset(small, 'z', sizeof small);
  n = sf_win_format_trace_detail(&r, small, 40);
  check("detail in a small buffer", n < 40 && small[n] == '\0' && small[40] == 'z');

  // a record written to its file and read back says the same
  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "d3d11.dll", 0x45f0);
  char json[8192], again[SF_WIN_DETAIL_MAX + 1];
  check("detail record written", sf_win_write_crash_json_buf(&r, json, sizeof json) > 0);
  sf_win_crash_rec back;
  check("detail record read back", sf_win_parse_crash_json(json, &back) == 1);
  sf_win_format_trace_detail(&r, out, sizeof out);
  sf_win_format_trace_detail(&back, again, sizeof again);
  check_eq("detail of the record read back", again, out);
  // an abort()'s record keeps its name through the file
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  check("abort record written", sf_win_write_crash_json_buf(&r, json, sizeof json) > 0);
  check("abort record read back", sf_win_parse_crash_json(json, &back) == 1);
  check_eq("abort record's name", back.exception_name, "SIGABRT");

  // the latest of several
  sf_test_crash(&r, 0xC0000005u, NULL, 0);
  check("later than none", sf_win_rec_later(&r, ""));
  check("later than earlier", sf_win_rec_later(&r, "2026-12-07T09:59:59.999Z"));
  check("not later than itself", !sf_win_rec_later(&r, "2026-12-07T10:00:00.000Z"));
  check("not later than later", !sf_win_rec_later(&r, "2026-12-08T00:00:00.000Z"));
}

#ifdef _WIN32
typedef struct {
  HANDLE ready_ev;
  HANDLE release_ev;
  volatile int sink;
} sf_test_wd_worker;

#ifdef _MSC_VER
__declspec(noinline)
#else
__attribute__((noinline))
#endif
static void sf_test_wd_block_inner(sf_test_wd_worker *w) {
  SetEvent(w->ready_ev);
  WaitForSingleObject(w->release_ev, 5000);
  w->sink += 1;
}

#ifdef _MSC_VER
__declspec(noinline)
#else
__attribute__((noinline))
#endif
static void sf_test_wd_block_outer(sf_test_wd_worker *w) {
  sf_test_wd_block_inner(w);
  w->sink += 2;
}

static DWORD WINAPI sf_test_wd_worker_proc(LPVOID lp) {
  sf_test_wd_worker *w = (sf_test_wd_worker *)lp;
  sf_test_wd_block_outer(w);
  return (DWORD)w->sink;
}

static uint64_t sf_test_fn_begin_rva(const void *fn_ptr) {
#if defined(_M_X64) || defined(__x86_64__)
  DWORD64 base = 0;
  PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry((DWORD64)(uintptr_t)fn_ptr, &base, NULL);
  if (rf && rf->BeginAddress) return (uint64_t)rf->BeginAddress;
#elif defined(_M_ARM64) || defined(__aarch64__)
  ULONG_PTR base = 0;
  PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry((ULONG_PTR)fn_ptr, &base, NULL);
  if (rf && rf->BeginAddress) return (uint64_t)rf->BeginAddress;
#endif
  HMODULE hmod = NULL;
  if (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                         (LPCWSTR)fn_ptr, &hmod) &&
      hmod) {
    return (uint64_t)((uintptr_t)fn_ptr - (uintptr_t)hmod);
  }
  return 0;
}

static void test_watchdog_live_capture(void) {
  sf_win_frame self_frames[4];
  check("live capture refuses self", sf_win_capture_thread_frames(GetCurrentThreadId(), self_frames, 4) == 0);

  sf_test_wd_worker w;
  w.ready_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
  w.release_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
  w.sink = 0;
  check("live capture events created", w.ready_ev != NULL && w.release_ev != NULL);
  if (!w.ready_ev || !w.release_ev) return;

  DWORD worker_tid = 0;
  HANDLE th = CreateThread(NULL, 0, sf_test_wd_worker_proc, &w, 0, &worker_tid);
  check("live capture worker created", th != NULL && worker_tid != 0);
  if (th) {
    check("live capture worker ready", WaitForSingleObject(w.ready_ev, 5000) == WAIT_OBJECT_0);
    sf_win_wd_preload();
    sf_win_frame captured[SF_WIN_MAX_FRAMES];
    memset(captured, 0, sizeof captured);
    size_t depth = sf_win_capture_thread_frames(worker_tid, captured, SF_WIN_MAX_FRAMES);
    SetEvent(w.release_ev);
    check("live capture worker exited", WaitForSingleObject(th, 5000) == WAIT_OBJECT_0);
    CloseHandle(th);

    uint64_t rva_inner = sf_test_fn_begin_rva((const void *)(uintptr_t)sf_test_wd_block_inner);
    uint64_t rva_outer = sf_test_fn_begin_rva((const void *)(uintptr_t)sf_test_wd_block_outer);
    uint64_t rva_proc = sf_test_fn_begin_rva((const void *)(uintptr_t)sf_test_wd_worker_proc);

    printf("stillfail_reports_win_test: live capture path=%s is_ec=%d native=0x%x depth=%zu want=(0x%llx,0x%llx,0x%llx)",
           sf_wd_last_path, sf_wd_last_pc0_ec, (unsigned)sf_wd_native_machine, depth,
           (unsigned long long)rva_inner, (unsigned long long)rva_outer, (unsigned long long)rva_proc);
    for (size_t i = 0; i < depth && i < 10; i++) {
      printf(" [%zu]=%s+0x%llx(fn=0x%llx)", i, captured[i].module, (unsigned long long)captured[i].offset,
             (unsigned long long)captured[i].func_offset);
    }
    printf("\n");

    check("live capture depth >= 3", depth >= 3);
    check("live capture frame 0 module", depth > 0 && captured[0].module[0] != '\0');
    int idx_inner = -1, idx_outer = -1, idx_proc = -1;
    for (size_t i = 0; i < depth; i++) {
      if (strstr(captured[i].module, ".exe") != NULL || strstr(captured[i].module, ".EXE") != NULL) {
        if (idx_inner < 0 && rva_inner && captured[i].func_offset == rva_inner) idx_inner = (int)i;
        if (idx_outer < 0 && rva_outer && captured[i].func_offset == rva_outer) idx_outer = (int)i;
        if (idx_proc < 0 && rva_proc && captured[i].func_offset == rva_proc) idx_proc = (int)i;
      }
    }
    check("live capture resolves inner -> outer -> worker_proc in order",
          idx_inner >= 0 && idx_outer > idx_inner && idx_proc > idx_outer);
    check("live capture uses real unwinder", strcmp(sf_wd_last_path, "none") != 0 && strcmp(sf_wd_last_path, "pc0_only") != 0);
  }
  CloseHandle(w.ready_ev);
  CloseHandle(w.release_ev);
}
#endif

// A Pion panic: the runtime's hook keeps its words made safe, the abort's record carries them through its JSON, and
// the detail says them before the frames, whatever the frames take of the limit.
static void test_pion_panic(void) {
  char out[SF_WIN_DETAIL_MAX + 1];
  char got[256];
  check("no panic kept before the hook", sf_win_take_last_panic(got, sizeof got) == 0 && got[0] == '\0');
  sf_win_pion_panic_hook("index 7 out of bounds (len 3) reading C:\\Users\\alice\\notes.txt for bob@example.com",
                         "C:\\Users\\alice\\.pion\\cas\\ab12\\sfbase\\src\\chat_view.pion", 120);
  size_t n = sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: the panic's words made safe", got, "sfbase/src/chat_view.pion:120:index_7_out_of_bounds_len_3_reading");
  check("hook: its length", n == strlen(got));
  check("hook: taken once", sf_win_take_last_panic(got, sizeof got) == 0);
  sf_win_pion_panic_hook("index 5 out of bounds (len 2)", "pion_rt.c", 0);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a runtime file, no line", got, "pion_rt.c:index_5_out_of_bounds_len_2");
  sf_win_pion_panic_hook("https://a.example/x?token=1 /home/bob/.ssh/id", "/home/bob/proj/src/main.pion", -3);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: an address and a path from the root left out", got, "proj/src/main.pion");
  check("hook: no space, = or , in it", strpbrk(got, " =,\n") == NULL);
  // a home's name beside `src/`, a relative path, a phone number, an address: none said
  sf_win_pion_panic_hook("open Documents/notes.txt for +12025550123 at https://example.com/alex ~/x id 123456", "/Users/alex/src/a.pion", 7);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a home's name, a relative path, a phone number and an address left out", got, "src/a.pion:7:open");
  // a path whose names hold spaces: none of it said, to its end (the bracket)
  sf_win_pion_panic_hook("open C:\\Users\\Alex Example\\My PrivateNotes.txt", "sfbase/src/a.pion", 9);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a path with spaces left out whole", got, "sfbase/src/a.pion:9:open");
  sf_win_pion_panic_hook("open (C:\\Users\\Alex Example\\My Notes.txt) then style: Space Exact(-2) is below 0", "sfbase/src/a.pion", 9);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: words after a path's end said", got, "sfbase/src/a.pion:9:open_then_style:_Space_Exact_-2_is_below_0");
  // a quoted path: its opening quote is not its end, its closing one is
  sf_win_pion_panic_hook("open '/Users/alex/My PrivateNotes.txt' then style: Space Exact(-2) is below 0", "/Users/alex/src/a.pion", 9);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a quoted path with spaces left out whole", got, "src/a.pion:9:open_then_style:_Space_Exact_-2_is_below_0");
  {
    char again[256];
    sf_panic_clean(got, again, sizeof again);
    check_eq("hook: a quoted path, read back the same", again, got);
  }
  sf_win_pion_panic_hook("x", "C:\\Users\\alex\\src\\a.pion", 1);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a Windows home's name beside src", got, "src/a.pion:1:x");
  sf_win_pion_panic_hook("x", "/home/alex/src/a.pion", 1);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a Linux home's name beside src", got, "src/a.pion:1:x");
  sf_win_pion_panic_hook("index 1234 out of bounds len 5678", "/home/alex/work/sfbase/src/a.pion", 2);
  sf_win_take_last_panic(got, sizeof got);
  check_eq("hook: a package under a home, short numbers kept", got, "sfbase/src/a.pion:2:index_1234_out_of_bounds_len_5678");
  sf_win_pion_panic_hook(NULL, NULL, 0);
  check("hook: nothing said, nothing kept", sf_win_take_last_panic(got, sizeof got) == 0);

  // the abort's record: JSON there and back
  sf_win_crash_rec r, back;
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  snprintf(r.panic, sizeof r.panic, "%s", "sfbase/src/chat_view.pion:120:unwrap_on_None");
  for (int i = 0; i < 20; i++) sf_test_frame(&r, "a-very-long-module-name-for-the-budget.dll", 0x123456789aULL + (uint64_t)i);
  char json[8192];
  size_t jl = sf_win_write_crash_json_buf(&r, json, sizeof json);
  check("panic json written", jl > 0 && strstr(json, "\"panic\":\"sfbase/src/chat_view.pion:120:unwrap_on_None\"") != NULL);
  check("panic json read back", sf_win_parse_crash_json(json, &back) && strcmp(back.panic, r.panic) == 0);
  // the detail: the panic before the frames, which give way to the limit
  size_t dl = sf_win_format_trace_detail(&back, out, sizeof out);
  check("panic detail within the limit", dl <= SF_WIN_DETAIL_MAX && dl == strlen(out));
  const char *want_head = "exc=SIGABRT(0xe05f0001) panic=sfbase/src/chat_view.pion:120:unwrap_on_None frames=";
  check("panic detail: panic= before frames=", strncmp(out, want_head, strlen(want_head)) == 0);
  // a panic as long as one may be, with the frames: still said whole
  char longest[SF_PANIC_MAX + 1], words[400], file[200];
  memset(words, 'w', sizeof words - 1);
  words[sizeof words - 1] = '\0';
  snprintf(file, sizeof file, "/a/b/%s/src/main.pion", "a-package-name-long-enough-to-fill-the-file-part-whole");
  check("longest panic made", sf_panic_format(words, file, 1234567, longest, sizeof longest) == SF_PANIC_MAX);
  snprintf(back.panic, sizeof back.panic, "%s", longest);
  sf_win_format_trace_detail(&back, out, sizeof out);
  const char *said = strstr(out, longest), *frames = strstr(out, " frames=");
  check("longest panic said whole before the frames", said != NULL && frames != NULL && frames > said);
  // a kept file someone changed: held to the value's bytes again
  snprintf(back.panic, sizeof back.panic, "%s", "a b=c,d\nmail@x");
  sf_win_format_trace_detail(&back, out, sizeof out);
  check("a changed panic made again by the same rules: no file of it, nothing said", strstr(out, "panic=") == NULL);
  // what a changed file could say of a person: made again, none of it is said
  const char *changed[][2] = {
      {"/Users/alex/file", NULL},
      {"/Users/alex/PrivateNotes.txt", NULL},
      {"alex@example.com:3:x", "panic=:3:x "},
      {"~/notes.txt", NULL},
      {"https://example.com/alex", NULL},
      {"C:\\Users\\alex\\notes.txt", NULL},
      {"sfbase/src/a.pion:12:call_+12025550123_at_lin@example.com_now", "panic=sfbase/src/a.pion:12:call_at_now "},
      {"/Users/alex/src/a.pion:3:open_Documents/notes.txt", "panic=src/a.pion:3:open "},
  };
  for (size_t i = 0; i < sizeof changed / sizeof changed[0]; i++) {
    snprintf(back.panic, sizeof back.panic, "%s", changed[i][0]);
    sf_win_format_trace_detail(&back, out, sizeof out);
    check(changed[i][0], (changed[i][1] ? strstr(out, changed[i][1]) != NULL : strstr(out, "panic=") == NULL) &&
                             strstr(out, "alex") == NULL && strstr(out, "example") == NULL && strstr(out, "12025550123") == NULL &&
                             strstr(out, "Notes") == NULL && strstr(out, "https") == NULL);
  }
  // no panic: nothing of it in the JSON or the detail
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  jl = sf_win_write_crash_json_buf(&r, json, sizeof json);
  check("no panic, no json key", jl > 0 && strstr(json, "panic") == NULL);
  sf_win_parse_crash_json(json, &back);
  sf_win_format_trace_detail(&back, out, sizeof out);
  check_eq("no panic, no panic=", out, "exc=SIGABRT(0xe05f0001)");
  // a watchdog hang never says one
  sf_win_crash_rec h;
  memset(&h, 0, sizeof h);
  snprintf(h.kind, sizeof h.kind, "watchdog_hang");
  h.hang_ms = 5200;
  snprintf(h.panic, sizeof h.panic, "x");
  sf_win_format_trace_detail(&h, out, sizeof out);
  check_eq("a hang says no panic", out, "hang_ms=5200");
}

static void test_app_version(void) {
  // VS_FIXEDFILEINFO formatting (matches pion/app/scripts/win.sh FILEVERSION 0,1,$n,0 and setup.c HIWORD(dwFileVersionLS))
  char ver[32], bld[16];
  sf_win_format_fixed_file_version((0u << 16) | 1u, (17665u << 16) | 0u, ver, sizeof ver, bld, sizeof bld);
  check_eq("fixed ver 0.1.17665", ver, "0.1.17665");
  check_eq("fixed bld 17665", bld, "17665");

  sf_win_format_fixed_file_version(0u, 0u, ver, sizeof ver, bld, sizeof bld);
  check_eq("fixed zero ver empty", ver, "");
  check_eq("fixed zero bld empty", bld, "");

  sf_win_format_fixed_file_version(0u, 1u, ver, sizeof ver, bld, sizeof bld);
  check_eq("fixed rev-only ver 0.0.0", ver, "0.0.0");
  check_eq("fixed rev-only bld 0", bld, "0");

  sf_win_format_fixed_file_version(0xFFFFFFFFu, 0xFFFFFFFFu, ver, sizeof ver, bld, sizeof bld);
  check_eq("fixed max ver", ver, "65535.65535.65535");
  check_eq("fixed max bld", bld, "65535");

  char sver[8], sbld[8];
  memset(sver, 'z', sizeof sver);
  memset(sbld, 'z', sizeof sbld);
  sf_win_format_fixed_file_version((12u << 16) | 34u, (5678u << 16) | 9u, sver, 4, sbld, 3);
  check_eq("fixed small ver truncated", sver, "12.");
  check("fixed small ver sentinel", sver[4] == 'z');
  check_eq("fixed small bld truncated", sbld, "56");
  check("fixed small bld sentinel", sbld[3] == 'z');

  sf_win_format_fixed_file_version((1u << 16) | 2u, (3u << 16), sver, 1, sbld, 0);
  check_eq("fixed cap=1 ver empty", sver, "");
  check("fixed cap=0 bld untouched", sbld[0] == '5');
  sf_win_format_fixed_file_version((1u << 16) | 2u, (3u << 16), NULL, 0, NULL, 0);

  // Token and app= formatting (aligned with stillfail_reports_apple.m sf_detail_token / sf_detail_app)
  char tok[32], app[64];
  size_t tn = sf_win_detail_token("0.1 beta\"\xe4\xb8\xad", tok, sizeof tok, 24);
  check_eq("detail token sanitizes", tok, "0.1_beta____");
  check("detail token length", tn == strlen(tok));
  check("detail token truncates 24",
        sf_win_detail_token("vvvvvvvvvvvvvvvvvvvvvvvvvvvvvv", tok, sizeof tok, 24) == 24 && strlen(tok) == 24);
  check("detail token truncates 16",
        sf_win_detail_token("99999999999999999999", tok, sizeof tok, 16) == 16 && strlen(tok) == 16);
  check("detail token empty", sf_win_detail_token("", tok, sizeof tok, 24) == 0 && tok[0] == '\0');
  check("detail token null", sf_win_detail_token(NULL, tok, sizeof tok, 24) == 0 && tok[0] == '\0');

  check("detail app both", sf_win_detail_app("0.1.17665", "17665", app, sizeof app) == strlen("app=0.1.17665(17665)"));
  check_eq("detail app both text", app, "app=0.1.17665(17665)");
  check("detail app ver only", sf_win_detail_app("0.1.17665", "", app, sizeof app) == strlen("app=0.1.17665"));
  check_eq("detail app ver only text", app, "app=0.1.17665");
  check("detail app bld only", sf_win_detail_app("", "17665", app, sizeof app) == strlen("app=(17665)"));
  check_eq("detail app bld only text", app, "app=(17665)");
  check("detail app neither", sf_win_detail_app("", "", app, sizeof app) == 0 && app[0] == '\0');
  check("detail app null", sf_win_detail_app(NULL, NULL, app, sizeof app) == 0 && app[0] == '\0');
  sf_win_detail_app("0.1 beta\"\xe4\xb8\xad", "17 6\"5\xc3\xa9", app, sizeof app);
  check_eq("detail app sanitized", app, "app=0.1_beta____(17_6_5__)");
  sf_win_detail_app("abcdefghijklmnopqrstuvwxyz0123", "01234567890123456789", app, sizeof app);
  check_eq("detail app capped 24/16", app, "app=abcdefghijklmnopqrstuvwx(0123456789012345)");

  // JSON roundtrip for crash and watchdog_hang with app_version / app_build, plus legacy compatibility
  char json[8192], out[SF_WIN_DETAIL_MAX + 1];
  sf_win_crash_rec r, back;

  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x12ab0);
  snprintf(r.app_version, sizeof r.app_version, "0.1.17665");
  snprintf(r.app_build, sizeof r.app_build, "17665");
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "d3d11.dll", 0x45f0);
  check("crash app json written",
        sf_win_write_crash_json_buf(&r, json, sizeof json) > 0 &&
            strstr(json, "\"app_version\":\"0.1.17665\"") != NULL &&
            strstr(json, "\"app_build\":\"17665\"") != NULL);
  check("crash app json parsed", sf_win_parse_crash_json(json, &back) == 1);
  check_eq("crash app_version back", back.app_version, "0.1.17665");
  check_eq("crash app_build back", back.app_build, "17665");
  sf_win_format_trace_detail(&back, out, sizeof out);
  check_eq("crash detail with app", out,
           "exc=ACCESS_VIOLATION(0xc0000005) app=0.1.17665(17665) at=stillfail.exe+0x12ab0 "
           "frames=stillfail.exe+0x12ab0,d3d11.dll+0x45f0");

  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  snprintf(r.uuid, sizeof r.uuid, "cccccccc-dddd-4eee-8fff-000000000001");
  snprintf(r.at, sizeof r.at, "2026-12-24T04:00:00.000Z");
  r.hang_ms = 5200;
  snprintf(r.app_version, sizeof r.app_version, "0.1.17665");
  snprintf(r.app_build, sizeof r.app_build, "17665");
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "user32.dll", 0x1f00);
  check("watchdog app json written",
        sf_win_write_crash_json_buf(&r, json, sizeof json) > 0 &&
            strstr(json, "\"app_version\":\"0.1.17665\"") != NULL &&
            strstr(json, "\"app_build\":\"17665\"") != NULL);
  check("watchdog app json parsed", sf_win_parse_crash_json(json, &back) == 1);
  check_eq("watchdog app_version back", back.app_version, "0.1.17665");
  check_eq("watchdog app_build back", back.app_build, "17665");
  sf_win_format_trace_detail(&back, out, sizeof out);
  check_eq("watchdog detail with app", out,
           "hang_ms=5200 app=0.1.17665(17665) frames=stillfail.exe+0x12ab0,user32.dll+0x1f00");

  // Absent version fields are omitted from JSON
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  snprintf(r.uuid, sizeof r.uuid, "cccccccc-dddd-4eee-8fff-000000000002");
  snprintf(r.at, sizeof r.at, "2026-12-24T04:00:01.000Z");
  r.hang_ms = 2600;
  check("watchdog empty app omitted from json",
        sf_win_write_crash_json_buf(&r, json, sizeof json) > 0 &&
            strstr(json, "app_version") == NULL && strstr(json, "app_build") == NULL);

  // Legacy JSON without app_version/app_build remains valid
  const char *legacy_wd = "{\"kind\":\"watchdog_hang\",\"uuid\":\"legacy-wd\",\"at\":\"2026-12-20T00:00:00.000Z\",\"hang_ms\":3000}";
  check("legacy watchdog parses", sf_win_parse_crash_json(legacy_wd, &back) == 1);
  check_eq("legacy watchdog empty ver", back.app_version, "");
  check_eq("legacy watchdog empty bld", back.app_build, "");
  sf_win_format_trace_detail(&back, out, sizeof out);
  check_eq("legacy watchdog detail omits app", out, "hang_ms=3000");

  const char *legacy_crash =
      "{\"kind\":\"crash\",\"uuid\":\"legacy-cr\",\"at\":\"2026-12-20T00:00:00.000Z\","
      "\"exception_code\":3221225477,\"exception_name\":\"EXCEPTION_ACCESS_VIOLATION\","
      "\"frames\":[{\"module\":\"stillfail.exe\",\"offset\":16}]}";
  check("legacy crash parses", sf_win_parse_crash_json(legacy_crash, &back) == 1);
  check_eq("legacy crash empty ver", back.app_version, "");
  check_eq("legacy crash empty bld", back.app_build, "");
  sf_win_format_trace_detail(&back, out, sizeof out);
  check_eq("legacy crash detail omits app", out, "exc=ACCESS_VIOLATION(0xc0000005) frames=stillfail.exe+0x10");

  const char *typed_mismatch =
      "{\"kind\":\"watchdog_hang\",\"uuid\":\"bad-app\",\"at\":\"2026-12-20T00:00:00.000Z\","
      "\"hang_ms\":3000,\"app_version\":123,\"app_build\":null}";
  check("non-string app fields skipped", sf_win_parse_crash_json(typed_mismatch, &back) == 1);
  check_eq("non-string app_version empty", back.app_version, "");
  check_eq("non-string app_build empty", back.app_build, "");

  // Trace detail variants: ver only, bld only, none, sanitized, panic+app+at order and frame truncation
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  r.hang_ms = 5200;
  snprintf(r.app_version, sizeof r.app_version, "0.1.17665");
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("watchdog detail ver only", out, "hang_ms=5200 app=0.1.17665");

  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  r.hang_ms = 5200;
  snprintf(r.app_build, sizeof r.app_build, "17665");
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("watchdog detail bld only", out, "hang_ms=5200 app=(17665)");

  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, "stillfail.exe", 0x12ab0);
  snprintf(r.panic, sizeof r.panic, "sfbase/src/chat_view.pion:120:unwrap_on_None");
  snprintf(r.app_version, sizeof r.app_version, "0.1 17665\"\xe4\xb8\xad");
  snprintf(r.app_build, sizeof r.app_build, "17665");
  for (int i = 0; i < 20; i++) sf_test_frame(&r, "a-very-long-module-name-for-the-budget.dll", 0x123456789aULL + (uint64_t)i);
  size_t dl = sf_win_format_trace_detail(&r, out, sizeof out);
  check("crash panic+app+at within limit", dl <= SF_WIN_DETAIL_MAX && dl == strlen(out));
  const char *p_panic = strstr(out, "panic=sfbase/src/chat_view.pion:120:unwrap_on_None");
  const char *p_app = strstr(out, "app=0.1_17665____(17665)");
  const char *p_at = strstr(out, "at=stillfail.exe+0x12ab0");
  const char *p_frames = strstr(out, " frames=");
  check("crash order panic < app < at < frames",
        p_panic != NULL && p_app != NULL && p_at != NULL && p_frames != NULL &&
            p_panic < p_app && p_app < p_at && p_at < p_frames);

  // Max-length panic + max-length version/build + long fault module + many frames: head stays intact, frames yield
  char longest[SF_PANIC_MAX + 1], words[400], file[200], longmod[64];
  memset(words, 'w', sizeof words - 1);
  words[sizeof words - 1] = '\0';
  snprintf(file, sizeof file, "/a/b/%s/src/main.pion", "a-package-name-long-enough-to-fill-the-file-part-whole");
  check("max panic built", sf_panic_format(words, file, 1234567, longest, sizeof longest) == SF_PANIC_MAX);
  memset(longmod, 'm', 44);
  memcpy(longmod + 44, ".dll", 5);
  sf_test_crash(&r, 0xC0000005u, longmod, 0xffffffffffffffffULL);
  snprintf(r.panic, sizeof r.panic, "%s", longest);
  snprintf(r.app_version, sizeof r.app_version, "012345678901234567890123456");
  snprintf(r.app_build, sizeof r.app_build, "987654321098765");
  for (int i = 0; i < 12; i++) sf_test_frame(&r, longmod, 0xffffffffffffff00ULL + (uint64_t)i);
  dl = sf_win_format_trace_detail(&r, out, sizeof out);
  check("max head detail within limit", dl <= SF_WIN_DETAIL_MAX && dl == strlen(out));
  p_panic = strstr(out, longest);
  p_app = strstr(out, "app=012345678901234567890123(987654321098765)");
  p_at = strstr(out, "at=mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm.dll+0xffffffffffffffff");
  check("max head keeps panic, app, and at whole",
        p_panic != NULL && p_app != NULL && p_at != NULL && p_panic < p_app && p_app < p_at);
}

// What a `host_tell` of JSON goes up as: Android's Reports.java's names, an app carrying both cores' fallback too.
int main(void) {
  test_utf8_slices();
  test_uuid_and_iso();
  test_reports_json_roundtrip();
  test_exception_names_and_crash_json();
  test_watchdog_state();
  test_trace_detail();
  test_pion_panic();
  test_app_version();
#ifdef _WIN32
  test_watchdog_live_capture();
#endif
  if (!bad) printf("stillfail_reports_win_test: ok\n");
  return bad;
}
