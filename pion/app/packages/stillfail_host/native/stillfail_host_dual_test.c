/* `stillfail_host_dual.c` over stand-in cores (the Pion one's `mb_core_*`, the Hermes one's `hermes_mb_core_*`, each
 * counting what it is asked), Pion's runtime (`pion_enter_mt`, `mb_core_attach_pion_runtime`) and a platform of the
 * test's own, with the real `core_mode_switch.c` on a test clock in a directory of its own, process after process:
 *
 *   - stable's default: Hermes, every call to it, Pion never entered; the switch says it is there and off;
 *   - a beta's default: Pion, shown on, `pending` kept; switched off, Hermes from the next start;
 *   - the switch turned on (`core_mode_set`): the next process runs Pion, MT mode and its driver once, every call to it,
 *     `pending` kept; `boot_ready` heard (and handed on to the platform's own: the updater's health) and 3 s later
 *     healthy, `pending` cleared;
 *   - processes that died before healthy, no cause known: two in a row run Pion still, the third runs Hermes, says so
 *     once (`core_mode_status`'s notice, `core_mode_fallback`'s reason and build), told seen;
 *   - a process that ends itself (`atexit`, said once a process over Pion alone) lets its `pending` go;
 *   - `fatal` from the Pion core (the app hears it too), and no `boot_ready` within 8 s in front: Hermes next;
 *   - time behind is no hang; a clean stop is no crash;
 *   - STILLFAIL_CORE_RUNTIME chooses alone, and the switch still keeps the next start's choice;
 *   - `host_detail` and `host_tell` the switch does not take go to the platform's own;
 *   - a build's name as a platform reads it (trimmed, refused where it is not one, MBUI_BUILD, else "0");
 *   - Windows' channel as its MBUI_BETA reads (`stillfail_host_dual_beta_w`), and its own platform before `main()`
 *     (`stillfail_host_dual_win_test.c`).
 *
 *   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Iclient/hermes-host -Ipion/app/native \
 *     pion/app/packages/stillfail_host/native/stillfail_host_dual_test.c -lpthread -o /tmp/dual_test && /tmp/dual_test
 * (Windows: clang -std=c11 -D_CRT_SECURE_NO_WARNINGS, the same includes, no -lpthread.) */
#define STILLFAIL_HOST_DUAL_TEST 1
#ifndef _WIN32
#define _GNU_SOURCE
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "../../../native/core_mode_switch.c"

/* ── the platform ── */

static char g_dir[512];
static const char *g_build = "100";
static int g_front = 1;
static int g_prewarm = 0;
/* (the channel: stable unless a case says a beta) */
static int g_beta = 0;
/* (a copy of `s`, malloc'd: Windows' CRT calls strdup deprecated) */
static char *test_dup(const char *s) {
  size_t n = strlen(s) + 1;
  char *out = (char *)malloc(n);
  if (out) memcpy(out, s, n);
  return out;
}
static int test_front(void) { return g_front; }
static const char *dual_platform_dir(void) { return g_dir; }
static char *dual_platform_build(void) { return g_build ? test_dup(g_build) : NULL; }
static int dual_platform_pion_default(void) { return g_beta; }
static core_mode_front_fn dual_platform_front(void) { return test_front; }
static int dual_platform_prewarm(void) { return g_prewarm; }
/* (what the host hands `atexit`: kept, run by the test as the process ends itself) */
static void (*g_atexit_fn)(void);
static int g_atexit_said;
static int dual_test_atexit(void (*fn)(void)) {
  g_atexit_fn = fn;
  g_atexit_said++;
  return 0;
}

#include "stillfail_host_dual.c"

#ifdef _WIN32
#include <direct.h>
#define test_mkdir(p) _mkdir(p)
#define test_setenv(k, v) _putenv_s(k, v)
#define test_unsetenv(k) _putenv_s(k, "")
#else
#define test_mkdir(p) mkdir(p, 0700)
#define test_setenv(k, v) setenv(k, v, 1)
#define test_unsetenv(k) unsetenv(k)
#endif

static int bad;
#define CHECK(c, ...)                                      \
  do {                                                     \
    if (!(c)) {                                            \
      fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);                        \
      fputc('\n', stderr);                                 \
      bad++;                                               \
    }                                                      \
  } while (0)

/* ── Pion's runtime and the two cores ── */

static int mt_entered, pion_attached;
void pion_enter_mt(void) { mt_entered++; }
void mb_core_attach_pion_runtime(void) { pion_attached++; }

typedef struct {
  int starts, sends, stops, acks, acks_wait, inputs, media;
  mb_core_message_fn said;
  void *ctx;
  int fatal_at_start;
  int locked_at_start;
} fake_core;
static fake_core P, H;

