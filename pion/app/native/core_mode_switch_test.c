/* Every transition of core_mode_switch.c on a test clock, in a directory of its own: the kept file's format and its
 * refusals, the choice a process makes (a channel's default, the switch, a crash's fallback, a new build trying again,
 * STILLFAIL_CORE_RUNTIME, a file not this one's or a directory that refuses writes, how the last process ended: a clean
 * end, a confirmed crash, three with no cause known), and the watchdog's (8 s with no `boot_ready` while in front,
 * health 3 s after it, `fatal`, a clean stop, a push's short run).
 *
 *   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Ipion/app/native \
 *     pion/app/native/core_mode_switch_test.c -lpthread -o /tmp/core_mode_switch_test && /tmp/core_mode_switch_test
 *
 * On Windows (`pion-ui.yml`'s `pion-app-host-windows-arm64`), the same over Windows' own lock, condition and thread:
 *   clang -std=c11 -Wall -Wextra -Werror -D_CRT_SECURE_NO_WARNINGS -Ipion/app/native \
 *     pion/app/native/core_mode_switch_test.c -o core_mode_switch_test.exe && core_mode_switch_test.exe */
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include "core_mode_switch.c"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifdef _WIN32
#include <direct.h>
#define test_mkdir(p) _mkdir(p)
#define test_rmdir(p) _rmdir(p)
#define test_yield() SwitchToThread()
#else
#include <sched.h>
#include <unistd.h>
#define test_mkdir(p) mkdir(p, 0700)
#define test_rmdir(p) rmdir(p)
#define test_yield() sched_yield()
#endif

static int64_t g_now;
static int64_t test_clock(void) { return g_now; }
static int g_front = 1;
static int g_front_asks;
static int test_front(void) {
  g_front_asks++;
  return g_front;
}

static char g_base[256];
static int g_dirs;

/* A new data directory of its own. */
static const char *fresh_dir(void) {
  static char dir[512];
  snprintf(dir, sizeof dir, "%s/d%d", g_base, ++g_dirs);
  assert(test_mkdir(dir) == 0);
  return dir;
}

static core_mode_state kept(const char *dir) {
  core_mode_state s;
  assert(core_mode_load(dir, &s) == 1);
  return s;
}

static int file_exists(const char *dir) {
  char p[600];
  snprintf(p, sizeof p, "%s/%s", dir, CORE_MODE_FILE);
  struct stat st;
  return stat(p, &st) == 0;
}

static void put_raw(const char *dir, const char *text) {
  char p[600];
  snprintf(p, sizeof p, "%s/%s", dir, CORE_MODE_FILE);
  FILE *f = fopen(p, "wb");
  assert(f);
  fputs(text, f);
  fclose(f);
}

/* `<dir>` made to refuse what this writes, on every system and as any user: its temporary file's name taken by a
 * directory, which no file can be written to or renamed from (and allowed again). */
static void refuse_writes(const char *dir) {
  char p[600];
  snprintf(p, sizeof p, "%s/%s.tmp", dir, CORE_MODE_FILE);
  assert(test_mkdir(p) == 0);
}

static void allow_writes(const char *dir) {
  char p[600];
  snprintf(p, sizeof p, "%s/%s.tmp", dir, CORE_MODE_FILE);
  assert(test_rmdir(p) == 0);
}

static void put(const char *dir, core_want want, int pending, const char *ver, core_reason why, int shown) {
  core_mode_state s;
  core_mode_state_default(&s);
  s.want = want;
  s.pending = pending;
  snprintf(s.fallback_ver, sizeof s.fallback_ver, "%s", ver);
  s.fallback_reason = why;
  s.notice_shown = shown;
  assert(core_mode_store(dir, &s) == 0);
}

/* `pending=1` left for `ver` by process `pid`, `streak` starts in a row before it died with no cause known. */
static void put_pend(const char *dir, core_want want, const char *ver, int64_t pid, int streak) {
  core_mode_state s;
  core_mode_state_default(&s);
  s.want = want;
  s.pending = 1;
  snprintf(s.pending_ver, sizeof s.pending_ver, "%s", ver);
  s.pending_pid = pid;
  s.crash_streak = streak;
  assert(core_mode_store(dir, &s) == 0);
}

/* The system's answer for how the last process ended, and what it was asked. */
static core_mode_prev_exit g_exit = CORE_EXIT_UNKNOWN;
static int64_t g_exit_pid;
static int g_exit_asks;
static core_mode_prev_exit test_prev_exit(int64_t pid) {
  g_exit_pid = pid;
  g_exit_asks++;
  return g_exit;
}

/* After a start that left its `pending=1` and died with no cause known: the starts that count (Pion, the count kept),
 * then the last of `CORE_MODE_UNVERIFIED_CRASH_LIMIT`, which falls back for `build`. */
static void die_unknown_to_fallback(const char *d, const char *build, int beta) {
  for (int k = 1; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT; k++) {
    assert(core_mode_decide(d, build, beta, NULL, NULL) == CORE_ENGINE_PION);
    core_mode_state s = kept(d);
    assert(s.pending == 1 && s.crash_streak == k && strcmp(s.pending_ver, build) == 0 && s.fallback_ver[0] == '\0');
  }
  assert(core_mode_decide(d, build, beta, NULL, NULL) == CORE_ENGINE_TS);
  core_mode_state s = kept(d);
  assert(s.pending == 0 && s.crash_streak == 0 && s.pending_pid == 0 && strcmp(s.fallback_ver, build) == 0 &&
         s.fallback_reason == CORE_REASON_CRASH);
}

