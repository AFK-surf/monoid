/* Which core a still.fail app carrying both runs on macOS, iOS, Linux and Windows (`STILLFAIL_CORE=dual`,
 * `pion/app/packages/stillfail_host_dual`), and every `core_api.h` call of the app to it: as `stillfail_host_android.c`
 * is Android's. The Pion core (`pion/client-core`, `core_pion.c`'s `mb_core_*`) and the Hermes one
 * (`client/hermes-host/{apple_core.mm,linux_core.c,win_core.c}` built `-DSTILLFAIL_CORE_DUAL`, its names
 * `hermes_mb_core_*`) are linked in one program; one of them runs a process, chosen once, before either starts, by
 * `pion/app/native/core_mode_switch.h` (the person's switch in 设置 › 实验性功能, a build that fell back to Hermes,
 * `STILLFAIL_CORE_RUNTIME`), and kept for the process:
 *
 *   - over Hermes, Pion stays single-threaded (`pion_enter_mt` never called, `core_runtime` never attached), as
 *     `STILLFAIL_CORE=ts` keeps it, and every call goes to `hermes_mb_core_*`;
 *   - over Pion, `pion_enter_mt` runs once before `main()` and any package's `init_consts()`
 *     (`stillfail_host_glue.c`'s constructor via a read-only `stillfail_host_dual_pre_init` peek, with
 *     `stillfail_host_dual_pion_ready` idempotent for MT and binding `mb_core_attach_pion_runtime` at attach), so
 *     mutable `!Send` package globals read by the core worker thread are immortalized (Pion SPEC §4.2 contract (5)),
 *     and what happens to the core is told to the switch: started by the app (a `boot_ready` or 8 s in front is a
 *     hang), `fatal`, a clean stop. iOS's start and stop go through
 *     `stillfail_host_pushed_apple.m`, which takes a silent push's core and tells the switch itself.
 *
 * Both cores keep their files in one directory (Apple's `stillfail_host_apple_data_dir`, the Hermes core's own
 * elsewhere: `hermes_mb_core_data_dir`, where `ts` apps keep them), where the switch is kept too, so turning it changes
 * which core reads them and nothing else. The app's `host_tell` answers the switch here (`core_mode_*`), hears the UI's
 * `boot_ready` and hands it on to the platform's own (the updater's health on macOS, Windows and Linux); `host_detail`
 * answers `core_mode_fallback`.
 *
 * What each platform says of itself (this build's name, its channel, whether the app is in front) is below, the rest
 * pure C on the system's headers. `stillfail_host_dual_test.c` builds this file with `STILLFAIL_HOST_DUAL_TEST` over
 * stand-in cores and a platform of its own. */
#if !defined(_WIN32) && !defined(_GNU_SOURCE) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <pthread.h>
#include <unistd.h>
#endif

#ifdef __APPLE__
#include <TargetConditionals.h>
#endif

#include "core_api.h"
#include "core_mode_switch.h"

#if defined(__APPLE__) && TARGET_OS_IPHONE && !defined(STILLFAIL_HOST_DUAL_TEST)
#define DUAL_IOS 1
#else
#define DUAL_IOS 0
#endif
#if defined(__linux__) && !defined(STILLFAIL_HOST_DUAL_TEST)
/* (Linux's Hermes core has no screen calls and no media: the app asks the core, as `ts` does) */
#define DUAL_HERMES_SCREEN 0
#else
#define DUAL_HERMES_SCREEN 1
#endif

typedef int64_t (*dual_tell_fn)(const void *what, int64_t what_len, const void *a, int64_t a_len, const void *b,
                                int64_t b_len, int64_t n, int64_t m);
typedef char *(*dual_detail_fn)(const void *what, int64_t what_len);

/* Exported by `libpionrt.a`. */
extern void pion_enter_mt(void);
/* `core_runtime_bridge.c`: binds `core_pion.c`'s driver to the Pion core. */
extern void mb_core_attach_pion_runtime(void);

/* The Hermes core, built `-DSTILLFAIL_CORE_DUAL`. */
extern void hermes_mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message,
                                 void *ctx);
extern void hermes_mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern void hermes_mb_core_stop(void);
#if DUAL_HERMES_SCREEN
extern int hermes_mb_core_screen_ack(double call, double ts);
extern int hermes_mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us);
extern int hermes_mb_core_screen_input(double call, const uint8_t *json, size_t len);
extern void hermes_mb_core_route_media(mb_core_media_fn take);
#endif

