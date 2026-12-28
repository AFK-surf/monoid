// iOS's silent push for the Pion core (`STILLFAIL_CORE=pion`), 1:1 with the Hermes core's apple_core.mm
// (`mb_core_start` taking a push's core, `mb_core_start_alone`, `mb_core_stop_alone`, `mb_core_ask`, `push_from_core`,
// `asks_failed`, `mb_core_pushed`): what a push is about brought onto the device while the app is behind (invar's
// ios_app.m `didReceiveRemoteNotification` calls `mb_core_pushed`, whose weak no-op this replaces), over the one
// `core_api.h` core of the process (`pion/client-core`'s `core_pion.c`).
//
// One core a process: started for a push with no app's client yet (`mb_core_start_alone`), said to nobody until the
// app takes it (`stillfail_host_ios_core_start`, bound by `stillfail_host_glue.c` in `mb_core_start`'s place, which
// asks for its sign-in again: `client.syncAuth`), one that said `fatal` never taken but started anew; what a push asks
// goes on the UI's client under ids of its own (`STILLFAIL_PUSH_FIRST` on, below the microphone's), their answers
// handed to the push, never to the app, and answered as failed where the core stops first. `mb_core_pushed`: nothing
// before the device's first unlock (the core's files closed), the core told how long the app was away
// (`client.wake`), then `notice.bring`; `finish` called exactly once, on the main thread, after the core it started
// was stopped off the main thread, unless a busy core stays available for the app until idle.
//
// Built for iOS (and, with `STILLFAIL_HOST_PUSHED_TEST`, on a Mac for `stillfail_host_pushed_apple_test.m`).
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>

#if TARGET_OS_IPHONE || defined(STILLFAIL_HOST_PUSHED_TEST)

#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>


typedef void (*stillfail_core_message_fn)(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx);
/* `pion/client-core/packages/core_abi/native/core_api.h`, as `core_pion.c` answers it. */
extern void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, stillfail_core_message_fn on_message,
                          void *ctx);
extern void mb_core_start_push_only(const char *data_dir, const char *cloud_origin, int beta, stillfail_core_message_fn on_message,
                          void *ctx);
extern void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern void mb_core_stop(void);
extern int mb_core_stop_if_idle(void);
extern void mb_core_register_watch(void (*start)(void));
extern void stillfail_core_watch_start(void);
extern uint64_t mb_core_watch_ticket(void);
extern void mb_post(const char *, const char *, size_t, const uint8_t *, size_t);
/* invar's ios_app.m: the performance record's line (a weak no-op on a Mac: apple_render.m). */
extern void mb_perf_note(const char *text);
/* `stillfail_host_apple.m`: the core's files. */
extern const char *stillfail_host_apple_data_dir(void);

/// The ids of what a push asks (`mb_core_ask`): past the app's, before the microphone's.
#define STILLFAIL_PUSH_FIRST 2147483648.0
#define STILLFAIL_MIC_FIRST (2147483648.0 + 1073741824.0)
/// How long a push's work may take: iOS gives a woken app about 30 s, and suspends or ends one that has not said it is
/// done.
#ifndef STILLFAIL_PUSH_BRING_NS
#define STILLFAIL_PUSH_BRING_NS (25 * NSEC_PER_SEC)
#endif

static pthread_mutex_t g_alone_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_running = 0;
static int g_alone = 0;  // started for a push (mb_core_start_alone), no app's yet; under g_alone_lock
static atomic_int g_dead = 0;
static _Atomic(stillfail_core_message_fn) g_app = NULL;  // the app's, once it took the core
static void *_Atomic g_app_ctx = NULL;

static pthread_mutex_t g_asks_lock = PTHREAD_MUTEX_INITIALIZER;
static NSMutableDictionary<NSNumber *, void (^)(int)> *g_asks;
static double g_next_ask = STILLFAIL_PUSH_FIRST;

// `json_id`: the id of what the core said, -1 where it names none in its head. Read within `len` alone (what the core
// hands over is no C string: nothing past it is read), its digits as a whole number.
static double pushed_json_id(const char *json, size_t len) {
  size_t head = len < 24 ? len : 24;
  for (size_t i = 0; i + 5 <= head; i++) {
    if (memcmp(json + i, "\"id\":", 5) != 0) continue;
    size_t at = i + 5;
    while (at < len && json[at] == ' ') at++;
    double id = 0;
    size_t digits = 0;
    for (; at < len && json[at] >= '0' && json[at] <= '9' && digits < 17; at++, digits++) id = id * 10 + (json[at] - '0');
    return digits > 0 ? id : -1;
  }
  return -1;
}

