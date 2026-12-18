/* Test-only (`[link.test]`) OS thread spawner and monotonic clock for `sfnoel_threep` async worker tests.
 * Mirrors `stillfail_host_glue.c`'s pre-`main` `pion_enter_mt()` and detached 8 MiB worker spawn so the
 * unit test exercises the exact `pion_sfnoel_recap_worker_entry` production entry point. */
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <pthread.h>
#include <time.h>
#endif

extern void pion_enter_mt(void);
extern void pion_sfnoel_recap_worker_entry(void);

#if defined(__GNUC__) || defined(__clang__)
__attribute__((constructor)) static void sfnoel_threep_test_pre_init(void) {
    pion_enter_mt();
}
#endif

#ifdef _WIN32
static DWORD WINAPI sfnoel_test_worker_trampoline(LPVOID arg) {
    (void)arg;
    pion_sfnoel_recap_worker_entry();
    return 0;
}
#else
static void *sfnoel_test_worker_trampoline(void *arg) {
    (void)arg;
    pion_sfnoel_recap_worker_entry();
    return NULL;
}
#endif

int64_t pion_sfnoel_test_spawn_recap_worker(void) {
    pion_enter_mt();
#ifdef _WIN32
    HANDLE th = CreateThread(NULL, 8u * 1024u * 1024u, sfnoel_test_worker_trampoline, NULL, 0, NULL);
    if (th == NULL) {
        return 0;
    }
    CloseHandle(th);
    return 1;
#else
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) {
        return 0;
    }
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    (void)pthread_attr_setstacksize(&attr, 8u * 1024u * 1024u);
    pthread_t th;
    int rc = pthread_create(&th, &attr, sfnoel_test_worker_trampoline, NULL);
    (void)pthread_attr_destroy(&attr);
    return rc == 0 ? 1 : 0;
#endif
}

int64_t pion_sfnoel_test_now_us(void) {
#ifdef _WIN32
    LARGE_INTEGER freq, now;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&now);
    return (int64_t)((now.QuadPart * 1000000LL) / freq.QuadPart);
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000LL + (int64_t)(ts.tv_nsec / 1000LL);
#endif
}

void pion_sfnoel_test_sleep_ms(int64_t ms) {
    if (ms <= 0) {
        return;
    }
#ifdef _WIN32
    Sleep((DWORD)ms);
#else
    struct timespec ts;
    ts.tv_sec = (time_t)(ms / 1000);
    ts.tv_nsec = (long)((ms % 1000) * 1000000L);
    nanosleep(&ts, NULL);
#endif
}

void pion_sfnoel_test_log_bench(int64_t ui_first_us, int64_t bg_ready_us, int64_t sync_cold_us) {
    const char *v = getenv("RECAP_ASYNC_BENCH");
    if (v != NULL && v[0] == '1') {
        fprintf(
            stderr,
            "[recap-async-bench] ui_first_us=%lld bg_ready_us=%lld sync_cold_us=%lld\n",
            (long long)ui_first_us,
            (long long)bg_ready_us,
            (long long)sync_cold_us);
    }
}