#if DUAL_IOS
/* `stillfail_host_pushed_apple.m`: the app's start and stop of the Pion core, which take a silent push's. */
extern void stillfail_host_ios_core_start(const char *data_dir, const char *cloud_origin, int beta,
                                          mb_core_message_fn on_message, void *ctx);
extern void stillfail_host_ios_core_stop(void);
#endif

/* ── What the platform says of itself ── */

/* The directory both cores keep their files (and the switch) in. */
static const char *dual_platform_dir(void);
/* This build's name (malloc'd; NULL none): what the switch keeps a fallback for. */
static char *dual_platform_build(void);
/* Whether the Pion core is this app's default (`core_mode_switch.h`'s `is_beta`): the test channel's (MBUI_BETA=1). */
static int dual_platform_pion_default(void);
/* Whether the app is in front (a hang is counted only then), for the watchdog's thread; NULL: always. */
static core_mode_front_fn dual_platform_front(void);
/* Whether this process was started ahead of the person (iOS's prewarm, `ActivePrewarm=1`): it may be taken away before
 * any core starts, so its `pending` waits for the core's first start (`core_mode_rt_choose_ex`). */
static int dual_platform_prewarm(void);

/* A build's name as kept (`core_mode_switch.h`: letters, digits, `.`, `_`, `-`) from `n` bytes of `text`, its
 * whitespace around it trimmed, into `out`: 1, or 0 where none is there or it is not one (`out` then ""). */
int stillfail_host_dual_build_of(const char *text, size_t n, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  if (!text) return 0;
  size_t a = 0, b = n;
  while (a < b && (text[a] == ' ' || text[a] == '\t' || text[a] == '\r' || text[a] == '\n')) a++;
  while (b > a && (text[b - 1] == ' ' || text[b - 1] == '\t' || text[b - 1] == '\r' || text[b - 1] == '\n')) b--;
  if (a == b || b - a >= cap || b - a >= CORE_MODE_VER_MAX) return 0;
  for (size_t i = a; i < b; i++) {
    char c = text[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '.' || c == '_' ||
          c == '-')) {
      return 0;
    }
  }
  memcpy(out, text + a, b - a);
  out[b - a] = '\0';
  return 1;
}

/* Whether MBUI_BETA as Windows reads it (`mb_win_env`'s UTF-16; NULL: unset) says the test channel: "1" alone, as the
 * other platforms' `dual_env_beta`. */
int stillfail_host_dual_beta_w(const wchar_t *b) { return b && b[0] == L'1' && b[1] == L'\0'; }

/* The first of `said` (its `n` bytes) that is a build's name, else MBUI_BUILD, else "0", malloc'd. */
static char *dual_build_or(const char *said, size_t n) {
  char buf[CORE_MODE_VER_MAX];
  if (!stillfail_host_dual_build_of(said, n, buf, sizeof buf)) {
    const char *env = getenv("MBUI_BUILD");
    if (!env || !stillfail_host_dual_build_of(env, strlen(env), buf, sizeof buf)) snprintf(buf, sizeof buf, "0");
  }
  size_t len = strlen(buf) + 1;
  char *out = (char *)malloc(len);
  if (out) memcpy(out, buf, len);
  return out;
}

#ifndef STILLFAIL_HOST_DUAL_TEST
#if !defined(_WIN32) && !DUAL_IOS
static int dual_env_beta(void) {
  const char *b = getenv("MBUI_BETA");
  return b && strcmp(b, "1") == 0;
}
#endif

#if defined(__APPLE__)
/* `stillfail_host_apple.m`: the core's files, the bundle's CFBundleVersion, and whether the app is active. */
extern const char *stillfail_host_apple_data_dir(void);
extern char *stillfail_host_apple_build(void);
extern int stillfail_host_apple_front(void);

static const char *dual_platform_dir(void) { return stillfail_host_apple_data_dir(); }
static char *dual_platform_build(void) {
  char *said = stillfail_host_apple_build();
  char *out = dual_build_or(said, said ? strlen(said) : 0);
  free(said);
  return out;
}
#if TARGET_OS_IPHONE
/* (iOS: the Pion core is every channel's default, TestFlight's and the App Store's alike; a build whose Pion core
 * crashes, hangs or says `fatal` falls back to Hermes as the switch keeps it) */
