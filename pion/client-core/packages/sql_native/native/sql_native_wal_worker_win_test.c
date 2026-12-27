// Lightweight Windows thread-lifecycle and state-machine test for `sql_native_wal_worker.c` over `win_pthread.h`,
// replacing the 5 external `sf_sqlite3_*` / `stq_wal_hook_set` symbols with minimal in-memory stubs so it runs in CI
// without linking `libstillfail_shell`:
//   clang -O2 -Wall -Wextra -Werror -DSTQ_USE_SF_SQLITE3 -Ipion/base/packages/shell/native \
//     pion/client-core/packages/sql_native/native/sql_native_wal_worker_win_test.c -o t.exe && ./t.exe
#ifndef _WIN32
#error "sql_native_wal_worker_win_test.c is Windows-only"
#endif

#include <stdio.h>

#include "sql_native_wal_worker.c"

static int g_failed = 0;
#define CHECK(c, ...)                                                                                                  \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            g_failed = 1;                                                                                              \
            fprintf(stderr, "sql_native_wal_worker_win_test: " __VA_ARGS__);                                           \
        }                                                                                                              \
    } while (0)

struct sqlite3 {
    int dummy;
};

static SRWLOCK g_stub_lock = SRWLOCK_INIT;
static int g_opens = 0;
static int g_closes = 0;
static int g_last_open_flags = -1;
static char g_last_open_uri[256];
static int g_next_ckpt_busy = 0;
static int g_last_ckpt_mode = -1;
static DWORD g_last_ckpt_tid = 0;
static int g_ckpt_calls = 0;
static int (*g_hook_cb)(void *, sqlite3 *, const char *, int) = NULL;
static void *g_hook_arg = NULL;
static int64_t g_hook_db = 0;

int sf_sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs) {
    (void)vfs;
    sqlite3 *conn = (sqlite3 *)malloc(sizeof(*conn));
    if (conn == NULL) return 7;
    conn->dummy = 1;
    AcquireSRWLockExclusive(&g_stub_lock);
    g_opens += 1;
    g_last_open_flags = flags;
    snprintf(g_last_open_uri, sizeof g_last_open_uri, "%s", filename != NULL ? filename : "");
    ReleaseSRWLockExclusive(&g_stub_lock);
    *db = conn;
    return 0;
}

int sf_sqlite3_close_v2(sqlite3 *db) {
    if (db != NULL) {
        free(db);
        AcquireSRWLockExclusive(&g_stub_lock);
        g_closes += 1;
        ReleaseSRWLockExclusive(&g_stub_lock);
    }
    return 0;
}

int sf_sqlite3_exec(sqlite3 *db, const char *sql, int (*cb)(void *, int, char **, char **), void *arg, char **errmsg) {
    (void)db;
    (void)sql;
    (void)cb;
    (void)arg;
    (void)errmsg;
    return 0;
}

int sf_sqlite3_wal_checkpoint_v2(sqlite3 *db, const char *zDb, int eMode, int *pnLog, int *pnCkpt) {
    (void)db;
    (void)zDb;
    DWORD tid = GetCurrentThreadId();
    int busy = 0;
    AcquireSRWLockExclusive(&g_stub_lock);
    g_last_ckpt_mode = eMode;
    g_last_ckpt_tid = tid;
    g_ckpt_calls += 1;
    if (g_next_ckpt_busy > 0) {
        g_next_ckpt_busy -= 1;
        busy = 1;
    }
    ReleaseSRWLockExclusive(&g_stub_lock);
    if (pnLog != NULL) *pnLog = 2000;
    if (pnCkpt != NULL) *pnCkpt = busy ? 500 : 2000;
    return busy ? SQN_SQLITE_BUSY : 0;
}

int32_t stq_wal_hook_set(int64_t db, int (*cb)(void *, sqlite3 *, const char *, int), void *arg) {
    AcquireSRWLockExclusive(&g_stub_lock);
    g_hook_db = db;
    g_hook_cb = cb;
    g_hook_arg = arg;
    ReleaseSRWLockExclusive(&g_stub_lock);
    return 0;
}

static void stub_reset_counts(void) {
    AcquireSRWLockExclusive(&g_stub_lock);
    g_next_ckpt_busy = 0;
    g_last_open_flags = -1;
    g_last_open_uri[0] = '\0';
    g_last_ckpt_mode = -1;
    g_last_ckpt_tid = 0;
    g_ckpt_calls = 0;
    ReleaseSRWLockExclusive(&g_stub_lock);
}