/* A new process: its choice and watchdog forgotten, the test clock at 0, in front. */
static void new_process(void) {
  core_mode_rt_reset();
  core_mode_rt_test_clock(test_clock);
  core_mode_rt_front(test_front);
  g_now = 0;
  g_front = 1;
  g_front_asks = 0;
  g_exit = CORE_EXIT_UNKNOWN;
  g_exit_pid = 0;
  g_exit_asks = 0;
}

static void test_format(void) {
  core_mode_state s, r;
  core_mode_state_default(&s);
  s.want = CORE_WANT_PION;
  s.pending = 1;
  snprintf(s.fallback_ver, sizeof s.fallback_ver, "8123");
  s.fallback_reason = CORE_REASON_HANG;
  s.notice_shown = 1;
  char buf[256];
  int n = core_mode_format(&s, buf, sizeof buf);
  assert(n > 0);
  snprintf(s.pending_ver, sizeof s.pending_ver, "8124");
  n = core_mode_format(&s, buf, sizeof buf);
  assert(strcmp(buf, "want=pion\npending=1\npending_ver=8124\npending_pid=0\ncrash_streak=0\nfallback_ver=8123\n"
                    "fallback_reason=hang\nnotice_shown=1\n") == 0);
  assert(core_mode_parse(buf, (size_t)n, &r) == 0);
  assert(r.want == CORE_WANT_PION && r.pending == 1 && strcmp(r.fallback_ver, "8123") == 0 &&
         strcmp(r.pending_ver, "8124") == 0 && r.fallback_reason == CORE_REASON_HANG && r.notice_shown == 1 &&
         r.pending_pid == 0 && r.crash_streak == 0);
  /* the process that left `pending` and the count, kept and read back (the largest of each) */
  s.pending_pid = INT64_MAX;
  s.crash_streak = CORE_MODE_STREAK_MAX;
  n = core_mode_format(&s, buf, sizeof buf);
  assert(n > 0 && strstr(buf, "\npending_pid=9223372036854775807\ncrash_streak=99\n") != NULL);
  assert(core_mode_parse(buf, (size_t)n, &r) == 0);
  assert(r.pending_pid == INT64_MAX && r.crash_streak == CORE_MODE_STREAK_MAX);
  s.pending_pid = 4242;
  s.crash_streak = 2;
  n = core_mode_format(&s, buf, sizeof buf);
  assert(core_mode_parse(buf, (size_t)n, &r) == 0 && r.pending_pid == 4242 && r.crash_streak == 2);
  /* (neither is written where it is not one: a negative pid, a count past its most) */
  s.pending_pid = -1;
  assert(core_mode_format(&s, buf, sizeof buf) == -1);
  s.pending_pid = 4242;
  s.crash_streak = CORE_MODE_STREAK_MAX + 1;
  assert(core_mode_format(&s, buf, sizeof buf) == -1);
  s.crash_streak = -1;
  assert(core_mode_format(&s, buf, sizeof buf) == -1);
  s.crash_streak = 2;
  /* a file from before either was kept: read as 0 */
  static const char older[] =
      "want=pion\npending=1\npending_ver=8123\nfallback_ver=\nfallback_reason=none\nnotice_shown=0\n";
  assert(core_mode_parse(older, sizeof older - 1, &r) == 0);
  assert(r.pending == 1 && strcmp(r.pending_ver, "8123") == 0 && r.pending_pid == 0 && r.crash_streak == 0);
  /* (too small a buffer: refused, never cut) */
  assert(core_mode_format(&s, buf, 10) == -1);
  /* keys of a newer build's are read as none; missing keys are the defaults; a last line without its newline */
  static const char newer[] = "want=ts\nfuture_key=whatever\npending=0";
  assert(core_mode_parse(newer, sizeof newer - 1, &r) == 0);
  assert(r.want == CORE_WANT_TS && r.pending == 0 && r.fallback_ver[0] == '\0' && r.fallback_reason == CORE_REASON_NONE);
  /* what this never wrote is refused, the defaults given */
  static const char *bad[] = {"", "want", "want=maybe\n", "pending=2\n", "pending=\n", "notice_shown=yes\n",
                              "fallback_ver=81 23\n", "fallback_ver=../x\n", "fallback_reason=boom\n",
                              "pending_ver=a/b\n", "pending_pid=\n", "pending_pid=-1\n", "pending_pid=+1\n",
                              "pending_pid=12a\n", "pending_pid= 1\n", "pending_pid=9223372036854775808\n",
                              "pending_pid=99999999999999999999\n", "crash_streak=\n", "crash_streak=-1\n",
                              "crash_streak=100\n", "crash_streak=1x\n", "crash_streak=+2\n"};
  for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
    r.want = CORE_WANT_PION;
    assert(core_mode_parse(bad[i], strlen(bad[i]), &r) == -1);
    assert(r.want == CORE_WANT_DEFAULT && r.pending == 0);
  }
  char longer[CORE_MODE_VER_MAX + 32];
  memset(longer, 0, sizeof longer);
  memcpy(longer, "fallback_ver=", 13);
  memset(longer + 13, '7', CORE_MODE_VER_MAX);
  assert(core_mode_parse(longer, strlen(longer), &r) == -1);
  char huge[CORE_MODE_FILE_MAX + 2];
  memset(huge, '\n', sizeof huge);
  assert(core_mode_parse(huge, sizeof huge, &r) == -1);
  /* a state that is not one is never written */
  memset(s.fallback_ver, 'x', sizeof s.fallback_ver);
  assert(core_mode_format(&s, buf, sizeof buf) == -1);
}