static int pushed_has(const char *json, size_t len, size_t within, const char *what) {
  size_t n = strlen(what), head = len < within ? len : within;
  for (size_t i = 0; i + n <= head; i++)
    if (memcmp(json + i, what, n) == 0) return 1;
  return 0;
}

// `push_from_core`: an answer to what a push asked, handed to it (`done(1)` where it answered well), never to the app.
static int pushed_from_core(const char *json, size_t len) {
  double id = pushed_json_id(json, len);
  if (id < STILLFAIL_PUSH_FIRST || id >= STILLFAIL_MIC_FIRST) return 0;
  void (^done)(int) = nil;
  pthread_mutex_lock(&g_asks_lock);
  done = g_asks[@(id)];
  if (done) [g_asks removeObjectForKey:@(id)];
  pthread_mutex_unlock(&g_asks_lock);
  if (done) done(pushed_has(json, len, 40, "\"ok\":"));
  return 1;
}

// `asks_failed`: what was asked and not answered, answered as failed: the core that would have is gone.
static void pushed_asks_failed(void) {
  NSDictionary<NSNumber *, void (^)(int)> *left;
  pthread_mutex_lock(&g_asks_lock);
  left = g_asks;
  g_asks = nil;
  pthread_mutex_unlock(&g_asks_lock);
  for (NSNumber *k in left) left[k](0);
}

// What the core says (its thread): an answer to a push's ask to it, else to the app once it took the core, else to
// nobody (a core started alone says nothing until the app takes it, which asks for its sign-in again).
static void pushed_core_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)ctx;
  if (json && len >= 8 && memcmp(json, "{\"fatal\"", 8) == 0) {
    atomic_store_explicit(&g_dead, 1, memory_order_release);
  }
  if (json && pushed_from_core(json, len)) {
    return;
  }
  stillfail_core_message_fn app = atomic_load_explicit(&g_app, memory_order_acquire);
  if (app) app(json, len, bytes, blen, atomic_load_explicit(&g_app_ctx, memory_order_acquire));
}

static void pushed_set_app(stillfail_core_message_fn fn, void *ctx) {
  atomic_store_explicit(&g_app_ctx, ctx, memory_order_release);
  atomic_store_explicit(&g_app, fn, memory_order_release);
}

// A push can stall before a UI exists. Serialize replay with the probe's
// show/hide so a delayed replay cannot overwrite a recovery. Never hold a
// lifecycle lock here. mb_post only queues a message.
static pthread_mutex_t g_hint_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_hint_ticket;

void stillfail_core_watch_hint(uint64_t ticket) {
  pthread_mutex_lock(&g_hint_lock);
  if (!ticket || ticket == mb_core_watch_ticket()) {
    g_hint_ticket = ticket;
    mb_post("core_stalled", ticket ? "true" : "false", ticket ? 4 : 5, NULL, 0);
  }
  pthread_mutex_unlock(&g_hint_lock);
}

static void pushed_replay_hint(void) {
  pthread_mutex_lock(&g_hint_lock);
  if (g_hint_ticket && g_hint_ticket == mb_core_watch_ticket()) {
    mb_post("core_stalled", "true", 4, NULL, 0);
  }
  pthread_mutex_unlock(&g_hint_lock);
}

// A push that finishes while the worker is busy defers its stop.
static atomic_int g_stop_when_idle;

// Under g_alone_lock, after the worker joined. No more messages can reach the app.

static void pushed_stopped_locked(void) {
  atomic_store(&g_stop_when_idle, 0);
  pushed_set_app(NULL, NULL);
  atomic_store_explicit(&g_dead, 0, memory_order_release);
  g_running = 0;
  pushed_asks_failed();
}

static void pushed_stop_now_locked(void) {
  if (!g_running) return;
  mb_core_stop();
  pushed_stopped_locked();
}

