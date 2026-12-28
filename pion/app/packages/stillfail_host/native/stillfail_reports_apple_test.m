// Unit tests for Apple (macOS/iOS) Cloud Trace details (MemoryRunaway's, a kept crash's and watchdog hang's), their
// persistence state machines and `crash_pending`'s once-only scan of kept reports.
// Run on macOS (and in pipeline.yml `check-mac`):
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function -fsanitize=address,undefined \
//     -framework Foundation pion/app/packages/stillfail_host/native/stillfail_reports_apple_test.m -o /tmp/apple_reports_test
//   /tmp/apple_reports_test
#include <pthread.h>
#define SF_REPORTS_PURE
#define SF_REPORTS_CAPTURE_TEST
#include "stillfail_reports_apple.m"
#include <stdio.h>

static int bad = 0;

static void check(int cond, const char *what) {
  if (!cond) {
    printf("stillfail_reports_apple_test: FAIL: %s\n", what);
    bad++;
  }
}

static void check_eq(NSString *got, NSString *want, const char *what) {
  if ((got == nil && want == nil) || (got != nil && want != nil && [got isEqualToString:want])) return;
  printf("stillfail_reports_apple_test: FAIL: %s\n  got : %s\n  want: %s\n", what,
         got ? got.UTF8String : "(null)", want ? want.UTF8String : "(null)");
  bad++;
}

static void check_contains(NSString *haystack, NSString *needle, const char *what) {
  if (haystack && [haystack rangeOfString:needle].location != NSNotFound) return;
  printf("stillfail_reports_apple_test: FAIL: %s\n  missing : %s\n  in      : %s\n", what,
         needle.UTF8String, haystack ? haystack.UTF8String : "(null)");
  bad++;
}

static void test_trace_summary_trigger_and_full(void) {
  const uint64_t MiB = 1024ULL * 1024ULL;
  NSDictionary *nativeBefore = @{
    @"phys_footprint" : @(1600ULL * MiB),
    @"internal" : @(900ULL * MiB),
    @"compressed" : @(200ULL * MiB),
    @"external" : @(100ULL * MiB),
    @"metal_allocated" : @(320ULL * MiB),
    @"malloc_in_use" : @(450ULL * MiB),
    @"vm_tags_bytes" : @{
      @"anon_0" : @(500ULL * MiB),
      @"iokit" : @(300ULL * MiB),
      @"malloc_large" : @(200ULL * MiB),
    },
  };
  NSString *trig = sf_memory_runaway_trace_summary(
      @"a1b2c3d4", 1600ULL * MiB, 1600ULL * MiB, 0, nil, nil, nil, nil, nativeBefore);
  check_contains(trig, @"id=a1b2c3d4", "trigger includes runId");
  check_contains(trig, @"fp=1600MB (trigger)", "trigger marks immediate snapshot");
  check_contains(trig, @"metal=320MB", "trigger includes metal");
  check_contains(trig, @"malloc=450MB", "trigger includes malloc");
  check_contains(trig, @"tags=anon_0:500MB,iokit:300MB,malloc_large:200MB", "trigger includes top VM tags");
  check([trig rangeOfString:@"shell="].location == NSNotFound, "trigger omits shell section");
  check([trig rangeOfString:@"js="].location == NSNotFound, "trigger omits js section");

  // Full 15s delta with 20 VM tags, 10 shell ops, and negative malloc delta + positive metal delta.
  NSMutableDictionary *tagsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 20; i++) {
    tagsAfter[[NSString stringWithFormat:@"tag_%02d", i]] = @((uint64_t)(10 + i) * MiB);
  }
  tagsAfter[@"anon_0"] = @(650ULL * MiB);
  tagsAfter[@"iokit"] = @(420ULL * MiB);
  tagsAfter[@"iosurface"] = @(260ULL * MiB);
  tagsAfter[@"malloc_large"] = @(190ULL * MiB);
  tagsAfter[@"coregraphics"] = @(110ULL * MiB);
  tagsAfter[@"layerkit"] = @(95ULL * MiB);
  tagsAfter[@"sqlite"] = @(80ULL * MiB);  // 7th largest -> truncated by top-6 cap

  NSDictionary *nativeAfter = @{
    @"phys_footprint" : @(1900ULL * MiB),
    @"internal" : @(1050ULL * MiB),
    @"compressed" : @(210ULL * MiB),
    @"external" : @(120ULL * MiB),
    @"metal_allocated" : @(470ULL * MiB),
    @"malloc_in_use" : @(430ULL * MiB),
    @"vm_tags_bytes" : tagsAfter,
  };
  NSMutableDictionary *callsBefore = [NSMutableDictionary dictionary];
  NSMutableDictionary *callsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 10; i++) {
    NSString *op = [NSString stringWithFormat:@"op_%02d", i];
    callsBefore[op] = @[ @(10) ];
    callsAfter[op] = @[ @(10 + (i + 1) * 5) ];
  }
  NSDictionary *jsHot = @{
    @"busy_percent" : @(62),
    @"functions" : @{
      @"renderFrame@120:4" : @(41),
      @"syncTopic@88:2" : @(19),
      @"idle@1:1" : @(2),
    },
  };
  NSString *full = sf_memory_runaway_trace_summary(
      @"a1b2c3d4", 1600ULL * MiB, 1900ULL * MiB, 15000,
      @{@"calls" : callsBefore}, @{@"calls" : callsAfter}, jsHot, nativeBefore, nativeAfter);
  check_contains(full, @"id=a1b2c3d4", "full includes runId");
  check_contains(full, @"fp=1600->1900MB (+1200MB/m, 15s)", "full computes signed growth rate");
  check_contains(full, @"metal=470MB(+150)", "full includes positive metal delta");
  check_contains(full, @"malloc=430MB(-20)", "full includes negative malloc delta");
  check_contains(full, @"anon_0:650MB(+150)", "full includes VM tag delta");
  check_contains(full, @"iokit:420MB(+120)", "full includes iokit delta");
  check([full rangeOfString:@"sqlite:"].location == NSNotFound, "full caps VM tags at top 6");
  check_contains(full, @"shell=op_09:50,op_08:45,op_07:40,op_06:35,op_05:30", "full caps shell ops at top 5");
  check([full rangeOfString:@"op_04:"].location == NSNotFound, "6th shell op omitted");
  check_contains(full, @"js=62% renderFrame@120:4(41%),syncTopic@88:2(19%)", "full caps js functions at top 2");
  check([full rangeOfString:@"idle@1:1"].location == NSNotFound, "3rd js function omitted");

  // Footprint drop produces negative rate.
  NSString *drop = sf_memory_runaway_trace_summary(
      nil, 1800ULL * MiB, 1650ULL * MiB, 15000, nil, nil, nil, nil, nil);
  check_eq(drop, @"fp=1800->1650MB (-600MB/m, 15s)", "negative growth rate formatted cleanly");
}

static void test_trace_summary_caps_and_utf8(void) {
  const uint64_t MiB = 1024ULL * 1024ULL;
  // Individual JS function name capped at 64 chars while preserving trailing @line:col.
  NSMutableString *longName = [NSMutableString string];
  for (int i = 0; i < 120; i++) [longName appendString:@"x"];
  NSString *longKey = [longName stringByAppendingString:@"@912:18"];
  NSString *capped = sf_cap_js_fn(longKey, 64);
  check(capped.length <= 64, "single JS function key capped at 64 chars");
  check([capped hasSuffix:@"@912:18"], "single JS function cap preserves @line:col");
  check([capped rangeOfString:@"..."].location != NSNotFound, "single JS function cap adds ellipsis");

  // Overall 900-char cap with CJK + emoji characters stays valid UTF-8 and ends with "...".
  NSMutableDictionary *hugeCallsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 5; i++) {
    NSMutableString *op = [NSMutableString stringWithFormat:@"op%d_", i];
    for (int j = 0; j < 80; j++) [op appendString:@"测😀"];
    hugeCallsAfter[op] = @[ @(100 + i) ];
  }
  NSString *over = sf_memory_runaway_trace_summary(
      @"deadbeef", 1600ULL * MiB, 1700ULL * MiB, 15000,
      @{@"calls" : @{}}, @{@"calls" : hugeCallsAfter}, nil, nil, nil);
  check(over.length <= 900, "total summary capped at 900 UTF-16 units");
  check([over hasSuffix:@"..."], "truncated summary ends with ellipsis");
  NSData *utf8 = [over dataUsingEncoding:NSUTF8StringEncoding];
  check(utf8 != nil && utf8.length > 0, "truncated summary encodes to valid UTF-8");
  NSString *roundtrip = [[NSString alloc] initWithData:utf8 encoding:NSUTF8StringEncoding];
  check_eq(roundtrip, over, "truncated CJK/emoji summary survives UTF-8 roundtrip without split surrogate");
}

