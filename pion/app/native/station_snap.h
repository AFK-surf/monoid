// What the hosts' `local_station` says of this machine's station, kept: the window's thread asks it every few seconds and
// many times a frame (each page and row that asks whether a station is this machine's), and looking (its files read, a
// service asked of launchd, systemd or the Task Scheduler over COM, Git Bash searched along PATH) took 1.7 s a frame on
// Windows. So the window's thread only copies what was last looked at, and the looking is done on a thread of its own:
// as the app starts (station_snap_kick), as what was looked at is 2 s old when it is asked (at most one look on its
// way: 2 s from when the last ended, so a look slower than that never begins the next at once), and at once where an act
// on the station ends (station_snap_refresh, on the act's thread). Where a look finds what it says changed, `changed`
// is told (the host's `local_station` message: the pages read it again). The process's first ask waits for the first
// look, once and at most STATION_SNAP_FIRST_WAIT_MS (a page made before it seldom takes "no station here" for what is
// there; one that does is told as the look ends); no ask after it waits. A look begun before another that ended first
// is dropped as it ends, never put over a newer one.
//
// Plain C11 with the platform's threads (Win32's or POSIX's), one copy a translation unit; held by station_snap_test.c
// on every system.
#ifndef MB_STATION_SNAP_H
#define MB_STATION_SNAP_H
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <errno.h>
#include <pthread.h>
#include <time.h>
#endif

#ifndef STATION_SNAP_TTL_MS
#define STATION_SNAP_TTL_MS 2000
#endif
#ifndef STATION_SNAP_FIRST_WAIT_MS
#define STATION_SNAP_FIRST_WAIT_MS 200
#endif

// What one look found: the JSON object's fields opened ("{" and what the station is), without what is being done to it
// (the host's own, added as it is asked) or its closing "}"; whether a station is here at all (its data or its service:
// without one and nothing being done the host says ""); and what the host keeps beside it (Windows: its data and task),
// copied whole. All malloc'd, the look's own.
typedef struct {
  char *body;
  size_t len;
  int present;
  void *extra;
  size_t extra_len;
} station_probe;

// a look, filling `out` (any thread; it brings up what it needs there, COM on Windows, and lets it go)
typedef void (*station_probe_fn)(station_probe *out);

static station_probe_fn station_snap_probe;
static void (*station_snap_changed)(void);
static station_probe station_snap_kept;
static int station_snap_has;          // a look ended
static int64_t station_snap_at;       // when it ended (ms)
static int station_snap_waited;       // the first ask waited (no other waits)
static uint64_t station_snap_gen;     // looks begun
static uint64_t station_snap_kept_gen; // the look kept
static int station_snap_probing;      // a look on its own thread on its way
static uint64_t station_snap_spawned; // looks begun on their own thread (tests)
static uint64_t station_snap_done;    // looks ended, `changed` told and returned (tests: what a look told is seen)

#ifdef _WIN32
static SRWLOCK station_snap_lock = SRWLOCK_INIT;
static CONDITION_VARIABLE station_snap_cond = CONDITION_VARIABLE_INIT;
static inline void station_snap_lock_take(void) { AcquireSRWLockExclusive(&station_snap_lock); }
static inline void station_snap_lock_give(void) { ReleaseSRWLockExclusive(&station_snap_lock); }
static inline void station_snap_wake(void) { WakeAllConditionVariable(&station_snap_cond); }
#else
static pthread_mutex_t station_snap_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t station_snap_cond = PTHREAD_COND_INITIALIZER;
static inline void station_snap_lock_take(void) { pthread_mutex_lock(&station_snap_lock); }
static inline void station_snap_lock_give(void) { pthread_mutex_unlock(&station_snap_lock); }
static inline void station_snap_wake(void) { pthread_cond_broadcast(&station_snap_cond); }
#endif

#ifdef STATION_SNAP_TEST_CLOCK
// (the test's clock: what it sets)
static int64_t station_snap_test_now;
static inline int64_t station_snap_now_ms(void) { return station_snap_test_now; }
#elif defined(_WIN32)
static inline int64_t station_snap_now_ms(void) { return (int64_t)GetTickCount64(); }
#else
static inline int64_t station_snap_now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
#endif

static inline void station_probe_free(station_probe *p) {
  free(p->body);
  free(p->extra);
  memset(p, 0, sizeof *p);
}

// the host's look and what is told when it finds a change, set once before the first ask
static inline void station_snap_use(station_probe_fn probe, void (*changed)(void)) {
  station_snap_lock_take();
  station_snap_probe = probe;
  station_snap_changed = changed;
  station_snap_lock_give();
}