static int dual_platform_pion_default(void) { return 1; }
#else
static int dual_platform_pion_default(void) { return dual_env_beta(); }
#endif
static core_mode_front_fn dual_platform_front(void) { return stillfail_host_apple_front; }
#if TARGET_OS_IPHONE
static int dual_platform_prewarm(void) {
  const char *p = getenv("ActivePrewarm");
  return p && strcmp(p, "1") == 0;
}
#else
static int dual_platform_prewarm(void) { return 0; }
#endif

#elif defined(_WIN32)
/* invar's Windows host (`win_life.h`): the app's own environment (its resources' RCDATA MBUI_ENV over the process's). */
extern const wchar_t *mb_win_env(const wchar_t *name);
extern const char *hermes_mb_core_data_dir(void);

static const char *dual_platform_dir(void) { return hermes_mb_core_data_dir(); }
static char *dual_platform_build(void) {
  const wchar_t *w = mb_win_env(L"MBUI_BUILD");
  char said[CORE_MODE_VER_MAX * 4] = "";
  int n = w ? WideCharToMultiByte(CP_UTF8, 0, w, -1, said, (int)sizeof said, NULL, NULL) : 0;
  return dual_build_or(said, n > 0 ? (size_t)n - 1 : 0);
}
/* (read before `main()` too, by `stillfail_host_dual_pre_init` from `stillfail_host_glue.c`'s constructor: `mb_win_env`
 * asks the CRT's `_wgetenv`, set up before any `.CRT$XCU` initializer runs, then its own RCDATA through an
 * `INIT_ONCE_STATIC_INIT` once, so whichever initializer asks first reads the same, never an unset one) */
static int dual_platform_pion_default(void) { return stillfail_host_dual_beta_w(mb_win_env(L"MBUI_BETA")); }
/* (the window in front this process's: asked of the system, from any thread) */
static int dual_win_front(void) {
  HWND w = GetForegroundWindow();
  DWORD pid = 0;
  if (w) GetWindowThreadProcessId(w, &pid);
  return pid == GetCurrentProcessId();
}
static core_mode_front_fn dual_platform_front(void) { return dual_win_front; }
static int dual_platform_prewarm(void) { return 0; }

#else
extern const char *hermes_mb_core_data_dir(void);

static const char *dual_platform_dir(void) { return hermes_mb_core_data_dir(); }
/* (the build an installed app is: its slot's VERSION beside the program, `pion/app/linux/install.sh`) */
static char *dual_platform_build(void) {
  char exe[4096], said[CORE_MODE_VER_MAX + 8];
  size_t got = 0;
  ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 16);
  if (n > 0) {
    exe[n] = '\0';
    char *slash = strrchr(exe, '/');
    if (slash) {
      snprintf(slash + 1, sizeof exe - (size_t)(slash + 1 - exe), "VERSION");
      FILE *f = fopen(exe, "rb");
      if (f) {
        got = fread(said, 1, sizeof said, f);
        fclose(f);
      }
    }
  }
  return dual_build_or(said, got);
}
static int dual_platform_pion_default(void) { return dual_env_beta(); }
static core_mode_front_fn dual_platform_front(void) { return NULL; }
static int dual_platform_prewarm(void) { return 0; }
#endif
#endif

/* Whether `len` bytes of what a core said are its `fatal` (DUAL_FATAL), the data directory another process owns
 * (`{"fatal": "data_dir_locked…"}`, DUAL_FATAL_LOCKED), or neither (0). Read within `len` alone. */
#define DUAL_FATAL 1
#define DUAL_FATAL_LOCKED 2
int stillfail_host_dual_fatal_of(const char *json, size_t len) {
  static const char head[] = "{\"fatal\"";
  static const char locked[] = "data_dir_locked";
  if (!json || len < sizeof head - 1 || memcmp(json, head, sizeof head - 1) != 0) return 0;
  size_t at = sizeof head - 1;
  while (at < len && (json[at] == ' ' || json[at] == '\t')) at++;
  if (at >= len || json[at] != ':') return DUAL_FATAL;
  at++;
  while (at < len && (json[at] == ' ' || json[at] == '\t')) at++;
  if (at >= len || json[at] != '"') return DUAL_FATAL;
  at++;
  return len - at >= sizeof locked - 1 && memcmp(json + at, locked, sizeof locked - 1) == 0 ? DUAL_FATAL_LOCKED
                                                                                          : DUAL_FATAL;
}