static void test_decide(void) {
  int forced = -1;
  /* stable's default: Hermes, nothing written */
  const char *d = fresh_dir();
  assert(core_mode_decide(d, "8123", 0, NULL, &forced) == CORE_ENGINE_TS && forced == 0);
  assert(!file_exists(d));
  /* a beta's default: Pion, `pending` written first */
  assert(core_mode_decide(d, "8123", 1, NULL, &forced) == CORE_ENGINE_PION && forced == 0);
  core_mode_state s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8123") == 0 && s.want == CORE_WANT_DEFAULT && s.fallback_ver[0] == '\0');
  assert(s.pending_pid == core_mode_current_pid() && s.crash_streak == 0);
  /* the process died before healthy, no cause known, three starts in a row: the third falls back for this build
   * (crash), the person to be told */
  die_unknown_to_fallback(d, "8123", 1);
  s = kept(d);
  assert(s.pending == 0 && strcmp(s.fallback_ver, "8123") == 0 && s.fallback_reason == CORE_REASON_CRASH && s.notice_shown == 0);
  assert(s.want == CORE_WANT_DEFAULT);
  /* this build stays on Hermes, and writes nothing */
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);
  /* a new build of a beta tries again */
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8124") == 0 && strcmp(s.fallback_ver, "8123") == 0);
  /* a beta that left `want=default` from the builds that ran Hermes by default: Pion on its next start */
  d = fresh_dir();
  put(d, CORE_WANT_DEFAULT, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_PION);
  /* (stable over the same file: Hermes, a `pending` left behind cleared) */
  assert(core_mode_decide(d, "8124", 0, NULL, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);

  /* switched on by the person (`want=pion`): Pion, `pending` written first */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 1, NULL, &forced) == CORE_ENGINE_PION && forced == 0);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8123") == 0 && s.want == CORE_WANT_PION && s.fallback_ver[0] == '\0');
  /* the process died before healthy (three in a row): falls back for this build (crash), the switch back to the
   * channel's default, shown off for this build, person to be told */
  die_unknown_to_fallback(d, "8123", 1);
  s = kept(d);
  assert(s.pending == 0 && strcmp(s.fallback_ver, "8123") == 0 && s.fallback_reason == CORE_REASON_CRASH && s.notice_shown == 0);
  assert(s.want == CORE_WANT_DEFAULT);
  /* this build stays on Hermes, writing nothing; a beta's newer build tries Pion again */
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8124") == 0 && s.crash_streak == 0);

  /* 8123's Pion core died, then the app was updated to 8124 before it started again: 8124 tries, never blamed */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 1, "", CORE_REASON_NONE, 0);
  {
    core_mode_state p = kept(d);
    snprintf(p.pending_ver, sizeof p.pending_ver, "8123");
    assert(core_mode_store(d, &p) == 0);
  }
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8124") == 0 && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE);
  /* (a `pending` kept before its build was: taken as this build's, counted) */
  d = fresh_dir();
  put_raw(d, "want=pion\npending=1\nfallback_ver=\nfallback_reason=none\nnotice_shown=0\n");
  die_unknown_to_fallback(d, "8124", 1);
  /* (a stale `pending` with a count of another build's: this build's count starts at nothing) */
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 77, 2);
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8124") == 0 && s.crash_streak == 0 &&
         s.pending_pid == core_mode_current_pid());

  /* stable opted in (`want=pion`): Pion; its crash puts the switch back to stable's default (off), and a new build
   * stays off */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 0, NULL, NULL) == CORE_ENGINE_PION);
  die_unknown_to_fallback(d, "8123", 0);
  s = kept(d);
  assert(s.want == CORE_WANT_DEFAULT && s.fallback_reason == CORE_REASON_CRASH && strcmp(s.fallback_ver, "8123") == 0);
  assert(core_mode_decide(d, "8124", 0, NULL, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);
  /* switched off on a beta: Hermes */
  d = fresh_dir();
  put(d, CORE_WANT_TS, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);

  /* STILLFAIL_CORE_RUNTIME decides alone and writes nothing, even over a fallback or a `pending` */
  d = fresh_dir();
  put(d, CORE_WANT_DEFAULT, 1, "8123", CORE_REASON_HANG, 0);
  assert(core_mode_decide(d, "8123", 1, "pion", &forced) == CORE_ENGINE_PION && forced == 1);
  assert(core_mode_decide(d, "8123", 1, "ts", &forced) == CORE_ENGINE_TS && forced == 1);
  s = kept(d);
  assert(s.pending == 1 && s.fallback_reason == CORE_REASON_HANG);
  assert(core_mode_decide(d, "8124", 0, "pion", NULL) == CORE_ENGINE_PION);
  /* (anything else is no override) */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 1, "", &forced) == CORE_ENGINE_PION && forced == 0);

  /* a file this did not write: Hermes this time, the defaults kept in its place, then the default (a beta's Pion) */
  d = fresh_dir();
  put_raw(d, "garbage without equals\n");
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  s = kept(d);
  assert(s.want == CORE_WANT_DEFAULT && s.pending == 0);
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_PION);

  /* no directory, no build, a build's name that cannot be kept: Hermes */
  assert(core_mode_decide(NULL, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  d = fresh_dir();
  assert(core_mode_decide(d, NULL, 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(core_mode_decide(d, "", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(core_mode_decide(d, "8 123", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(!file_exists(d));

  /* a directory that refuses writes: `pending` cannot be kept, so Hermes (never a Pion core no crash would be seen of) */
  {
    d = fresh_dir();
    put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
    refuse_writes(d);
    assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
    allow_writes(d);
    assert(kept(d).pending == 0);
    /* (a missing directory is the same) */
    char gone[600];
    snprintf(gone, sizeof gone, "%s/missing/core", g_base);
    assert(core_mode_decide(gone, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  }
}

static void test_watchdog(void) {
  /* 8 s with no `boot_ready` while in front: a hang, this build falls back */
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_rt_engine() == CORE_ENGINE_PION);
  assert(core_mode_rt_tick(0) == -1); /* (nothing armed yet) */
  g_now = 100;
  core_mode_rt_pion_started(1);
  g_now = 8099;
  assert(core_mode_rt_tick(g_now) == 8100);
  assert(kept(d).pending == 1);
  g_now = 8100;
  assert(core_mode_rt_tick(g_now) == -1);
  core_mode_state s = kept(d);
  assert(s.pending == 0 && s.fallback_reason == CORE_REASON_HANG && strcmp(s.fallback_ver, "8123") == 0 && s.notice_shown == 0);
  /* (said once: a late boot_ready, fatal or stop changes nothing) */
  core_mode_rt_boot_ready();
  core_mode_rt_fatal();
  core_mode_rt_stopped();
  assert(kept(d).fallback_reason == CORE_REASON_HANG);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);

  /* only the time in front counts: in front 1 s, behind past the 8 s (none of it counted), back in front just before
   * them, no hang till 8 s in front all told, and a boot_ready then is healthy */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 1000;
  assert(core_mode_rt_tick(g_now) == 2000);
  g_front = 0;
  g_now = 2000;
  assert(core_mode_rt_tick(g_now) == 2000 + CORE_MODE_BEHIND_LOOK_MS);
  for (g_now = 6000; g_now < 7900; g_now += CORE_MODE_BEHIND_LOOK_MS) assert(core_mode_rt_tick(g_now) == g_now + CORE_MODE_BEHIND_LOOK_MS);
  g_front = 1;
  g_now = 7900;
  assert(core_mode_rt_tick(g_now) == 8900);
  g_now = 8100;
  assert(core_mode_rt_tick(g_now) == 9100);
  assert(kept(d).pending == 1 && kept(d).fallback_reason == CORE_REASON_NONE);
  g_now = 9000;
  core_mode_rt_boot_ready();
  assert(core_mode_rt_tick(19000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.fallback_reason == CORE_REASON_NONE);

  /* behind with 50 ms of the budget left: looked at again at the pace for behind, never every few ms */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  for (g_now = 1000; g_now < 7950; g_now += 1000) assert(core_mode_rt_tick(g_now) == g_now + 1000);
  assert(core_mode_rt_tick(7950) == 7950 + 50);
  g_front = 0;
  assert(core_mode_rt_tick(8000) == 8000 + CORE_MODE_BEHIND_LOOK_MS);
  assert(core_mode_rt_tick(12000) == 12000 + CORE_MODE_BEHIND_LOOK_MS);
  g_front = 1;
  assert(core_mode_rt_tick(16000) == 16050);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_tick(16050) == -1);
  assert(kept(d).fallback_reason == CORE_REASON_HANG);
  g_front = 1;

  /* ...and with nothing said, 8 s in front all told is a hang (1 s, then 7 more after the time behind) */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(1000) == 2000);
  g_front = 0;
  assert(core_mode_rt_tick(2000) == 6000);
  g_front = 1;
  assert(core_mode_rt_tick(6000) == 7000);
  for (g_now = 7000; g_now < 13000; g_now += 1000) assert(core_mode_rt_tick(g_now) == g_now + 1000);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_tick(13000) == -1);
  assert(kept(d).fallback_reason == CORE_REASON_HANG);

  /* healthy, but the file cannot be written then: nothing taken for kept, tried again, kept once it can be; a fatal
   * after health falls back no more */
  {
    new_process();
    d = fresh_dir();
    put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    core_mode_rt_pion_started(1);
    g_now = 1000;
    core_mode_rt_boot_ready();
    refuse_writes(d);
    assert(core_mode_rt_tick(11000) == 11000 + CORE_MODE_COMMIT_AGAIN_MS);
    assert(kept(d).pending == 1);
    core_mode_rt_fatal();
    assert(kept(d).fallback_reason == CORE_REASON_NONE);
    allow_writes(d);
    assert(core_mode_rt_tick(11000 + CORE_MODE_COMMIT_AGAIN_MS) == -1);
    assert(kept(d).pending == 0);
    new_process();
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

    /* ...and a clean stop before it could be kept clears `pending` itself: the next start is no crash */
    new_process();
    d = fresh_dir();
    put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    core_mode_rt_pion_started(1);
    g_now = 1000;
    core_mode_rt_boot_ready();
    refuse_writes(d);
    assert(core_mode_rt_tick(11000) == 11000 + CORE_MODE_COMMIT_AGAIN_MS);
    allow_writes(d);
    core_mode_rt_stopped();
    assert(kept(d).pending == 0);
    new_process();
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    assert(kept(d).fallback_reason == CORE_REASON_NONE);
  }

  /* boot_ready, then 3 s alive (`CORE_MODE_HEALTHY_MS`, 2999 ms not yet): healthy, `pending` and an older build's
   * fallback cleared */
  assert(CORE_MODE_HEALTHY_MS == 3000);
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "8122", CORE_REASON_CRASH, 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 3000;
  core_mode_rt_boot_ready();
  assert(core_mode_rt_tick(5999) == 6000);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_tick(6000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE);
  /* (healthy: a later fatal or a hang falls back no more) */
  core_mode_rt_fatal();
  assert(kept(d).fallback_ver[0] == '\0');
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

  /* `fatal` before healthy: falls back at once (fatal), the switch turned on back to (stable's) default, off */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 2000;
  core_mode_rt_boot_ready();
  core_mode_rt_fatal();
  s = kept(d);
  assert(s.pending == 0 && s.fallback_reason == CORE_REASON_FATAL && s.want == CORE_WANT_DEFAULT);
  assert(core_mode_rt_tick(20000) == -1);
  assert(kept(d).fallback_reason == CORE_REASON_FATAL);

  /* a push's core (not the app's: nothing armed) stopped cleanly: no fallback after, however long it ran */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  assert(core_mode_rt_tick(60000) == -1);
  core_mode_rt_stopped();
  assert(kept(d).pending == 0);
  /* started again in the same process (another push): `pending` kept again, cleared again */
  core_mode_rt_pion_started(0);
  assert(kept(d).pending == 1);
  core_mode_rt_stopped();
  assert(kept(d).pending == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  /* ...and one killed in its push (no stop), cause unknown: counted, the third in a row falls back */
  core_mode_rt_pion_started(0);
  for (int k = 1; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT; k++) {
    new_process();
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    assert(kept(d).crash_streak == k && kept(d).pending == 1);
  }
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH);

  /* long-lived background core (AdbShare/LiveWatch): once background_ready fires, OS kill does not fall back,
   * while a subsequent fatal still falls back and foreground start still re-arms pending + hang watchdog */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  assert(kept(d).pending == 1);
  core_mode_rt_background_ready();
  assert(kept(d).pending == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  core_mode_rt_background_ready();
  assert(kept(d).pending == 0);
  core_mode_rt_fatal();
  assert(kept(d).fallback_reason == CORE_REASON_FATAL);

  /* the app's quick exit before boot_ready: stopped cleanly, no hang counted after */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 1000;
  core_mode_rt_stopped();
  assert(core_mode_rt_tick(9000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.fallback_ver[0] == '\0');

  /* boot_ready said before the app's start was seen: counted from the start */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_boot_ready();
  g_now = 500;
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(3499) == 3500);
  assert(core_mode_rt_tick(3500) == -1);
  assert(kept(d).pending == 0);

  /* Hermes chosen: nothing watched, nothing written */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  core_mode_rt_pion_started(1);
  core_mode_rt_fatal();
  assert(core_mode_rt_tick(100000) == -1);
  assert(!file_exists(d));
  /* (chosen once a process: a later choice answers the first's) */
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);

  /* the environment's choice: nothing kept of what happens to it */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, "pion") == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(100000) == -1);
  core_mode_rt_fatal();
  assert(!file_exists(d));
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_FORCED));
}

static void test_switch(void) {
  /* opted in (`want=pion`), on and running Pion */
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON));
  char buf[128];
  assert(core_mode_rt_fallback(buf, sizeof buf) == 0 && buf[0] == '\0');
  /* turned off: kept, shown off, this process still Pion's until it starts again */
  assert(core_mode_rt_set(0) == 0);
  assert(kept(d).want == CORE_WANT_TS && kept(d).pending == 1);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);

  /* fallen back: shown with its notice once, its reason and build said; the notice seen, kept so */
  new_process();
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 0, CORE_MODE_UNVERIFIED_CRASH_LIMIT - 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE));
  assert(core_mode_rt_fallback(buf, sizeof buf) > 0);
  assert(strcmp(buf, "{\"reason\":\"crash\",\"build\":\"8123\"}") == 0);
  assert(core_mode_rt_fallback(buf, 8) == 0 && buf[0] == '\0');
  core_mode_rt_notice_seen();
  assert(kept(d).notice_shown == 1);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK));
  /* turned on again by hand: this build tried again at the next start (a beta's on is its default) */
  assert(core_mode_rt_set(1) == 0);
  core_mode_state s = kept(d);
  assert(s.want == CORE_WANT_DEFAULT && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE);
  assert(s.crash_streak == 0);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ON));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

  /* a beta on by default, shown on; switched off */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON));
  assert(core_mode_rt_set(0) == 0);
  assert(kept(d).want == CORE_WANT_TS);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  /* stable off by default; switched on */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  assert(core_mode_rt_set(1) == 0);
  assert(kept(d).want == CORE_WANT_PION);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ON));

  /* a kept file that cannot be read: the switch is not written over it */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  put_raw(d, "want=sometimes\n");
  assert(core_mode_rt_set(1) == -1);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  core_mode_rt_notice_seen();
  char raw[64] = {0};
  char p[600];
  snprintf(p, sizeof p, "%s/%s", d, CORE_MODE_FILE);
  FILE *f = fopen(p, "rb");
  assert(f && fread(raw, 1, sizeof raw - 1, f) > 0);
  fclose(f);
  assert(strcmp(raw, "want=sometimes\n") == 0);

  /* nothing chosen yet: supported, and nothing else said */
  core_mode_rt_reset();
  assert(core_mode_rt_engine() == -1);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  assert(core_mode_rt_set(1) == -1);
}