static void test_state_machine_crash_before_snapshot(void) {
  // Process killed right after `begin` (before `sf_native_mem_snapshot()` finishes): marker is on disk with no detail,
  // so next launch still reports `memory_runaway` and falls back to `detected_on_launch` in reports.pion.
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_consume_launch(run1, disk);
  sf_mem_runaway_begin(run1, disk);
  check([disk[@"memory_runaway_pending"] boolValue], "begin persists pending before snapshot");
  check(disk[@"memory_runaway_detail"] == nil, "begin leaves no stale detail");

  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  check(sf_mem_runaway_consume_launch(run2, disk), "next launch detects pending marker");
  check(disk[@"memory_runaway_pending"] == nil, "consume_launch clears persisted pending");
  check(sf_mem_runaway_take_launch_detail(run2) == nil, "missing detail yields nil for detected_on_launch fallback");
  check(!sf_mem_runaway_consume_launch(run2, disk), "second consume_launch returns NO");
}

static void test_state_machine_trigger_crash_and_single_shot(void) {
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_consume_launch(run1, disk);
  sf_mem_runaway_begin(run1, disk);
  sf_mem_runaway_save_trigger(run1, disk, @"id=1111; fp=1600MB (trigger)");

  // Killed during 15s window -> next launch consumes trigger detail exactly once.
  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  check(sf_mem_runaway_consume_launch(run2, disk), "next launch sees trigger crash");
  check_eq(sf_mem_runaway_take_launch_detail(run2), @"id=1111; fp=1600MB (trigger)", "launch pops trigger detail");
  check(sf_mem_runaway_take_launch_detail(run2) == nil, "launch detail is single-shot");
  check(disk[@"memory_runaway_pending"] == nil && disk[@"memory_runaway_detail"] == nil, "disk cleared after consume");
}

static void test_state_machine_live_and_deferred_clear(void) {
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_consume_launch(run1, disk);
  sf_mem_runaway_begin(run1, disk);
  sf_mem_runaway_save_trigger(run1, disk, @"id=2222; fp=1600MB (trigger)");
  sf_mem_runaway_save_full(run1, disk, @"id=2222; fp=1600->1850MB (+1000MB/m, 15s)");

  uint64_t gen = 0;
  NSString *live = sf_mem_runaway_take_live_detail(run1, &gen);
  check_eq(live, @"id=2222; fp=1600->1850MB (+1000MB/m, 15s)", "live pop returns full 15s summary");
  check(gen == 1, "live pop returns generation");
  check(sf_mem_runaway_take_live_detail(run1, NULL) == nil, "live detail is single-shot");
  // Persisted marker stays on disk during the deferred export window (at-least-once if OOM killed during export).
  check([disk[@"memory_runaway_pending"] boolValue], "pending stays on disk until deferred clear runs");
  check_eq(disk[@"memory_runaway_detail"], @"id=2222; fp=1600->1850MB (+1000MB/m, 15s)",
           "full detail stays on disk during export window");

  // Stale generation must not clear disk.
  sf_mem_runaway_finish_live_clear(run1, disk, gen + 1);
  check([disk[@"memory_runaway_pending"] boolValue], "mismatched gen does not clear disk");

  // Matching generation clears disk -> next launch will NOT double-report.
  sf_mem_runaway_finish_live_clear(run1, disk, gen);
  check(disk[@"memory_runaway_pending"] == nil && disk[@"memory_runaway_detail"] == nil,
        "deferred clear removes persisted marker");
  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  check(!sf_mem_runaway_consume_launch(run2, disk), "next launch after deferred clear does not double-report");
}

static void test_state_machine_late_signin_isolation(void) {
  // Case 1: Late sign-in with NO previous-run crash. Current process triggers runaway before `crash_pending` runs.
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_begin(run1, disk);
  sf_mem_runaway_save_trigger(run1, disk, @"id=3333; fp=1600MB (trigger)");
  check(!sf_mem_runaway_consume_launch(run1, disk), "late sign-in does not misreport current run as launch crash");
  check(sf_mem_runaway_take_launch_detail(run1) == nil, "late sign-in leaves launch detail nil");
  check([disk[@"memory_runaway_pending"] boolValue], "late sign-in preserves current run disk marker");

  sf_mem_runaway_save_full(run1, disk, @"id=3333; fp=1600->1750MB (+600MB/m, 15s)");
  uint64_t gen = 0;
  check_eq(sf_mem_runaway_take_live_detail(run1, &gen), @"id=3333; fp=1600->1750MB (+600MB/m, 15s)",
           "current run still delivers live full summary once");
  sf_mem_runaway_finish_live_clear(run1, disk, gen);
  check(disk[@"memory_runaway_pending"] == nil, "current run cleans up after deferred clear");

  // Case 2: Late sign-in WITH un-reported previous-run crash. Current run must not lose previous-run detail.
  NSMutableDictionary *disk2 = [NSMutableDictionary dictionaryWithDictionary:@{
    @"memory_runaway_pending" : @YES,
    @"memory_runaway_detail" : @"id=prev; fp=1700MB (trigger)",
  }];
  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  sf_mem_runaway_begin(run2, disk2);
  sf_mem_runaway_save_trigger(run2, disk2, @"id=curr; fp=1650MB (trigger)");
  check(sf_mem_runaway_consume_launch(run2, disk2), "late sign-in still reports preserved previous-run crash");
  check_eq(sf_mem_runaway_take_launch_detail(run2), @"id=prev; fp=1700MB (trigger)",
           "late sign-in delivers previous-run detail, not current-run trigger");
  check_eq(disk2[@"memory_runaway_detail"], @"id=curr; fp=1650MB (trigger)",
           "late sign-in leaves current-run persisted detail intact");
}

// What a `host_tell` of JSON goes up as: Android's Reports.java's names, an app carrying both cores' fallback too.

// A MetricKit crash diagnostic as `sf_keep` keeps it: its metadata and the crashed thread's chain of `frames`
// ({binaryName, offsetIntoBinaryTextSegment}), innermost first, on the thread MetricKit attributes it to.
static NSDictionary *crash_kept(NSDictionary *meta, NSArray<NSArray *> *frames, double at) {
  NSDictionary *chain = nil;
  for (NSArray *f in frames.reverseObjectEnumerator) {
    NSMutableDictionary *d = [@{@"binaryName" : f[0], @"offsetIntoBinaryTextSegment" : f[1], @"address" : @(0x100000000ULL),
                                @"binaryUUID" : @"7E1A0D33-0000-0000-0000-000000000000"} mutableCopy];
    if (chain) d[@"subFrames"] = @[ chain ];
    chain = d;
  }
  NSMutableDictionary *diag = [NSMutableDictionary dictionary];
  if (meta) diag[@"diagnosticMetaData"] = meta;
  diag[@"callStackTree"] = @{
    @"callStacks" : @[
      @{@"threadAttributed" : @NO, @"callStackRootFrames" : @[ @{@"binaryName" : @"other", @"offsetIntoBinaryTextSegment" : @1} ]},
      @{@"threadAttributed" : @YES, @"callStackRootFrames" : chain ? @[ chain ] : @[]},
    ]
  };
  return @{@"kind" : @"crash", @"at" : @(at), @"diagnostic" : diag};
}