void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  (void)data_dir, (void)cloud_origin, (void)beta;
  P.starts++;
  P.said = on_message;
  P.ctx = ctx;
  if (P.locked_at_start) {
    static const char locked[] = "{\"fatal\":\"data_dir_locked: another core instance already owns this data directory\"}";
    on_message(locked, sizeof locked - 1, NULL, 0, ctx);
  } else if (P.fatal_at_start) {
    static const char fatal[] = "{\"fatal\":\"did not start\"}";
    on_message(fatal, sizeof fatal - 1, NULL, 0, ctx);
  }
}
void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)json, (void)len, (void)bytes, (void)blen;
  P.sends++;
}
void mb_core_stop(void) { P.stops++; }
int mb_core_screen_ack(double call, double ts) {
  (void)call, (void)ts;
  return ++P.acks;
}
int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)call, (void)ts, (void)wait_us;
  return ++P.acks_wait;
}
int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call, (void)json, (void)len;
  return ++P.inputs;
}
void mb_core_route_media(mb_core_media_fn take) {
  (void)take;
  P.media++;
}

void hermes_mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message,
                          void *ctx) {
  (void)data_dir, (void)cloud_origin, (void)beta;
  H.starts++;
  H.said = on_message;
  H.ctx = ctx;
}
void hermes_mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)json, (void)len, (void)bytes, (void)blen;
  H.sends++;
}
void hermes_mb_core_stop(void) { H.stops++; }
int hermes_mb_core_screen_ack(double call, double ts) {
  (void)call, (void)ts;
  return ++H.acks;
}
int hermes_mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)call, (void)ts, (void)wait_us;
  return ++H.acks_wait;
}
int hermes_mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call, (void)json, (void)len;
  return ++H.inputs;
}
void hermes_mb_core_route_media(mb_core_media_fn take) {
  (void)take;
  H.media++;
}

/* ── the app and the platform's own reports ── */

static int app_heard, app_fatal;
static void app_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)bytes, (void)blen;
  CHECK(ctx == (void *)&app_heard, "the app's own context handed back");
  app_heard++;
  if (len >= 8 && memcmp(json, "{\"fatal\"", 8) == 0) app_fatal++;
}

static int base_boot_ready, base_other, base_detail_asked;
static int64_t base_tell(const void *what, int64_t what_len, const void *a, int64_t a_len, const void *b, int64_t b_len,
                         int64_t n, int64_t m) {
  (void)a, (void)a_len, (void)b, (void)b_len, (void)n, (void)m;
  if (dual_is(what, what_len, "boot_ready")) base_boot_ready++;
  else base_other++;
  return 7;
}
static char *base_detail(const void *what, int64_t what_len) {
  (void)what, (void)what_len;
  base_detail_asked++;
  return test_dup("{\"crash\":1}");
}

static int64_t say(const char *what, int64_t n) {
  return stillfail_host_dual_tell(what, (int64_t)strlen(what), "", 0, "", 0, n, 0);
}

static char *detail(const char *what) { return stillfail_host_dual_detail(what, (int64_t)strlen(what)); }

/* ── processes ── */

static int64_t g_now;
static int64_t test_clock(void) { return g_now; }

/* A new process: nothing chosen, the cores and the runtime as new, the test's clock at 0, the app in front. */
static void new_process(void) {
  core_mode_rt_reset();
  core_mode_rt_test_clock(test_clock);
  memset(&P, 0, sizeof P);
  memset(&H, 0, sizeof H);
  mt_entered = pion_attached = 0;
  g_dual_pre_init_ran = 0;
  g_dual_mt_entered = 0;
  g_dual_pion_ready = 0;
  g_dual_atexit = 0;
  g_atexit_fn = NULL;
  g_atexit_said = 0;
  dual_set_app(NULL, NULL);
  app_heard = app_fatal = 0;
  base_boot_ready = base_other = base_detail_asked = 0;
  g_now = 0;
  g_front = 1;
  g_prewarm = 0;
  g_beta = 0;
}

/* What the app does as it starts (`stillfail_host_glue.c`): the engine chosen and readied, the core started. */
static void app_starts(void) {
  stillfail_host_dual_pion_ready();
  stillfail_host_dual_core_start(g_dir, "https://app.still.fail", 1, app_said, &app_heard);
}

static core_mode_state kept(void) {
  core_mode_state s;
  CHECK(core_mode_load(g_dir, &s) >= 0, "the switch's file read");
  return s;
}

