// OS thread launcher for the pure-Pion WAL checkpoint worker (`wal_worker.pion`): Unix only (`unix-excl`).
// Zero SQLite code here; the worker body and all SQLite calls live in pure Pion (`pion_sqn_wal_worker_entry`).
#define _POSIX_C_SOURCE 200809L

#include <stdint.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

int32_t sqn_wal_supported(void) {
    return 0;
}

int32_t sqn_wal_thread_start(void) {
    return -1;
}

void sqn_wal_thread_join(void) {}

void sqn_sleep_ms(int32_t ms) {
    if (ms > 0) Sleep((DWORD)ms);
}
#else
#include <pthread.h>
#include <time.h>

extern void pion_enter_mt(void);
extern void pion_sqn_wal_worker_entry(void);

static pthread_t g_sqn_wal_thread;
static int g_sqn_wal_thread_live = 0;

static void *sqn_wal_trampoline(void *arg) {
    (void)arg;
    pion_sqn_wal_worker_entry();
    return NULL;
}

int32_t sqn_wal_supported(void) {
    return 1;
}

int32_t sqn_wal_thread_start(void) {
    pion_enter_mt();
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) {
        return -1;
    }
    (void)pthread_attr_setstacksize(&attr, 8u * 1024u * 1024u);
    int rc = pthread_create(&g_sqn_wal_thread, &attr, sqn_wal_trampoline, NULL);
    (void)pthread_attr_destroy(&attr);
    if (rc != 0) {
        return -1;
    }
    g_sqn_wal_thread_live = 1;
    return 0;
}

void sqn_wal_thread_join(void) {
    if (g_sqn_wal_thread_live) {
        g_sqn_wal_thread_live = 0;
        (void)pthread_join(g_sqn_wal_thread, NULL);
    }
}

void sqn_sleep_ms(int32_t ms) {
    if (ms <= 0) return;
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    (void)nanosleep(&ts, NULL);
}
#endif