static void test_crash_detail(void) {
  NSDictionary *meta = @{
    @"exceptionType" : @1,
    @"exceptionCode" : @1,
    @"signal" : @11,
    @"terminationReason" : @"Namespace SIGNAL, Code 0xb",
    @"virtualMemoryRegionInfo" : @"0 is not in any region /Users/lin/secret",
    @"appVersion" : @"0.1.163",
    @"appBuildVersion" : @"163",
  };
  NSDictionary *k = crash_kept(meta, @[ @[ @"stillfail", @0x12ab0 ], @[ @"libsystem_c.dylib", @0x45f0 ] ], 1000);
  check_eq(sf_crash_trace_detail(k),
           @"exc=EXC_BAD_ACCESS(0x1) sig=SIGSEGV term=SIGNAL:0xb app=0.1.163(163) at=stillfail+0x12ab0 frames=stillfail+0x12ab0,libsystem_c.dylib+0x45f0",
           "crash detail: exception, code, signal, termination, app, where and frames");

  // The app that crashed: version and build, either alone, neither; odd bytes and long ones made safe and short.
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appVersion" : @"0.1.162"}, @[], 0)), @"sig=SIGABRT app=0.1.162",
           "crash detail: version alone");
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appBuildVersion" : @162}, @[], 0)), @"sig=SIGABRT app=(162)",
           "crash detail: build alone (a number)");
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appVersion" : @"", @"appBuildVersion" : @[]}, @[], 0)), @"sig=SIGABRT",
           "crash detail: neither version nor build");
  check_eq(sf_crash_trace_detail(crash_kept(@{@"appVersion" : @"1.0", @"appBuildVersion" : @"7"}, @[], 0)), @"app=1.0(7)",
           "crash detail: the app alone");
  NSMutableString *longVersion = [NSMutableString stringWithString:@"1.0 beta/lin (x)"];
  for (int i = 0; i < 40; i++) [longVersion appendString:@"版"];
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appVersion" : longVersion, @"appBuildVersion" : @"37 (TestFlight) more and more"}, @[], 0)),
           @"sig=SIGABRT app=1.0_beta_lin__x_________(37__TestFlight__)", "crash detail: app word made safe, version 24 and build 16 at most");
  // The app's word is in the head: frames never push it out of the 480 bytes.
  NSMutableArray *wideFrames = [NSMutableArray array];
  for (int i = 0; i < 6; i++) [wideFrames addObject:@[ [@"" stringByPaddingToLength:60 withString:@"m" startingAtIndex:0], @(0xffffffffffffULL) ]];
  NSString *full = sf_crash_trace_detail(crash_kept(@{@"exceptionType" : @1, @"exceptionCode" : @1, @"signal" : @11,
                                                       @"terminationReason" : @"Namespace SPRINGBOARD, Code 0x8badf00d",
                                                       @"objectiveCexceptionReason" : @{@"exceptionName" : [@"" stringByPaddingToLength:60 withString:@"E" startingAtIndex:0]},
                                                       @"appVersion" : longVersion, @"appBuildVersion" : @"1234567890123456789"}, wideFrames, 0));
  check(full.length <= 480, "crash detail: at most 480 bytes with the app's word");
  check_contains(full, @" app=1.0_beta_lin__x_________(1234567890123456) at=", "crash detail: the app's word kept before the frames");

  // An uncaught Objective-C exception: its name, never its message.
  NSDictionary *objc = crash_kept(@{
    @"exceptionType" : @10,
    @"exceptionCode" : @0,
    @"signal" : @6,
    @"objectiveCexceptionReason" : @{@"exceptionName" : @"NSInvalidArgumentException", @"composedMessage" : @"lin@example.com is bad"},
    @"terminationReason" : @"Namespace SPRINGBOARD, Code 0x8BADF00D, process-visibility: foreground lin's iPhone",
  }, @[ @[ @"CoreFoundation", @0x10 ] ], 1000);
  check_eq(sf_crash_trace_detail(objc),
           @"exc=EXC_CRASH(0x0) sig=SIGABRT objc=NSInvalidArgumentException term=SPRINGBOARD:0x8badf00d at=CoreFoundation+0x10 frames=CoreFoundation+0x10",
           "crash detail: Objective-C exception name, termination namespace and code alone");

  // No frames: the head alone.
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6}, @[], 0)), @"sig=SIGABRT", "crash detail without frames");
  // Frames alone (no metadata): where, and the frames.
  check_eq(sf_crash_trace_detail(crash_kept(nil, @[ @[ @"stillfail", @0x20 ] ], 0)), @"at=stillfail+0x20 frames=stillfail+0x20",
           "crash detail without metadata");
  // Nothing said: none (the app says detected_on_launch).
  check_eq(sf_crash_trace_detail(crash_kept(@{}, @[], 0)), nil, "crash detail: none when MetricKit said nothing");
  check_eq(sf_crash_trace_detail(@{@"kind" : @"crash"}), nil, "crash detail: none without a diagnostic");
  check_eq(sf_crash_trace_detail(@{@"kind" : @"crash", @"diagnostic" : @"not a dictionary"}), nil, "crash detail: odd diagnostic");
  // An unknown termination reason is left out whole (its text may say anything).
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @9, @"terminationReason" : @"killed by /Users/lin/bin/x"}, @[], 0)),
           @"sig=SIGKILL", "crash detail: free-text termination left out");

  // Many frames: at most 6.
  NSMutableArray *many = [NSMutableArray array];
  for (int i = 0; i < 40; i++) [many addObject:@[ [NSString stringWithFormat:@"m%d", i], @(i) ]];
  NSString *capped = sf_crash_trace_detail(crash_kept(@{@"signal" : @11}, many, 0));
  check_eq(capped, @"sig=SIGSEGV at=m0+0x0 frames=m0+0x0,m1+0x1,m2+0x2,m3+0x3,m4+0x4,m5+0x5", "crash detail: 6 frames at most");

  // Long module names, paths and odd bytes: base names of [A-Za-z0-9._+-], 48 bytes, 480 in all, whole frames only.
  NSMutableArray *longer = [NSMutableArray array];
  for (int i = 0; i < 6; i++) {
    NSMutableString *name = [NSMutableString stringWithString:@"/Users/lin/Library/"];
    for (int j = 0; j < 30; j++) [name appendString:@"模块😀"];
    [name appendFormat:@"%d", i];
    [longer addObject:@[ name, @(0xffffffffffffULL) ]];
  }
  NSString *wide = sf_crash_trace_detail(crash_kept(@{@"exceptionType" : @1, @"exceptionCode" : @(-1), @"signal" : @10}, longer, 0));
  NSData *bytes = [wide dataUsingEncoding:NSUTF8StringEncoding];
  check(bytes.length == wide.length && bytes.length <= 480, "crash detail: ASCII, at most 480 bytes");
  check([wide rangeOfString:@"/"].location == NSNotFound && [wide rangeOfString:@"lin"].location == NSNotFound,
        "crash detail: no path or user name");
  check([wide hasSuffix:@"+0xffffffffffff"], "crash detail: ends on a whole frame");
  check_contains(wide, @"exc=EXC_BAD_ACCESS(0xffffffffffffffff) sig=SIGBUS at=", "crash detail: odd code");
  for (NSString *w in [wide componentsSeparatedByString:@" "]) {
    NSRange eq = [w rangeOfString:@"="];
    check(eq.location != NSNotFound && eq.location > 0, "crash detail: every word key=value");
  }
  check_eq(sf_detail_module(@"???"), @"unknown", "module: unknown");
  check_eq(sf_detail_module(@""), @"unknown", "module: empty");
  check_eq(sf_detail_module(@"/private/var/containers/Bundle/Application/X/still.fail.app/still fail"), @"still_fail",
           "module: base name, odd bytes as _");
  check_eq(sf_detail_module(@42), @"42", "module: a number");
  check_eq(sf_detail_module(@[]), @"unknown", "module: not a string");

  // Odd types where numbers or strings are expected: no crash, those fields left out.
  NSDictionary *odd = @{
    @"kind" : @"crash",
    @"diagnostic" : @{
      @"diagnosticMetaData" : @{@"exceptionType" : @"EXC_BAD_ACCESS", @"signal" : @[], @"terminationReason" : @{}, @"objectiveCexceptionReason" : @"x"},
      @"callStackTree" : @{@"callStacks" : @[ @"x", @{@"threadAttributed" : @YES, @"callStackRootFrames" : @[ @{@"binaryName" : @[], @"offsetIntoBinaryTextSegment" : @"12"} ]} ]},
    },
  };
  check_eq(sf_crash_trace_detail(odd), @"at=unknown+0x0 frames=unknown+0x0", "crash detail: odd types");
  // An unknown exception type and signal: their numbers.
  check_eq(sf_crash_trace_detail(crash_kept(@{@"exceptionType" : @99, @"signal" : @30}, @[], 0)), @"exc=EXCEPTION_99 sig=SIGNAL_30",
           "crash detail: unknown exception and signal");
}

// A Pion panic's kept report, as the hook writes it (`sf_apple_panic_json`), read back as the next start reads it:
// its words before the frames whatever the limit takes, held to their bytes again, and found by `crash_pending` at
// once.
static NSDictionary *panic_kept(const char *value, const sf_apple_panic_frame *frames, size_t n) {
  char json[4096];
  size_t len = sf_apple_panic_json(json, sizeof json, value, 1797330000123ULL, "0.1.163", "163", frames, n);
  check(len > 0 && len == strlen(json), "panic json written");
  NSData *d = [NSData dataWithBytes:json length:len];
  NSDictionary *k = sf_dict([NSJSONSerialization JSONObjectWithData:d options:0 error:nil]);
  check(k != nil, "panic json parses");
  return k;
}