static void test_build_of(void) {
  char out[CORE_MODE_VER_MAX];
  CHECK(stillfail_host_dual_build_of(" 8123\n", 6, out, sizeof out) && strcmp(out, "8123") == 0, "trimmed: %s", out);
  CHECK(stillfail_host_dual_build_of("0.1.5-beta_2", 12, out, sizeof out) && strcmp(out, "0.1.5-beta_2") == 0, "a name");
  CHECK(!stillfail_host_dual_build_of("81 23", 5, out, sizeof out) && out[0] == '\0', "a space inside: none");
  CHECK(!stillfail_host_dual_build_of("../x", 4, out, sizeof out), "a path: none");
  CHECK(!stillfail_host_dual_build_of("\n\t ", 3, out, sizeof out), "blank: none");
  CHECK(!stillfail_host_dual_build_of(NULL, 0, out, sizeof out), "nothing: none");
  char longer[CORE_MODE_VER_MAX + 4];
  memset(longer, '7', sizeof longer);
  CHECK(!stillfail_host_dual_build_of(longer, sizeof longer, out, sizeof out), "too long: none");
  /* (within its bytes alone: no NUL after them) */
  static const char text[] = "42x";
  CHECK(stillfail_host_dual_build_of(text, 2, out, sizeof out) && strcmp(out, "42") == 0, "within n: %s", out);
  test_unsetenv("MBUI_BUILD");
  char *b = dual_build_or("bad build", 9);
  CHECK(b && strcmp(b, "0") == 0, "none read, no MBUI_BUILD: 0 (%s)", b ? b : "(null)");
  free(b);
  test_setenv("MBUI_BUILD", "777");
  b = dual_build_or(NULL, 0);
  CHECK(b && strcmp(b, "777") == 0, "MBUI_BUILD: %s", b ? b : "(null)");
  free(b);
  b = dual_build_or("8123", 4);
  CHECK(b && strcmp(b, "8123") == 0, "the platform's first: %s", b ? b : "(null)");
  free(b);
  test_unsetenv("MBUI_BUILD");
}

/* Windows' channel as `mb_win_env` reads MBUI_BETA (UTF-16): a beta's "1" alone, as the other platforms' `getenv`. */
static void test_beta_w(void) {
  CHECK(stillfail_host_dual_beta_w(L"1"), "MBUI_BETA=1: a beta");
  CHECK(!stillfail_host_dual_beta_w(NULL), "MBUI_BETA unset: stable");
  CHECK(!stillfail_host_dual_beta_w(L""), "MBUI_BETA empty: stable");
  CHECK(!stillfail_host_dual_beta_w(L"0"), "MBUI_BETA=0: stable");
  CHECK(!stillfail_host_dual_beta_w(L"11"), "MBUI_BETA=11: stable");
  CHECK(!stillfail_host_dual_beta_w(L"1 "), "MBUI_BETA='1 ': stable");
}

static void test_default_hermes(void) {
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS, "the default: Hermes");
  CHECK(mt_entered == 0 && pion_attached == 0, "Pion never entered over Hermes: %d %d", mt_entered, pion_attached);
  CHECK(H.starts == 1 && P.starts == 0 && H.said == app_said && H.ctx == (void *)&app_heard, "Hermes started for the app");
  stillfail_host_dual_core_send("{}", 2, NULL, 0);
  CHECK(H.sends == 1 && P.sends == 0, "sent to Hermes");
  CHECK(stillfail_host_dual_screen_ack(1, 2) == 1 && stillfail_host_dual_screen_ack_wait(1, 2, 3) == 1 &&
            stillfail_host_dual_screen_input(1, (const uint8_t *)"{}", 2) == 1 && P.acks + P.acks_wait + P.inputs == 0,
        "screen calls to Hermes");
  stillfail_host_dual_route_media(NULL);
  CHECK(H.media == 1 && P.media == 0, "media routed to Hermes");
  CHECK(say("core_mode_supported", 0) == 1, "the switch is there");
  CHECK(say("core_mode_status", 0) == CORE_MODE_SUPPORTED, "off, Hermes: %lld", (long long)say("core_mode_status", 0));
  CHECK(say("boot_ready", 0) == 7 && base_boot_ready == 1, "boot_ready handed on to the platform's (the updater's)");
  CHECK(say("hang", 0) == 7 && base_other == 1, "what the switch does not take: the platform's");
  char *d = detail("crash_detail");
  CHECK(d && strcmp(d, "{\"crash\":1}") == 0 && base_detail_asked == 1, "the platform's detail");
  free(d);
  CHECK(detail("core_mode_fallback") == NULL, "no fallback");
  stillfail_host_dual_core_stop();
  CHECK(H.stops == 1 && P.stops == 0, "Hermes stopped");
  CHECK(kept().pending == 0, "nothing pending over Hermes");
}

static void test_beta_default_pion(void) {
  new_process();
  g_beta = 1;
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "a beta's default: Pion");
  CHECK(mt_entered == 1 && pion_attached == 1, "MT mode and the driver: %d %d", mt_entered, pion_attached);
  CHECK(P.starts == 1 && H.starts == 0, "the Pion core started for the app");
  CHECK(kept().want == CORE_WANT_DEFAULT && kept().pending == 1, "pending until healthy, the switch left at default");
  CHECK(say("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON), "shown on");
  stillfail_host_dual_core_stop();
  CHECK(kept().pending == 0, "a clean stop: no crash");
  CHECK(say("core_mode_set", 0) == 1 && kept().want == CORE_WANT_TS, "switched off");

  new_process();
  g_beta = 1;
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && H.starts == 1 && P.starts == 0, "switched off: Hermes next");
  CHECK(say("core_mode_status", 0) == CORE_MODE_SUPPORTED, "shown off");
  stillfail_host_dual_core_stop();
  /* (the switch's file gone: the cases after start from nothing kept) */
  char path[600];
  snprintf(path, sizeof path, "%s/%s", g_dir, CORE_MODE_FILE);
  remove(path);
}