// (under g_alone_lock, none running) `core_start_now`: one that could not start, or said `fatal` before it returned,
// stopped at once, so the next starts for real.
static void pushed_start_now_locked(int push_only, const char *dir, const char *origin, int beta, stillfail_core_message_fn on_message,
                                    void *ctx) {
  pushed_set_app(on_message, ctx);
  atomic_store_explicit(&g_dead, 0, memory_order_release);
  mb_core_register_watch(stillfail_core_watch_start);
  (push_only ? mb_core_start_push_only : mb_core_start)(dir, origin, beta, pushed_core_said, NULL);
  g_running = 1;
  if (atomic_load_explicit(&g_dead, memory_order_acquire)) pushed_stop_now_locked();
}

/* The app's `mb_core_start` (`stillfail_host_glue.c` binds it on iOS): one started for a push the app's from now on,
 * unless it failed (it said so to no one), when one starts anew. */
void stillfail_host_ios_core_start(const char *data_dir, const char *cloud_origin, int beta,
                                   stillfail_core_message_fn on_message, void *ctx) {
  pthread_mutex_lock(&g_alone_lock);
  if (g_running && g_alone && on_message) {
    if (atomic_load_explicit(&g_dead, memory_order_acquire)) {
      pushed_stop_now_locked();
    } else {
      atomic_store(&g_stop_when_idle, 0);
      pushed_set_app(on_message, ctx);
      g_alone = 0;
      // (the push-started core may already have said its `{ id: 0, auth }` while nobody took it: said again now)
      static const char sync_auth[] = "{\"id\":0,\"call\":\"client.syncAuth\",\"params\":{}}";
      mb_core_send(sync_auth, sizeof sync_auth - 1, NULL, 0);
      pthread_mutex_unlock(&g_alone_lock);
      pushed_replay_hint();
      return;
    }
  }
  if (!g_running) pushed_start_now_locked(0, data_dir, cloud_origin ? cloud_origin : "", beta, on_message, ctx);
  pthread_mutex_unlock(&g_alone_lock);
}

/* The app's `mb_core_stop`. */
void stillfail_host_ios_core_stop(void) {
  pthread_mutex_lock(&g_alone_lock);
  pushed_stop_now_locked();
  g_alone = 0;
  pthread_mutex_unlock(&g_alone_lock);
}

// (under g_alone_lock) The core a push needs: the one running, else one with no app's client yet, which the app takes
// if it starts meanwhile; one started for a push that said `fatal` since (it answers nothing more) stopped, its thread
// joined, and started anew. 1 when one runs that has not died.
static int pushed_start_alone_locked(const char *data_dir, const char *cloud_origin, int beta) {
  if (g_running && g_alone && atomic_load_explicit(&g_dead, memory_order_acquire)) {
    pushed_stop_now_locked();
    g_alone = 0;
  }
  if (!g_running) {
    pushed_start_now_locked(1, data_dir, cloud_origin, beta, NULL, NULL);
    g_alone = g_running;
  }
  return g_running && !atomic_load_explicit(&g_dead, memory_order_acquire);
}

int mb_core_start_alone(const char *data_dir, const char *cloud_origin, int beta) {
  pthread_mutex_lock(&g_alone_lock);
  int running = pushed_start_alone_locked(data_dir, cloud_origin, beta);
  pthread_mutex_unlock(&g_alone_lock);
  return running;
}

// The push handled: the core started for it stopped, unless the app has taken it.
void mb_core_stop_alone(void) {
  pthread_mutex_lock(&g_alone_lock);
  if (g_running && g_alone) pushed_stop_now_locked();
  g_alone = 0;
  pthread_mutex_unlock(&g_alone_lock);
}

// Pushes being brought: the core started for them goes once the last is done. Counted, and the stop decided, under
// g_alone_lock with the start, so a push begun after the last one ended keeps the core its start found running: a stop
// queued by the one before sees it counted and leaves the core be.
static int g_pushes_bringing;

// A push's core taken and counted (`mb_core_start_alone`, `g_pushes_bringing++` as one): 1 when one runs.
static int pushed_bring_begin(const char *data_dir, const char *cloud_origin, int beta) {
  pthread_mutex_lock(&g_alone_lock);
  int running = pushed_start_alone_locked(data_dir, cloud_origin, beta);
  if (running) g_pushes_bringing++;
  pthread_mutex_unlock(&g_alone_lock);
  return running;
}