static void test_pion_panic(void) {
  char value[SF_PANIC_MAX + 1];
  sf_panic_format("index 7 out of bounds (len 3) in /Users/lin/notes.txt for lin@example.com",
                  "/Users/lin/.pion/cas/ab/sfbase/src/chat.pion", 120, value, sizeof value);
  check_eq(@(value), @"sfbase/src/chat.pion:120:index_7_out_of_bounds_len_3_in", "panic words made safe");
  sf_apple_panic_frame frames[2] = {{"stillfail", 0x12ab0}, {"libsystem_c.dylib", 0x45f0}};
  NSDictionary *k = panic_kept(value, frames, 2);
  check_eq(k[@"kind"], @"crash", "panic kept as a crash");
  check([k[@"at"] isEqual:@1797330000123ULL], "panic kept with its time");
  check_eq(sf_crash_trace_detail(k),
           @"sig=SIGABRT panic=sfbase/src/chat.pion:120:index_7_out_of_bounds_len_3_in app=0.1.163(163) "
           @"at=stillfail+0x12ab0 frames=stillfail+0x12ab0,libsystem_c.dylib+0x45f0",
           "panic detail");
  // no frames
  check_eq(sf_crash_trace_detail(panic_kept("pion_rt.c:index_5_out_of_bounds_len_2", NULL, 0)),
           @"sig=SIGABRT panic=pion_rt.c:index_5_out_of_bounds_len_2 app=0.1.163(163)", "panic detail without frames");
  // the longest panic and frames past the limit: the panic whole, frames left out whole
  char longest[SF_PANIC_MAX + 1], words[400];
  memset(words, 'w', sizeof words - 1);
  words[sizeof words - 1] = '\0';
  check(sf_panic_format(words, "/a/b/a-package-name-long-enough-to-fill-the-file-part-whole/src/main.pion", 1234567, longest,
                        sizeof longest) == SF_PANIC_MAX,
        "longest panic made");
  sf_apple_panic_frame many[16];
  for (int i = 0; i < 16; i++) {
    snprintf(many[i].binary, sizeof many[i].binary, "a-module-with-a-rather-long-name-%02d.dylib", i);
    many[i].offset = 0x123456789aULL + (uint64_t)i;
  }
  NSString *capped = sf_crash_trace_detail(panic_kept(longest, many, 16));
  check(capped.length <= SF_DETAIL_MAX, "panic detail within the limit");
  check_contains(capped, [@"panic=" stringByAppendingString:@(longest)], "longest panic said whole");
  check([capped rangeOfString:@"panic="].location < [capped rangeOfString:@" frames="].location, "panic before frames");
  check([capped rangeOfString:@" frames=a-module-with-a-rather-long-name-00.dylib+0x123456789a"].location != NSNotFound,
        "frames still said as they fit");
  // a kept file changed on the device: held to the value's bytes again
  NSString *odd = sf_crash_trace_detail(@{@"kind" : @"crash", @"pionPanic" : @"a b=c,d\nmail@x"});
  check_eq(odd, nil, "a changed panic that names no source file says nothing");
  // what a changed file could say of a person: made again, none of it is said
  NSDictionary<NSString *, NSString *> *changed = @{
    @"alex@example.com:3:x" : @"sig=SIGABRT panic=:3:x",
    @"sfbase/src/a.pion:12:call_+12025550123_at_lin@example.com_now" : @"sig=SIGABRT panic=sfbase/src/a.pion:12:call_at_now",
    @"/Users/alex/src/a.pion:3:open_Documents/notes.txt" : @"sig=SIGABRT panic=src/a.pion:3:open",
  };
  for (NSString *k in changed)
    check_eq(sf_crash_trace_detail(@{@"kind" : @"crash", @"pionPanic" : k}), changed[k], k.UTF8String);
  for (NSString *k in @[ @"/Users/alex/file", @"/Users/alex/PrivateNotes.txt", @"https://example.com/alex", @"~/notes.txt",
                         @"C:\\Users\\alex\\notes.txt" ])
    check_eq(sf_crash_trace_detail(@{@"kind" : @"crash", @"pionPanic" : k}), nil, k.UTF8String);
  // the hook's own words: a home's name beside `src/`, a relative path, a phone number, an address, none said
  sf_panic_format("open Documents/notes.txt for +12025550123 at https://example.com/alex", "/Users/alex/src/a.pion", 7, value,
                  sizeof value);
  check_eq(@(value), @"src/a.pion:7:open", "panic words: a home, a relative path, a phone number, an address");
  sf_panic_format("open C:\\Users\\Alex Example\\My PrivateNotes.txt", "sfbase/src/a.pion", 9, value, sizeof value);
  check_eq(@(value), @"sfbase/src/a.pion:9:open", "panic words: a path with spaces left out whole");
  char again[SF_PANIC_MAX + 1];
  sf_panic_clean(value, again, sizeof again);
  check_eq(@(again), @"sfbase/src/a.pion:9:open", "panic words: read back the same");
  sf_panic_format("open '/Users/alex/My PrivateNotes.txt' then style: Space Exact(-2) is below 0", "/Users/alex/src/a.pion", 9, value,
                  sizeof value);
  check_eq(@(value), @"src/a.pion:9:open_then_style:_Space_Exact_-2_is_below_0", "panic words: a quoted path left out whole");
  sf_panic_clean(value, again, sizeof again);
  check_eq(@(again), @(value), "panic words: a quoted path, read back the same");
  check_eq(sf_crash_trace_detail(@{@"kind" : @"crash", @"pionPanic" : @""}), nil, "an empty panic says nothing");
  check_eq(sf_crash_trace_detail(@{@"kind" : @"crash", @"pionPanic" : @[]}), nil, "an odd panic says nothing");
  // MetricKit's report beside a panic's words: both said, the panic before the frames
  NSMutableDictionary *mk = [crash_kept(@{@"signal" : @6}, @[ @[ @"stillfail", @0x20 ] ], 0) mutableCopy];
  mk[@"pionPanic"] = @"x/src/y.pion:3:boom";
  check_eq(sf_crash_trace_detail(mk), @"sig=SIGABRT panic=x/src/y.pion:3:boom at=stillfail+0x20 frames=stillfail+0x20",
           "MetricKit's crash with a panic");
  // too small a buffer: nothing written
  char tiny[32];
  check(sf_apple_panic_json(tiny, sizeof tiny, value, 1, "1", "1", frames, 2) == 0 && tiny[0] == '\0', "panic json that does not fit");
  // the next start's scan finds it at once, told once
  NSArray *files = @[ @{@"id" : @"pion-panic-1797330000123", @"kept" : k} ];
  SFPendingScan *s1 = sf_pending_scan(files, nil);
  check(s1->mask == 1, "pending scan: a panic is a crash");
  check_eq(s1->crashDetail, sf_crash_trace_detail(k), "pending scan: the panic's detail");
  check(s1->fresh.count == 1, "pending scan: told");
  check(sf_pending_scan(files, s1->fresh)->mask == 0, "pending scan: not again once remembered");

  // the same abort's MetricKit report beside the panic's, kept before or after it: the panic's words are said
  NSDictionary *panicAt = [k mutableCopy];
  for (NSNumber *mkAt in @[ @1797330000000ULL, @1797330999999ULL ]) {
    NSDictionary *metric = crash_kept(@{@"signal" : @6}, @[ @[ @"stillfail", @0x20 ] ], mkAt.doubleValue);
    NSArray *both = @[ @{@"id" : @"mk", @"kept" : metric}, @{@"id" : @"pion-panic-1797330000123", @"kept" : panicAt} ];
    SFPendingScan *s = sf_pending_scan(both, nil);
    check(s->mask == 1 && s->fresh.count == 2, "panic and MetricKit: one crash, both told");
    check_eq(s->crashDetail, sf_crash_trace_detail(panicAt),
             mkAt.doubleValue > 1797330000123.0 ? "MetricKit kept later: the panic's detail" : "MetricKit kept earlier: the panic's detail");
    check(sf_pending_scan(both, s->fresh)->mask == 0, "panic and MetricKit: not again");
  }
  // two crashes without a panic: the latest's, as before
  NSDictionary *older = crash_kept(@{@"signal" : @11}, @[], 1), *newer = crash_kept(@{@"signal" : @6}, @[], 2);
  check_eq(sf_pending_scan(@[ @{@"id" : @"b", @"kept" : newer}, @{@"id" : @"a", @"kept" : older} ], nil)->crashDetail, @"sig=SIGABRT",
           "no panic: the latest crash's detail");
}

static void test_watchdog_detail(void) {
  NSDictionary *k = @{
    @"kind" : @"watchdog_hang",
    @"hang_ms" : @5200,
    @"frames" : @[
      @{@"binary" : @"stillfail", @"offset" : @0x12ab0, @"symbol" : @"secret_fn", @"symbol_offset" : @4, @"address" : @1},
      @{@"binary" : @"CoreFoundation", @"offset" : @0x1f00},
    ],
  };
  check_eq(sf_watchdog_trace_detail(k), @"hang_ms=5200 frames=stillfail+0x12ab0,CoreFoundation+0x1f00",
           "watchdog detail: length and frames, never symbols");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2100.7}), @"hang_ms=2100", "watchdog detail: no frames");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2500, @"app_version" : @"0.1.163", @"app_build" : @"163",
                                      @"frames" : @[ @{@"binary" : @"stillfail", @"offset" : @16} ]}),
           @"hang_ms=2500 app=0.1.163(163) frames=stillfail+0x10", "watchdog detail: the app that hung");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2500, @"app_build" : @"163"}), @"hang_ms=2500 app=(163)",
           "watchdog detail: build alone");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2500, @"app_version" : @"0.1.163"}), @"hang_ms=2500 app=0.1.163",
           "watchdog detail: version alone");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang"}), nil, "watchdog detail: none without a length");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @"5200"}), nil, "watchdog detail: length not a number");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @1e300}), nil, "watchdog detail: length out of range");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @(-5)}), nil, "watchdog detail: negative length");
  NSMutableArray *many = [NSMutableArray array];
  for (int i = 0; i < 70; i++) [many addObject:@{@"binary" : @"m", @"offset" : @(i)}];
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @3000, @"frames" : many}),
           @"hang_ms=3000 frames=m+0x0,m+0x1,m+0x2,m+0x3,m+0x4,m+0x5", "watchdog detail: 6 frames at most");
}

static NSDictionary *wd_kept(double ms, double at) {
  return @{@"kind" : @"watchdog_hang", @"at" : @(at), @"hang_ms" : @(ms), @"frames" : @[ @{@"binary" : @"stillfail", @"offset" : @(ms)} ]};
}