static void test_switch_on_healthy(void) {
  new_process();
  CHECK(core_mode_rt_choose(g_dir, "100", 0, NULL) == CORE_ENGINE_TS, "Hermes until turned on");
  CHECK(say("core_mode_set", 1) == 1, "turned on");
  CHECK(kept().want == CORE_WANT_PION, "kept: want=pion");
  CHECK(say("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ON), "on from the next start");

  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "the next process: Pion");
  CHECK(mt_entered == 1 && pion_attached == 1, "MT mode and the driver: %d %d", mt_entered, pion_attached);
  stillfail_host_dual_pion_ready();
  CHECK(mt_entered == 1 && pion_attached == 1, "...once");
  CHECK(P.starts == 1 && H.starts == 0 && P.said == dual_pion_said, "the Pion core started, its words watched");
  CHECK(kept().pending == 1, "pending until healthy");
  static const char ok[] = "{\"id\":1,\"ok\":{}}";
  P.said(ok, sizeof ok - 1, NULL, 0, P.ctx);
  CHECK(app_heard == 1, "the app hears its core");
  stillfail_host_dual_core_send("{}", 2, NULL, 0);
  CHECK(P.sends == 1 && H.sends == 0, "sent to Pion");
  CHECK(stillfail_host_dual_screen_ack(1, 2) == 1 && stillfail_host_dual_screen_ack_wait(1, 2, 3) == 1 &&
            stillfail_host_dual_screen_input(1, (const uint8_t *)"{}", 2) == 1 && H.acks + H.acks_wait + H.inputs == 0,
        "screen calls to Pion");
  stillfail_host_dual_route_media(NULL);
  CHECK(P.media == 1 && H.media == 0, "media routed to Pion");
  CHECK(say("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON), "running Pion");
  g_now = 2000;
  CHECK(say("boot_ready", 0) == 7 && base_boot_ready == 1, "boot_ready heard and handed on");
  CHECK(core_mode_rt_tick(4999) == 5000, "healthy 3 s after boot_ready");
  CHECK(kept().pending == 1, "not yet");
  CHECK(core_mode_rt_tick(5000) == -1 && kept().pending == 0 && kept().fallback_ver[0] == '\0', "healthy: kept");
  /* (a fatal after health falls back no more) */
  static const char fatal[] = "{\"fatal\":\"later\"}";
  P.said(fatal, sizeof fatal - 1, NULL, 0, P.ctx);
  CHECK(app_fatal == 1 && kept().fallback_reason == CORE_REASON_NONE, "fatal after health: the app's to restart");
  stillfail_host_dual_core_stop();
  CHECK(P.stops == 1 && H.stops == 0, "Pion stopped");
}

static void test_crash_falls_back(void) {
  /* (the last process: Pion, pending, died before healthy) */
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().pending == 1, "Pion, pending");

  /* (no cause known: the next two run Pion still, counted) */
  for (int k = 1; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT; k++) {
    new_process();
    app_starts();
    CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && P.starts == 1 && kept().pending == 1 && kept().crash_streak == k,
          "died %d in a row: Pion still, counted (%d)", k, kept().crash_streak);
  }
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && H.starts == 1 && P.starts == 0 && mt_entered == 0, "a crash: Hermes");
  core_mode_state s = kept();
  CHECK(s.fallback_reason == CORE_REASON_CRASH && strcmp(s.fallback_ver, "100") == 0 && s.want == CORE_WANT_DEFAULT &&
            s.crash_streak == 0,
        "kept: crash, build 100, the switch back to stable's default (off)");
  CHECK(say("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE), "to be told");
  char *d = detail("core_mode_fallback");
  CHECK(d && strcmp(d, "{\"reason\":\"crash\",\"build\":\"100\"}") == 0, "its reason and build: %s", d ? d : "(null)");
  free(d);
  CHECK(say("core_mode_notice_seen", 0) == 1, "told");
  CHECK(say("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK), "told once");

  /* another build tries again; turned on again here, this build tries again too */
  new_process();
  g_build = "101";
  CHECK(say("core_mode_set", 1) == 1, "turned on again");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "tried again");
  stillfail_host_dual_core_stop();
  CHECK(kept().pending == 0, "a clean stop: no crash");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "a clean stop then a start: Pion still");
  stillfail_host_dual_core_stop();
}

static void test_fatal_and_hang(void) {
  /* fatal as it starts */
  new_process();
  P.fatal_at_start = 1;
  app_starts();
  CHECK(app_fatal == 1, "the app hears its fatal");
  CHECK(kept().fallback_reason == CORE_REASON_FATAL, "fatal: fallen back");
  CHECK(say("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_FELL_BACK),
        "runs on till restarted, nothing said yet");
  stillfail_host_dual_core_stop();
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS, "Hermes next");
  CHECK(say("core_mode_set", 1) == 1, "turned on again");

  /* no boot_ready within 8 s in front: a hang; the time behind not counted */
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "Pion");
  g_front = 0;
  CHECK(core_mode_rt_tick(0) == CORE_MODE_BEHIND_LOOK_MS, "behind: looked at again later");
  CHECK(core_mode_rt_tick(60000) > 60000 && kept().fallback_reason == CORE_REASON_NONE, "a minute behind: no hang");
  g_front = 1;
  core_mode_rt_tick(60000);
  core_mode_rt_tick(64000);
  CHECK(kept().fallback_reason == CORE_REASON_NONE, "4 s in front: not yet");
  CHECK(core_mode_rt_tick(68000) == -1 && kept().fallback_reason == CORE_REASON_HANG, "8 s in front: a hang");
  stillfail_host_dual_core_stop();
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS, "Hermes next");
}