/* ── The choice ── */

#ifdef _WIN32
static SRWLOCK g_dual_lock = SRWLOCK_INIT;
static void dual_lock(void) { AcquireSRWLockExclusive(&g_dual_lock); }
static void dual_unlock(void) { ReleaseSRWLockExclusive(&g_dual_lock); }
#else
static pthread_mutex_t g_dual_lock = PTHREAD_MUTEX_INITIALIZER;
static void dual_lock(void) { pthread_mutex_lock(&g_dual_lock); }
static void dual_unlock(void) { pthread_mutex_unlock(&g_dual_lock); }
#endif

static int g_dual_pre_init_ran = 0; /* under g_dual_lock */
static int g_dual_mt_entered = 0;  /* under g_dual_lock */
static int g_dual_pion_ready = 0;  /* under g_dual_lock */

/* The engine this process runs: chosen as it is first asked, the first choice kept for the process.
 * STILLFAIL_CORE_RUNTIME (ts, pion) chooses with nothing read. If `stillfail_host_dual_pre_init` already ran before
 * `main()` and skipped `pion_enter_mt()` (e.g. transient lock or `want=ts` at pre-init), `init_consts()` ran
 * single-threaded and this process must keep Hermes without entering Pion MT late or mutating disk state. */
core_engine stillfail_host_dual_engine(void) {
  int e = core_mode_rt_engine();
  if (e >= 0) return (core_engine)e;
  core_mode_rt_front(dual_platform_front());
  int beta = dual_platform_pion_default();
  dual_lock();
  int allow_pion = !(g_dual_pre_init_ran && !g_dual_mt_entered);
  dual_unlock();
  const char *over = getenv("STILLFAIL_CORE_RUNTIME");
  if (over && (strcmp(over, "ts") == 0 || (allow_pion && strcmp(over, "pion") == 0))) {
    return core_mode_rt_choose(NULL, NULL, beta, over);
  }
  char *build = dual_platform_build();
  core_engine chosen =
      core_mode_rt_choose_opts(dual_platform_dir(), build, beta, over, dual_platform_prewarm(), allow_pion);
  free(build);
  if (chosen == CORE_ENGINE_TS) fprintf(stderr, "[core] this process runs the Hermes core\n");
  return chosen;
}

int stillfail_host_dual_runs_pion(void) { return stillfail_host_dual_engine() == CORE_ENGINE_PION; }

/* Whether this process was chosen to run Hermes (undecided: not, the Pion path's own answers stand). */
static int dual_hermes(void) { return core_mode_rt_engine() == CORE_ENGINE_TS; }

/* Over Pion: its MT mode and its driver bound, once, whichever thread comes first (MT already entered before
 * `init_consts` by `stillfail_host_dual_pre_init` when constructors are supported, attach as fallback and driver
 * binding, or on iOS a silent push's). Never over Hermes. */
void stillfail_host_dual_pion_ready(void) {
  if (!stillfail_host_dual_runs_pion()) return;
  dual_lock();
  if (!g_dual_mt_entered) {
    /* (before any object is made: a core thread and the app's share them) */
    pion_enter_mt();
    g_dual_mt_entered = 1;
  }
  if (!g_dual_pion_ready) {
    mb_core_attach_pion_runtime();
    g_dual_pion_ready = 1;
  }
  dual_unlock();
}

/* Called before `main()` (`stillfail_host_glue.c`'s constructor) so `pion_enter_mt()` runs before any Pion package's
 * `init_consts()` when this process will run the Pion core. Strictly read-only: peeks `core_mode` without writing
 * `pending=1`, recording fallbacks, or committing `core_mode_rt` state, so early-exit handoffs (Linux/Windows
 * single-instance handoff constructors, macOS move-to-Applications) never mutate `<data_dir>/core_mode`. The real
 * `core_mode_rt_choose_ex` runs later at `pion_stillfail_host_attach()`. */
void stillfail_host_dual_pre_init(void) {
  dual_lock();
  g_dual_pre_init_ran = 1;
  dual_unlock();
  int beta = dual_platform_pion_default();
  const char *over = getenv("STILLFAIL_CORE_RUNTIME");
  core_engine peeked;
  if (over && (strcmp(over, "ts") == 0 || strcmp(over, "pion") == 0)) {
    peeked = core_mode_peek(NULL, NULL, beta, over);
  } else {
    char *build = dual_platform_build();
    peeked = core_mode_peek(dual_platform_dir(), build, beta, over);
    free(build);
  }
  if (peeked != CORE_ENGINE_PION) return;
  dual_lock();
  if (!g_dual_mt_entered) {
    pion_enter_mt();
    g_dual_mt_entered = 1;
  }
  dual_unlock();
}

