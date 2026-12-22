// macOS: clang -Wall -Wextra -Werror core_watch_test.c -o core_watch_test
// Drop the normal signal with the actual worker asleep, then recover without
// a second send. No clock, polling, or test hooks in the production queue.
#include <stdlib.h>
#include <dispatch/dispatch.h>
#include <pthread.h>

static void check(int ok) {
    if (!ok) abort();
}

static dispatch_semaphore_t asleep, taken, release_worker;
static int observe_wait(pthread_cond_t *cond, pthread_mutex_t *lock);
static int drop_signal(pthread_cond_t *cond);
#define CORE_WATCH_TEST
#define pthread_cond_wait observe_wait
#define pthread_cond_signal drop_signal
#include "core_pion.c"
#undef pthread_cond_wait
#undef pthread_cond_signal

static int observe_wait(pthread_cond_t *cond, pthread_mutex_t *lock) {
    if (cond == &g_cond) dispatch_semaphore_signal(asleep);
    return pthread_cond_wait(cond, lock);
}

static int drop_signal(pthread_cond_t *cond) {
    return cond == &g_cond ? 0 : pthread_cond_signal(cond);
}

static void hold(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
    (void)bytes;
    (void)blen;
    (void)ctx;
    check(len == 2 && !memcmp(json, "{}", 2));
    dispatch_semaphore_signal(taken);
    dispatch_semaphore_wait(release_worker, DISPATCH_TIME_FOREVER);
}

static void await_signal(dispatch_semaphore_t event) {
    check(dispatch_semaphore_wait(event, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) == 0);
}

static unsigned arms;
static void arm(void) { arms++; }

static void starting(const char *dir, const char *origin, int beta, void *ctx) {
    (void)dir;
    (void)origin;
    check(beta == 0 && mb_core_started_for_push());
    (void)ctx;
    dispatch_semaphore_signal(taken);
    dispatch_semaphore_wait(release_worker, DISPATCH_TIME_FOREVER);
}

static void stopping(void *ctx) {
    (void)ctx;
    check(!(mb_core_watch_ticket() & 1));
}

int main(void) {
    mb_core_register_watch(arm);
    asleep = dispatch_semaphore_create(0);
    taken = dispatch_semaphore_create(0);
    release_worker = dispatch_semaphore_create(0);
    mb_core_driver_t driver = {.on_start = starting, .on_send = hold, .on_stop = stopping};
    mb_core_register_driver(&driver);
    mb_core_start_push_only(".", "", 0, NULL, NULL);
    await_signal(taken);
    mb_core_wake();
    check(arms == 0 && !(mb_core_watch_ticket() & 1));
    check(!mb_core_stop_if_idle());
    dispatch_semaphore_signal(release_worker);
    await_signal(asleep);
    check(!(mb_core_watch_ticket() & 1));
    mb_core_send("{}", 2, NULL, 0);
    uint64_t queued = mb_core_watch_ticket();
    check((queued & 1) && arms == 1);
    pthread_mutex_lock(&g_lock);
    check(!mb_core_watch_nudge(queued));
    pthread_mutex_unlock(&g_lock);
    check(mb_core_watch_nudge(queued));
    await_signal(taken);
    uint64_t held = mb_core_watch_ticket();
    check(held != queued && (held & 1));
    check(!mb_core_watch_nudge(queued) && !mb_core_stop_if_idle());
    mb_core_send("{}", 2, NULL, 0);
    check(mb_core_watch_ticket() == held && arms == 1);
    dispatch_semaphore_signal(release_worker);
    await_signal(taken);
    check(mb_core_watch_ticket() != held);
    dispatch_semaphore_signal(release_worker);
    await_signal(asleep);
    // Cross the mutex after the worker releases it to wait.
    pthread_mutex_lock(&g_lock);
    pthread_mutex_unlock(&g_lock);
    check(mb_core_stop_if_idle());
    check(!(mb_core_watch_ticket() & 1));
    check(arms == 1);
    puts("core_watch_test: ok");
}