static void test_runtime_override(void) {
  test_setenv("STILLFAIL_CORE_RUNTIME", "pion");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && mt_entered == 1 && P.starts == 1, "STILLFAIL_CORE_RUNTIME=pion");
  int st = (int)say("core_mode_status", 0);
  CHECK((st & CORE_MODE_FORCED) && (st & CORE_MODE_ACTIVE_PION), "forced: %d", st);
  /* (its fatal is no fallback: nothing of it is kept) */
  static const char fatal[] = "{\"fatal\":\"x\"}";
  P.said(fatal, sizeof fatal - 1, NULL, 0, P.ctx);
  core_mode_state s = kept();
  CHECK(s.fallback_reason == CORE_REASON_HANG, "what was kept untouched: %s", core_mode_reason_name(s.fallback_reason));
  /* the switch still keeps the next start's choice (its place found as it is asked) */
  CHECK(say("core_mode_set", 1) == 1 && kept().want == CORE_WANT_PION && kept().fallback_ver[0] == '\0', "kept");
  stillfail_host_dual_core_stop();
  test_setenv("STILLFAIL_CORE_RUNTIME", "ts");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && mt_entered == 0 && H.starts == 1, "STILLFAIL_CORE_RUNTIME=ts");
  stillfail_host_dual_core_stop();
  test_unsetenv("STILLFAIL_CORE_RUNTIME");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "unset: the switch's");
  stillfail_host_dual_core_stop();
}

/* The switch on as the settings leave it, nothing pending, nothing fallen back. */
static void switch_on(void) {
  core_mode_state st;
  core_mode_state_default(&st);
  st.want = CORE_WANT_PION;
  CHECK(core_mode_store(g_dir, &st) == 0, "the switch kept on");
}

/* A second instance of the app on the same data directory (`data_dir_locked`): no fallback, its `pending` let go of, the
 * running one's choice and health as they were; the next start runs Pion. */
static void test_data_dir_locked(void) {
  CHECK(stillfail_host_dual_fatal_of("{\"fatal\":\"data_dir_locked: another core\"}", 41) == DUAL_FATAL_LOCKED, "locked");
  CHECK(stillfail_host_dual_fatal_of("{\"fatal\" : \"data_dir_locked\"}", 31) == DUAL_FATAL_LOCKED, "locked, spaced");
  CHECK(stillfail_host_dual_fatal_of("{\"fatal\":\"boom\"}", 16) == DUAL_FATAL, "another fatal");
  CHECK(stillfail_host_dual_fatal_of("{\"fatal\":\"data_dir_lock", 24) == DUAL_FATAL, "cut short: a fatal");
  CHECK(stillfail_host_dual_fatal_of("{\"id\":1,\"ok\":{}}", 16) == 0, "no fatal");
  CHECK(stillfail_host_dual_fatal_of("{\"fatal\"", 7) == 0, "cut before its key: none");
  switch_on();
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().pending == 1, "Pion, pending");
  static const char locked[] = "{\"fatal\":\"data_dir_locked: another core instance already owns this data directory\"}";
  P.said(locked, sizeof locked - 1, NULL, 0, P.ctx);
  core_mode_state s = kept();
  CHECK(app_fatal == 1, "the app hears it");
  CHECK(s.want == CORE_WANT_PION && s.pending == 0 && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE,
        "nothing fallen back, its pending let go of (want %d pending %d reason %s)", (int)s.want, s.pending,
        core_mode_reason_name(s.fallback_reason));
  /* (started again by the app, locked again: never watched as the app's own) */
  stillfail_host_dual_core_start(g_dir, "https://app.still.fail", 1, app_said, &app_heard);
  P.said(locked, sizeof locked - 1, NULL, 0, P.ctx);
  CHECK(core_mode_rt_tick(60000) == -1 && kept().fallback_reason == CORE_REASON_NONE, "no hang counted");
  stillfail_host_dual_core_stop();
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "the next start: Pion");
  stillfail_host_dual_core_stop();
}

