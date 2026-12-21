// stillfail_host_pushed_apple.m's own test, built on a Mac over a stand-in `core_api.h` core (a thread of its own
// answering each call, as `core_pion.c`'s does, unless told not to), its push's time cut to a second:
// - a push in the background starts a core of its own, tells it how long the app was away (`client.wake`), brings what
//   the push is about (`notice.bring`), stops that core, and calls `finish(YES)` once, after the core stopped; the app
//   hears none of its answers;
// - with the app's core running (in front) it uses that one, stops nothing, and the app hears none of its answers;
// - two pushes at once share one core, stopped after the last; each `finish` once;
// - a core that never answers: `finish(NO)` once at the time limit, the core stopped, its late answer finishing
//   nothing again;
// - files not readable yet (before the first unlock, or none): `finish(NO)`, no core started;
// - a push's core taken by the app as it starts: the app's from then on (`client.syncAuth` asked again), not stopped by
//   the push's end;
// - a core that says `fatal` as it starts: none taken, `finish(NO)`; the app's own start makes a new one;
// - `away` < 0: no `client.wake`;
// - an id read within the bytes the core handed alone (a buffer with no NUL after it: ASan reads past none);
// - a push's core that said `fatal` after it started: the next push stops it, starts one anew and brings;
// - a push begun after the last one ended but before that one's stop ran: the stop sees it counted, the core stays;
// - `push.lang` (the person's language, for the notification extension): both values into a file of the app group's container, a
//   later one replacing an earlier, nothing written for no group or bad input, read by its length.
// cc -Wall -Wextra -Werror -fobjc-arc -DSTILLFAIL_HOST_PUSHED_TEST -DSTILLFAIL_PUSH_BRING_NS=NSEC_PER_SEC \
//   stillfail_host_pushed_apple_test.m -framework Foundation \
//   [-fsanitize=address,undefined | -fsanitize=thread]
#import <Foundation/Foundation.h>
static BOOL intercept;
static dispatch_block_t expiry;
static void schedule(dispatch_time_t when, dispatch_queue_t queue, dispatch_block_t block) {
  if (intercept) expiry = block;
  else dispatch_after(when, queue, block);
}
// Advance both clocks together inside the stand-in core. No real wait or scheduling assumptions.
#include <stdatomic.h>
static _Atomic long long test_ms = 1700000000000LL;
@interface PushTestDate : NSObject
+ (NSDate *)date;
@end
@implementation PushTestDate
+ (NSDate *)date { return [NSDate dateWithTimeIntervalSince1970:atomic_load(&test_ms) / 1000.0]; }
@end
#define NSDate PushTestDate
#define clock_gettime_nsec_np(clock) ((uint64_t)atomic_load(&test_ms) * 1000000ULL)
#define dispatch_after schedule
#include "stillfail_host_pushed_apple.m"
#undef dispatch_after
#undef clock_gettime_nsec_np
#undef NSDate

#include <stdio.h>
#include <sys/stat.h>


static int bad;
#define CHECK(c, ...)                                         \
  do {                                                        \
    if (!(c)) {                                               \
      fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__);    \
      fprintf(stderr, __VA_ARGS__);                           \
      fputc('\n', stderr);                                    \
      bad++;                                                  \
    }                                                         \
  } while (0)

// ── the stand-in core ──

static pthread_mutex_t core_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t core_more = PTHREAD_COND_INITIALIZER;
static stillfail_core_message_fn core_say;
static void *core_ctx;
static int core_up, core_starts, core_stops, core_quiet, core_fatal_at_start, core_timeout_bring;
static NSMutableArray<NSString *> *core_got;  // what it was sent, in order
static NSMutableArray<NSString *> *core_queue;
static pthread_t core_thread;
static int core_ending;

static void *core_run(void *arg) {
  (void)arg;
  for (;;) {
    pthread_mutex_lock(&core_lock);
    while (!core_ending && core_queue.count == 0) pthread_cond_wait(&core_more, &core_lock);
    if (core_ending) {
      pthread_mutex_unlock(&core_lock);
      return NULL;
    }
    NSString *json = core_queue.firstObject;
    [core_queue removeObjectAtIndex:0];
    int quiet = core_quiet;
    int timeout_bring = core_timeout_bring;
    pthread_mutex_unlock(&core_lock);
    NSDictionary *call = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    if (quiet || ![call[@"call"] isKindOfClass:NSString.class]) continue;
    NSString *answer = (timeout_bring && [call[@"call"] isEqualToString:@"notice.bring"])
      ? [NSString stringWithFormat:@"{\"id\":%.0f,\"error\":{\"code\":\"timeout\",\"message\":\"timed out\"}}", [call[@"id"] doubleValue]]
      : [NSString stringWithFormat:@"{\"id\":%.0f,\"ok\":null}", [call[@"id"] doubleValue]];
    core_say(answer.UTF8String, strlen(answer.UTF8String), NULL, 0, core_ctx);
  }
}