// `crash_pending` across starts, with reports.json's state kept between them as `sf_scan_crash_pending_mask` keeps it
// Include files left by interrupted cleanup.
static void test_pending_scan_once(void) {
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  NSMutableArray *files = [NSMutableArray arrayWithArray:@[
    @{@"id" : @"c1", @"kept" : crash_kept(@{@"signal" : @11}, @[ @[ @"old", @1 ] ], 1000)},
    @{@"id" : @"h1", @"kept" : @{@"kind" : @"hang", @"at" : @1500, @"hang_ms" : @3000, @"diagnostic" : @{}}},
    @{@"id" : @"c2", @"kept" : crash_kept(@{@"signal" : @6}, @[ @[ @"new", @2 ] ], 2000)},
    @{@"id" : @"w1", @"kept" : wd_kept(4000, 1200)},
    @{@"id" : @"x", @"kept" : @{@"kind" : @"what"}},
    @{@"id" : @"bad", @"kept" : @"not json object"},
    @"not a report",
  ]];
  // Start 1: every kind told, the latest crash's detail (c2, kept after c1, though listed first).
  [files exchangeObjectAtIndex:0 withObjectAtIndex:2];
  SFPendingScan *s1 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s1->mask == (1 | 2 | 8), "start 1: crash, watchdog and MetricKit hang told");
  check_eq(s1->crashDetail, @"sig=SIGABRT at=new+0x2 frames=new+0x2", "start 1: the latest crash's detail");
  check_eq(s1->hangDetail, @"hang_ms=4000 frames=stillfail+0xfa0", "start 1: the watchdog hang's detail");
  check(s1->fresh.count == 4, "start 1: four told (unknown kinds and odd entries left)");
  sf_mirrored_add(disk, s1->fresh);

  // Start 2 finds the same files after an interrupted cleanup.
  SFPendingScan *s2 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s2->mask == 0, "start 2: kept reports not told again");
  check(s2->crashDetail == nil && s2->hangDetail == nil, "start 2: no detail again");
  check(s2->fresh.count == 0, "start 2: nothing new");
  sf_mirrored_add(disk, s2->fresh);

  // Start 3: a new crash kept beside the old: it alone is told, with its own detail.
  [files addObject:@{@"id" : @"c3", @"kept" : crash_kept(@{@"exceptionType" : @1, @"exceptionCode" : @2}, @[], 3000)}];
  SFPendingScan *s3 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s3->mask == 1, "start 3: only the new crash told");
  check_eq(s3->crashDetail, @"exc=EXC_BAD_ACCESS(0x2)", "start 3: the new crash's detail");
  check(s3->hangDetail == nil, "start 3: no hang detail");
  check(s3->fresh.count == 1 && [s3->fresh[0] isEqual:@"c3"], "start 3: c3 told");

  // A start that ended before remembering (no `sf_mirrored_add`) tells it again at the next: at least once.
  SFPendingScan *s4 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s4->mask == 1, "start ended early: told again");
  sf_mirrored_add(disk, s4->fresh);
  check(sf_pending_scan(files, disk[@"mirrored"])->mask == 0, "after remembering: not again");

  // A new crash with nothing to say still counts (the app says detected_on_launch), and once.
  [files addObject:@{@"id" : @"c4", @"kept" : crash_kept(@{}, @[], 4000)}];
  SFPendingScan *s5 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s5->mask == 1 && s5->crashDetail == nil, "start 5: a crash without detail still told");
  sf_mirrored_add(disk, s5->fresh);
  check(sf_pending_scan(files, disk[@"mirrored"])->mask == 0, "start 6: not again");

  // A corrupt `mirrored` (not a list) is read as none.
  SFPendingScan *s6 = sf_pending_scan(files, @"corrupt");
  check(s6->mask == (1 | 2 | 8), "corrupt mirrored: everything told");
  NSMutableDictionary *corrupt = [@{@"mirrored" : @{}} mutableCopy];
  sf_mirrored_add(corrupt, @[ @"a" ]);
  check([corrupt[@"mirrored"] isEqual:@[ @"a" ]], "corrupt mirrored replaced by a list");
  // Duplicate ids in one scan count once.
  SFPendingScan *dup = sf_pending_scan(@[ @{@"id" : @"d", @"kept" : wd_kept(3000, 1)}, @{@"id" : @"d", @"kept" : wd_kept(3000, 1)} ], nil);
  check(dup->fresh.count == 1, "duplicate ids told once");
}

static void test_mirrored_bounded(void) {
  NSMutableDictionary *disk = [@{@"reporting" : @NO} mutableCopy];
  NSMutableArray *ids = [NSMutableArray array];
  for (int i = 0; i < 250; i++) [ids addObject:[NSString stringWithFormat:@"r%03d", i]];
  sf_mirrored_add(disk, [ids subarrayWithRange:NSMakeRange(0, 150)]);
  sf_mirrored_add(disk, [ids subarrayWithRange:NSMakeRange(100, 150)]);
  NSArray *told = disk[@"mirrored"];
  check(told.count == 200, "mirrored holds at most 200 ids");
  check([told.firstObject isEqual:@"r050"] && [told.lastObject isEqual:@"r249"], "mirrored keeps the newest, in order");
  check([disk[@"reporting"] isEqual:@NO], "mirrored preserves opt-out");
  // A report remembered is not told; one forgotten (200 newer since, its file long gone) would be.
  check(sf_pending_scan(@[ @{@"id" : @"r249", @"kept" : wd_kept(3000, 1)} ], told)->mask == 0, "remembered id not told");
  check(sf_pending_scan(@[ @{@"id" : @"r000", @"kept" : wd_kept(3000, 1)} ], told)->mask == 2, "forgotten id told");
}

// The Pion slab in a snapshot (`pion_rt_allocator_stats`) and in the summary: at the trigger, over the 15 s window
// (with what its mapped pages grew, and without where they did not move), and none where the runtime has none.
static void test_trace_summary_pion_slab(void) {
  const uint64_t MiB = 1024ULL * 1024ULL;
  int64_t none[7] = {0, 65536, 0, 0, 0, 0, 0};
  check(sf_pion_slab_from_stats(none) == nil, "pion_slab: none where nothing is mapped, cached or trimmed");
  int64_t stBefore[7] = {2496, 65536, 40, 2, (int64_t)(12 * MiB), 3, 8};  // 156 MB mapped
  int64_t stAfter[7] = {2880, 65536, 42, 5, (int64_t)(12 * MiB + 4096), 3, 9};  // 180 MB mapped
  NSDictionary *slabBefore = sf_pion_slab_from_stats(stBefore);
  NSDictionary *slabAfter = sf_pion_slab_from_stats(stAfter);
  check([slabAfter[@"mapped_bytes"] longLongValue] == 2880LL * 65536LL, "pion_slab: mapped bytes are pages * page bytes");
  check([slabAfter[@"partial_pages"] longLongValue] == 42 && [slabAfter[@"remote_lists"] longLongValue] == 5,
        "pion_slab: partial pages and remote lists");
  check([slabAfter[@"tls_threads"] longLongValue] == 3 && [slabAfter[@"trim_epoch"] longLongValue] == 9,
        "pion_slab: threads and trim epoch");
  int64_t medOnly[7] = {0, 0, 0, 0, 4096, 1, 0};
  check([sf_pion_slab_from_stats(medOnly)[@"mapped_bytes"] longLongValue] == 0, "pion_slab: caches alone, none mapped");

  NSDictionary *nativeBefore = @{
    @"phys_footprint" : @(1600ULL * MiB),
    @"malloc_in_use" : @(450ULL * MiB),
    @"vm_tags_bytes" : @{@"anon_0" : @(1000ULL * MiB)},
    @"pion_slab" : slabBefore,
  };
  NSDictionary *nativeAfter = @{
    @"phys_footprint" : @(1700ULL * MiB),
    @"malloc_in_use" : @(450ULL * MiB),
    @"vm_tags_bytes" : @{@"anon_0" : @(1097ULL * MiB)},
    @"pion_slab" : slabAfter,
  };
  NSString *trig = sf_memory_runaway_trace_summary(
      @"a1b2c3d4", 1700ULL * MiB, 1700ULL * MiB, 0, nil, nil, nil, nil, nativeAfter);
  check_eq(trig, @"id=a1b2c3d4; fp=1700MB (trigger); malloc=450MB; tags=anon_0:1097MB; "
                 @"pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)",
           "pion_slab: trigger says the slab without growth");
  NSString *full = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, nativeBefore, nativeAfter);
  check_eq(full, @"fp=1600->1700MB (+400MB/m, 15s); malloc=450MB; tags=anon_0:1097MB(+97); "
                 @"pion_slab=180MB(+24,p=42,med=12MB,thr=3,ep=9)",
           "pion_slab: the window says what its mapped pages grew");
  NSString *still = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, nativeAfter, nativeAfter);
  check_contains(still, @"; pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)", "pion_slab: no growth said where none");
  // the window's start without it says none grew
  NSMutableDictionary *beforeNoSlab = [nativeBefore mutableCopy];
  [beforeNoSlab removeObjectForKey:@"pion_slab"];
  NSString *half = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, beforeNoSlab, nativeAfter);
  check_contains(half, @"; pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)", "pion_slab: no growth without a start");
  // without it the summary is what it was, byte for byte
  NSMutableDictionary *afterNoSlab = [nativeAfter mutableCopy];
  [afterNoSlab removeObjectForKey:@"pion_slab"];
  NSString *plain = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, nativeBefore, afterNoSlab);
  check_eq(plain, @"fp=1600->1700MB (+400MB/m, 15s); malloc=450MB; tags=anon_0:1097MB(+97)",
           "pion_slab: none in the snapshot leaves the summary as it was");
  check([plain rangeOfString:@"pion_slab"].location == NSNotFound, "pion_slab: none said without it");
}