/* iOS's prewarmed launch (`ActivePrewarm=1`): Pion chosen, `pending` written only as its core starts. */
static void test_prewarm(void) {
  switch_on();
  /* taken away before any core started: nothing kept, the next start runs Pion */
  new_process();
  g_prewarm = 1;
  CHECK(stillfail_host_dual_engine() == CORE_ENGINE_PION && kept().pending == 0, "prewarmed: Pion, nothing pending");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().fallback_ver[0] == '\0', "no crash of it");
  stillfail_host_dual_core_stop();
  /* its core started as the app came up, killed before healthy: counted, the third falls back */
  new_process();
  g_prewarm = 1;
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().pending == 1, "its core started: pending");
  for (int k = 1; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT; k++) {
    new_process();
    g_prewarm = 1;
    CHECK(stillfail_host_dual_engine() == CORE_ENGINE_PION && kept().crash_streak == k - 1,
          "prewarmed over a death: Pion, nothing counted yet (%d)", kept().crash_streak);
    app_starts();
    CHECK(kept().pending == 1 && kept().crash_streak == k, "its core started: counted with its pending (%d)",
          kept().crash_streak);
  }
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && kept().fallback_reason == CORE_REASON_CRASH, "then a crash: Hermes");
  /* the last of the count left before: prewarmed, Hermes all the same */
  switch_on();
  for (int k = 0; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT; k++) {
    new_process();
    app_starts();
    CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().pending == 1 && kept().crash_streak == k,
          "Pion, pending, then killed (%d)", kept().crash_streak);
  }
  new_process();
  g_prewarm = 1;
  CHECK(stillfail_host_dual_engine() == CORE_ENGINE_TS && kept().fallback_reason == CORE_REASON_CRASH,
        "prewarmed after a crash: Hermes");
}

/* Pre-main constructor (`stillfail_host_dual_pre_init`): read-only peek that enters MT before `init_consts()` over
 * Pion alone, leaves `core_mode` and `core_mode_rt` state untouched for early-exit handoffs (single-instance handoff
 * on Linux/Windows, move-to-Applications on macOS), and preserves the synchronous `data_dir_locked` non-fallback
 * invariant. */