// Called under g_alone_lock. The worker can leave idle between the probe
// and this block, so check again when claiming its stop.
static void pushed_stop_if_idle_locked(void) {
  if (mb_core_stop_if_idle()) {
    pushed_stopped_locked();
    g_alone = 0;
  } else {
    atomic_store(&g_stop_when_idle, 1);
    stillfail_core_watch_start();
  }
}

static void pushed_idle_stop(void) {
  pthread_mutex_lock(&g_alone_lock);
  if (atomic_exchange(&g_stop_when_idle, 0) && g_running && g_alone && g_pushes_bringing == 0) {
    pushed_stop_if_idle_locked();
  }
  pthread_mutex_unlock(&g_alone_lock);
}

// The watchdog must not wait for a join or for g_alone_lock.
void stillfail_push_core_idle(void) {
  if (atomic_load(&g_stop_when_idle)) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ pushed_idle_stop(); });
  }
}

static void pushed_bring_end(void) {
  pthread_mutex_lock(&g_alone_lock);
  if (g_pushes_bringing > 0) g_pushes_bringing--;
  if (g_pushes_bringing == 0 && g_running && g_alone) {
    // Even a successful answer may precede a long drain on the worker.
    pushed_stop_if_idle_locked();
  }
  pthread_mutex_unlock(&g_alone_lock);
}

// `call` asked of the core with `params` (JSON) on the UI's client under an id of a push's; `done(1)` when it answered
// well, `done(0)` when it failed or the core stopped first.
static double pushed_ask(const char *call, const char *params, void (^done)(int)) {
  double id;
  pthread_mutex_lock(&g_asks_lock);
  id = g_next_ask;
  g_next_ask = g_next_ask + 1 >= STILLFAIL_MIC_FIRST ? STILLFAIL_PUSH_FIRST : g_next_ask + 1;
  if (!g_asks) g_asks = [NSMutableDictionary dictionary];
  g_asks[@(id)] = [done copy];
  pthread_mutex_unlock(&g_asks_lock);
  NSString *json = [NSString stringWithFormat:@"{\"id\":%.0f,\"call\":\"%s\",\"params\":%s}", id, call, params];
  pthread_mutex_lock(&g_alone_lock);
  int running = g_running && !atomic_load_explicit(&g_dead, memory_order_acquire);
  if (running) mb_core_send(json.UTF8String, strlen(json.UTF8String), NULL, 0);
  pthread_mutex_unlock(&g_alone_lock);
  if (!running) pushed_asks_failed();
  return id;
}

void mb_core_ask(const char *call, const char *params, void (^done)(int)) {
  pushed_ask(call, params, done);
}

// Fire-and-forget push call: allocates a push-range id (without inserting into `g_asks`) so `pushed_from_core`
// swallows its reply without leaking it to `g_app` or `g_asks`. Preserves `g_asks_lock` -> `g_alone_lock` lock order.
static double pushed_ask_quiet(const char *call, const char *params) {
  double id;
  pthread_mutex_lock(&g_asks_lock);
  id = g_next_ask;
  g_next_ask = g_next_ask + 1 >= STILLFAIL_MIC_FIRST ? STILLFAIL_PUSH_FIRST : g_next_ask + 1;
  pthread_mutex_unlock(&g_asks_lock);
  NSString *json = [NSString stringWithFormat:@"{\"id\":%.0f,\"call\":\"%s\",\"params\":%s}", id, call, params];
  pthread_mutex_lock(&g_alone_lock);
  if (g_running && !atomic_load_explicit(&g_dead, memory_order_acquire)) {
    mb_core_send(json.UTF8String, strlen(json.UTF8String), NULL, 0);
  }
  pthread_mutex_unlock(&g_alone_lock);
  return id;
}

// Whether the core's files can be read: not before the device's first unlock, when a core started would find its
// database and Keychain closed and take them for empty. An empty directory has no account to bring anything for.
static BOOL pushed_files_open(const char *dir) {
  NSString *root = @(dir);
  NSDirectoryEnumerator<NSString *> *files = [NSFileManager.defaultManager enumeratorAtPath:root];
  for (NSString *name in files) {
    if (![files.fileAttributes.fileType isEqualToString:NSFileTypeRegular] || files.fileAttributes.fileSize == 0) continue;
    int fd = open([root stringByAppendingPathComponent:name].fileSystemRepresentation, O_RDONLY);
    if (fd < 0) return NO;
    char byte;
    ssize_t got = read(fd, &byte, 1);
    close(fd);
    return got == 1;
  }
  return NO;
}

