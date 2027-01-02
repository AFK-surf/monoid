// Multithreaded unit test for async `<dir>/accounts` offload in `core_runtime_bridge.c`:
// - Real background thread execution (`mb_core_wake` called off the caller's thread)
// - Strict FIFO ordering across interleaved async writes and reads
// - Synchronous barrier (`pion_core_accounts_read`/`write_atomic`) waiting for in-flight async writes
// - `g_test_fail_dir_fsync` returning `-2` on async write and `sync_dir_first=1` async read
// - `pion_core_dir_owner_lock_release` draining in-flight writes, joining the worker thread,
//   bumping `g_accts_async_gen`, and wiping unconsumed completion nodes before unlocking `.core.lock`
//
//   cc -std=gnu11 -O2 -Wall -Wextra -Werror
//     -I pion/client-core/packages/core_abi/native
//     pion/client-core/packages/core_runtime/native/core_accounts_async_test.c -lpthread

#include "core_runtime_bridge.c"

#include <assert.h>

// Stand-ins for symbols outside the accounts async path.
void pion_rc_inc(void *obj) { (void)obj; }
void pion_rc_dec(void *obj) { (void)obj; }
uint64_t pion_cur_tid(void) { return 0; }
void pion_pkg_0L21_core_uruntime_udirect_init_consts(void) {}
void pion_sql_native_install(void) {}
int mb_core_started_for_push(void) { return 0; }
void pion_core_runtime_set_droppass_config(
    const char *a, int64_t b, const char *c, int64_t d, const char *e, int64_t f) {
    (void)a; (void)b; (void)c; (void)d; (void)e; (void)f;
}
int32_t pion_core_runtime_start(const char *a, int64_t b, const char *c, int64_t d, int32_t e) {
    (void)a; (void)b; (void)c; (void)d; (void)e; return 0;
}
int32_t pion_core_runtime_start_mode(const char *a, int64_t b, const char *c, int64_t d, int32_t e, int32_t f) {
    (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; return 0;
}
void pion_core_runtime_send(const char *a, int64_t b, const uint8_t *c, int64_t d) {
    (void)a; (void)b; (void)c; (void)d;
}
void pion_core_runtime_stop(void) {}
int64_t pion_core_runtime_on_wake(void) { return -1; }
void bsh_on_wake(void (*w)(void *), void *c) { (void)w; (void)c; }
void bsh_on_say(bsh_say_fn s, void *c) { (void)s; (void)c; }
void bsh_on_media(bsh_media_fn m, void *c) { (void)m; (void)c; }
int32_t bsh_screen_ack(double a, double b) { (void)a; (void)b; return 0; }
int32_t bsh_screen_ack_wait(double a, double b, uint32_t c) { (void)a; (void)b; (void)c; return 0; }
int32_t bsh_screen_input(double a, const uint8_t *b, size_t c) { (void)a; (void)b; (void)c; return 0; }
void mb_core_register_driver(const mb_core_driver_t *d) { (void)d; }
void mb_core_register_wake(mb_core_driver_wake_fn w, void *c) { (void)w; (void)c; }
void mb_core_register_trim(void (*a)(void), void (*b)(void)) { (void)a; (void)b; }
void pion_rt_trim(void) {}
void pion_rt_trim_thread(void) {}
void mb_core_register_screen_ack_wait(mb_core_driver_screen_ack_wait_fn f, void *c) { (void)f; (void)c; }
int mb_core_emit(const char *a, size_t b, const uint8_t *c, size_t d) { (void)a; (void)b; (void)c; (void)d; return 0; }
int mb_core_deliver_media(uint64_t a, int b, int c, uint64_t d, uint64_t e, const uint8_t *f, size_t g) {
    (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; return 0;
}

static pthread_t g_main_tid;
static pthread_mutex_t g_wake_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_wake_cv = PTHREAD_COND_INITIALIZER;
static int g_wake_count = 0;
static int g_wake_off_thread = 0;

void mb_core_wake(void) {
    int off = !pthread_equal(pthread_self(), g_main_tid);
    pthread_mutex_lock(&g_wake_mu);
    g_wake_count++;
    if (off) g_wake_off_thread++;
    pthread_cond_broadcast(&g_wake_cv);
    pthread_mutex_unlock(&g_wake_mu);
}

static void wait_wakes(int target) {
    pthread_mutex_lock(&g_wake_mu);
    while (g_wake_count < target) {
        pthread_cond_wait(&g_wake_cv, &g_wake_mu);
    }
    pthread_mutex_unlock(&g_wake_mu);
}

static void take_expect(int64_t want_id, int32_t want_rc) {
    int64_t id = 0;
    int32_t rc = -999;
    assert(pion_core_accounts_async_take(&id, &rc) == 1);
    assert(id == want_id);
    assert(rc == want_rc);
}

int main(void) {
    g_main_tid = pthread_self();

    char tmpl[] = "/tmp/pion-accts-async-XXXXXX";
    char *dir = mkdtemp(tmpl);
    assert(dir != NULL);
    int64_t dlen = (int64_t)strlen(dir);

    int64_t lock = pion_core_dir_owner_lock_acquire(dir, dlen);
    assert(lock >= 1);

    // 1. Invalid inputs return 0 (caller falls back to sync).
    assert(pion_core_accounts_async_write(0, dir, dlen, (const uint8_t *)"[]", 2, 0) == 0);
    assert(pion_core_accounts_async_read(0, dir, dlen, 0) == 0);
    assert(pion_core_accounts_async_write(1, NULL, 0, (const uint8_t *)"[]", 2, 0) == 0);

    // 2. FIFO write -> read -> write -> read on background thread, with off-thread mb_core_wake.
    const char *v1 = "[{\"sub\":\"u1\",\"refresh\":\"r1\"}]";
    const char *v2 = "[{\"sub\":\"u1\",\"refresh\":\"r2\"}]";
    assert(pion_core_accounts_async_write(10, dir, dlen, (const uint8_t *)v1, (int64_t)strlen(v1), 0) == 1);
    assert(pion_core_accounts_async_read(11, dir, dlen, 0) == 1);
    assert(pion_core_accounts_async_write(12, dir, dlen, (const uint8_t *)v2, (int64_t)strlen(v2), 0) == 1);
    assert(pion_core_accounts_async_read(13, dir, dlen, 0) == 1);
    wait_wakes(4);

    pthread_mutex_lock(&g_wake_mu);
    assert(g_wake_off_thread >= 4);
    pthread_mutex_unlock(&g_wake_mu);

    take_expect(10, 0);
    take_expect(11, 1);
    assert(pion_core_accounts_len() == (int64_t)strlen(v1));
    assert(memcmp(pion_core_accounts_data(), v1, strlen(v1)) == 0);

    take_expect(12, 0);
    take_expect(13, 1);
    assert(pion_core_accounts_len() == (int64_t)strlen(v2));
    assert(memcmp(pion_core_accounts_data(), v2, strlen(v2)) == 0);

    int64_t dummy_id = 0;
    int32_t dummy_rc = 0;
    assert(pion_core_accounts_async_take(&dummy_id, &dummy_rc) == 0);

    // 3. Sync barrier linearizes behind in-flight async write.
    const char *v3 = "[{\"sub\":\"u1\",\"refresh\":\"r3\"}]";
    assert(pion_core_accounts_async_write(20, dir, dlen, (const uint8_t *)v3, (int64_t)strlen(v3), 0) == 1);
    assert(pion_core_accounts_read(dir, dlen) == 1);
    assert(pion_core_accounts_len() == (int64_t)strlen(v3));
    assert(memcmp(pion_core_accounts_data(), v3, strlen(v3)) == 0);
    wait_wakes(5);
    take_expect(20, 0);

    // 4. `g_test_fail_dir_fsync` returns -2 on async write and `sync_dir_first=1` async read.
    pion_core_test_set_fail_dir_fsync(1);
    const char *v4 = "[{\"sub\":\"u1\",\"refresh\":\"r4\"}]";
    assert(pion_core_accounts_async_write(30, dir, dlen, (const uint8_t *)v4, (int64_t)strlen(v4), 0) == 1);
    assert(pion_core_accounts_async_read(31, dir, dlen, 1) == 1);
    wait_wakes(7);
    take_expect(30, -2);
    take_expect(31, -2);

    pion_core_test_set_fail_dir_fsync(0);
    assert(pion_core_accounts_async_read(32, dir, dlen, 1) == 1);
    wait_wakes(8);
    take_expect(32, 1);
    assert(pion_core_accounts_len() == (int64_t)strlen(v4));
    assert(memcmp(pion_core_accounts_data(), v4, strlen(v4)) == 0);

    // 5. `pion_core_dir_owner_lock_release` drains in-flight writes, joins worker, and discards unconsumed completions.
    const char *v5 = "[{\"sub\":\"u1\",\"refresh\":\"r5\"}]";
    assert(pion_core_accounts_async_write(40, dir, dlen, (const uint8_t *)v5, (int64_t)strlen(v5), 0) == 1);
    assert(pion_core_accounts_async_read(41, dir, dlen, 0) == 1);
    pion_core_dir_owner_lock_release(lock);
    assert(pion_core_accounts_async_take(&dummy_id, &dummy_rc) == 0);

    // Verify v5 reached disk before lock release, and a new session generation works cleanly.
    int64_t lock2 = pion_core_dir_owner_lock_acquire(dir, dlen);
    assert(lock2 >= 1);
    assert(pion_core_accounts_read(dir, dlen) == 1);
    assert(pion_core_accounts_len() == (int64_t)strlen(v5));
    assert(memcmp(pion_core_accounts_data(), v5, strlen(v5)) == 0);

    int wakes_before = 0;
    pthread_mutex_lock(&g_wake_mu);
    wakes_before = g_wake_count;
    pthread_mutex_unlock(&g_wake_mu);
    assert(pion_core_accounts_async_read(50, dir, dlen, 0) == 1);
    wait_wakes(wakes_before + 1);
    take_expect(50, 1);
    assert(pion_core_accounts_len() == (int64_t)strlen(v5));

    pion_core_dir_owner_lock_release(lock2);

    char p[4096];
    snprintf(p, sizeof(p), "%s/accounts", dir); (void)unlink(p);
    snprintf(p, sizeof(p), "%s/.core.lock", dir); (void)unlink(p);
    (void)rmdir(dir);

    printf("core_accounts_async_test: ok\n");
    return 0;
}
