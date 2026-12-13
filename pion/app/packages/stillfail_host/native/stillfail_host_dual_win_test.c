/* `stillfail_host_dual.c` over its own Windows platform (its `_WIN32` branch, where `stillfail_host_dual_test.c` gives
 * a platform of its own), a process a case, as the app's is: the channel and the build read through `mb_win_env`
 * (here the process's environment alone, as the real one, invar's `win_life.h`, asks `_wgetenv` before its RCDATA)
 * and the switch's file in STILLFAIL_DUAL_WIN_DIR, by `stillfail_host_dual_pre_init` from a constructor before
 * `main()` (`stillfail_host_glue.c`'s), then the app's start, over stand-in cores and Pion's runtime. `pion-ui.yml`'s
 * Windows job runs it in one directory, process after process:
 *
 *   MBUI_BETA=1 MBUI_BUILD=100 … pion crash    a beta's default: Pion, MT entered before `main()`; it dies unhealthy
 *                                              (no `atexit` run), the last of the starts a cause unknown falls back
 *                                              on (its count set as the two before it had left it)
 *   MBUI_BETA=1 MBUI_BUILD=100 … ts stop fell  that build falls back: Hermes, Pion's MT never entered, the fallback kept
 *   MBUI_BETA=1 MBUI_BUILD=101 … pion stop     a new build tries Pion again, stopped clean
 *               MBUI_BUILD=101 … ts stop       (a directory of its own) stable's default: Hermes
 *
 *   clang -std=c11 -O2 -Wall -Wextra -Werror -D_CRT_SECURE_NO_WARNINGS -Iclient/hermes-host -Ipion/app/native \
 *     pion/app/packages/stillfail_host/native/stillfail_host_dual_win_test.c -luser32 -o stillfail_host_dual_win_test.exe */
#ifndef _WIN32
#error "stillfail_host_dual_win_test.c is Windows' own: stillfail_host_dual_test.c runs everywhere"
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include "../../../native/core_mode_switch.c"
#include "stillfail_host_dual.c"

/* ── the platform: what invar's host and the Hermes core give `stillfail_host_dual.c` ── */

const wchar_t *mb_win_env(const wchar_t *name) { return _wgetenv(name); }
const char *hermes_mb_core_data_dir(void) {
  const char *d = getenv("STILLFAIL_DUAL_WIN_DIR");
  return d && *d ? d : ".";
}

/* ── Pion's runtime and the two cores ── */

static int mt_entered, pion_attached, pion_starts, pion_stops, hermes_starts, hermes_stops;
void pion_enter_mt(void) { mt_entered++; }
void mb_core_attach_pion_runtime(void) { pion_attached++; }

void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  (void)data_dir, (void)cloud_origin, (void)beta, (void)on_message, (void)ctx;
  pion_starts++;
}
void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)json, (void)len, (void)bytes, (void)blen;
}
void mb_core_stop(void) { pion_stops++; }
int mb_core_screen_ack(double call, double ts) {
  (void)call, (void)ts;
  return 0;
}
int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)call, (void)ts, (void)wait_us;
  return 0;
}
int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call, (void)json, (void)len;
  return 0;
}
void mb_core_route_media(mb_core_media_fn take) { (void)take; }

void hermes_mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message,
                          void *ctx) {
  (void)data_dir, (void)cloud_origin, (void)beta, (void)on_message, (void)ctx;
  hermes_starts++;
}
void hermes_mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)json, (void)len, (void)bytes, (void)blen;
}
void hermes_mb_core_stop(void) { hermes_stops++; }
int hermes_mb_core_screen_ack(double call, double ts) {
  (void)call, (void)ts;
  return 0;
}
int hermes_mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)call, (void)ts, (void)wait_us;
  return 0;
}
int hermes_mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call, (void)json, (void)len;
  return 0;
}
void hermes_mb_core_route_media(mb_core_media_fn take) { (void)take; }

static void app_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)json, (void)len, (void)bytes, (void)blen, (void)ctx;
}

/* ── before `main()`, as `stillfail_host_glue.c`'s constructor: MT entered there or not at all ── */

static int g_mt_before_main = -1;
static int g_lock_requested = 0;
static int g_lock_ok = 0;
static char g_lock_before[CORE_MODE_FILE_MAX + 1];
static size_t g_lock_before_len = 0;