static NSString *pushed_json_of(NSDictionary *value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{}";
}


// ── a chat read on another device (cloud/src/push.ts `dismiss`; apns.ts: a background push, `seq` "dismiss") ──
// Its notifications taken off Notification Center without starting a core. A chat has two slots (`<workspace>/<station>/<session>` for its done and messages, the same
// with `#urgent` for what asks something: cloud/src/noticeText.ts `chatTag`); an alert APNs showed is known by its
// collapse id (apns.ts `collapseId`: the first 24 bytes of the tag's SHA-256 in lowercase hex), one the app showed
// itself by its tag: all four go.
#import <CommonCrypto/CommonDigest.h>

/// Whether a background push is a dismissal (its `seq` "dismiss"), not a notice to bring.
static inline BOOL stillfail_push_is_dismiss(NSString *seq) { return [seq isEqualToString:@"dismiss"]; }

/// apns.ts `collapseId`: 48 lowercase hex digits of the tag's SHA-256.
static inline NSString *stillfail_push_collapse_id(NSString *tag) {
  NSData *bytes = [tag dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char h[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, h);
  NSMutableString *out = [NSMutableString stringWithCapacity:48];
  for (int i = 0; i < 24; i++) [out appendFormat:@"%02x", h[i]];
  return out;
}

/// The four identifiers a chat's notifications may be shown under: both slots' collapse ids and tags.
static inline NSArray<NSString *> *stillfail_push_dismiss_ids(NSString *workspace, NSString *station, NSString *session) {
  NSString *tag = [NSString stringWithFormat:@"%@/%@/%@", workspace ?: @"", station ?: @"", session ?: @""];
  NSString *urgent = [tag stringByAppendingString:@"#urgent"];
  return @[ stillfail_push_collapse_id(tag), stillfail_push_collapse_id(urgent), tag, urgent ];
}

#ifdef STILLFAIL_HOST_PUSHED_TEST
/// (the test's stand-in for Notification Center: what was taken off)
static NSArray<NSString *> *stillfail_push_dismissed_last;
static int stillfail_push_dismissed_count;
static inline void stillfail_push_remove_delivered(NSArray<NSString *> *ids) {
  stillfail_push_dismissed_last = ids;
  stillfail_push_dismissed_count++;
}
#else
#import <UserNotifications/UserNotifications.h>
static inline void stillfail_push_remove_delivered(NSArray<NSString *> *ids) {
  [UNUserNotificationCenter.currentNotificationCenter removeDeliveredNotificationsWithIdentifiers:ids];
}
#endif

/// Takes the chat's notifications off and calls `finish(YES)` at once, on the main thread: no core started.
static inline void stillfail_push_dismiss(NSString *workspace, NSString *station, NSString *session, void (^finish)(BOOL)) {
  stillfail_push_remove_delivered(stillfail_push_dismiss_ids(workspace, station, session));
  if (NSThread.isMainThread) finish(YES);
  else dispatch_async(dispatch_get_main_queue(), ^{ finish(YES); });
}


static void stillfail_pushed_run(NSString *workspace, NSString *station, NSString *session, NSString *seq, NSString *kind, NSString *at_str, double away, void (^finish)(BOOL)) {
  // (a chat read on another device: its notifications taken off, no core started)
  if (stillfail_push_is_dismiss(seq)) {
    stillfail_push_dismiss(workspace, station, session, finish);
    return;
  }
  const char *dir = stillfail_host_apple_data_dir();
  if (!pushed_files_open(dir)) {
    mb_perf_note("push: bring skipped, files closed");
    finish(NO);
    return;
  }
  const char *cloud = getenv("STILLFAIL_APP_CLOUD");
  if (!cloud || !*cloud) {
    id env = NSBundle.mainBundle.infoDictionary[@"StillfailEnvironment"];
    id val = [env isKindOfClass:NSDictionary.class] ? env[@"STILLFAIL_APP_CLOUD"] : nil;
    if ([val isKindOfClass:NSString.class] && [val length] > 0) cloud = [val UTF8String];
  }
  const char *beta = getenv("STILLFAIL_APP_BETA");
  long long received_at = (long long)([NSDate.date timeIntervalSince1970] * 1000.0);
  uint64_t acquire_start = clock_gettime_nsec_np(CLOCK_MONOTONIC);
  if (!pushed_bring_begin(dir, cloud && *cloud ? cloud : "https://app.still.fail", beta && !strcmp(beta, "1"))) {
    finish(NO);
    return;
  }
  uint64_t began = clock_gettime_nsec_np(CLOCK_MONOTONIC);
  long long core_acquire_ms = (long long)((began - acquire_start) / 1000000ULL);
  NSCharacterSet *notDigits = NSCharacterSet.decimalDigitCharacterSet.invertedSet;
  NSMutableDictionary *pushed = [@{
    @"provider" : @"apns",
    @"observed" : @YES,
    @"received_at" : @(received_at),
    @"core_acquire_ms" : @(core_acquire_ms)
  } mutableCopy];
  if (workspace.length > 0) pushed[@"workspace"] = workspace;
  if (kind.length > 0) pushed[@"kind"] = kind;
  if (at_str.length > 0 && [at_str rangeOfCharacterFromSet:notDigits].location == NSNotFound) {
    long long at_val = at_str.longLongValue;
    if (at_val >= 0) pushed[@"at"] = @(at_val);
  }
  pushed_ask_quiet("notice.pushed", pushed_json_of(pushed).UTF8String);
  // Only the main queue advances this push. Retire just its current ask on expiry,
  // including when the app owns the core and it will never be stopped for this push.
  __block double pending = 0;
  __block BOOL ended = NO;
  void (^end)(BOOL, BOOL) = ^(BOOL brought, BOOL expired) {
    if (ended) return;
    ended = YES;
    double cancel_id = pending;
    BOOL was_pending = NO;
    pthread_mutex_lock(&g_asks_lock);
    if (g_asks[@(cancel_id)] != nil) {
      was_pending = YES;
      [g_asks removeObjectForKey:@(cancel_id)];
    }
    pthread_mutex_unlock(&g_asks_lock);
    if (expired && was_pending && cancel_id >= STILLFAIL_PUSH_FIRST) {
      NSString *cancel_json = [NSString stringWithFormat:@"{\"id\":%.0f,\"cancel\":true}", cancel_id];
      pthread_mutex_lock(&g_alone_lock);
      if (g_running && !atomic_load_explicit(&g_dead, memory_order_acquire)) {
        mb_core_send(cancel_json.UTF8String, strlen(cancel_json.UTF8String), NULL, 0);
      }
      pthread_mutex_unlock(&g_alone_lock);
    }
    const char *how = expired ? "timed out" : brought ? "done" : "failed";
    char line[80];
    snprintf(line, sizeof line, "push: bring %s %.0f ms", how, (clock_gettime_nsec_np(CLOCK_MONOTONIC) - began) / 1e6);
    mb_perf_note(line);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      pushed_bring_end();
      dispatch_async(dispatch_get_main_queue(), ^{ finish(brought); });
    });
  };
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, STILLFAIL_PUSH_BRING_NS), dispatch_get_main_queue(), ^{ end(NO, YES); });
  NSMutableDictionary *bring = [@{
    @"station" : [NSString stringWithFormat:@"%@/%@", workspace, station],
    @"session" : session,
    @"provider" : @"apns",
    @"core_acquire_ms" : @(core_acquire_ms)
  } mutableCopy];
  if (seq.length && [seq rangeOfCharacterFromSet:notDigits].location == NSNotFound) bring[@"seq"] = @(seq.longLongValue);
  NSString *params = pushed_json_of(bring);
  void (^ask_bring)(void) = ^{
    // The wake reply may already have left g_asks and queued this block before expiry.
    if (ended) return;
    pending = pushed_ask("notice.bring", params.UTF8String, ^(int ok) {
      dispatch_async(dispatch_get_main_queue(), ^{ end(ok != 0, NO); });
    });
  };
  if (away < 0) {
    ask_bring();
    return;
  }
  pending = pushed_ask("client.wake", pushed_json_of(@{@"away" : @(away), @"station" : bring[@"station"]}).UTF8String, ^(int ok) {
    (void)ok;
    dispatch_async(dispatch_get_main_queue(), ask_bring);
  });
}