static void test_trace_summary_pion_slab_v2(void) {
  const int64_t MiB = 1024LL * 1024LL;
  const int64_t page = 65536LL;

  // Null, short count, all-zero, and negative-only inputs return nil.
  int64_t zeros[15] = {0};
  zeros[1] = page;
  check(sf_pion_slab_from_stats_v2(NULL, 15, NULL, 0) == nil, "pion_slab_v2: null stats");
  check(sf_pion_slab_from_stats_v2(zeros, 6, NULL, 0) == nil, "pion_slab_v2: count < 7");
  check(sf_pion_slab_from_stats_v2(zeros, 15, NULL, 0) == nil, "pion_slab_v2: all zeros");
  int64_t negs[15] = {-1, -65536, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12, -13, -14};
  check(sf_pion_slab_from_stats_v2(negs, 15, NULL, 0) == nil, "pion_slab_v2: all negatives");

  // Extended non-empty checks: st[8], st[10], st[11], st[12] alone each yield a snapshot.
  const int extIdx[] = {8, 10, 11, 12};
  NSString *const extKeys[] = {@"live_bytes", @"med_live_bytes", @"lvm_live_bytes", @"lvm_cached_bytes"};
  for (int i = 0; i < 4; i++) {
    int64_t only[15] = {0};
    only[extIdx[i]] = 3 * MiB;
    NSDictionary *snap = sf_pion_slab_from_stats_v2(only, 15, NULL, 0);
    check(snap != nil, "pion_slab_v2: extended-only slot yields snapshot");
    check([snap[@"mapped_bytes"] longLongValue] == 0, "pion_slab_v2: extended-only has zero mapped");
    check([snap[extKeys[i]] longLongValue] == 3 * MiB, "pion_slab_v2: extended-only keeps value");
  }

  // Overflow in mapped_pages * pageBytes and negative extended slots are clamped safely.
  int64_t overflowSt[15] = {INT64_MAX, page, 0, 1, 0, 2, 3, -10, 2 * MiB, -5, -1, 0, -2, -3, -4};
  NSDictionary *ov = sf_pion_slab_from_stats_v2(overflowSt, 15, NULL, 0);
  check(ov != nil && [ov[@"mapped_bytes"] longLongValue] == 0, "pion_slab_v2: mapped overflow yields 0");
  check([ov[@"advised_bytes"] longLongValue] == 0 && [ov[@"live_objects"] longLongValue] == 0 &&
            [ov[@"med_live_bytes"] longLongValue] == 0 && [ov[@"lvm_cached_bytes"] longLongValue] == 0 &&
            [ov[@"trim_pending"] longLongValue] == 0 && [ov[@"med_objects"] longLongValue] == 0,
        "pion_slab_v2: negative extended slots clamped to 0");

  // Full 15-slot snapshot + size classes: sorting (res desc, mapped desc, class_bytes asc), top-3 cap,
  // threshold filtering, negative/zero/overflow row rejection, and clsCount clamping to 16.
  int64_t stBefore[15] = {16000, page, 0, 4, 12 * MiB, 2, 2950, 100 * MiB, 500 * MiB, 10000,
                          0, 0, 0, 0, 0};  // 1000 MB mapped
  int64_t stAfter[15] = {18736, page, 0, 7, 12 * MiB + 4096, 2, 2953, 200 * MiB, 640 * MiB, 20480,
                         34 * MiB, 48 * MiB, 16 * MiB, 1, 17};  // 1171 MB mapped
  // class, pages, advised, live_objs, live_bytes
  int64_t clsRows[16 * 5] = {0};
  // Use 16 rows (explicitly pass clsCount=20 to verify clamping avoids reading past row 15 under ASan).
  // Row 0: res=10MB, mapped=10MB, class=512 (loses tie to class=128)
  clsRows[0 * 5 + 0] = 512;  clsRows[0 * 5 + 1] = 160;       clsRows[0 * 5 + 2] = 0;         clsRows[0 * 5 + 4] = 4 * MiB;
  // Row 1: res=10MB, mapped=10MB, class=128 (beats class=512 by class_bytes asc)
  clsRows[1 * 5 + 0] = 128;  clsRows[1 * 5 + 1] = 160;       clsRows[1 * 5 + 2] = 0;         clsRows[1 * 5 + 4] = 6 * MiB;
  // Row 2: res=10MB, mapped=20MB, class=256 (beats res=10MB/mapped=10MB by mapped desc)
  clsRows[2 * 5 + 0] = 256;  clsRows[2 * 5 + 1] = 320;       clsRows[2 * 5 + 2] = 10 * MiB;  clsRows[2 * 5 + 4] = 8 * MiB;
  // Row 3: res=320MB, mapped=400MB, class=64 (1st overall)
  clsRows[3 * 5 + 0] = 64;   clsRows[3 * 5 + 1] = 6400;      clsRows[3 * 5 + 2] = 80 * MiB;  clsRows[3 * 5 + 4] = 280 * MiB;
  // Row 4: below threshold (res=512KB)
  clsRows[4 * 5 + 0] = 32;   clsRows[4 * 5 + 1] = 16;        clsRows[4 * 5 + 2] = 512 * 1024; clsRows[4 * 5 + 4] = 1024;
  // Row 5: overflow mapped_pages
  clsRows[5 * 5 + 0] = 1024; clsRows[5 * 5 + 1] = INT64_MAX; clsRows[5 * 5 + 2] = 0;         clsRows[5 * 5 + 4] = 10 * MiB;
  // Row 6: negative class_bytes
  clsRows[6 * 5 + 0] = -64;  clsRows[6 * 5 + 1] = 1000;      clsRows[6 * 5 + 2] = 0;         clsRows[6 * 5 + 4] = 10 * MiB;
  // Row 7: negative mapped_pages
  clsRows[7 * 5 + 0] = 2048; clsRows[7 * 5 + 1] = -1000;     clsRows[7 * 5 + 2] = 0;         clsRows[7 * 5 + 4] = 10 * MiB;
  // Row 8: advised > mapped -> res=0 (filtered out because other rows have res >= 1MB)
  clsRows[8 * 5 + 0] = 4096; clsRows[8 * 5 + 1] = 100;       clsRows[8 * 5 + 2] = 20 * MiB;  clsRows[8 * 5 + 4] = 1 * MiB;

  NSDictionary *slabBefore = sf_pion_slab_from_stats_v2(stBefore, 15, NULL, -1);
  NSDictionary *slabAfter = sf_pion_slab_from_stats_v2(stAfter, 15, clsRows, 20);
  check([slabAfter[@"mapped_bytes"] longLongValue] == 18736LL * page, "pion_slab_v2: mapped_bytes");
  check([slabAfter[@"advised_bytes"] longLongValue] == 200 * MiB, "pion_slab_v2: advised_bytes");
  check([slabAfter[@"live_bytes"] longLongValue] == 640 * MiB, "pion_slab_v2: live_bytes");
  check([slabAfter[@"live_objects"] longLongValue] == 20480, "pion_slab_v2: live_objects");
  check([slabAfter[@"med_live_bytes"] longLongValue] == 34 * MiB, "pion_slab_v2: med_live_bytes");
  check([slabAfter[@"lvm_live_bytes"] longLongValue] == 48 * MiB, "pion_slab_v2: lvm_live_bytes");
  check([slabAfter[@"lvm_cached_bytes"] longLongValue] == 16 * MiB, "pion_slab_v2: lvm_cached_bytes");
  check([slabAfter[@"trim_pending"] longLongValue] == 1, "pion_slab_v2: trim_pending");
  check([slabAfter[@"med_objects"] longLongValue] == 17, "pion_slab_v2: med_objects");
  NSArray *top = slabAfter[@"top_classes"];
  check(top.count == 3, "pion_slab_v2: top_classes capped at 3");
  check([top[0][@"class_bytes"] longLongValue] == 64 && [top[0][@"res_bytes"] longLongValue] == 320 * MiB &&
            [top[0][@"live_bytes"] longLongValue] == 280 * MiB,
        "pion_slab_v2: top_classes[0] highest res");
  check([top[1][@"class_bytes"] longLongValue] == 256 && [top[1][@"res_bytes"] longLongValue] == 10 * MiB,
        "pion_slab_v2: top_classes[1] tie-broken by mapped desc");
  check([top[2][@"class_bytes"] longLongValue] == 128 && [top[2][@"res_bytes"] longLongValue] == 10 * MiB,
        "pion_slab_v2: top_classes[2] tie-broken by class_bytes asc");

  // Trigger and full window summaries.
  NSString *trig = sf_pion_slab_summary(nil, slabAfter);
  check_eq(trig,
           @"pion_slab=1171MB(live=640MB,adv=200MB,med=12/34MB,lvm=48/16MB,thr=2,pend=1,ep=2953,"
           @"cls=64:320/280,256:10/8,128:10/6)",
           "pion_slab_v2: trigger format");
  NSString *full = sf_pion_slab_summary(slabBefore, slabAfter);
  check_eq(full,
           @"pion_slab=1171MB(+171,live=640MB,adv=200MB,med=12/34MB,lvm=48/16MB,thr=2,pend=1,ep=2953,"
           @"cls=64:320/280,256:10/8,128:10/6)",
           "pion_slab_v2: window format with growth");
  // Omits med live (when < 1MB), omits lvm (when both < 1MB), omits cls (when empty).
  NSString *compact = sf_pion_slab_summary(slabAfter, slabBefore);
  check_eq(compact, @"pion_slab=1000MB(-171,live=500MB,adv=100MB,med=12MB,thr=2,pend=0,ep=2950)",
           "pion_slab_v2: omits zero med_live, lvm, and cls with negative growth");
  // Sub-MiB med_live and lvm stay omitted.
  int64_t subMib[15] = {1600, page, 0, 0, 2 * MiB, 1, 5, 0, 10 * MiB, 10, 512 * 1024, 512 * 1024, 256 * 1024, 0, 1};
  check_eq(sf_pion_slab_summary(nil, sf_pion_slab_from_stats_v2(subMib, 15, NULL, 0)),
           @"pion_slab=100MB(live=10MB,adv=0MB,med=2MB,thr=1,pend=0,ep=5)",
           "pion_slab_v2: sub-MiB med_live and lvm omitted");
  // Non-zero lvm_cached alone still prints lvm=0/XMB.
  int64_t lvmCachedOnly[15] = {1600, page, 0, 0, 0, 1, 5, 0, 0, 0, 0, 0, 9 * MiB, 2, 0};
  check_eq(sf_pion_slab_summary(nil, sf_pion_slab_from_stats_v2(lvmCachedOnly, 15, NULL, 0)),
           @"pion_slab=100MB(live=0MB,adv=0MB,med=0MB,lvm=0/9MB,thr=1,pend=2,ep=5)",
           "pion_slab_v2: lvm cached alone prints lvm=0/9MB");

  // All-zero res falls back to mapped >= SF_MIB; negative advised clamps to 0; negative live clamps to 0.
  int64_t allAdvisedRows[4 * 5] = {
    128, 32, 2 * MiB, 0, -99,      // res=0, mapped=2MB -> kept (2nd)
    64,  64, 4 * MiB, 0, 1 * MiB,  // res=0, mapped=4MB -> kept (1st)
    256, 8,  1 * MiB, 0, 0,        // res=0, mapped=512KB -> skipped
    512, 16, 1 * MiB, 0, 0,        // res=0, mapped=1MB -> kept (3rd)
  };
  NSDictionary *fb = sf_pion_slab_from_stats_v2(stBefore, 15, allAdvisedRows, 4);
  NSArray *fbTop = fb[@"top_classes"];
  check(fbTop.count == 3, "pion_slab_v2: fallback keeps 3 mapped >= 1MB classes");
  check([fbTop[0][@"class_bytes"] longLongValue] == 64 && [fbTop[0][@"res_bytes"] longLongValue] == 0,
        "pion_slab_v2: fallback ordered by mapped desc [0]");
  check([fbTop[1][@"class_bytes"] longLongValue] == 128 && [fbTop[1][@"live_bytes"] longLongValue] == 0,
        "pion_slab_v2: fallback clamps negative live_bytes to 0 [1]");
  check([fbTop[2][@"class_bytes"] longLongValue] == 512, "pion_slab_v2: fallback [2]");

  int64_t negAdvRows[1 * 5] = {64, 32, -5 * MiB, 0, 1 * MiB};  // mapped=2MB, neg advised -> res=2MB
  NSDictionary *negAdv = sf_pion_slab_from_stats_v2(stBefore, 15, negAdvRows, 1);
  check([negAdv[@"top_classes"][0][@"res_bytes"] longLongValue] == 2 * MiB,
        "pion_slab_v2: negative advised clamped to 0");

  // pageBytes <= 0 produces no top_classes without crashing or dividing by zero.
  int64_t zeroPage[15] = {10, 0, 0, 0, 2 * MiB, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0};
  NSDictionary *zp = sf_pion_slab_from_stats_v2(zeroPage, 15, allAdvisedRows, 4);
  check(zp != nil && zp[@"top_classes"] == nil, "pion_slab_v2: zero pageBytes skips top_classes");

  // Legacy 7-slot after paired with 15-slot before still emits legacy format byte-for-byte.
  int64_t legacyAfter[7] = {18736, page, 42, 0, 12 * MiB, 2, 2953};
  check_eq(sf_pion_slab_summary(slabBefore, sf_pion_slab_from_stats(legacyAfter)),
           @"pion_slab=1171MB(+171,p=42,med=12MB,thr=2,ep=2953)",
           "pion_slab_v2: legacy after keeps exact legacy format");

  // Synthetic top_classes with > 3 entries is capped to 3 by sf_pion_slab_summary.
  NSMutableDictionary *manyCls = [slabBefore mutableCopy];
  manyCls[@"top_classes"] = @[
    @{@"class_bytes" : @64, @"res_bytes" : @(10 * MiB), @"live_bytes" : @(5 * MiB)},
    @{@"class_bytes" : @128, @"res_bytes" : @(9 * MiB), @"live_bytes" : @(4 * MiB)},
    @{@"class_bytes" : @256, @"res_bytes" : @(8 * MiB), @"live_bytes" : @(3 * MiB)},
    @{@"class_bytes" : @512, @"res_bytes" : @(7 * MiB), @"live_bytes" : @(2 * MiB)},
  ];
  check_contains(sf_pion_slab_summary(nil, manyCls), @"cls=64:10/5,128:9/4,256:8/3)",
                 "pion_slab_v2: summary caps synthetic top_classes at 3");

  // End-to-end sf_memory_runaway_trace_summary worst-case stays <= 900 chars with intact pion_slab segment.
  NSDictionary *maxTags = @{
    @"malloc_large_reusable" : @(500ULL * (uint64_t)MiB),
    @"coregraphics_backingstores" : @(400ULL * (uint64_t)MiB),
    @"coregraphics_framebuffers" : @(300ULL * (uint64_t)MiB),
    @"coreui_image_data" : @(200ULL * (uint64_t)MiB),
    @"malloc_prob_guard" : @(100ULL * (uint64_t)MiB),
    @"anon_0" : @(1200ULL * (uint64_t)MiB),
  };
  NSDictionary *maxTagsBefore = @{@"anon_0" : @(1000ULL * (uint64_t)MiB)};
  NSDictionary *maxNativeBefore = @{
    @"phys_footprint" : @(2000ULL * (uint64_t)MiB),
    @"metal_allocated" : @(300ULL * (uint64_t)MiB),
    @"malloc_in_use" : @(400ULL * (uint64_t)MiB),
    @"vm_tags_bytes" : maxTagsBefore,
    @"pion_slab" : slabBefore,
  };
  NSDictionary *maxNativeAfter = @{
    @"phys_footprint" : @(2400ULL * (uint64_t)MiB),
    @"internal" : @(1500ULL * (uint64_t)MiB),
    @"compressed" : @(300ULL * (uint64_t)MiB),
    @"external" : @(200ULL * (uint64_t)MiB),
    @"metal_allocated" : @(450ULL * (uint64_t)MiB),
    @"malloc_in_use" : @(490ULL * (uint64_t)MiB),
    @"vm_tags_bytes" : maxTags,
    @"pion_slab" : slabAfter,
  };
  NSMutableDictionary *callsBefore = [NSMutableDictionary dictionary];
  NSMutableDictionary *callsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 5; i++) {
    NSString *op = [NSString stringWithFormat:@"shell_op_%d", i];
    callsBefore[op] = @[ @0 ];
    callsAfter[op] = @[ @(1000 + i) ];
  }
  NSMutableString *fn1 = [NSMutableString string];
  NSMutableString *fn2 = [NSMutableString string];
  for (int i = 0; i < 80; i++) {
    [fn1 appendString:@"a"];
    [fn2 appendString:@"b"];
  }
  NSDictionary *jsHot = @{
    @"busy_percent" : @99,
    @"functions" : @{
      [fn1 stringByAppendingString:@"@120:4"] : @60,
      [fn2 stringByAppendingString:@"@240:8"] : @30,
    },
  };
  NSString *e2e = sf_memory_runaway_trace_summary(
      @"deadbeef12345678", 2000ULL * (uint64_t)MiB, 2400ULL * (uint64_t)MiB, 15000,
      @{@"calls" : callsBefore}, @{@"calls" : callsAfter}, jsHot, maxNativeBefore, maxNativeAfter);
  check(e2e.length <= 900, "pion_slab_v2: e2e summary <= 900 chars");
  check_contains(e2e,
                 @"pion_slab=1171MB(+171,live=640MB,adv=200MB,med=12/34MB,lvm=48/16MB,thr=2,pend=1,ep=2953,"
                 @"cls=64:320/280,256:10/8,128:10/6)",
                 "pion_slab_v2: e2e summary keeps full pion_slab intact");
}