static int push_start;
void mb_core_start(const char *dir, const char *origin, int beta, stillfail_core_message_fn on_message, void *ctx) {
  push_start = 0;
  (void)dir, (void)origin, (void)beta;
  core_starts++;
  core_say = on_message;
  core_ctx = ctx;
  if (core_fatal_at_start) {
    static const char fatal[] = "{\"fatal\":\"no\"}";
    on_message(fatal, sizeof fatal - 1, NULL, 0, ctx);
    return;
  }
  core_ending = 0;
  core_queue = [NSMutableArray array];
  core_up = 1;
  pthread_create(&core_thread, NULL, core_run, NULL);
  static const char auth[] = "{\"id\":0,\"auth\":{}}";
  on_message(auth, sizeof auth - 1, NULL, 0, ctx);
  atomic_fetch_add(&test_ms, 60);
}

void mb_core_start_push_only(const char *dir, const char *origin, int beta, stillfail_core_message_fn on_message, void *ctx) {
  mb_core_start(dir, origin, beta, on_message, ctx);
  push_start = 1;
}

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)bytes, (void)blen;
  NSString *s = [[NSString alloc] initWithBytes:json length:len encoding:NSUTF8StringEncoding];
  pthread_mutex_lock(&core_lock);
  [core_got addObject:s];
  if (core_up) {
    [core_queue addObject:s];
    pthread_cond_signal(&core_more);
  }
  pthread_mutex_unlock(&core_lock);
}

void mb_core_stop(void) {
  core_stops++;
  if (!core_up) return;
  pthread_mutex_lock(&core_lock);
  core_ending = 1;
  pthread_cond_signal(&core_more);
  pthread_mutex_unlock(&core_lock);
  pthread_join(core_thread, NULL);
  core_up = 0;
}

static int busy, armed, hints;
static uint64_t ticket;
uint64_t mb_core_watch_ticket(void) { return ticket; }
void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  CHECK(!strcmp(channel, "core_stalled") && !bytes && !blen, "only the UI hint");
  if (len == 4 && !memcmp(json, "true", 4)) hints++;
  else CHECK(len == 5 && !memcmp(json, "false", 5), "withdraw the hint");
}
void stillfail_core_watch_start(void) { armed++; }
void mb_core_register_watch(void (*start)(void)) {
  CHECK(start == stillfail_core_watch_start, "watch installed");
}
int mb_core_stop_if_idle(void) {
  if (busy) return 0;
  mb_core_stop();
  return 1;
}

void mb_perf_note(const char *text) { (void)text; }

static char data_dir[256];
const char *stillfail_host_apple_data_dir(void) { return data_dir; }

// ── the app ──

static NSMutableArray<NSString *> *app_heard;
static void app_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)bytes, (void)blen, (void)ctx;
  NSString *s = [[NSString alloc] initWithBytes:json length:len encoding:NSUTF8StringEncoding];
  @synchronized(app_heard) {
    [app_heard addObject:s];
  }
}

static int app_heard_push(void) {
  @synchronized(app_heard) {
    for (NSString *s in app_heard)
      if ([s containsString:@"\"id\":2147483"]) return 1;
  }
  return 0;
}