/* Switched off within the 3 s, the process swiped away before healthy, Hermes the next start, switched on again: the
 * start after runs the Pion core, no crash read into the `pending` the first left. */
static void test_off_killed_on(void) {
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 2000;
  core_mode_rt_boot_ready();
  g_now = 5000;
  assert(core_mode_rt_set(0) == 0);
  assert(kept(d).pending == 1); /* (its own Pion core still running, not yet healthy) */
  /* (swiped away: no tick, no stop) */
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  core_mode_state s = kept(d);
  assert(s.pending == 0 && s.fallback_ver[0] == '\0' && s.want == CORE_WANT_TS);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  assert(core_mode_rt_set(1) == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE && s.pending == 1);

  /* ...and a `pending` that was left where the switch is turned on by hand in a Hermes process: cleared then too */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_TS, 1, "", CORE_REASON_NONE, 0);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);
  /* (one left behind decide's back, by another process of the app as this one ran Hermes) */
  put(d, CORE_WANT_TS, 1, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_set(1) == 0 && kept(d).pending == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

  /* a Pion core that fell back as it ran (a hang, then a late boot_ready): its process runs on with Pion, so it says
   * no notice (no toast while Pion runs); the next process, on Hermes, does */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(8000) == -1);
  core_mode_rt_boot_ready();
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_FELL_BACK));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE));
}