const char *stillfail_host_dual_data_dir(void) { return dual_platform_dir(); }

/* A process that ends itself (`exit`, the app quit, `main` returned) with its Pion core not yet healthy ends cleanly:
 * its `pending` let go of as it goes, never the next start's crash. A crash (`abort`, a signal, Pion's panic) runs no
 * `atexit`, so it is still read as one. Said once a process (the test's own stand-in for `atexit`). */
#ifdef STILLFAIL_HOST_DUAL_TEST
static int dual_test_atexit(void (*fn)(void));
#define DUAL_ATEXIT dual_test_atexit
#else
#define DUAL_ATEXIT atexit
#endif
static int g_dual_atexit = 0; /* under g_dual_lock */
static void dual_on_atexit(void) { core_mode_rt_stopped(); }
static void dual_stop_at_exit(void) {
  dual_lock();
  if (!g_dual_atexit) g_dual_atexit = DUAL_ATEXIT(dual_on_atexit) == 0;
  dual_unlock();
}

/* ── The app's `core_api.h` calls, to the engine this process runs ── */

#if !DUAL_IOS
/* (the app's, read from the core's thread: __atomic's, which every compiler here has, MSVC's ABI's clang too) */
static mb_core_message_fn g_dual_app = NULL;
static void *g_dual_app_ctx = NULL;
static int g_dual_dead = 0;

static void dual_set_app(mb_core_message_fn fn, void *ctx) {
  __atomic_store_n(&g_dual_app_ctx, ctx, __ATOMIC_RELEASE);
  __atomic_store_n(&g_dual_app, fn, __ATOMIC_RELEASE);
}

/* What the Pion core says (its thread), to the app's; a `fatal` before it was healthy falls back to Hermes from the next
 * start. One that says another process owns the data directory (`data_dir_locked`: a second instance of the app) says
 * nothing of this core: never a fallback, and this process's `pending` let go of as a clean stop lets it go, so the
 * running instance's health is left as it is. */
static void dual_pion_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)ctx;
  int fatal = stillfail_host_dual_fatal_of(json, len);
  if (fatal) {
    __atomic_store_n(&g_dual_dead, 1, __ATOMIC_RELEASE);
    if (fatal == DUAL_FATAL_LOCKED) core_mode_rt_stopped();
    else core_mode_rt_fatal();
  }
  mb_core_message_fn app = __atomic_load_n(&g_dual_app, __ATOMIC_ACQUIRE);
  if (app) app(json, len, bytes, blen, __atomic_load_n(&g_dual_app_ctx, __ATOMIC_ACQUIRE));
}
#endif

void stillfail_host_dual_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message,
                                    void *ctx) {
  if (!cloud_origin) cloud_origin = "";
  if (stillfail_host_dual_engine() != CORE_ENGINE_PION) {
    hermes_mb_core_start(data_dir, cloud_origin, beta, on_message, ctx);
    return;
  }
  stillfail_host_dual_pion_ready();
  dual_stop_at_exit();
#if DUAL_IOS
  stillfail_host_ios_core_start(data_dir, cloud_origin, beta, on_message, ctx);
#else
  dual_set_app(on_message, ctx);
  __atomic_store_n(&g_dual_dead, 0, __ATOMIC_RELEASE);
  mb_core_start(data_dir, cloud_origin, beta, dual_pion_said, NULL);
  /* (the app's own: it says boot_ready, or its 8 s in front are a hang; one that said `fatal` as it started is
   * fallen back already) */
  if (!__atomic_load_n(&g_dual_dead, __ATOMIC_ACQUIRE)) core_mode_rt_pion_started(1);
#endif
}

void stillfail_host_dual_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  if (dual_hermes()) hermes_mb_core_send(json, len, bytes, blen);
  else mb_core_send(json, len, bytes, blen);
}

void stillfail_host_dual_core_stop(void) {
  if (dual_hermes()) {
    hermes_mb_core_stop();
    return;
  }
#if DUAL_IOS
  stillfail_host_ios_core_stop();
#else
  /* (core_pion.c's stop joins the core's thread: nothing reaches the app after) */
  mb_core_stop();
  core_mode_rt_stopped();
  dual_set_app(NULL, NULL);
  __atomic_store_n(&g_dual_dead, 0, __ATOMIC_RELEASE);
#endif
}