// Runs the main queue until `done` says so, 3 s at most.
static void run_until(BOOL (^done)(void)) {
  NSDate *until = [NSDate dateWithTimeIntervalSinceNow:3];
  while (!done() && [until timeIntervalSinceNow] > 0) [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
}

static void reset(void) {
  stillfail_host_ios_core_stop();
  core_starts = core_stops = core_quiet = core_fatal_at_start = core_timeout_bring = 0;
  core_got = [NSMutableArray array];
  app_heard = [NSMutableArray array];
}

static int sent(NSString *call) {
  int n = 0;
  pthread_mutex_lock(&core_lock);
  for (NSString *s in core_got)
    if ([s containsString:[NSString stringWithFormat:@"\"call\":\"%@\"", call]]) n++;
  pthread_mutex_unlock(&core_lock);
  return n;
}

static int sent_raw(NSString *json) {
  int n = 0;
  pthread_mutex_lock(&core_lock);
  for (NSString *s in core_got)
    if ([s isEqualToString:json]) n++;
  pthread_mutex_unlock(&core_lock);
  return n;
}

int main(void) {
  @autoreleasepool {
    snprintf(data_dir, sizeof data_dir, "/tmp/stillfail_pushed_test.%d", getpid());
    mkdir(data_dir, 0700);
    char kept[300];
    snprintf(kept, sizeof kept, "%s/accounts", data_dir);

    // files not readable yet: nothing started
    reset();
    __block int finished = 0;
    __block BOOL brought = YES;
    mb_core_pushed(@"ws", @"st", @"s1", @"7", 5000, ^(BOOL b) { finished++, brought = b; });
    CHECK(finished == 1 && !brought && core_starts == 0, "no files: not brought, no core (%d %d %d)", finished, brought, core_starts);

    // a dismissal (a chat read on another device): its four ids taken off at once, files closed or not, no core
    reset();
    finished = 0;
    brought = NO;
    mb_core_pushed(@"ws", @"st", @"chat:c-1/x y", @"dismiss", 5000, ^(BOOL b) { finished++, brought = b; });
    run_until(^BOOL { return finished > 0; });
    CHECK(finished == 1 && brought && core_starts == 0, "dismissed: finished YES once, no core (%d %d %d)", finished, brought, core_starts);
    NSArray<NSString *> *ids = stillfail_push_dismissed_last;
    CHECK(stillfail_push_dismissed_count == 1 && ids.count == 4, "four ids taken off once");
    // (apns.ts `collapseId` of "ws/st/chat:c-1/x y" and of its `#urgent`, as cloud/test/push.test.ts hashes them)
    CHECK([ids[0] isEqualToString:stillfail_push_collapse_id(@"ws/st/chat:c-1/x y")] && ids[0].length == 48, "the chat's collapse id");
    CHECK([ids[1] isEqualToString:stillfail_push_collapse_id(@"ws/st/chat:c-1/x y#urgent")], "the urgent slot's collapse id");
    CHECK([ids[2] isEqualToString:@"ws/st/chat:c-1/x y"] && [ids[3] isEqualToString:@"ws/st/chat:c-1/x y#urgent"], "both raw tags");
    CHECK([stillfail_push_collapse_id(@"abc") isEqualToString:@"ba7816bf8f01cfea414140de5dae2223b00361a396177a9c"], "SHA-256 of abc, 24 bytes in hex");
    FILE *f = fopen(kept, "w");
    fputs("[]", f);
    fclose(f);

    // in the background: a core of its own, woken, brought, stopped, finished once
    reset();
    finished = 0;
    mb_core_pushed(@"ws", @"st", @"s1", @"7", 5000, ^(BOOL b) {
      finished++, brought = b;
      CHECK(core_up == 0, "finished after the core stopped");
    });
    run_until(^BOOL { return finished > 0; });
    CHECK(finished == 1 && brought, "brought: %d %d", finished, brought);
    CHECK(push_start && core_starts == 1 && core_stops == 1 && core_up == 0, "its own core started and stopped: %d %d", core_starts, core_stops);
    CHECK(sent(@"notice.pushed") >= 1 && sent(@"client.wake") == 1 && sent(@"notice.bring") == 1, "pushed, woken, then brought");
    pthread_mutex_lock(&core_lock);
    NSString *pushed = core_got.count >= 3 ? core_got[core_got.count - 3] : @"";
    NSString *wake = core_got.count >= 2 ? core_got[core_got.count - 2] : @"";
    NSString *bring = core_got.lastObject;
    pthread_mutex_unlock(&core_lock);
    CHECK([pushed containsString:@"\"call\":\"notice.pushed\""] && [pushed containsString:@"\"provider\":\"apns\""] &&
          [pushed containsString:@"\"observed\":true"] && [pushed containsString:@"\"core_acquire_ms\":"] &&
          [pushed containsString:@"\"received_at\":"], "notice.pushed reports apns observed telemetry: %s", pushed.UTF8String);
    NSDictionary *request = [NSJSONSerialization JSONObjectWithData:[pushed dataUsingEncoding:NSUTF8StringEncoding] options:0 error:NULL];
    NSDictionary *params = request[@"params"];
    long long received = [params[@"received_at"] longLongValue];
    CHECK([params[@"core_acquire_ms"] longLongValue] == 60, "core acquisition includes startup");
    CHECK(received > 0 && received < atomic_load(&test_ms), "receipt precedes core startup completion");
    CHECK([wake containsString:@"\"call\":\"client.wake\""] && [wake containsString:@"\"station\":\"ws\\/st\""], "wake scoped to pushed station: %s", wake.UTF8String);
    CHECK([bring containsString:@"\"id\":2147483"] && [bring containsString:@"\"station\":\"ws\\/st\""] && [bring containsString:@"\"seq\":7"], "its id a push's, what it is about: %s", bring.UTF8String);
    pthread_mutex_lock(&g_asks_lock);
    CHECK(g_asks.count == 0, "no g_asks leak after quiet notice.pushed + bring");
    pthread_mutex_unlock(&g_asks_lock);
    run_until(^BOOL { return NO; });
    CHECK(finished == 1, "finished once");

    // in front: the app's core used, nothing stopped, its answers never the app's
    reset();
    stillfail_host_ios_core_start(data_dir, "https://app.still.fail", 0, app_said, NULL);
    finished = 0;
    mb_core_pushed(@"ws", @"st", @"s2", @"", -1, ^(BOOL b) { finished++, brought = b; });
    run_until(^BOOL { return finished > 0; });
    CHECK(!push_start && finished == 1 && brought && core_starts == 1 && core_stops == 0 && core_up, "the app's core: brought, still up");
    CHECK(sent(@"client.wake") == 0, "away < 0: no client.wake");
    CHECK(!app_heard_push() && app_heard.count >= 1, "the app heard none of the push's answers");

    // two pushes at once: one core, stopped after the last
    reset();
    __block int a = 0, b = 0;
    mb_core_pushed(@"ws", @"st", @"s3", @"1", 10, ^(BOOL x) { (void)x, a++; });
    mb_core_pushed(@"ws", @"st", @"s4", @"2", 10, ^(BOOL x) { (void)x, b++; });
    run_until(^BOOL { return a > 0 && b > 0; });
    CHECK(a == 1 && b == 1 && core_starts == 1 && core_stops == 1, "two pushes, one core: %d %d %d %d", a, b, core_starts, core_stops);

    // Time out with a wake still outstanding, and with its continuation already on the main queue.
    reset();
    core_quiet = 1;
    stillfail_host_ios_core_start(data_dir, "https://app.still.fail", 0, app_said, NULL);
    intercept = YES;
    finished = 0;
    for (int i = 0; i < 2; i++) {
      // `pushed_ask_quiet("notice.pushed", ...)` consumes `g_next_ask` before `client.wake`.
      double ask = g_next_ask + 1;
      mb_core_pushed(@"ws", @"st", @"slow", @"1", 10, ^(BOOL x) { (void)x, finished++; });
      NSString *reply = [NSString stringWithFormat:@"{\"id\":%.0f,\"ok\":true}", ask];
      if (i) pushed_from_core(reply.UTF8String, reply.length);
      expiry();
      expiry = nil;
      CHECK(!g_asks[@(ask)], "timeout releases the outstanding push callback");
      NSString *expected_cancel = [NSString stringWithFormat:@"{\"id\":%.0f,\"cancel\":true}", ask];
      CHECK(sent_raw(expected_cancel) == (i == 0 ? 1 : 0), "timeout sends cancel iff push call %.0f was still pending", ask);
      if (!i) pushed_from_core(reply.UTF8String, reply.length);
    }
    intercept = NO;
    __block BOOL drained = NO;
    dispatch_async(dispatch_get_main_queue(), ^{ drained = YES; });
    run_until(^BOOL { return drained && finished == 2; });
    CHECK(drained && finished == 2 && !sent(@"notice.bring"), "no expired bring on the app's core");

    // A hint posted before the app had a consumer is replayed on
    // takeover, but not after a new turn has already started.
    for (int progressed = 0; progressed < 2; progressed++) {
      reset();
      CHECK(mb_core_start_alone(data_dir, "", 0), "push-only start");
      ticket = 1;
      hints = 0;
      stillfail_core_watch_hint(ticket);
      if (progressed) ticket = 3;
      stillfail_host_ios_core_start(data_dir, "", 0, app_said, NULL);
      CHECK(hints == (progressed ? 1 : 2), "replay only a current stall");
      stillfail_core_watch_hint(0);
      ticket = 0;
    }

    // Even a successful reply can arrive before the worker finishes its drain.
    reset();
    CHECK(pushed_bring_begin(data_dir, "", 0), "push owns worker");
    busy = 1;
    pushed_bring_end();
    CHECK(core_up && !core_stops, "no join during drain");
    busy = 0;
    pushed_idle_stop();
    CHECK(!core_up && core_stops == 1, "idle after drain releases worker");

    // A push-only worker held in a callback must not be joined on expiry.
    // A delayed idle notification must respect a takeover or a new push.
    for (int scenario = 0; scenario < 3; scenario++) {
      reset();
      core_quiet = busy = intercept = 1;
      armed = finished = 0;
      // `pushed_ask_quiet("notice.pushed", ...)` consumes `g_next_ask` before `notice.bring`.
      double bring_ask = g_next_ask + 1;
      mb_core_pushed(@"ws", @"st", @"held", @"1", -1, ^(BOOL x) { finished++; brought = x; });
      expiry();
      expiry = nil;
      NSString *bring_cancel = [NSString stringWithFormat:@"{\"id\":%.0f,\"cancel\":true}", bring_ask];
      CHECK(sent_raw(bring_cancel) == 1, "timeout sends cancel for pending notice.bring %.0f", bring_ask);
      intercept = NO;
      run_until(^BOOL { return finished > 0; });
      CHECK(finished == 1 && !brought && core_up && !core_stops && armed, "expiry returns before join");
      if (scenario == 1) stillfail_host_ios_core_start(data_dir, "", 0, app_said, NULL);
      if (scenario == 2) CHECK(pushed_bring_begin(data_dir, "", 0), "a new push took the worker");
      busy = 0;
      pushed_idle_stop();
      CHECK(core_up == (scenario != 0) && core_stops == (scenario == 0), "idle respects ownership");
      if (scenario == 2) pushed_bring_end();
    }

    // a core that never answers: finished NO once at the time limit, stopped
    reset();
    core_quiet = 1;
    finished = 0;
    brought = YES;
    mb_core_pushed(@"ws", @"st", @"s5", @"1", 10, ^(BOOL x) { finished++, brought = x; });
    run_until(^BOOL { return finished > 0; });
    CHECK(finished == 1 && !brought && core_stops == 1 && !core_up, "timed out: %d %d %d", finished, brought, core_stops);
    run_until(^BOOL { return NO; });
    CHECK(finished == 1, "never finished twice");

    // taken by the app as it starts: its from then on, client.syncAuth asked again, not stopped by the push's end
    reset();
    core_quiet = 1;
    finished = 0;
    mb_core_pushed(@"ws", @"st", @"s6", @"1", -1, ^(BOOL x) { (void)x, finished++; });
    stillfail_host_ios_core_start(data_dir, "https://app.still.fail", 0, app_said, NULL);
    CHECK(sent(@"client.syncAuth") == 1 && core_starts == 1, "taken, asked for its sign-in again");
    run_until(^BOOL { return finished > 0; });
    CHECK(finished == 1 && core_up && core_stops == 0, "the app's now: not stopped");
    CHECK(!app_heard_push(), "the push's answers never the app's");

    // fatal as it starts: none taken, not brought; the app's start makes a new one
    reset();
    core_fatal_at_start = 1;
    finished = 0;
    brought = YES;
    mb_core_pushed(@"ws", @"st", @"s7", @"1", -1, ^(BOOL x) { finished++, brought = x; });
    CHECK(finished == 1 && !brought && !core_up, "a core that died: not brought");
    core_fatal_at_start = 0;
    stillfail_host_ios_core_start(data_dir, "https://app.still.fail", 0, app_said, NULL);
    CHECK(core_up && core_starts == 2, "the app's own made anew");
    reset();

    // an id read within what the core handed alone: no NUL after it
    {
      static const char text[] = "{\"id\":2147483649";
      size_t n = sizeof text - 1;
      char *exact = malloc(n);
      memcpy(exact, text, n);
      CHECK(pushed_json_id(exact, n) == 2147483649.0, "an id with nothing after it: %.0f", pushed_json_id(exact, n));
      CHECK(pushed_json_id(exact, 6) == -1, "cut before its digits");
      CHECK(pushed_json_id(exact, 7) == 2.0, "within len alone: %.0f", pushed_json_id(exact, 7));
      free(exact);
      static const char none[] = "{\"id\":x";
      char *bare = malloc(sizeof none - 1);
      memcpy(bare, none, sizeof none - 1);
      CHECK(pushed_json_id(bare, sizeof none - 1) == -1, "no digits: none");
      free(bare);
      CHECK(pushed_from_core("{\"id\":2147483648", 15) == 0, "an id cut short is none of a push's");
    }

    // a push's core that said `fatal` after it started: the next push starts one anew and brings
    reset();
    core_quiet = 1;
    __block int first = 0, second = 0;
    __block BOOL second_brought = NO;
    mb_core_pushed(@"ws", @"st", @"s8", @"1", -1, ^(BOOL x) { (void)x, first++; });
    CHECK(core_starts == 1 && core_up, "started for the first push");
    static const char fatal[] = "{\"fatal\":\"later\"}";
    core_say(fatal, sizeof fatal - 1, NULL, 0, core_ctx);
    pthread_mutex_lock(&core_lock);
    core_quiet = 0;
    pthread_mutex_unlock(&core_lock);
    mb_core_pushed(@"ws", @"st", @"s9", @"1", -1, ^(BOOL x) { second++, second_brought = x; });
    CHECK(core_starts == 2 && core_stops == 1 && core_up, "the dead one stopped, one started anew: %d %d", core_starts, core_stops);
    run_until(^BOOL { return first > 0 && second > 0; });
    CHECK(first == 1 && second == 1 && second_brought, "the first failed with its core, the second brought: %d %d %d", first, second, second_brought);
    run_until(^BOOL { return !core_up; });
    CHECK(!core_up && core_stops == 2, "stopped after the last: %d", core_stops);

    // a push begun after the last ended, before that one's stop ran: counted under the stop's lock, the core kept
    reset();
    CHECK(pushed_bring_begin(data_dir, "https://app.still.fail", 0) == 1 && core_starts == 1, "push A's core");
    CHECK(pushed_bring_begin(data_dir, "https://app.still.fail", 0) == 1 && core_starts == 1, "push B shares it");
    pushed_bring_end();  // A's stop, queued before B began, running after
    CHECK(core_up && core_stops == 0, "B counted: not stopped");
    static atomic_int answered = -1;
    mb_core_ask("notice.bring", "{}", ^(int ok) { atomic_store(&answered, ok); });
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:3];
    while (atomic_load(&answered) < 0 && [until timeIntervalSinceNow] > 0) usleep(1000);
    CHECK(atomic_load(&answered) == 1, "B's ask answered on the core A started: %d", atomic_load(&answered));
    pushed_bring_end();
    CHECK(!core_up && core_stops == 1, "stopped after B");

    // mb_core_pushed_info passes at and kind into notice.pushed (both NSString and NSNumber at)
    reset();
    finished = 0;
    brought = NO;
    mb_core_pushed_info(@{@"workspace" : @"ws", @"station" : @"st", @"session" : @"s10", @"seq" : @"9", @"kind" : @"done", @"at" : @"1700000001234"}, -1, ^(BOOL x) {
      finished++, brought = x;
    });
    run_until(^BOOL { return finished > 0; });
    CHECK(finished == 1 && brought, "mb_core_pushed_info brought");
    pthread_mutex_lock(&core_lock);
    NSString *info_pushed = core_got.count >= 2 ? core_got[core_got.count - 2] : @"";
    pthread_mutex_unlock(&core_lock);
    CHECK([info_pushed containsString:@"\"call\":\"notice.pushed\""] && [info_pushed containsString:@"\"kind\":\"done\""] &&
          [info_pushed containsString:@"\"at\":1700000001234"] && [info_pushed containsString:@"\"observed\":true"],
          "mb_core_pushed_info forwarded kind and at: %s", info_pushed.UTF8String);

    // notice.bring returning {"error":{"code":"timeout",...}} calls finish(NO)
    reset();
    core_timeout_bring = 1;
    finished = 0;
    brought = YES;
    mb_core_pushed(@"ws", @"st", @"s11", @"3", -1, ^(BOOL x) { finished++, brought = x; });
    run_until(^BOOL { return finished > 0; });
    CHECK(finished == 1 && !brought, "notice.bring timeout error finishes NO (%d %d)", finished, brought);

    // push.lang: the app's language into a file of the app group's container, for the notification extension
    {
      NSURL *dir = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString] isDirectory:YES];
      [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
      NSURL *file = [dir URLByAppendingPathComponent:SF_PUSH_LANG_FILE];
      NSString * (^said)(NSString *) = ^NSString *(NSString *key) {
        NSData *data = [NSData dataWithContentsOfURL:file];
        id o = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        return [o isKindOfClass:NSDictionary.class] ? o[key] : nil;
      };
      NSString *none = @"{\"language\":\"system\",\"lang\":\"zh\"}";
      push_lang_test_dir = nil;
      CHECK(stillfail_push_lang_tell(none.UTF8String, none.length) == 0 && ![NSFileManager.defaultManager fileExistsAtPath:file.path],
            "push.lang: no app group, nothing written");
      push_lang_test_dir = dir;
      CHECK(stillfail_push_lang_tell(none.UTF8String, none.length) == 1, "push.lang: told");
      CHECK([said(SF_PUSH_LANGUAGE_KEY) isEqualToString:@"system"] && [said(SF_PUSH_LANG_KEY) isEqualToString:@"zh"], "push.lang: system sentinel and language written");
      NSString *ja = @"{\"language\":\"ja\",\"lang\":\"ja\"}";
      stillfail_push_lang_tell(ja.UTF8String, ja.length);
      CHECK([said(SF_PUSH_LANGUAGE_KEY) isEqualToString:@"ja"] && [said(SF_PUSH_LANG_KEY) isEqualToString:@"ja"], "push.lang: a choice replaces the sentinel");
      // the file is the one small JSON object, written whole (no half-written file to read), and nothing else is made
      NSData *raw = [NSData dataWithContentsOfURL:file];
      CHECK(raw.length > 0 && raw.length <= SF_PUSH_LANG_FILE_MAX, "push.lang: a small file (%lu)", (unsigned long)raw.length);
      CHECK([NSFileManager.defaultManager contentsOfDirectoryAtPath:dir.path error:nil].count == 1, "push.lang: no other file left");
      // bad input leaves what was written: not JSON, not an object, a value missing, not a string, too long, empty, no bytes
      NSString *long_name = [@"{\"language\":\"" stringByAppendingFormat:@"%@\",\"lang\":\"en\"}", [@"" stringByPaddingToLength:65 withString:@"x" startingAtIndex:0]];
      NSArray<NSString *> *bad_inputs = @[ @"{", @"[1]", @"{\"language\":\"en\"}", @"{\"language\":1,\"lang\":\"en\"}",
                                           @"{\"language\":\"\",\"lang\":\"en\"}", long_name, @"" ];
      for (NSString *input in bad_inputs) {
        CHECK(stillfail_push_lang_tell(input.UTF8String, strlen(input.UTF8String)) == 0, "push.lang: refused %s", input.UTF8String);
      }
      CHECK(stillfail_push_lang_tell(NULL, 5) == 0, "push.lang: no bytes refused");
      CHECK([said(SF_PUSH_LANGUAGE_KEY) isEqualToString:@"ja"] && [said(SF_PUSH_LANG_KEY) isEqualToString:@"ja"], "push.lang: bad input left what was written");
      // (read by its length: the bytes are no NUL-terminated string)
      char loose[] = {'{', '"', 'l', 'a', 'n', 'g', 'u', 'a', 'g', 'e', '"', ':', '"', 'k', 'o', '"', ',', '"', 'l', 'a', 'n', 'g', '"', ':', '"', 'k', 'o', '"', '}', 'X'};
      stillfail_push_lang_tell(loose, sizeof loose - 1);
      CHECK([said(SF_PUSH_LANGUAGE_KEY) isEqualToString:@"ko"], "push.lang: read by its length");
      // an app group's directory that is not there: nothing written, no crash
      push_lang_test_dir = [dir URLByAppendingPathComponent:@"missing/deeper"];
      CHECK(stillfail_push_lang_tell(ja.UTF8String, ja.length) == 0, "push.lang: a directory that is not there");
      push_lang_test_dir = nil;
      [NSFileManager.defaultManager removeItemAtURL:dir error:nil];
    }

    unlink(kept);
    rmdir(data_dir);
  }
  if (bad) {
    fprintf(stderr, "stillfail_host_pushed_apple_test: %d failed\n", bad);
    return 1;
  }
  printf("stillfail_host_pushed_apple_test: ok\n");
  return 0;
}