// What a hang summary says of the system: the major version alone, Low Power Mode as 2 on, 1 off, 0 not known.
static void test_os_major_and_low_power(void) {
  check(sf_os_major((NSOperatingSystemVersion){15, 7, 3}) == 15, "os_major: the major alone");
  check(sf_os_major((NSOperatingSystemVersion){26, 0, 0}) == 26, "os_major: 26");
  check(sf_os_major((NSOperatingSystemVersion){0, 0, 0}) == 0, "os_major: none is 0");
  check(sf_os_major((NSOperatingSystemVersion){-1, 0, 0}) == 0, "os_major: negative is 0");
  check(sf_low_power_said(YES, YES) == 2 && sf_low_power_said(YES, NO) == 1, "low_power: 2 on, 1 off");
  check(sf_low_power_said(NO, YES) == 0 && sf_low_power_said(NO, NO) == 0, "low_power: not known is 0");
  check(sf_os_major(NSProcessInfo.processInfo.operatingSystemVersion) > 0, "os_major: this Mac's known");
  // thermal_status: 1 more than Android's THERMAL_STATUS_* of the same severity, 0 not known
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateNominal) == 1, "thermal_status: nominal is NONE (0) + 1");
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateFair) == 2, "thermal_status: fair is LIGHT (1) + 1");
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateSerious) == 4, "thermal_status: serious is SEVERE (3) + 1");
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateCritical) == 5,
        "thermal_status: critical is CRITICAL (4) + 1");
  check(sf_thermal_status_said(NO, NSProcessInfoThermalStateCritical) == 0, "thermal_status: not known is 0");
  check(sf_thermal_status_said(YES, (NSProcessInfoThermalState)9) == 0, "thermal_status: a state not known is 0");
  int32_t here = sf_thermal_status_said(YES, NSProcessInfo.processInfo.thermalState);
  check(here >= 1 && here <= 5, "thermal_status: this Mac's known");
}