int stillfail_host_dual_screen_ack(double call, double ts) {
#if DUAL_HERMES_SCREEN
  if (dual_hermes()) return hermes_mb_core_screen_ack(call, ts);
#else
  if (dual_hermes()) return 0;
#endif
  return mb_core_screen_ack(call, ts);
}

int stillfail_host_dual_screen_ack_wait(double call, double ts, uint32_t wait_us) {
#if DUAL_HERMES_SCREEN
  if (dual_hermes()) return hermes_mb_core_screen_ack_wait(call, ts, wait_us);
#else
  if (dual_hermes()) return 0;
#endif
  return mb_core_screen_ack_wait(call, ts, wait_us);
}

int stillfail_host_dual_screen_input(double call, const uint8_t *json, size_t len) {
#if DUAL_HERMES_SCREEN
  if (dual_hermes()) return hermes_mb_core_screen_input(call, json, len);
#else
  if (dual_hermes()) return 0;
#endif
  return mb_core_screen_input(call, json, len);
}

void stillfail_host_dual_route_media(mb_core_media_fn take) {
  if (stillfail_host_dual_engine() != CORE_ENGINE_PION) {
#if DUAL_HERMES_SCREEN
    hermes_mb_core_route_media(take);
#endif
    return;
  }
  mb_core_route_media(take);
}

/* ── The app's `host_tell` and `host_detail` ── */

static dual_tell_fn g_dual_base_tell = NULL;
static dual_detail_fn g_dual_base_detail = NULL;

/* The platform's own `host_tell` and `host_detail` (its reports, its updater), which everything not the switch's goes
 * on to. Set once as the app attaches. */
void stillfail_host_dual_set_base(dual_tell_fn tell, dual_detail_fn detail) {
  g_dual_base_tell = tell;
  g_dual_base_detail = detail;
}

static int dual_is(const void *what, int64_t len, const char *word) {
  size_t n = strlen(word);
  return what && len == (int64_t)n && memcmp(what, word, n) == 0;
}

/* (the engine chosen where it was not yet, so the switch knows where it is kept; and where STILLFAIL_CORE_RUNTIME chose
 * with nothing read, that place found now, so the settings' switch still keeps the next start's choice) */
static void dual_core_mode_place(void) {
  (void)stillfail_host_dual_engine();
  if (!core_mode_rt_needs_place()) return;
  char *build = dual_platform_build();
  core_mode_rt_place(dual_platform_dir(), build);
  free(build);
}

int64_t stillfail_host_dual_tell(const void *what, int64_t what_len, const void *a, int64_t a_len, const void *b,
                                 int64_t b_len, int64_t n, int64_t m) {
  if (what && what_len > 10 && memcmp(what, "core_mode_", 10) == 0) dual_core_mode_place();
  if (dual_is(what, what_len, "boot_ready")) {
    /* (heard here, and the platform's own still hears it: the updater's health) */
    core_mode_rt_boot_ready();
  } else if (dual_is(what, what_len, "core_mode_supported")) {
    return 1;
  } else if (dual_is(what, what_len, "core_mode_status")) {
    return core_mode_rt_status();
  } else if (dual_is(what, what_len, "core_mode_set")) {
    return core_mode_rt_set(n != 0) == 0 ? 1 : 0;
  } else if (dual_is(what, what_len, "core_mode_notice_seen")) {
    core_mode_rt_notice_seen();
    return 1;
  }
  return g_dual_base_tell ? g_dual_base_tell(what, what_len, a, a_len, b, b_len, n, m) : 0;
}

/* This build's fallback to Hermes (`core_mode_fallback`, JSON), malloc'd; else the platform's own; NULL none. */
char *stillfail_host_dual_detail(const void *what, int64_t what_len) {
  if (!dual_is(what, what_len, "core_mode_fallback")) {
    return g_dual_base_detail ? g_dual_base_detail(what, what_len) : NULL;
  }
  dual_core_mode_place();
  char buf[192];
  size_t n = core_mode_rt_fallback(buf, sizeof buf);
  if (n == 0) return NULL;
  char *out = (char *)malloc(n + 1);
  if (out) memcpy(out, buf, n + 1);
  return out;
}