/* iOS's prewarmed launch (`ActivePrewarm=1`, `defer_pending`): Pion chosen with no `pending` written, so a prewarmed
 * process the system takes away unseen is no crash; once its core starts (the app in front, or a push) it is watched
 * as any; a crash left by the process before still falls back. */
static void test_prewarm(void) {
  /* taken away before any core started: nothing kept, the next start runs Pion */
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  assert(kept(d).pending == 0);
  assert(core_mode_rt_status() & CORE_MODE_ACTIVE_PION);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).pending == 1 && kept(d).fallback_ver[0] == '\0');

  /* brought to the front, its core started, killed before healthy: the next start falls back */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  assert(kept(d).pending == 0);
  core_mode_rt_foreground_enter();
  core_mode_rt_pion_started(1);
  core_mode_state s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8123") == 0 && s.crash_streak == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).crash_streak == 1);

  /* ...its core started by a push instead (no front): kept pending the same, cleared as it answers */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  assert(kept(d).pending == 1);
  core_mode_rt_background_ready();
  assert(kept(d).pending == 0);

  /* ...healthy in front: kept so */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  core_mode_rt_foreground_enter();
  core_mode_rt_pion_started(1);
  g_now = 1000;
  core_mode_rt_boot_ready();
  assert(core_mode_rt_tick(11000) == -1);
  assert(kept(d).pending == 0 && kept(d).fallback_ver[0] == '\0');

  /* the process before was the last of the count: a prewarmed one falls back all the same */
  new_process();
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "", 0, CORE_MODE_UNVERIFIED_CRASH_LIMIT - 1);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_TS);
  s = kept(d);
  assert(s.fallback_reason == CORE_REASON_CRASH && strcmp(s.fallback_ver, "8123") == 0 && s.pending == 0);

  /* the switch off (stable's default): Hermes, as without it */
  new_process();
  d = fresh_dir();
  assert(core_mode_decide_ex(d, "8123", 0, NULL, NULL, 1) == CORE_ENGINE_TS);
  assert(!file_exists(d));
  /* a beta's default: Pion, its `pending` not written yet */
  assert(core_mode_decide_ex(d, "8123", 1, NULL, NULL, 1) == CORE_ENGINE_PION);
  assert(!file_exists(d) || kept(d).pending == 0);
}