static void stats_of(int64_t h, int64_t out[13]) {
    memset(out, 0, sizeof(int64_t) * 13);
    CHECK(sqn_wal_stats(h, out) == 0, "sqn_wal_stats failed\n");
}

static int64_t g_detach_target = 0;
static volatile LONG g_detach_done = 0;

static void *detach_waiter(void *arg) {
    (void)arg;
    CHECK(sqn_wal_detach(g_detach_target) == 0, "detach_waiter sqn_wal_detach failed\n");
    InterlockedExchange(&g_detach_done, 1);
    return NULL;
}

int main(void) {
    DWORD main_tid = GetCurrentThreadId();
    CHECK(sqn_wal_supported() == 1, "sqn_wal_supported must return 1 on Windows\n");

    const char *raw_path = "C:\\tmp\\acct#1?x%2.db";
    stub_reset_counts();
    int64_t h = sqn_wal_attach(1, raw_path, 0);
    CHECK(h > 0 && g_hook_db == 1 && g_hook_cb != NULL, "attach failed\n");
    int (*cb_h)(void *, sqlite3 *, const char *, int) = g_hook_cb;
    void *arg_h = g_hook_arg;
    CHECK(sqn_wal_threads() == 0, "no worker thread before threshold\n");

    // Below threshold: worker stays dormant.
    g_hook_cb(g_hook_arg, NULL, "main", 100);
    CHECK(sqn_wal_threads() == 0 && g_opens == 0, "cold commit must not spawn worker\n");

    // Above threshold: worker spawns, opens raw path WITHOUT SQN_OPEN_URI, checkpoints PASSIVE off main thread.
    g_hook_cb(g_hook_arg, NULL, "main", 2100);
    CHECK(sqn_wal_threads() == 1, "worker thread should start past threshold\n");
    CHECK(sqn_wal_settle(h, 0) == 1, "settle whole after first round\n");

    AcquireSRWLockExclusive(&g_stub_lock);
    int opens1 = g_opens;
    int closes1 = g_closes;
    int flags1 = g_last_open_flags;
    char uri1[256];
    memcpy(uri1, g_last_open_uri, sizeof uri1);
    int mode1 = g_last_ckpt_mode;
    DWORD ckpt_tid1 = g_last_ckpt_tid;
    ReleaseSRWLockExclusive(&g_stub_lock);

    CHECK(opens1 == 1 && closes1 == 0, "worker should keep one open conn (%d/%d)\n", opens1, closes1);
    CHECK(flags1 == (SQN_OPEN_READWRITE | SQN_OPEN_NOMUTEX), "raw path must not set SQN_OPEN_URI: flags=0x%x\n", flags1);
    CHECK(strcmp(uri1, raw_path) == 0, "raw path mismatch: %s\n", uri1);
    CHECK(mode1 == SQN_CKPT_PASSIVE, "checkpoint mode must be PASSIVE: %d\n", mode1);
    CHECK(ckpt_tid1 != 0 && ckpt_tid1 != main_tid, "checkpoint must run on worker thread\n");

    int64_t st[13];
    stats_of(h, st);
    CHECK(st[4] >= 1 && st[5] >= 1 && st[6] == 0 && st[7] == 0, "unexpected stats after round 1\n");
    CHECK(sqn_wal_owed_frames(h) == 0, "owed frames must be 0 after whole checkpoint\n");

    // Busy backoff exercises win_pthread.h pthread_cond_timedwait on CLOCK_MONOTONIC.
    AcquireSRWLockExclusive(&g_stub_lock);
    g_next_ckpt_busy = 1;
    ReleaseSRWLockExclusive(&g_stub_lock);
    g_hook_cb(g_hook_arg, NULL, "main", 4500);
    CHECK(sqn_wal_settle(h, 1) == 1, "settle after busy backoff retry\n");
    stats_of(h, st);
    CHECK(st[9] >= 1 && st[5] >= 2, "expected busy + retry whole (busies=%lld wholes=%lld)\n",
          (long long)st[9], (long long)st[5]);

    // Pause closes the worker connection; commits while paused return immediately without queueing or running a
    // checkpoint, and kick refuses with -1. `resume(0)` reopens and catches up; `resume(1)` marks whole.
    CHECK(sqn_wal_pause(h) == 0, "pause failed\n");
    AcquireSRWLockExclusive(&g_stub_lock);
    CHECK(g_opens == g_closes, "pause must close worker conn (%d/%d)\n", g_opens, g_closes);
    int ckpt_before_pause = g_ckpt_calls;
    ReleaseSRWLockExclusive(&g_stub_lock);
    stats_of(h, st);
    int64_t commits_before_pause = st[1];
    int64_t runs_before_pause = st[4];
    cb_h(arg_h, NULL, "main", 6700);
    int32_t pf = 0, pd = 0;
    CHECK(sqn_wal_kick(h, &pf, &pd) == -1, "kick while paused must return -1\n");
    stats_of(h, st);
    CHECK(st[1] == commits_before_pause + 1 && st[4] == runs_before_pause,
          "paused commit must record commit without running worker\n");
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *sp = slot_of(h);
    CHECK(sp != NULL && sp->pending == 0 && sp->busy == 0, "paused commit must not queue worker\n");
    pthread_mutex_unlock(&g_lock);
    AcquireSRWLockExclusive(&g_stub_lock);
    CHECK(g_ckpt_calls == ckpt_before_pause, "paused worker must not checkpoint\n");
    ReleaseSRWLockExclusive(&g_stub_lock);
    CHECK(sqn_wal_resume(h, 0) == 0, "resume(0) failed\n");
    CHECK(sqn_wal_settle(h, 0) == 1, "settle after resume(0)\n");

    CHECK(sqn_wal_pause(h) == 0, "second pause failed\n");
    g_hook_cb(g_hook_arg, NULL, "main", 8800);
    CHECK(sqn_wal_resume(h, 1) == 0, "resume(1) failed\n");
    stats_of(h, st);
    CHECK(st[2] == st[1], "resume(1) must mark whole_at == commits\n");

    // High-water wait completes without deadlock, respects fg/bg caps across rounds, skips repeat waits within the
    // same held round, and reports hw_wait_us in st[12].
    sqn_wal_set_fg(h, 1);
    g_hook_cb(g_hook_arg, NULL, "main", 12500);
    stats_of(h, st);
    CHECK(st[10] >= 1, "high-water wait should increment hw_waits\n");
    CHECK(sqn_wal_settle(h, 0) == 1, "settle after high water\n");
    sqn_wal_test_hold(1);
    cb_h(arg_h, NULL, "main", 2100);
    sqn_wal_test_hold(-1);
    CHECK(sqn_wal_owed_frames(h) > 0, "owed frames must be > 0 while held\n");
    int64_t hw_t0 = now_ns();
    sqn_wal_set_fg(h, 1);
    cb_h(arg_h, NULL, "main", 12700);
    double fg_ms = (double)(now_ns() - hw_t0) / 1e6;
    stats_of(h, st);
    int64_t waits_after_fg = st[10], us_after_fg = st[12];
    cb_h(arg_h, NULL, "main", 12750);
    stats_of(h, st);
    CHECK(st[10] == waits_after_fg && st[12] == us_after_fg,
          "second high-water commit in same round must skip waiting\n");
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 1, "settle after fg round\n");
    sqn_wal_test_hold(1);
    cb_h(arg_h, NULL, "main", 2200);
    sqn_wal_test_hold(-1);
    hw_t0 = now_ns();
    sqn_wal_set_fg(h, 0);
    cb_h(arg_h, NULL, "main", 12800);
    double bg_ms = (double)(now_ns() - hw_t0) / 1e6;
    sqn_wal_test_hold(0);
    CHECK(fg_ms < 300.0 && bg_ms >= 35.0 && bg_ms < 300.0,
          "expected bounded waits on Windows stub (fg=%.1fms bg=%.1fms)\n", fg_ms, bg_ms);
    stats_of(h, st);
    printf("sql_native_wal_worker_win_test: fg=%.2fms bg=%.2fms hw_wait_us=%lld\n", fg_ms, bg_ms, (long long)st[12]);
    CHECK(st[10] == waits_after_fg + 1 && st[12] > us_after_fg, "bg round must wait again and record hw_wait_us\n");
    CHECK(sqn_wal_settle(h, 0) == 1, "settle after bounded high water\n");
    CHECK(sqn_wal_owed_frames(h) == 0, "owed frames must be 0 after settle\n");

    // Explicit is_uri=1 sets SQN_OPEN_URI.
    int64_t h2 = sqn_wal_attach(2, "file:///C:/tmp/uri.db?vfs=unix-excl", 1);
    CHECK(h2 > 0, "second attach failed\n");
    g_hook_cb(g_hook_arg, NULL, "main", 2100);
    CHECK(sqn_wal_settle(h2, 0) == 1, "settle h2\n");
    AcquireSRWLockExclusive(&g_stub_lock);
    int flags2 = g_last_open_flags;
    ReleaseSRWLockExclusive(&g_stub_lock);
    CHECK((flags2 & SQN_OPEN_URI) != 0, "file: URI must set SQN_OPEN_URI: flags=0x%x\n", flags2);
    CHECK(sqn_wal_detach(h2) == 0, "detach h2 failed\n");

    // Detach waits for an in-flight worker round held at point 1.
    // Record a commit below the threshold so `whole_at != commits` and `sqn_wal_kick` returns 0.
    cb_h(arg_h, NULL, "main", 500);
    sqn_wal_test_hold(1);
    int32_t out_f = 0, out_d = 0;
    CHECK(sqn_wal_kick(h, &out_f, &out_d) == 0, "kick h failed\n");
    sqn_wal_test_hold(-1);
    g_detach_target = h;
    InterlockedExchange(&g_detach_done, 0);
    pthread_t dt;
    CHECK(pthread_create(&dt, NULL, detach_waiter, NULL) == 0, "pthread_create detach_waiter failed\n");
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *sh = slot_of(h);
    while (sh != NULL && !sh->detaching) {
        pthread_cond_wait(&g_done, &g_lock);
    }
    CHECK(sh != NULL && sh->detaching == 1 && sh->busy == 1, "detach waiter must block on busy slot\n");
    pthread_mutex_unlock(&g_lock);
    CHECK(InterlockedCompareExchange(&g_detach_done, 0, 0) == 0, "detach returned while worker held busy\n");
    sqn_wal_test_hold(101);
    CHECK(pthread_join(dt, NULL) == 0, "pthread_join detach_waiter failed\n");
    CHECK(InterlockedCompareExchange(&g_detach_done, 0, 0) == 1, "detach did not finish after release\n");
    CHECK(sqn_wal_settle(h, 0) == -1, "detached slot must report -1\n");

    // Fallback on open failure.
    sqn_wal_test_fail(2);
    int64_t h3 = sqn_wal_attach(3, "C:\\tmp\\fail.db", 0);
    CHECK(h3 > 0, "attach h3 failed\n");
    g_hook_cb(g_hook_arg, NULL, "main", 2100);
    CHECK(sqn_wal_settle(h3, 0) == -1, "open failure must fall back\n");
    g_hook_cb(g_hook_arg, NULL, "main", 4100);
    stats_of(h3, st);
    CHECK(st[6] >= 1 && st[7] == 1, "fallback hook checkpoint expected (hook=%lld fb=%lld)\n",
          (long long)st[6], (long long)st[7]);
    CHECK(sqn_wal_detach(h3) == 0, "detach h3 failed\n");
    sqn_wal_test_fail(0);

    // Shutdown joins the worker thread; a later attach+commit restarts it cleanly.
    sqn_wal_shutdown();
    int64_t h4 = sqn_wal_attach(4, "C:\\tmp\\restart.db", 0);
    CHECK(h4 > 0, "attach h4 failed\n");
    g_hook_cb(g_hook_arg, NULL, "main", 2100);
    CHECK(sqn_wal_settle(h4, 0) == 1, "settle h4 after restart\n");
    CHECK(sqn_wal_threads() == 2, "worker thread should have restarted (%d)\n", sqn_wal_threads());
    CHECK(sqn_wal_detach(h4) == 0, "detach h4 failed\n");
    sqn_wal_shutdown();

    AcquireSRWLockExclusive(&g_stub_lock);
    CHECK(g_opens == g_closes, "leaked worker conns: opens=%d closes=%d\n", g_opens, g_closes);
    ReleaseSRWLockExclusive(&g_stub_lock);

    if (g_failed) return 1;
    puts("sql_native_wal_worker_win_test: ok");
    return 0;
}