// One look, on the caller's thread, kept unless a newer one ended first; `changed` told where what it says changed (a
// station found where there was none at first, or anything said of it otherwise).
static inline void station_snap_run(int own_thread) {
  station_snap_lock_take();
  uint64_t gen = ++station_snap_gen;
  station_probe_fn probe = station_snap_probe;
  station_snap_lock_give();
  station_probe p;
  memset(&p, 0, sizeof p);
  if (probe) probe(&p);
  int changed = 0;
  void (*tell)(void) = NULL;
  station_snap_lock_take();
  if (own_thread) station_snap_probing = 0;
  if (gen > station_snap_kept_gen) {
    if (!station_snap_has) changed = p.present;
    else
      changed = p.present != station_snap_kept.present || p.len != station_snap_kept.len ||
                (p.len && memcmp(p.body, station_snap_kept.body, p.len) != 0);
    station_probe_free(&station_snap_kept);
    station_snap_kept = p;
    station_snap_has = 1;
    station_snap_at = station_snap_now_ms();
    station_snap_kept_gen = gen;
    tell = station_snap_changed;
  } else {
    station_probe_free(&p);
  }
  station_snap_wake();
  station_snap_lock_give();
  if (changed && tell) tell();
  station_snap_lock_take();
  station_snap_done++;
  station_snap_wake();
  station_snap_lock_give();
}

#ifdef _WIN32
static DWORD WINAPI station_snap_thread(void *arg) {
  (void)arg;
  station_snap_run(1);
  return 0;
}
#else
static void *station_snap_thread(void *arg) {
  (void)arg;
  station_snap_run(1);
  return NULL;
}
#endif

// (under the lock) a look begun on a thread of its own unless one is on its way
static inline void station_snap_spawn_locked(void) {
  if (station_snap_probing) return;
  station_snap_probing = 1;
  station_snap_spawned++;
#ifdef _WIN32
  HANDLE t = CreateThread(NULL, 0, station_snap_thread, NULL, 0, NULL);
  if (t) CloseHandle(t);
  else station_snap_probing = 0;
#else
  pthread_attr_t attr;
  pthread_t t;
  int ok = pthread_attr_init(&attr) == 0;
  if (ok) pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  if (!ok || pthread_create(&t, &attr, station_snap_thread, NULL) != 0) station_snap_probing = 0;
  if (ok) pthread_attr_destroy(&attr);
#endif
}

// a look begun on its own thread (the app starting: kept before the first frame asks)
static inline void station_snap_kick(void) {
  station_snap_lock_take();
  station_snap_spawn_locked();
  station_snap_lock_give();
}

// a look now, on the caller's thread (an act's, as it ends)
static inline void station_snap_refresh(void) { station_snap_run(0); }

// What was last looked at, copied (`*body` malloc'd: free it; `extra` up to `extra_cap` bytes, the rest zero): 1, or 0
// where no look has ended (the first ask waited for it, once). Never looks itself: one 2 s old begins another on its own thread.
static inline int station_snap_read(char **body, size_t *len, int *present, void *extra, size_t extra_cap) {
  *body = NULL;
  *len = 0;
  *present = 0;
  if (extra && extra_cap) memset(extra, 0, extra_cap);
  station_snap_lock_take();
  if (!station_snap_has) {
    station_snap_spawn_locked();
  }
  if (!station_snap_has && !station_snap_waited) {
    station_snap_waited = 1;
#ifdef _WIN32
    ULONGLONG until = GetTickCount64() + STATION_SNAP_FIRST_WAIT_MS;
    while (!station_snap_has) {
      ULONGLONG now = GetTickCount64();
      if (now >= until || !SleepConditionVariableSRW(&station_snap_cond, &station_snap_lock, (DWORD)(until - now), 0)) break;
    }
#else
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += STATION_SNAP_FIRST_WAIT_MS / 1000;
    until.tv_nsec += (long)(STATION_SNAP_FIRST_WAIT_MS % 1000) * 1000000L;
    if (until.tv_nsec >= 1000000000L) until.tv_sec++, until.tv_nsec -= 1000000000L;
    while (!station_snap_has) {
      if (pthread_cond_timedwait(&station_snap_cond, &station_snap_lock, &until) == ETIMEDOUT) break;
    }
#endif
  } else if (station_snap_now_ms() - station_snap_at >= STATION_SNAP_TTL_MS) {
    station_snap_spawn_locked();
  }
  // (a look that found nothing to say, its words not made, is none)
  int has = station_snap_has && station_snap_kept.body;
  if (has) {
    const station_probe *k = &station_snap_kept;
    *body = (char *)malloc(k->len + 1);
    if (*body) {
      if (k->len) memcpy(*body, k->body, k->len);
      (*body)[k->len] = 0;
      *len = k->len;
    }
    *present = k->present;
    if (extra && extra_cap && k->extra) memcpy(extra, k->extra, k->extra_len < extra_cap ? k->extra_len : extra_cap);
  }
  station_snap_lock_give();
  return has && *body;
}

#endif