/* Read-only preview (`core_mode_peek`): matches `core_mode_decide` without writing or mutating `<dir>/core_mode`. */
static void test_peek(void) {
  /* env overrides without touching disk */
  const char *d = fresh_dir();
  assert(core_mode_peek(NULL, NULL, 1, "pion") == CORE_ENGINE_PION);
  assert(core_mode_peek(NULL, NULL, 1, "ts") == CORE_ENGINE_TS);
  /* missing file: default follows channel (beta Pion, stable Hermes), nothing created */
  assert(core_mode_peek(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_peek(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  assert(!file_exists(d));
  /* corrupt file: Hermes, corrupt file left untouched */
  put_raw(d, "not-a-valid-file\n");
  assert(core_mode_peek(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  core_mode_state tmp;
  assert(core_mode_load(d, &tmp) == -1);
  /* want=pion, pending=0: Pion, pending remains 0 on disk */
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_peek(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).pending == 0);
  /* want=pion, pending=1 for same build, the last of the count: Hermes, pending=1 and want=pion untouched (no
   * fallback written) */
  core_mode_state p;
  core_mode_state_default(&p);
  p.want = CORE_WANT_PION;
  p.pending = 1;
  p.crash_streak = CORE_MODE_UNVERIFIED_CRASH_LIMIT - 1;
  snprintf(p.pending_ver, sizeof p.pending_ver, "8123");
  assert(core_mode_store(d, &p) == 0);
  assert(core_mode_peek(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  core_mode_state after = kept(d);
  assert(after.want == CORE_WANT_PION && after.pending == 1 && strcmp(after.pending_ver, "8123") == 0 &&
         after.fallback_reason == CORE_REASON_NONE && after.fallback_ver[0] == '\0');
  /* stale pending from an older build: Pion, file untouched */
  assert(core_mode_peek(d, "8124", 1, NULL) == CORE_ENGINE_PION);
  assert(strcmp(kept(d).pending_ver, "8123") == 0);
  /* want=pion, fallback_ver matches build: Hermes */
  put(d, CORE_WANT_PION, 0, "8123", CORE_REASON_FATAL, 0);
  assert(core_mode_peek(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(core_mode_peek(d, "8124", 1, NULL) == CORE_ENGINE_PION);
  /* want=ts with leftover pending=1: Hermes, pending left untouched */
  put(d, CORE_WANT_TS, 1, "", CORE_REASON_NONE, 0);
  assert(core_mode_peek(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 1);
}

/* `<dir>`'s `pending=1` as if another process (`pid`) had left it: every test runs in one process, which is never
 * asked of itself. */
static void left_by(const char *dir, int64_t pid) {
  core_mode_state s = kept(dir);
  assert(s.pending == 1);
  s.pending_pid = pid;
  assert(core_mode_store(dir, &s) == 0);
}

/* A new process that asks the system how the last one ended (`g_exit`). */
static void new_process_asking(core_mode_prev_exit ex) {
  new_process();
  g_exit = ex;
  core_mode_rt_prev_exit(test_prev_exit);
}

/* How the last process ended, as the system says: a clean end never falls back nor counts, a confirmed crash falls
 * back at once, one with no cause known counts (three in a row fall back), health or a clean stop clears the count. */
static void test_prev_exit_kinds(void) {
  /* the Android report: swiped away (or force-stopped) before healthy again and again: Pion every time */
  new_process_asking(CORE_EXIT_CLEAN);
  const char *d = fresh_dir();
  put(d, CORE_WANT_DEFAULT, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(g_exit_asks == 0); /* (nothing left to ask of) */
  core_mode_rt_pion_started(1);
  for (int k = 0; k < 5; k++) {
    left_by(d, 1000 + k);
    new_process_asking(CORE_EXIT_CLEAN);
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    assert(g_exit_asks == 1 && g_exit_pid == 1000 + k);
    core_mode_state s = kept(d);
    assert(s.pending == 1 && s.crash_streak == 0 && s.pending_pid == core_mode_current_pid() && s.fallback_ver[0] == '\0');
    core_mode_rt_pion_started(1);
  }

  /* a crash the system confirms: falls back at the first */
  left_by(d, 2000);
  new_process_asking(CORE_EXIT_CRASH);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(g_exit_pid == 2000);
  core_mode_state s = kept(d);
  assert(s.pending == 0 && s.crash_streak == 0 && s.pending_pid == 0 && strcmp(s.fallback_ver, "8123") == 0 &&
         s.fallback_reason == CORE_REASON_CRASH);

  /* no cause known (asked, or nobody to ask): two in a row run Pion, the third falls back */
  new_process_asking(CORE_EXIT_UNKNOWN);
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  for (int k = 1; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT; k++) {
    left_by(d, 3000 + k);
    new_process_asking(CORE_EXIT_UNKNOWN);
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    assert(g_exit_asks == 1 && kept(d).crash_streak == k);
  }
  left_by(d, 3100);
  new_process_asking(CORE_EXIT_UNKNOWN);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH && strcmp(kept(d).fallback_ver, "8123") == 0);
  /* (an answer that is none of the three: no cause known) */
  new_process();
  g_exit = (core_mode_prev_exit)7;
  core_mode_rt_prev_exit(test_prev_exit);
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 3200, 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(g_exit_asks == 1 && kept(d).crash_streak == 2);

  /* two unknown, then healthy (3 s after boot_ready): the count cleared, two more run Pion again */
  new_process();
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 0, 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).crash_streak == 2);
  core_mode_rt_pion_started(1);
  g_now = 1000;
  core_mode_rt_boot_ready();
  assert(core_mode_rt_tick(3999) == 4000);
  assert(kept(d).crash_streak == 2 && kept(d).pending == 1);
  assert(core_mode_rt_tick(4000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.crash_streak == 0 && s.pending_pid == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).crash_streak == 1);

  /* ...or a clean stop: the count cleared the same */
  core_mode_rt_pion_started(0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).crash_streak == 2);
  core_mode_rt_pion_started(0);
  core_mode_rt_stopped();
  s = kept(d);
  assert(s.pending == 0 && s.crash_streak == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(kept(d).crash_streak == 0);

  /* never asked where there is nothing of this build's to ask of: no `pending`, another build's, no process kept */
  new_process_asking(CORE_EXIT_CRASH);
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8122", 4000, 2);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(g_exit_asks == 0 && kept(d).crash_streak == 0);
  new_process_asking(CORE_EXIT_CRASH);
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 0, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(g_exit_asks == 0 && kept(d).crash_streak == 1);
  /* (nor where the environment chose) */
  new_process_asking(CORE_EXIT_CRASH);
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 4100, 0);
  assert(core_mode_rt_choose(d, "8123", 1, "pion") == CORE_ENGINE_PION);
  assert(g_exit_asks == 0 && kept(d).pending_pid == 4100);

  /* `core_mode_decide_full` asks the same with no process of its own */
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 4200, 2);
  g_exit = CORE_EXIT_CLEAN;
  g_exit_asks = 0;
  assert(core_mode_decide_full(d, "8123", 1, NULL, NULL, 0, 1, test_prev_exit) == CORE_ENGINE_PION);
  assert(g_exit_asks == 1 && g_exit_pid == 4200 && kept(d).crash_streak == 0);
  left_by(d, 4201);
  g_exit = CORE_EXIT_CRASH;
  assert(core_mode_decide_full(d, "8123", 1, NULL, NULL, 0, 1, test_prev_exit) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH);
  /* (a crash confirmed is kept even where Pion may not be chosen; one unconfirmed, below the count, writes nothing) */
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 4300, 0);
  g_exit = CORE_EXIT_UNKNOWN;
  assert(core_mode_decide_full(d, "8123", 1, NULL, NULL, 0, 0, test_prev_exit) == CORE_ENGINE_TS);
  s = kept(d);
  assert(s.pending == 1 && s.crash_streak == 0 && s.pending_pid == 4300 && s.fallback_ver[0] == '\0');
  g_exit = CORE_EXIT_CRASH;
  assert(core_mode_decide_full(d, "8123", 1, NULL, NULL, 0, 0, test_prev_exit) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH);
  new_process();
}

/* A switch turned on that falls back goes back to the channel's default: a beta's build that fell runs Hermes (shown
 * off), its next build tries Pion again; stable's stays Hermes on the next build too. */
static void test_fallback_to_default(void) {
  new_process_asking(CORE_EXIT_CRASH);
  const char *d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 5000, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).want == CORE_WANT_DEFAULT);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  new_process();
  assert(core_mode_rt_choose(d, "8124", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON));

  new_process_asking(CORE_EXIT_CRASH);
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 5100, 0);
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  assert(kept(d).want == CORE_WANT_DEFAULT);
  new_process();
  assert(core_mode_rt_choose(d, "8124", 0, NULL) == CORE_ENGINE_TS);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  /* (turned on again on stable: kept as on, the next start runs Pion) */
  assert(core_mode_rt_set(1) == 0 && kept(d).want == CORE_WANT_PION);
  new_process();
  assert(core_mode_rt_choose(d, "8124", 0, NULL) == CORE_ENGINE_PION);
  new_process();
}

/* iOS's prewarm (`defer_pending`) over a `pending` with no cause known: nothing written as it is chosen, so one taken
 * away unseen counts nothing twice; the count is written with its own `pending` as its core first starts. */
static void test_prewarm_streak(void) {
  new_process();
  const char *d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 6000, 1);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  core_mode_state s = kept(d);
  assert(s.pending == 1 && s.pending_pid == 6000 && s.crash_streak == 1);
  /* (taken away unseen, again and again: the same count each time) */
  for (int k = 0; k < 3; k++) {
    new_process();
    assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
    s = kept(d);
    assert(s.pending_pid == 6000 && s.crash_streak == 1);
  }
  /* brought to the front: its `pending` written with the count, once */
  core_mode_rt_foreground_enter();
  s = kept(d);
  assert(s.pending == 1 && s.pending_pid == core_mode_current_pid() && s.crash_streak == 2);
  core_mode_rt_pion_started(1);
  assert(kept(d).crash_streak == 2);
  /* killed before healthy: the third falls back */
  left_by(d, 6001);
  new_process();
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH);

  /* started by a push instead: written as it starts; answered, cleared; the app in front after keeps none of it */
  new_process();
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 6100, 1);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  assert(kept(d).crash_streak == 2);
  core_mode_rt_background_ready();
  assert(kept(d).pending == 0 && kept(d).crash_streak == 0);
  core_mode_rt_foreground_enter();
  assert(kept(d).pending == 1 && kept(d).crash_streak == 0);

  /* a clean end of the one before: written with none */
  new_process_asking(CORE_EXIT_CLEAN);
  d = fresh_dir();
  put_pend(d, CORE_WANT_PION, "8123", 6200, 2);
  assert(core_mode_rt_choose_ex(d, "8123", 1, NULL, 1) == CORE_ENGINE_PION);
  assert(kept(d).crash_streak == 2);
  core_mode_rt_pion_started(1);
  s = kept(d);
  assert(s.crash_streak == 0 && s.pending_pid == core_mode_current_pid());
  new_process();
}