static void test_pre_init(void) {
  /* Over Hermes (default): no MT mode entered, no file written, no engine committed yet. */
  new_process();
  char path[600];
  snprintf(path, sizeof path, "%s/%s", g_dir, CORE_MODE_FILE);
  remove(path);
  stillfail_host_dual_pre_init();
  CHECK(core_mode_rt_engine() == -1 && mt_entered == 0 && pion_attached == 0,
        "pre_init over Hermes is read-only and single-threaded: engine=%d mt=%d attached=%d", core_mode_rt_engine(),
        mt_entered, pion_attached);
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && mt_entered == 0 && pion_attached == 0,
        "attach after Hermes pre_init stays single-threaded");
  stillfail_host_dual_core_stop();

  /* Over Pion: pre_init enters MT before `init_consts()` without writing pending=1 or locking in the engine. */
  switch_on();
  new_process();
  stillfail_host_dual_pre_init();
  CHECK(core_mode_rt_engine() == -1 && mt_entered == 1 && pion_attached == 0 && kept().pending == 0,
        "pre_init over Pion enters MT read-only: engine=%d mt=%d attached=%d pending=%d", core_mode_rt_engine(),
        mt_entered, pion_attached, kept().pending);

  /* Early exit after pre_init (secondary single-instance handoff or macOS move-to-Applications `_exit(0)`):
   * disk still has pending=0, so the next launch runs Pion. */
  new_process();
  stillfail_host_dual_pre_init();
  CHECK(core_mode_rt_engine() == -1 && mt_entered == 1 && kept().pending == 0,
        "relaunch after early exit still sees pending=0");
  stillfail_host_dual_pion_ready();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && mt_entered == 1 && pion_attached == 1 && kept().pending == 1,
        "attach commits Pion choice, writes pending=1, binds driver, and does not re-enter MT: mt=%d attached=%d pending=%d",
        mt_entered, pion_attached, kept().pending);
  stillfail_host_dual_pion_ready();
  CHECK(mt_entered == 1 && pion_attached == 1, "repeated attach is idempotent");

  /* While primary instance has pending=1 on disk (not yet healthy), a secondary launch whose pre_init runs before
   * single-instance handoff must NOT trigger a fallback or modify core_mode on disk (its pending below the count: MT
   * entered for a Pion it would run, as `core_mode_decide` would choose). */
  new_process();
  stillfail_host_dual_pre_init();
  core_mode_state during = kept();
  CHECK(core_mode_rt_engine() == -1 && mt_entered == 1 && pion_attached == 0 && during.want == CORE_WANT_PION &&
            during.pending == 1 && during.crash_streak == 0 && during.fallback_reason == CORE_REASON_NONE &&
            during.fallback_ver[0] == '\0',
        "secondary pre_init while primary is pending leaves disk untouched: want=%d pending=%d reason=%s",
        (int)during.want, during.pending, core_mode_reason_name(during.fallback_reason));

  /* Synchronous `data_dir_locked` fatal inside `mb_core_start()` (before `core_mode_rt_pion_started(1)`):
   * `core_mode_rt_stopped()` clears pending=0 and does not fall back to Hermes. */
  switch_on();
  new_process();
  stillfail_host_dual_pre_init();
  P.locked_at_start = 1;
  app_starts();
  core_mode_state locked_st = kept();
  CHECK(app_fatal == 1 && locked_st.want == CORE_WANT_PION && locked_st.pending == 0 &&
            locked_st.fallback_ver[0] == '\0' && locked_st.fallback_reason == CORE_REASON_NONE,
        "sync data_dir_locked after pre_init clears pending with no fallback: want=%d pending=%d reason=%s",
        (int)locked_st.want, locked_st.pending, core_mode_reason_name(locked_st.fallback_reason));
  stillfail_host_dual_core_stop();
  new_process();
  stillfail_host_dual_pre_init();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION, "next launch after sync data_dir_locked still runs Pion");
  stillfail_host_dual_core_stop();

  /* TOCTOU between pre_init and attach: if pre_init saw core_mode unreadable (or want=ts) and skipped MT,
   * restoring beta-default Pion (or even setting STILLFAIL_CORE_RUNTIME=pion) before attach must NOT enter Pion MT
   * late after init_consts(); keep Hermes, leave disk untouched (no pending=1, no fallback), and leave CORE_MODE_FORCED
   * clear so the settings switch stays usable. */
  core_mode_state ts_state;
  core_mode_state_default(&ts_state);
  ts_state.want = CORE_WANT_TS;
  CHECK(core_mode_store(g_dir, &ts_state) == 0, "seed want=ts before pre_init");
  new_process();
  g_beta = 1;
  stillfail_host_dual_pre_init();
  CHECK(core_mode_rt_engine() == -1 && mt_entered == 0 && pion_attached == 0,
        "pre_init over want=ts skips MT");
  core_mode_state def_state;
  core_mode_state_default(&def_state);
  CHECK(core_mode_store(g_dir, &def_state) == 0, "restore want=default before attach");
  app_starts();
  core_mode_state after_toctou = kept();
  int st_toctou = (int)say("core_mode_status", 0);
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && mt_entered == 0 && pion_attached == 0 && P.starts == 0 &&
            H.starts == 1,
        "attach after single-threaded pre_init keeps Hermes without late MT: engine=%d mt=%d attached=%d P=%d H=%d",
        core_mode_rt_engine(), mt_entered, pion_attached, P.starts, H.starts);
  CHECK(after_toctou.want == CORE_WANT_DEFAULT && after_toctou.pending == 0 && after_toctou.fallback_ver[0] == '\0' &&
            after_toctou.fallback_reason == CORE_REASON_NONE,
        "TOCTOU keep_ts leaves disk untouched: want=%d pending=%d reason=%s", (int)after_toctou.want,
        after_toctou.pending, core_mode_reason_name(after_toctou.fallback_reason));
  CHECK((st_toctou & CORE_MODE_FORCED) == 0 && (st_toctou & CORE_MODE_ACTIVE_PION) == 0,
        "TOCTOU keep_ts leaves settings switch usable (not forced): status=0x%x", st_toctou);
  stillfail_host_dual_core_stop();

  /* Same guard even if STILLFAIL_CORE_RUNTIME=pion is set after pre_init skipped MT. */
  CHECK(core_mode_store(g_dir, &ts_state) == 0, "seed want=ts before pre_init (env override)");
  new_process();
  g_beta = 1;
  stillfail_host_dual_pre_init();
  CHECK(mt_entered == 0, "pre_init skipped MT before late env override");
  test_setenv("STILLFAIL_CORE_RUNTIME", "pion");
  app_starts();
  test_unsetenv("STILLFAIL_CORE_RUNTIME");
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && mt_entered == 0 && pion_attached == 0 && P.starts == 0 &&
            H.starts == 1,
        "late STILLFAIL_CORE_RUNTIME=pion after single-threaded pre_init still keeps Hermes");
  stillfail_host_dual_core_stop();

  /* Crash recovery with pre_init: previous process started Pion via pre_init and died unhealthy (leaving pending=1).
   * Next process's pre_init peeks pending=1 -> skips MT; attach must STILL run core_mode_decide_opts(..., allow_pion=0)
   * so fallback_reason=crash, fallback_ver=build, pending=0, CORE_MODE_NOTICE, and core_mode_fallback JSON are all
   * recorded while mt_entered stays 0. */
  CHECK(core_mode_store(g_dir, &def_state) == 0, "seed clean default state before crash-via-pre_init");
  new_process();
  g_beta = 1;
  stillfail_host_dual_pre_init();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && mt_entered == 1 && kept().pending == 1,
        "beta launch via pre_init starts Pion and writes pending=1");
  /* Crash (no clean stop, pending=1 remains on disk), no cause known: the first two below the count run Pion on, their
   * pre_init entering MT and leaving disk untouched, the attach counting. */
  for (int k = 0; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT - 1; k++) {
    new_process();
    g_beta = 1;
    stillfail_host_dual_pre_init();
    CHECK(core_mode_rt_engine() == -1 && mt_entered == 1 && kept().pending == 1 && kept().crash_streak == k,
          "post-crash pre_init at count %d peeks Pion, enters MT, leaves disk untouched: mt=%d streak=%d", k, mt_entered,
          kept().crash_streak);
    app_starts();
    CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && P.starts == 1 && kept().pending == 1 &&
              kept().crash_streak == k + 1 && kept().fallback_reason == CORE_REASON_NONE,
          "post-crash attach at count %d runs Pion and counts: streak=%d", k, kept().crash_streak);
  }
  /* The last of the count: pre_init skips MT, attach records the crash. */
  new_process();
  g_beta = 1;
  stillfail_host_dual_pre_init();
  CHECK(core_mode_rt_engine() == -1 && mt_entered == 0 && kept().pending == 1 &&
            kept().crash_streak == CORE_MODE_UNVERIFIED_CRASH_LIMIT - 1,
        "post-crash pre_init peeks pending=1, skips MT, and leaves disk untouched");
  app_starts();
  core_mode_state fell_st = kept();
  int st_fell = (int)say("core_mode_status", 0);
  char *fell_json = detail("core_mode_fallback");
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && mt_entered == 0 && pion_attached == 0 && H.starts == 1 &&
            P.starts == 0,
        "post-crash attach runs Hermes with no MT: engine=%d mt=%d H=%d P=%d", core_mode_rt_engine(), mt_entered,
        H.starts, P.starts);
  CHECK(fell_st.pending == 0 && strcmp(fell_st.fallback_ver, g_build) == 0 &&
            fell_st.fallback_reason == CORE_REASON_CRASH,
        "post-crash attach records crash fallback and clears pending: pending=%d ver=%s reason=%s", fell_st.pending,
        fell_st.fallback_ver, core_mode_reason_name(fell_st.fallback_reason));
  CHECK((st_fell & CORE_MODE_NOTICE) != 0 && (st_fell & CORE_MODE_FELL_BACK) != 0 && (st_fell & CORE_MODE_FORCED) == 0,
        "post-crash status carries NOTICE and FELL_BACK without FORCED: 0x%x", st_fell);
  CHECK(fell_json != NULL && strstr(fell_json, "\"reason\":\"crash\"") != NULL && strstr(fell_json, g_build) != NULL,
        "post-crash core_mode_fallback JSON kept: %s", fell_json ? fell_json : "(null)");
  free(fell_json);
  stillfail_host_dual_core_stop();
}

