// Cross-platform host data directory, UI-thread event post bridge, and worker thread trampoline
// for the built-in `monoid.link` client plugin (`sflink_native`).
// Strictly zero threads, zero network, zero disk I/O until `pion_sflink_spawn_worker()` is called.
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#include <process.h>
#include <windows.h>
#else
#include <pthread.h>
#endif

extern void pion_enter_mt(void);
extern void pion_sflink_worker_entry(void);

typedef void (*pion_sflink_post_fn)(
    const char *channel,
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen);

#if defined(_WIN32)
static INIT_ONCE g_sflink_once = INIT_ONCE_STATIC_INIT;
static CRITICAL_SECTION g_sflink_lock;
static BOOL CALLBACK sflink_init_cs(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once;
  (void)param;
  (void)ctx;
  InitializeCriticalSection(&g_sflink_lock);
  return TRUE;
}
static void sflink_lock(void) {
  InitOnceExecuteOnce(&g_sflink_once, sflink_init_cs, NULL, NULL);
  EnterCriticalSection(&g_sflink_lock);
}
static void sflink_unlock(void) {
  LeaveCriticalSection(&g_sflink_lock);
}
#else
static pthread_mutex_t g_sflink_lock = PTHREAD_MUTEX_INITIALIZER;
static void sflink_lock(void) {
  pthread_mutex_lock(&g_sflink_lock);
}
static void sflink_unlock(void) {
  pthread_mutex_unlock(&g_sflink_lock);
}
#endif

static char *g_sflink_data_dir = NULL;
static pion_sflink_post_fn g_sflink_post_fn = NULL;

void pion_sflink_set_data_dir(const char *dir) {
  sflink_lock();
  free(g_sflink_data_dir);
  g_sflink_data_dir = (dir && *dir) ? strdup(dir) : NULL;
  sflink_unlock();
}

void pion_sflink_set_post_fn(pion_sflink_post_fn fn) {
  sflink_lock();
  g_sflink_post_fn = fn;
  sflink_unlock();
}

char *pion_sflink_get_data_dir(int64_t *out_len) {
  if (out_len) {
    *out_len = 0;
  }
  sflink_lock();
  if (!g_sflink_data_dir || !*g_sflink_data_dir) {
    sflink_unlock();
    return NULL;
  }
  size_t n = strlen(g_sflink_data_dir);
  char *copy = (char *)malloc(n + 1);
  if (copy) {
    memcpy(copy, g_sflink_data_dir, n + 1);
    if (out_len) {
      *out_len = (int64_t)n;
    }
  }
  sflink_unlock();
  return copy;
}

void pion_sflink_post_ev(const char *channel, size_t ch_len, const char *json, size_t json_len) {
  if (!channel || ch_len == 0 || !json || json_len == 0) {
    return;
  }
  char ch_buf[64];
  if (ch_len >= sizeof(ch_buf)) {
    return;
  }
  memcpy(ch_buf, channel, ch_len);
  ch_buf[ch_len] = '\0';
  sflink_lock();
  pion_sflink_post_fn fn = g_sflink_post_fn;
  sflink_unlock();
  if (fn) {
    fn(ch_buf, json, json_len, NULL, 0);
  }
}

void pion_sflink_free(void *p) {
  free(p);
}

#if defined(_WIN32)
static unsigned __stdcall sflink_worker_trampoline(void *arg) {
  (void)arg;
  pion_enter_mt();
  pion_sflink_worker_entry();
  return 0;
}

int32_t pion_sflink_spawn_worker(void) {
  pion_enter_mt();
  uintptr_t th = _beginthreadex(NULL, 8u * 1024u * 1024u, sflink_worker_trampoline, NULL, 0, NULL);
  if (th == 0) {
    return 0;
  }
  CloseHandle((HANDLE)th);
  return 1;
}
#else
static void *sflink_worker_trampoline(void *arg) {
  (void)arg;
  pion_sflink_worker_entry();
  return NULL;
}

int32_t pion_sflink_spawn_worker(void) {
  pion_enter_mt();
  pthread_attr_t attr;
  if (pthread_attr_init(&attr) != 0) {
    return 0;
  }
  (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  (void)pthread_attr_setstacksize(&attr, 8u * 1024u * 1024u);
  pthread_t th;
  int rc = pthread_create(&th, &attr, sflink_worker_trampoline, NULL);
  (void)pthread_attr_destroy(&attr);
  return rc == 0 ? 1 : 0;
}
#endif