/* `core_mode_peek` says what `core_mode_decide` (no cause known) chooses, at every count. */
static void test_peek_matches(void) {
  for (int k = 0; k < CORE_MODE_UNVERIFIED_CRASH_LIMIT + 1 && k <= CORE_MODE_STREAK_MAX; k++) {
    for (int stale = 0; stale < 2; stale++) {
      const char *d = fresh_dir();
      put_pend(d, CORE_WANT_PION, stale ? "8122" : "8123", 7000, k);
      core_engine peeked = core_mode_peek(d, "8123", 1, NULL);
      assert(kept(d).crash_streak == k); /* (read alone) */
      assert(core_mode_decide_opts(d, "8123", 1, NULL, NULL, 0, 1) == peeked);
      assert(peeked == (!stale && k + 1 >= CORE_MODE_UNVERIFIED_CRASH_LIMIT ? CORE_ENGINE_TS : CORE_ENGINE_PION));
    }
  }
}

/* The watchdog's own thread: started as the app's core starts, stopped and joined (no test clock). */
static void test_thread(void) {
  core_mode_rt_reset();
  core_mode_rt_test_clock(NULL);
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  core_mode_rt_boot_ready();
  core_mode_rt_reset();
  /* (neither 8 s nor 3 s passed: nothing said) */
  core_mode_state s = kept(d);
  assert(s.fallback_ver[0] == '\0');
  /* done (a fatal here): the thread goes of itself, detached, and the reset after joins nothing */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  core_mode_rt_fatal();
  for (;;) {
    core_mode_lock();
    int up = R.thread_up;
    core_mode_unlock();
    if (!up) break;
    test_yield();
  }
  assert(kept(d).fallback_reason == CORE_REASON_FATAL);
  core_mode_rt_reset();
}

