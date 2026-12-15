// station_snap.h's test, on every system's own threads (POSIX's, Win32's): the first ask waits for the first look and
// gives up after its bound, no later ask waits, an ask never looks itself, asks within 2 s begin no look and those after begin one at most,
// `changed` is told only where what is said changed, a look begun before a newer one ended is dropped, and what an ask
// costs once a look is kept.
#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif
#define STATION_SNAP_TEST_CLOCK 1
#define STATION_SNAP_FIRST_WAIT_MS 50
#include "station_snap.h"
#include <stdio.h>

#ifdef _WIN32
static SRWLOCK t_lock = SRWLOCK_INIT;
static CONDITION_VARIABLE t_cond = CONDITION_VARIABLE_INIT;
static DWORD t_main;
static void t_take(void) { AcquireSRWLockExclusive(&t_lock); }
static void t_give(void) { ReleaseSRWLockExclusive(&t_lock); }
static void t_wait(void) { SleepConditionVariableSRW(&t_cond, &t_lock, INFINITE, 0); }
static void t_wake(void) { WakeAllConditionVariable(&t_cond); }
static int t_on_main(void) { return GetCurrentThreadId() == t_main; }
static double t_ns(void) {
  LARGE_INTEGER f, c;
  QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&c);
  return (double)c.QuadPart * 1e9 / (double)f.QuadPart;
}
#else
static pthread_mutex_t t_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t t_cond = PTHREAD_COND_INITIALIZER;
static pthread_t t_main;
static void t_take(void) { pthread_mutex_lock(&t_lock); }
static void t_give(void) { pthread_mutex_unlock(&t_lock); }
static void t_wait(void) { pthread_cond_wait(&t_cond, &t_lock); }
static void t_wake(void) { pthread_cond_broadcast(&t_cond); }
static int t_on_main(void) { return pthread_equal(pthread_self(), t_main); }
static double t_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}
#endif

static const char *next_body = "{\"a\":1";  // what the next look finds (under t_lock)
static int next_present = 1;
static int gate_shut;                       // looks on their own thread wait while it is shut
static int looks_entered, looks_ended, told;

static void fake_probe(station_probe *out) {
  t_take();
  const char *b = next_body;
  int present = next_present;
  looks_entered++;
  t_wake();
  while (gate_shut && !t_on_main()) t_wait();
  t_give();
  out->len = strlen(b);
  out->body = (char *)malloc(out->len + 1);
  memcpy(out->body, b, out->len + 1);
  out->present = present;
  out->extra = malloc(sizeof(int));
  *(int *)out->extra = (int)out->len;
  out->extra_len = sizeof(int);
  t_take();
  looks_ended++;
  t_wake();
  t_give();
}

static void fake_changed(void) {
  t_take();
  told++;
  t_give();
}

static void check(int cond, const char *what) {
  if (!cond) {
    fprintf(stderr, "station_snap_test: FAILED: %s\n", what);
    exit(1);
  }
}

static int told_count(void) {
  t_take();
  int n = told;
  t_give();
  return n;
}

static int ended_count(void) {
  t_take();
  int n = looks_ended;
  t_give();
  return n;
}

// (n looks ended, each with what it told returned, and none on its own thread on its way: a look's thread lets the
// look go and wakes before it tells, so only station_snap_done says its telling is over)
static void wait_ended(int n) {
  station_snap_lock_take();
  while (station_snap_done < (uint64_t)n || station_snap_probing) {
#ifdef _WIN32
    SleepConditionVariableSRW(&station_snap_cond, &station_snap_lock, INFINITE, 0);
#else
    pthread_cond_wait(&station_snap_cond, &station_snap_lock);
#endif
  }
  station_snap_lock_give();
}

// (the test's clock moved under the lock the looks read it under)
static void clock_on(int64_t ms) {
  station_snap_lock_take();
  station_snap_test_now += ms;
  station_snap_lock_give();
}

static void gate(int shut) {
  t_take();
  gate_shut = shut;
  t_wake();
  t_give();
}

static void set_next(const char *b, int present) {
  t_take();
  next_body = b;
  next_present = present;
  t_give();
}

static int read_is(const char *want, int want_present) {
  char *b;
  size_t n;
  int present, extra = -1;
  int ok = station_snap_read(&b, &n, &present, &extra, sizeof extra);
  int same = ok && n == strlen(want) && !memcmp(b, want, n) && present == want_present && extra == (int)n;
  free(b);
  return same;
}