static dispatch_semaphore_t ready, resume_workers;
static void *held_worker(void *name) {
  pthread_setname_np(name);
  dispatch_semaphore_signal(ready);
  dispatch_semaphore_wait(resume_workers, DISPATCH_TIME_FOREVER);
  return NULL;
}

static void test_core_watch(void) {
  sf_core_watch w = {0};
  check(!sf_core_tick(&w, 0, 0), "idle");
  check(!sf_core_tick(&w, 1, 1000), "work queued");
  check(!sf_core_tick(&w, 1, 301000), "suspension does not count");
  for (int i = 1; i <= 25; ++i) {
    int want = i == 5 ? SF_NUDGE : i == 10 ? SF_CAPTURE : i == 20 ? SF_SHOW : 0;
    check(sf_core_tick(&w, 1, 301000 + i * 1000) == want, "one nudge, report and hint");
  }
  check(sf_core_tick(&w, 3, 327000) == SF_HIDE, "progress withdraws the hint even with a backlog");
  check(!sf_core_tick(&w, 4, 328000), "idle again");
  check_contains(sf_watchdog_trace_detail(@{@"worker":@"core", @"hang_ms":@10000}), @"worker=core", "core report");
  check(!sf_core_tick(&w, 5, 329000), "new turn");
  check(sf_core_tick(&w, 5, 334000) == SF_NUDGE, "five-second background timer coalescing");
  check(sf_core_tick(&w, 5, 339000) == SF_CAPTURE, "capture within the push window");
  NSDictionary *frame = @{@"binary":@"/private/lib", @"offset":@42, @"symbol":@"private"};
  NSArray *threads = @[@{@"thread":@"shell", @"frames":@[]},
                       @{@"thread":@"shell", @"frames":@[frame]},
                       @{@"thread":@"disk", @"frames":@[frame]}];
  check_eq(sf_watchdog_trace_detail(@{@"worker":@"core", @"hang_ms":@10000, @"threads":threads, @"frames":@[frame]}),
           @"hang_ms=10000 worker=core shell=lib+0x2a disk=lib+0x2a frames=lib+0x2a", "only modules and offsets");
  ready = dispatch_semaphore_create(0);
  resume_workers = dispatch_semaphore_create(0);
  pthread_t workers[4];
  char *names[] = {"still.fail core", "stillfail-shell", "stillfail-shell", "stillfail-disk"};
  for (int i = 0; i < 4; ++i) {
    if (pthread_create(&workers[i], NULL, held_worker, names[i])) abort();
    dispatch_semaphore_wait(ready, DISPATCH_TIME_FOREVER);
  }
  NSArray *stacks = sf_core_stacks();
  check(stacks.count == 4, "collect core, disk and both shell workers");
  int disk = 0, shell = 0;
  for (NSUInteger i = 0; i < stacks.count; ++i) {
    if (i == 0) check_eq(stacks[i][@"thread"], @"core", "core first");
    if ([stacks[i][@"thread"] isEqual:@"disk"]) disk++;
    if ([stacks[i][@"thread"] isEqual:@"shell"]) shell++;
    check([stacks[i][@"frames"] count] > 0, "symbolized a held worker");
  }
  check(disk == 1 && shell == 2, "disk and shell threads identified");
  for (int i = 0; i < 4; ++i) dispatch_semaphore_signal(resume_workers);
  for (int i = 0; i < 4; ++i) pthread_join(workers[i], NULL);
}

static void test_update_open_record(void) {
  NSDictionary *gave_up = @{@"build":@17699, @"from":@17681, @"opened":@NO, @"count":@1, @"tries":@7,
                            @"reason":@"no error, no process; killed as it started", @"at":@1000, @"retryAt":@2800};
  check(sf_update_open_held(gave_up, 17699, 17681, 1001), "held right after it was given up");
  check(sf_update_open_held(gave_up, 17699, 17681, 2799), "held till its hold ends");
  check(!sf_update_open_held(gave_up, 17699, 17681, 2800), "its hold ends");
  check(!sf_update_open_held(gave_up, 17700, 17681, 1001), "the next build is not held");
  check(!sf_update_open_held(gave_up, 17699, 17681, -90000), "a clock put back holds nothing");
  NSDictionary *marked = @{@"build":@17699, @"from":@17681, @"opened":@NO, @"count":@1, @"tries":@0,
                           @"reason":@"quarantine mark left errno=1", @"at":@1000, @"retryAt":@87400, @"anyBuild":@YES};
  check(sf_update_open_held(marked, 17699, 17681, 1001) && sf_update_open_held(marked, 17700, 17681, 87399),
        "a mark that stayed holds every build");
  check(!sf_update_open_held(marked, 17700, 17681, 87400), "and for a day only");
  check(!sf_update_open_held(marked, 17700, 17699, 1001) && !sf_update_open_held(marked, 17701, 17700, 1001),
        "nor once another build runs, put there by hand");
  check(sf_update_open_held(gave_up, 17699, 17690, 1001), "a build macOS refused is held whichever runs");
  // (what the person is told outlives the hold, and ends as another build runs)
  check(sf_update_left_out(gave_up, 17699, 17681), "the build refused was left out");
  check(!sf_update_left_out(gave_up, 17700, 17681), "the next build was not");
  check(sf_update_left_out(marked, 17700, 17681), "a mark that stayed leaves every build out");
  check(!sf_update_left_out(marked, 17700, 17699) && !sf_update_left_out(gave_up, 17699, 17700), "another build runs");
  check(!sf_update_left_out(nil, 17699, 17681) && !sf_update_left_out(@{}, 0, 0), "no record, none left out");
  check(!sf_update_open_held(nil, 17699, 17681, 1001) && !sf_update_open_held(@{}, 0, 0, 0), "no record, no hold");
  check(!sf_update_open_held(@{@"build":@"17699", @"retryAt":@"2800"}, 17699, 17681, 1001), "a foreign record holds nothing");
  NSString *key = nil;
  check_eq(sf_update_open_detail(gave_up, &key),
           @"outcome=gave_up build=17699 from=17681 tries=7 count=1 reason=no error, no process; killed as it started",
           "what was given up is said");
  check_eq(key, @"17699@1000", "one update, one key");
  NSMutableDictionary *opened = [gave_up mutableCopy];
  opened[@"opened"] = @YES;
  opened[@"tries"] = @3;
  opened[@"count"] = @0;
  check(!sf_update_open_held(opened, 17699, 17681, 1001), "one that opened is not held");
  check_eq(sf_update_open_detail(opened, &key),
           @"outcome=opened build=17699 from=17681 tries=3 count=0 reason=no error, no process; killed as it started",
           "one that opened in the end is said too");
  opened[@"reason"] = [@"" stringByPaddingToLength:999 withString:@"x" startingAtIndex:0];
  check(sf_update_open_detail(opened, &key).length < 300, "a long reason is cut");
  check(!sf_update_open_detail(nil, &key) && !sf_update_open_detail(@{@"build":@"x"}, &key), "no record, nothing said");
}

int main(void) {
  @autoreleasepool {
    test_update_open_record();
    test_core_watch();
    test_trace_summary_trigger_and_full();
    test_trace_summary_caps_and_utf8();
    test_state_machine_crash_before_snapshot();
    test_state_machine_trigger_crash_and_single_shot();
    test_state_machine_live_and_deferred_clear();
    test_state_machine_late_signin_isolation();
    test_crash_detail();
    test_pion_panic();
    test_watchdog_detail();
    test_pending_scan_once();
    test_mirrored_bounded();
    test_os_major_and_low_power();
    test_trace_summary_pion_slab();
    test_trace_summary_pion_slab_v2();
    if (!bad) printf("stillfail_reports_apple_test: ok\n");
    return bad ? 1 : 0;
  }
}