int main(void) {
#ifdef _WIN32
  char tmp[MAX_PATH];
  DWORD tn = GetTempPathA(sizeof tmp, tmp);
  assert(tn > 0 && tn < sizeof tmp);
  snprintf(g_base, sizeof g_base, "%score-mode-test-%lu-%llu", tmp, (unsigned long)GetCurrentProcessId(),
           (unsigned long long)GetTickCount64());
  assert(test_mkdir(g_base) == 0);
#else
  const char *tmp = getenv("TMPDIR");
  snprintf(g_base, sizeof g_base, "%s/core-mode-test-XXXXXX", tmp && *tmp ? tmp : "/tmp");
  assert(mkdtemp(g_base) != NULL);
#endif
  test_format();
  test_decide();
  test_watchdog();
  test_switch();
  test_off_killed_on();
  test_prewarm();
  test_peek();
  test_prev_exit_kinds();
  test_fallback_to_default();
  test_prewarm_streak();
  test_peek_matches();
  test_thread();
  core_mode_rt_reset();
  char rm[400];
#ifdef _WIN32
  snprintf(rm, sizeof rm, "rmdir /s /q \"%s\"", g_base);
#else
  snprintf(rm, sizeof rm, "rm -rf '%s'", g_base);
#endif
  assert(system(rm) == 0);
  printf("core_mode_switch_test: all cases passed\n");
  return 0;
}