int main(void) {
#ifdef _WIN32
  t_main = GetCurrentThreadId();
#else
  t_main = pthread_self();
#endif
  station_snap_use(fake_probe, fake_changed);

  // 1. The first ask, its look held past the wait's bound: nothing, after one look begun on its own thread.
  gate(1);
  {
    char *b;
    size_t n;
    int present;
    check(station_snap_read(&b, &n, &present, NULL, 0) == 0 && b == NULL, "first ask past its bound says nothing");
    check(station_snap_spawned == 1, "first ask begins one look");
  }
  // asked again meanwhile: at once (the first ask alone waited), and no second look
  {
    char *b;
    size_t n;
    int present;
    double t1 = t_ns();
    int got = station_snap_read(&b, &n, &present, NULL, 0);
    double waited_ms = (t_ns() - t1) / 1e6;
    free(b);
    check(got == 0, "an ask before the first look ends says nothing");
    check(waited_ms < STATION_SNAP_FIRST_WAIT_MS / 2.0, "only the first ask waits");
    check(station_snap_spawned == 1, "a look on its way is not begun again");
  }
  gate(0);
  wait_ended(1);
  check(told_count() == 1, "a station found by the first look is told");
  check(read_is("{\"a\":1", 1), "the first look is kept, with what is kept beside it");

  // 2. Asked within 2 s: what was kept, no look; the cost of an ask measured.
  int spawned = (int)station_snap_spawned;
  double t0 = t_ns();
  enum { ASKS = 200000 };
  for (int i = 0; i < ASKS; i++) {
    char *b;
    size_t n;
    int present;
    station_snap_read(&b, &n, &present, NULL, 0);
    free(b);
  }
  double per = (t_ns() - t0) / ASKS;
  check((int)station_snap_spawned == spawned && ended_count() == 1, "asks within 2 s begin no look");
  printf("station_snap_test: an ask with a look kept: %.0f ns (%d asks)\n", per, ASKS);
  check(per < 50000.0, "an ask stays under 0.05 ms");

  // 3. 2 s on: the ask answers at once from what was kept and begins one look; asks while it is on its way begin no
  // other; the same found again tells nothing.
  clock_on(STATION_SNAP_TTL_MS);
  gate(1);
  check(read_is("{\"a\":1", 1), "a stale ask answers at once from what was kept");
  for (int i = 0; i < 1000; i++) check(read_is("{\"a\":1", 1), "asks while a look is on its way");
  check((int)station_snap_spawned == spawned + 1, "one look on its way at most");
  gate(0);
  wait_ended(2);
  check(told_count() == 1, "the same found again is not told");

  // 4. Something else found: kept and told.
  clock_on(STATION_SNAP_TTL_MS);
  set_next("{\"a\":2", 1);
  check(read_is("{\"a\":1", 1), "the ask before the look ends says what was");
  wait_ended(3);
  check(told_count() == 2, "a change is told");
  check(read_is("{\"a\":2", 1), "what the newer look found is said");

  // 5. A look begun on its own thread before an act's own (station_snap_refresh) ended: the act's kept, the older
  // dropped as it ends, nothing told for it.
  clock_on(STATION_SNAP_TTL_MS);
  set_next("{\"old\":1", 1);
  gate(1);
  check(read_is("{\"a\":2", 1), "stale ask, its look held");
  t_take();
  while (looks_entered < 4) t_wait();
  t_give();
  set_next("{\"new\":1", 1);
  station_snap_refresh();
  check(told_count() == 3, "the act's look tells its change");
  check(read_is("{\"new\":1", 1), "the act's look is said at once");
  gate(0);
  wait_ended(5);
  check(told_count() == 3, "the older look ending after is not told");
  check(read_is("{\"new\":1", 1), "the older look ending after is dropped");

  // 6. A look slower than 2 s: what it found is fresh from when it ended, so the next ask begins no look at once.
  clock_on(STATION_SNAP_TTL_MS);
  gate(1);
  check(read_is("{\"new\":1", 1), "stale ask, its slow look held");
  int before_slow = (int)station_snap_spawned;
  t_take();
  while (looks_entered < 6) t_wait();
  t_give();
  clock_on(STATION_SNAP_TTL_MS + 100);
  gate(0);
  wait_ended(6);
  check(read_is("{\"new\":1", 1) && (int)station_snap_spawned == before_slow, "a slow look's end is when it is fresh from");
  clock_on(STATION_SNAP_TTL_MS - 1);
  check(read_is("{\"new\":1", 1) && (int)station_snap_spawned == before_slow, "fresh for 2 s after a slow look ends");
  clock_on(1);
  check(read_is("{\"new\":1", 1) && (int)station_snap_spawned == before_slow + 1, "2 s after it ends, one more look");
  wait_ended(7);

  // 7. The station gone: told, said not present.
  set_next("{\"runner\":\"none\"", 0);
  station_snap_refresh();
  check(told_count() == 4 && read_is("{\"runner\":\"none\"", 0), "a station gone is told");

  station_snap_lock_take();
  station_probe_free(&station_snap_kept);
  station_snap_lock_give();
  printf("station_snap_test: ok\n");
  return 0;
}