/* A process that ends itself over Pion lets its `pending` go (`atexit`, said once a process); over Hermes nothing is
 * said; a process killed (no `atexit` run) is still counted. */
static void test_exit_clean(void) {
  switch_on();
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().pending == 1, "Pion, pending");
  CHECK(g_atexit_said == 1 && g_atexit_fn != NULL, "atexit said as the core started: %d", g_atexit_said);
  stillfail_host_dual_core_stop();
  app_starts();
  CHECK(g_atexit_said == 1 && kept().pending == 1, "said once a process: %d", g_atexit_said);
  g_atexit_fn();
  CHECK(kept().pending == 0 && kept().crash_streak == 0 && kept().fallback_reason == CORE_REASON_NONE,
        "ended itself: pending let go");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().crash_streak == 0, "the next start: Pion, nothing counted");
  /* (killed: no atexit, counted) */
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_PION && kept().crash_streak == 1, "killed: counted");
  stillfail_host_dual_core_stop();
  /* over Hermes: nothing said */
  core_mode_state ts_state;
  core_mode_state_default(&ts_state);
  ts_state.want = CORE_WANT_TS;
  CHECK(core_mode_store(g_dir, &ts_state) == 0, "switched off");
  new_process();
  app_starts();
  CHECK(core_mode_rt_engine() == CORE_ENGINE_TS && g_atexit_said == 0, "Hermes: no atexit");
  stillfail_host_dual_core_stop();
}

int main(void) {
#ifdef _WIN32
  char tmp[MAX_PATH];
  DWORD tn = GetTempPathA(sizeof tmp, tmp);
  snprintf(g_dir, sizeof g_dir, "%sstillfail-dual-test-%lu", tn > 0 ? tmp : ".\\", (unsigned long)GetCurrentProcessId());
#else
  const char *tmp = getenv("TMPDIR");
  snprintf(g_dir, sizeof g_dir, "%s/stillfail-dual-test-%d", tmp && *tmp ? tmp : "/tmp", (int)getpid());
#endif
  test_mkdir(g_dir);
  test_unsetenv("STILLFAIL_CORE_RUNTIME");
  stillfail_host_dual_set_base(base_tell, base_detail);
  test_build_of();
  test_beta_w();
  test_default_hermes();
  test_beta_default_pion();
  test_switch_on_healthy();
  test_crash_falls_back();
  test_fatal_and_hang();
  test_runtime_override();
  test_data_dir_locked();
  test_prewarm();
  test_pre_init();
  test_exit_clean();
  core_mode_rt_reset();
  char path[600];
  snprintf(path, sizeof path, "%s/%s", g_dir, CORE_MODE_FILE);
  remove(path);
#ifdef _WIN32
  _rmdir(g_dir);
#else
  rmdir(g_dir);
#endif
  if (bad) {
    fprintf(stderr, "stillfail_host_dual_test: %d failed\n", bad);
    return 1;
  }
  printf("stillfail_host_dual_test: all cases passed\n");
  return 0;
}