static int read_core_mode_raw(char *buf, size_t cap, size_t *out_len) {
  char path[1024];
  snprintf(path, sizeof path, "%s/%s", hermes_mb_core_data_dir(), CORE_MODE_FILE);
  wchar_t *wp = core_mode_wide(path);
  if (!wp) return 0;
  HANDLE h = CreateFileW(wp, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  free(wp);
  if (h == INVALID_HANDLE_VALUE) return 0;
  DWORD got = 0;
  BOOL ok = ReadFile(h, buf, (DWORD)cap, &got, NULL);
  CloseHandle(h);
  if (!ok) return 0;
  *out_len = (size_t)got;
  return 1;
}

__attribute__((constructor)) static void test_pre_main(void) {
  HANDLE lock_h = INVALID_HANDLE_VALUE;
  const char *lock_env = getenv("STILLFAIL_DUAL_WIN_LOCK");
  if (lock_env && strcmp(lock_env, "1") == 0) {
    g_lock_requested = 1;
    int read_ok = read_core_mode_raw(g_lock_before, sizeof g_lock_before, &g_lock_before_len);
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", hermes_mb_core_data_dir(), CORE_MODE_FILE);
    wchar_t *wp = core_mode_wide(path);
    if (wp) {
      lock_h = CreateFileW(wp, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
      free(wp);
      if (read_ok && lock_h != INVALID_HANDLE_VALUE) g_lock_ok = 1;
    }
  }
  stillfail_host_dual_pre_init();
  g_mt_before_main = mt_entered;
  if (lock_h != INVALID_HANDLE_VALUE) CloseHandle(lock_h);
}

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

int main(int argc, char **argv) {
  if (argc < 3 || (strcmp(argv[1], "pion") != 0 && strcmp(argv[1], "ts") != 0) ||
      (strcmp(argv[2], "crash") != 0 && strcmp(argv[2], "stop") != 0)) {
    fprintf(stderr, "usage: %s pion|ts crash|stop [fell]\n", argv[0]);
    return 2;
  }
  int pion = strcmp(argv[1], "pion") == 0;
  int fell = argc > 3 && strcmp(argv[3], "fell") == 0;
  CHECK(getenv("STILLFAIL_CORE_RUNTIME") == NULL, "the switch alone chooses here: STILLFAIL_CORE_RUNTIME unset");
  if (g_lock_requested) CHECK(g_lock_ok == 1, "exclusive lock on core_mode held during pre_init");
  CHECK(g_mt_before_main == (pion ? 1 : 0), "MT before main(): %d (expected %d)", g_mt_before_main, pion);
  CHECK(core_mode_rt_engine() < 0, "the peek before main() chose nothing for the process");

  /* the app's start (`pion_stillfail_host_attach`, then its core) */
  stillfail_host_dual_pion_ready();
  stillfail_host_dual_core_start(hermes_mb_core_data_dir(), "https://app.still.fail", 1, app_said, NULL);
  CHECK(stillfail_host_dual_runs_pion() == pion, "the engine run: %s (expected %s)",
        stillfail_host_dual_runs_pion() ? "pion" : "ts", argv[1]);
  CHECK(mt_entered == (pion ? 1 : 0), "MT entered once over Pion, never over Hermes: %d", mt_entered);
  CHECK(pion_attached == (pion ? 1 : 0), "Pion's driver bound once over Pion, never over Hermes: %d", pion_attached);
  CHECK(pion_starts == (pion ? 1 : 0) && hermes_starts == (pion ? 0 : 1), "the core started: pion=%d hermes=%d",
        pion_starts, hermes_starts);
  if (g_lock_requested) {
    int st = (int)stillfail_host_dual_tell("core_mode_status", 16, "", 0, "", 0, 0, 0);
    CHECK((st & CORE_MODE_FORCED) == 0 && (st & CORE_MODE_ACTIVE_PION) == 0,
          "locked pre_init keeps Hermes without forcing switch: status=0x%x", st);
    char after[CORE_MODE_FILE_MAX + 1];
    size_t after_len = 0;
    CHECK(read_core_mode_raw(after, sizeof after, &after_len) && after_len == g_lock_before_len &&
              memcmp(after, g_lock_before, after_len) == 0,
          "locked pre_init leaves core_mode on disk byte-for-byte untouched: before=%zu after=%zu", g_lock_before_len,
          after_len);
  }

  char *why = stillfail_host_dual_detail("core_mode_fallback", 18);
  CHECK((why != NULL) == fell, "this build's fallback kept: %s", why ? why : "(none)");
  free(why);

  if (strcmp(argv[2], "stop") == 0) {
    stillfail_host_dual_core_stop();
    CHECK(pion_stops + hermes_stops == 1, "stopped clean: pion=%d hermes=%d", pion_stops, hermes_stops);
  }
  if (bad) {
    fprintf(stderr, "stillfail_host_dual_win_test %s %s: %d failed\n", argv[1], argv[2], bad);
    return 1;
  }
  /* (`crash`: out with the core never stopped and no `atexit` run, `pending` kept, as a process that dies before its
   * core is healthy; its count as if two such starts had come before it, so the next start is the last of the count
   * and falls back) */
  if (strcmp(argv[2], "crash") == 0) {
    core_mode_state st;
    CHECK(core_mode_load(hermes_mb_core_data_dir(), &st) == 1 && st.pending == 1, "crash: pending=1 kept");
    st.crash_streak = CORE_MODE_UNVERIFIED_CRASH_LIMIT - 1;
    CHECK(core_mode_store(hermes_mb_core_data_dir(), &st) == 0, "crash: its count kept");
    if (bad) {
      fprintf(stderr, "stillfail_host_dual_win_test %s %s: %d failed\n", argv[1], argv[2], bad);
      return 1;
    }
    printf("stillfail_host_dual_win_test %s %s: passed\n", argv[1], argv[2]);
    fflush(stdout);
    fflush(stderr);
    _Exit(0);
  }
  printf("stillfail_host_dual_win_test %s %s%s: passed\n", argv[1], argv[2], fell ? " fell" : "");
  return 0;
}