// What a push is about, onto the device (`notice.bring`, as Android's Push.java): the core told how long the app was
// away first, since its connections likely went while it was frozen. Replaces ios_app.m's weak one.
void mb_core_pushed(NSString *workspace, NSString *station, NSString *session, NSString *seq, double away, void (^finish)(BOOL)) {
  stillfail_pushed_run(workspace, station, session, seq, nil, nil, away, finish);
}

// Extended entry point accepting full APNs userInfo dictionary (`workspace`, `station`, `session`, `seq`, `kind`, `at`).
void mb_core_pushed_info(NSDictionary *info, double away, void (^finish)(BOOL)) {
  if (![info isKindOfClass:NSDictionary.class]) {
    finish(NO);
    return;
  }
  id raw_ws = info[@"workspace"];
  id raw_st = info[@"station"];
  id raw_sess = info[@"session"];
  id raw_seq = info[@"seq"];
  id raw_kind = info[@"kind"];
  id raw_at = info[@"at"];
  NSString *workspace = [raw_ws isKindOfClass:NSString.class] ? raw_ws : @"";
  NSString *station = [raw_st isKindOfClass:NSString.class] ? raw_st : @"";
  NSString *session = [raw_sess isKindOfClass:NSString.class] ? raw_sess : @"";
  NSString *seq = [raw_seq isKindOfClass:NSString.class] ? raw_seq : ([raw_seq isKindOfClass:NSNumber.class] ? [raw_seq stringValue] : @"");
  NSString *kind = [raw_kind isKindOfClass:NSString.class] ? raw_kind : nil;
  NSString *at_str = [raw_at isKindOfClass:NSString.class] ? raw_at : ([raw_at isKindOfClass:NSNumber.class] ? [raw_at stringValue] : nil);
  stillfail_pushed_run(workspace, station, session, seq, kind, at_str, away, finish);
}

// ── the person's language, for the notification service extension (ios/notify/ios_notify.m) ──
// The app tells it `push.lang` ({"language", "lang"}, notices.pion `push_lang_sync`) as either turns, and it is written
// into the app group's container as `push-lang.json`, where the extension (a process of its own, with no core) reads it
// to say a push in it. A file and not NSUserDefaults, as the share extension's inbox is: Apple asks a declared reason
// for the defaults' use. Nothing is written where the app has no group, the JSON is bad or a value is no language's
// name: the extension then shows the cloud's text, which is always right.
#import "../../../native/push_lang.h"
#ifdef STILLFAIL_HOST_PUSHED_TEST
NSURL *push_lang_test_dir;
#endif

static NSString *pushed_lang_value(id v) {
  return [v isKindOfClass:NSString.class] && [v length] > 0 && [v length] <= 64 ? v : nil;
}

int stillfail_push_lang_tell(const char *arg, size_t len) {
  if (!arg || len == 0 || len > 4096) return 0;
  NSURL *dir =
#ifdef STILLFAIL_HOST_PUSHED_TEST
      push_lang_test_dir;
#else
      nil;
  id group = NSBundle.mainBundle.infoDictionary[@"InvarAppGroup"];
  if ([group isKindOfClass:NSString.class] && [group length] > 0) {
    dir = [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:group];
  }
#endif
  if (!dir) return 0;
  id said = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:arg length:len] options:0 error:nil];
  if (![said isKindOfClass:NSDictionary.class]) return 0;
  NSString *language = pushed_lang_value(said[@"language"]), *lang = pushed_lang_value(said[@"lang"]);
  if (!language || !lang) return 0;
  NSData *file = [NSJSONSerialization dataWithJSONObject:@{ SF_PUSH_LANGUAGE_KEY : language, SF_PUSH_LANG_KEY : lang } options:0 error:nil];
  if (!file || file.length > SF_PUSH_LANG_FILE_MAX) return 0;
  return [file writeToURL:[dir URLByAppendingPathComponent:SF_PUSH_LANG_FILE] options:NSDataWritingAtomic error:nil] ? 1 : 0;
}

#endif
