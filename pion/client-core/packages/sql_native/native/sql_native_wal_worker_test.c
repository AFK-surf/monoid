// sql_native_wal_worker.c on the SQLite the apps ship (the bundled amalgamation of client/shell's `libsqlite3-sys`,
// whose version an app checks before it uses the worker), through `station_sqlite.c` as the app calls it:
//   A=$(ls -d ~/.cargo/registry/src/*/libsqlite3-sys-0.39.1/sqlite3); N=pion/client-core/packages/sql_native/native
//   cc -std=c11 -O2 -Wall -Wextra -Werror -DSTQ_USE_SF_SQLITE3 -I"$A" $N/sql_native_wal_worker_test.c
//     pion/station/packages/sqlite_ffi/native/station_sqlite.c $N/sql_native_test_sqlite_bridge.c "$A/sqlite3.c"
//     -lpthread -lm -ldl -o t && ./t
// (one command; `sqlite3.c` itself is built without -Werror), or on the shell itself as CI runs it
// (`pion-ui.yml`'s `pion-client-core-contract`): `station_sqlite.c` and this file with
//   -DSTQ_USE_SF_SQLITE3 -L"$SHELL_DIR" -lstillfail_shell -Wl,-rpath,"$SHELL_DIR" -lpthread
// where `SHELL_DIR` is `node scripts/native.ts path shell linux-x64`.
// `./t --bench <old|bg> <dir> [rounds]` measures one side of the change (`old`: EXCLUSIVE with SQLite's own checkpoint
// after 4000 frames; `bg`: this worker), one process a side, run in turns (A B B A) by whoever compares them; the
// threshold is the build's (`-DSQN_THRESHOLD_FRAMES=1000`).
// (Linux and macOS; Windows is tested by `sql_native_wal_worker_win_test.c` and `sql_native_wal_worker_win_real_test.c`.)

#define _GNU_SOURCE
#include "sql_native_wal_worker.c"

#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sched.h>
#include <sys/wait.h>
#include <unistd.h>

#include "../../../../station/packages/sqlite_ffi/native/station_sqlite.h"

extern char **environ;

static int failed;
#define CHECK(c, ...)                                                                                                  \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            failed = 1;                                                                                                \
            fprintf(stderr, "sql_native_wal_worker_test:%d: ", __LINE__);                                              \
            fprintf(stderr, __VA_ARGS__);                                                                              \
            fputc('\n', stderr);                                                                                       \
        }                                                                                                              \
    } while (0)

#define FLAGS (0x2 | 0x4 | 0x40 | 0x8000)
static const char *g_self;

static int64_t file_size(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 ? (int64_t)st.st_size : -1;
}

static void uri_of(char *out, size_t n, const char *path) { snprintf(out, n, "file://%s?vfs=unix-excl", path); }

static int64_t one_int(int64_t db, const char *sql) {
    int32_t rc = 0;
    int64_t st = stq_prepare(db, sql, -1, &rc);
    if (st == 0) return -999;
    int64_t v = stq_step(st) == 100 ? stq_column_int64(st, 0) : -998;
    stq_finalize(st);
    return v;
}

static int text_is(int64_t db, const char *sql, const char *want) {
    int32_t rc = 0;
    int64_t st = stq_prepare(db, sql, -1, &rc);
    if (st == 0) return 0;
    int ok = 0;
    if (stq_step(st) == 100) {
        int64_t len = 0;
        void *t = stq_column_text(st, 0, &len);
        ok = t != NULL && (size_t)len == strlen(want) && memcmp(t, want, (size_t)len) == 0;
        stq_free(t);
    }
    stq_finalize(st);
    return ok;
}

// The core's connection as `sql_native.pion` opens it where the worker is used: its handle, `*h` the worker's slot.
static int64_t open_core(const char *path, int64_t *h) {
    char uri[1200];
    uri_of(uri, sizeof uri, path);
    int64_t db = stq_open(uri, FLAGS, 5000);
    if (db <= 0) return db;
    if (stq_exec(db, "PRAGMA locking_mode = NORMAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; "
                     "PRAGMA wal_autocheckpoint = 0; PRAGMA journal_size_limit = 33554432; "
                     "CREATE TABLE IF NOT EXISTS t (k INTEGER PRIMARY KEY, v BLOB)") != 0) {
        stq_close(db);
        return -1;
    }
    *h = sqn_wal_attach(db, uri, 1);
    return db;
}

static void close_core(int64_t db, int64_t h) {
    CHECK(stq_wal_hook_set(db, NULL, NULL) == 0, "hook let go of");
    if (h > 0) CHECK(sqn_wal_detach(h) == 0, "detached");
    CHECK(stq_close(db) == 0, "closed");
}

// `n` rows of `bytes` each from key `from`, a commit each.
static void put(int64_t db, int64_t from, int n, int bytes) {
    int32_t rc = 0;
    int64_t st = stq_prepare(db, "INSERT OR REPLACE INTO t (k, v) VALUES (?, zeroblob(?))", -1, &rc);
    for (int i = 0; i < n; i++) {
        stq_bind_int64(st, 1, from + i);
        stq_bind_int64(st, 2, bytes);
        CHECK(stq_step(st) == 101, "insert %d", i);
        stq_reset(st);
    }
    stq_finalize(st);
}

// `frames` pages of WAL (4 KiB each) in one commit.
static void put_one_tx(int64_t db, int64_t from, int frames) {
    stq_exec(db, "BEGIN IMMEDIATE");
    put(db, from, frames, 3500);
    stq_exec(db, "COMMIT");
}

static void stats(int64_t h, int64_t *o) { memset(o, 0, 13 * sizeof *o), sqn_wal_stats(h, o); }

static void rm_db(const char *path) {
    char p[1200];
    unlink(path);
    snprintf(p, sizeof p, "%s-wal", path), unlink(p);
    snprintf(p, sizeof p, "%s-shm", path), unlink(p);
    snprintf(p, sizeof p, "%s-journal", path), unlink(p);
}

static int run_child(const char *mode, const char *path) {
    pid_t pid;
    char *argv[] = {(char *)g_self, (char *)mode, (char *)path, NULL};
    if (posix_spawn(&pid, g_self, NULL, NULL, argv, environ) != 0) return -1;
    int status = 0;
    waitpid(pid, &status, 0);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + (WIFSIGNALED(status) ? WTERMSIG(status) : 0);
}

// (another process) 0: the database could not be read for its lock; 1 it could; 2 it could not be opened at all.
static int child_read(const char *path) {
    int64_t db = stq_open(path, 0x2 | 0x8000, 0);
    if (db <= 0) return 2;
    int64_t n = one_int(db, "SELECT count(*) FROM t");
    stq_close(db);
    return n >= 0 ? 1 : 0;
}

// (another process) writes with the worker at it, and dies without closing anything.
static int child_crash(const char *path) {
    int64_t h = 0;
    int64_t db = open_core(path, &h);
    if (db <= 0 || h <= 0) return 3;
    for (int r = 0; r < 6; r++) put_one_tx(db, 100000 + r * 3000, 3000);
    put(db, 200000, 50, 100);
    _exit(0);
}

static void test_threshold_and_cold(const char dir[512]) {
    char path[1024], shm[1200];
    snprintf(path, sizeof path, "%s/a.db", dir);
    snprintf(shm, sizeof shm, "%s-shm", path);
    int32_t threads0 = sqn_wal_threads();
    int64_t h = 0, db = open_core(path, &h), o[13];
    CHECK(db > 0 && h > 0, "opened and attached");
    CHECK(text_is(db, "PRAGMA locking_mode", "normal"), "normal locking");
    CHECK(one_int(db, "SELECT count(*) FROM t") == 0, "read");
    CHECK(file_size(shm) < 0, "no -shm: the WAL index is the process's");
    CHECK(sqn_wal_threads() == threads0, "a cold read starts no thread");
    put(db, 0, 10, 100);
    CHECK(sqn_wal_threads() == threads0, "small commits start none");
    // up to just below the threshold, then across it
    put_one_tx(db, 1000, SQN_THRESHOLD_FRAMES - 30);
    stats(h, o);
    CHECK(o[0] < SQN_THRESHOLD_FRAMES && o[4] == 0, "below the threshold: %lld frames, %lld runs", (long long)o[0], (long long)o[4]);
    put_one_tx(db, 9000, 60);
    stats(h, o);
    CHECK(o[0] >= SQN_THRESHOLD_FRAMES, "across: %lld", (long long)o[0]);
    CHECK(sqn_wal_threads() == threads0 + 1, "the first wake starts the thread");
    CHECK(sqn_wal_settle(h, 0) == 1, "given back whole");
    stats(h, o);
    CHECK(o[5] >= 1 && o[6] == 0, "the worker's, none in a commit: wholes %lld, hook %lld", (long long)o[5], (long long)o[6]);
    // 3999 -> 4000: SQLite's own would checkpoint inside the commit that crosses it; the hook never does
    put_one_tx(db, 20000, 3999);
    CHECK(sqn_wal_settle(h, 0) == 1, "3999 given back by the worker");
    put(db, 30000, 1, 100);
    stats(h, o);
    CHECK(o[6] == 0, "no checkpoint inside a commit at 4000");
    int32_t f = 0, d = 0;
    // (a commit owing less than the threshold wakes nothing; the core's quiet checkpoint asks for it)
    CHECK(sqn_wal_settle(h, 0) == 0, "the last commit's frames owed");
    CHECK(sqn_wal_kick(h, &f, &d) == 0, "kicked: at it");
    CHECK(sqn_wal_settle(h, 0) == 1, "whole again");
    CHECK(sqn_wal_kick(h, &f, &d) == 1, "a kick when all is home says so");
    int log = -1, done = -1;
    CHECK(stq_wal_checkpoint(db, 0, &log, &done) == 0 && log == done, "the core's PASSIVE then: %d/%d", log, done);
    CHECK(one_int(db, "SELECT count(*) FROM t") == 10 + SQN_THRESHOLD_FRAMES - 30 + 60 + 3999 + 1, "every row");
    CHECK(text_is(db, "PRAGMA integrity_check", "ok"), "whole file");
    CHECK(file_size(shm) < 0, "still no -shm");
    // another process is kept out while it is open
    CHECK(run_child("--child-read", path) == 0, "another process is refused (database is locked)");
    close_core(db, h);
    CHECK(run_child("--child-read", path) == 1, "and reads once it is closed");
    rm_db(path);
}

static void test_inherited(const char dir[512]) {
    char path[1024], wal[1200];
    snprintf(path, sizeof path, "%s/b.db", dir);
    snprintf(wal, sizeof wal, "%s-wal", path);
    CHECK(run_child("--child-crash", path) == 0, "a process killed while writing");
    // (its last checkpoint may have given back much; make sure a large WAL is left: one more killed with the worker off)
    int64_t h = 0, db = open_core(path, &h), o[13];
    CHECK(db > 0, "opened after the crash");
    CHECK(text_is(db, "PRAGMA integrity_check", "ok"), "whole after the crash");
    CHECK(one_int(db, "SELECT count(*) FROM t") == 6 * 3000 + 50, "every committed row: %lld", (long long)one_int(db, "SELECT count(*) FROM t"));
    stq_wal_hook_set(db, NULL, NULL);
    put_one_tx(db, 300000, 4500); // ~16 MiB+ never given back
    CHECK(file_size(wal) >= 16 * 1024 * 1024, "a WAL of 16 MiB: %lld", (long long)file_size(wal));
    stq_wal_hook_set(db, on_commit, (void *)(uintptr_t)h);
    // a reader holds what it began on
    char uri[1200];
    uri_of(uri, sizeof uri, path);
    int64_t rd = stq_open(uri, 0x2 | 0x40 | 0x8000, 0);
    CHECK(rd > 0, "a reader");
    stq_exec(rd, "BEGIN");
    CHECK(one_int(rd, "SELECT count(*) FROM t") > 0, "the reader's snapshot");
    put_one_tx(db, 400000, SQN_THRESHOLD_FRAMES + 10);
    int32_t f = 0, d = 0;
    int32_t k = sqn_wal_kick(h, &f, &d);
    CHECK(k == 0, "kicked: at it (%d)", k);
    CHECK(sqn_wal_settle(h, 0) == 0, "a reader holds frames back: not whole");
    stats(h, o);
    CHECK(o[3] < o[0], "part given back: %lld of %lld", (long long)o[3], (long long)o[0]);
    stq_exec(rd, "COMMIT");
    stq_close(rd);
    // (its backoff may have run out and given the rest back already: home then)
    k = sqn_wal_kick(h, &f, &d);
    CHECK(k == 0 || k == 1, "kicked again (%d)", k);
    CHECK(sqn_wal_settle(h, 1) == 1, "the rest given back once the reader let go");
    close_core(db, h);
    CHECK(file_size(wal) <= 0, "a clean close leaves no WAL");
    rm_db(path);
}

static void test_pause_truncate(const char dir[512]) {
    char path[1024], wal[1200];
    snprintf(path, sizeof path, "%s/c.db", dir);
    snprintf(wal, sizeof wal, "%s-wal", path);
    int64_t h = 0, db = open_core(path, &h), o[13];
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 500);
    // (a checkpoint of the worker's is likely under way now)
    CHECK(sqn_wal_pause(h) == 0, "paused");
    stats(h, o);
    int log = -1, done = -1;
    CHECK(stq_wal_checkpoint(db, 3, &log, &done) == 0 && log == done, "TRUNCATE with the worker paused: %d/%d", log, done);
    CHECK(file_size(wal) == 0, "truncated");
    int32_t f = 0, d = 0;
    CHECK(sqn_wal_kick(h, &f, &d) == -1, "paused: the core checkpoints itself");
    put_one_tx(db, 10000, SQN_THRESHOLD_FRAMES + 10);
    stats(h, o);
    int64_t runs = o[4];
    CHECK(sqn_wal_resume(h, 0) == 0, "resumed");
    CHECK(sqn_wal_settle(h, 0) == 1, "what came while paused given back after");
    stats(h, o);
    CHECK(o[4] > runs, "by the worker");
    CHECK(sqn_wal_resume(h, 0) == -1, "no pause left to resume");
    close_core(db, h);
    rm_db(path);
}

static void test_close_reopen(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/d.db", dir);
    for (int round = 0; round < 8; round++) {
        int64_t h = 0, db = open_core(path, &h), o[13];
        CHECK(db > 0 && h > 0, "round %d opened", round);
        stats(h, o);
        CHECK(o[1] == 0 && o[4] == 0 && o[2] == -1, "round %d: a fresh slot", round);
        put_one_tx(db, round * 10000, SQN_THRESHOLD_FRAMES + 100);
        // closed and removed while the worker may be at it, then made again under the same name
        close_core(db, h);
        CHECK(sqn_wal_detach(h) == -1, "round %d: a slot let go of is no more", round);
        rm_db(path);
    }
    int64_t h = 0, db = open_core(path, &h);
    CHECK(one_int(db, "SELECT count(*) FROM t") == 0, "made again empty");
    CHECK(text_is(db, "PRAGMA integrity_check", "ok"), "whole");
    close_core(db, h);
    rm_db(path);
}

static void test_fallbacks(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/e.db", dir);
    int64_t o[13];
    // checkpoints failing: FAIL_MOST of them, then the hook's own past 4000
    sqn_wal_test_fail(3);
    int64_t h = 0, db = open_core(path, &h);
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 10);
    // (each failure's backoff waited out by the worker's own timed wait)
    CHECK(sqn_wal_settle(h, 1) == -1, "fallen back");
    stats(h, o);
    CHECK(o[7] == 1, "fallen back after %d failures (runs %lld)", SQN_FAIL_MOST, (long long)o[4]);
    int32_t f = 0, d = 0;
    CHECK(sqn_wal_kick(h, &f, &d) == -1, "fallen back: the core checkpoints itself");
    put_one_tx(db, 10000, 4100);
    stats(h, o);
    CHECK(o[6] >= 1, "the hook checkpoints past 4000: %lld", (long long)o[6]);
    close_core(db, h);
    rm_db(path);
    // the worker's connection not opened
    sqn_wal_test_fail(2);
    db = open_core(path, &h);
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 10);
    CHECK(sqn_wal_settle(h, 0) == -1, "fallen back as it cannot open");
    close_core(db, h);
    rm_db(path);
    // the thread not made (none running now)
    sqn_wal_test_fail(0);
    sqn_wal_shutdown();
    sqn_wal_test_fail(1);
    db = open_core(path, &h);
    put_one_tx(db, 0, 4100);
    stats(h, o);
    CHECK(o[7] == 1 && o[6] >= 1, "no thread: the hook's own (%lld)", (long long)o[6]);
    close_core(db, h);
    rm_db(path);
    sqn_wal_test_fail(0);
    // the high water: the worker woken at once, and the commit never checkpoints beside it
    db = open_core(path, &h);
    put_one_tx(db, 0, SQN_HIGH_WATER_FRAMES + 100);
    put(db, 100000, 20, 100);
    // (the small commits after owe little: given back at the core's quiet checkpoint)
    (void)sqn_wal_kick(h, &f, &d);
    int32_t settled = sqn_wal_settle(h, 1);
    stats(h, o);
    CHECK(settled == 1, "given back by the worker: %d (frames %lld runs %lld wholes %lld partials %lld busies %lld waits %lld)", settled, (long long)o[0], (long long)o[4], (long long)o[5], (long long)o[8], (long long)o[9], (long long)o[10]);
    CHECK(o[6] == 0 && o[7] == 0, "no checkpoint of the hook's past the high water (%lld), not fallen back", (long long)o[6]);
    CHECK(text_is(db, "PRAGMA integrity_check", "ok"), "whole");
    close_core(db, h);
    rm_db(path);
    // not in WAL mode (as a database SQLite could not put in WAL): taken as the hook's, tried once, never again
    db = open_core(path, &h);
    CHECK(stq_exec(db, "PRAGMA journal_mode = DELETE") == 0 && text_is(db, "PRAGMA journal_mode", "delete"), "out of WAL");
    put(db, 0, 5, 100);
    CHECK(sqn_wal_kick(h, &f, &d) == 0, "kicked once");
    CHECK(sqn_wal_settle(h, 1) == -1, "no WAL: fallen back");
    stats(h, o);
    CHECK(o[4] == 1 && o[7] == 1, "one run (%lld), fallen back", (long long)o[4]);
    CHECK(sqn_wal_kick(h, &f, &d) == -1, "the core's own from now");
    close_core(db, h);
    rm_db(path);
}

// A kick while the worker is at it (its round begun before the last commit) runs another after it, unasked again.
static void test_kick_while_busy(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/f.db", dir);
    int64_t h = 0, db = open_core(path, &h), o[13];
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 10);
    CHECK(sqn_wal_settle(h, 0) == 1, "given back");
    // (small commits on the WAL begun again: none owes enough to wake the worker)
    put(db, 40000, 1, 100);
    int32_t f = 0, d = 0;
    sqn_wal_test_hold(1);
    CHECK(sqn_wal_kick(h, &f, &d) == 0, "kicked");
    sqn_wal_test_hold(-1); // the worker's round begun (what it covers counted), held before its checkpoint
    put(db, 50000, 1, 100);
    CHECK(sqn_wal_kick(h, &f, &d) == 0, "kicked while at it");
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 1, "the commit after its round begun given back with no second kick");
    stats(h, o);
    CHECK(o[4] >= 2, "a second round (%lld)", (long long)o[4]);
    close_core(db, h);
    rm_db(path);
}

// A WAL given back whole and begun again by a commit as large (or larger, or smaller) wakes the worker all the same.
static void test_wal_begun_again(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/g.db", dir);
    const int next[3] = {2500, 3000, 2100};
    for (int c = 0; c < 3; c++) {
        int64_t h = 0, db = open_core(path, &h), o[13];
        put_one_tx(db, 0, 2500);
        CHECK(sqn_wal_settle(h, 0) == 1, "case %d: the first given back", c);
        stats(h, o);
        int64_t runs = o[4], gen = o[11];
        put_one_tx(db, 100000, next[c]);
        stats(h, o);
        // (seen begun again only where its frames did not grow: the smaller one)
        CHECK(c != 2 || o[11] == gen + 1, "case %d: the WAL seen begun again (%lld -> %lld)", c, (long long)gen, (long long)o[11]);
        CHECK(sqn_wal_settle(h, 0) == 1, "case %d: 2500 -> %d given back unasked", c, next[c]);
        stats(h, o);
        CHECK(o[4] > runs, "case %d: by another round (%lld)", c, (long long)o[4]);
        close_core(db, h);
        rm_db(path);
    }
}

// (a test's) slot `h` as the worker keeps it, read under its lock: `what` 0 used, 1 detaching, 2 runs, 3 hw_waits.
static int64_t slot_field(int64_t h, int what) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = &g_slots[((uint64_t)h & 0xFFu) - 1];
    int64_t v = what == 0 ? s->used : what == 1 ? s->detaching : what == 2 ? s->runs : SQN_LOAD(s->hw_waits);
    pthread_mutex_unlock(&g_lock);
    return v;
}

static void *detach_on_thread(void *arg) {
    int64_t *h = arg;
    h[1] = sqn_wal_detach(h[0]);
    __atomic_store_n(&h[2], 1, __ATOMIC_RELEASE);
    return NULL;
}

// The worker's connection closed for good (its third failure) holds a detach back till the file is let go of; the
// database then removed and made again under its name is whole.
static void test_detach_while_closing(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/h.db", dir);
    int64_t h = 0, db = open_core(path, &h);
    sqn_wal_test_fail(3);
    sqn_wal_test_hold(3);
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 10);
    sqn_wal_test_hold(-3); // (three failures, their backoffs waited out by the worker, its connection about to close)
    stq_wal_hook_set(db, NULL, NULL);
    int64_t arg[3] = {h, -9, 0};
    pthread_t t;
    CHECK(pthread_create(&t, NULL, detach_on_thread, arg) == 0, "a thread");
    for (long i = 0; slot_field(h, 1) == 0 && i < 20000000; i++) sched_yield();
    CHECK(slot_field(h, 1) == 1, "the detach begun");
    CHECK(slot_field(h, 0) == 1 && __atomic_load_n(&arg[2], __ATOMIC_ACQUIRE) == 0, "the detach waits for the close");
    sqn_wal_test_hold(0);
    pthread_join(t, NULL);
    CHECK(arg[1] == 0, "then detached");
    sqn_wal_test_fail(0);
    stq_close(db);
    rm_db(path);
    db = open_core(path, &h);
    put_one_tx(db, 0, 100);
    CHECK(text_is(db, "PRAGMA integrity_check", "ok") && one_int(db, "SELECT count(*) FROM t") == 100, "made again, whole");
    close_core(db, h);
    rm_db(path);
}

// A round that gave every frame back while a commit began the WAL again (owing little by what was given back before)
// is followed by another, unasked.
static void test_whole_while_begun_again(const char dir[512]) {
    char path[1024], uri[1200];
    snprintf(path, sizeof path, "%s/i.db", dir);
    int64_t h = 0, db = open_core(path, &h), o[13];
    // a part given back first: a reader holding the first 2400 frames' snapshot
    sqn_wal_test_hold(1);
    put_one_tx(db, 0, 2400);
    sqn_wal_test_hold(-1);
    uri_of(uri, sizeof uri, path);
    int64_t rd = stq_open(uri, 0x2 | 0x40 | 0x8000, 0);
    stq_exec(rd, "BEGIN");
    CHECK(one_int(rd, "SELECT count(*) FROM t") == 2400, "the reader's snapshot");
    put_one_tx(db, 10000, 100);
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 0, "a part given back");
    stats(h, o);
    CHECK(o[8] >= 1, "partial (%lld)", (long long)o[8]);
    // the next round begun (held before its checkpoint) while the reader still holds the frames back
    sqn_wal_test_hold(1);
    int32_t f = 0, d = 0;
    CHECK(sqn_wal_kick(h, &f, &d) == 0, "kicked");
    sqn_wal_test_hold(-1);
    stq_exec(rd, "COMMIT");
    stq_close(rd);
    // the rest given back, held before it is noted; a commit begins the WAL again meanwhile
    sqn_wal_test_hold(2);
    sqn_wal_test_hold(101);
    sqn_wal_test_hold(-2);
    put_one_tx(db, 20000, 3000);
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 1, "the 3000 frames after given back unasked");
    close_core(db, h);
    rm_db(path);
}

// Commits while a reader holds frames back wait out the worker's backoff, never asking it again each.
static void test_backoff_kept(const char dir[512]) {
    char path[1024], uri[1200];
    snprintf(path, sizeof path, "%s/j.db", dir);
    int64_t h = 0, db = open_core(path, &h), o[13];
    sqn_wal_test_hold(1);
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 100);
    sqn_wal_test_hold(-1);
    uri_of(uri, sizeof uri, path);
    int64_t rd = stq_open(uri, 0x2 | 0x40 | 0x8000, 0);
    stq_exec(rd, "BEGIN");
    CHECK(one_int(rd, "SELECT count(*) FROM t") > 0, "the reader's snapshot");
    put_one_tx(db, 10000, 100);
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 0, "held back by the reader");
    // (the backoff's end put far off, so only a commit could bring the round sooner)
    sqn_slot_t *sl = &g_slots[((uint64_t)h & 0xFFu) - 1];
    pthread_mutex_lock(&g_lock);
    while (sl->busy) pthread_cond_wait(&g_done, &g_lock); // (a retry under way: its own backoff set first)
    int64_t far = now_ns() + (int64_t)3600 * 1000000000;
    sl->retry_at_ns = far;
    int64_t runs = sl->runs;
    pthread_mutex_unlock(&g_lock);
    put_one_tx(db, 20000, SQN_THRESHOLD_FRAMES);
    put(db, 30000, 30, 100);
    pthread_mutex_lock(&g_lock);
    int64_t at = sl->retry_at_ns, more = sl->runs - runs;
    int pend = sl->pending, busy = sl->busy;
    pthread_mutex_unlock(&g_lock);
    CHECK(at == far && more == 0 && pend == 1 && busy == 0, "the commits kept the backoff (%d, %lld more rounds)", at == far, (long long)more);
    stq_exec(rd, "COMMIT");
    stq_close(rd);
    int32_t k = sqn_wal_kick(h, (int32_t[]){0}, (int32_t[]){0});
    CHECK(k == 0, "kicked: the backoff dropped (%d)", k);
    CHECK(sqn_wal_settle(h, 1) == 1, "given back once the reader let go");
    stats(h, o);
    CHECK(o[6] == 0, "none in a commit");
    close_core(db, h);
    rm_db(path);
}

static void *high_water_on_thread(void *arg) {
    int64_t *a = arg;
    put_one_tx(a[0], 50000, SQN_HIGH_WATER_FRAMES + 100);
    __atomic_store_n(&a[1], 1, __ATOMIC_RELEASE);
    return NULL;
}

// A commit past the high water of one database while the worker is at another's waits briefly (fg cap 8 ms),
// returns without stalling on the other database, and still completes its own round once the worker frees up.
static void test_high_water_two(const char dir[512]) {
    char pa[1024], pb[1024];
    snprintf(pa, sizeof pa, "%s/k.db", dir);
    snprintf(pb, sizeof pb, "%s/l.db", dir);
    int64_t ha = 0, a = open_core(pa, &ha), hb = 0, b = open_core(pb, &hb), o[13];
    sqn_wal_test_hold(1);
    put_one_tx(a, 0, SQN_THRESHOLD_FRAMES + 10);
    sqn_wal_test_hold(-1); // (at a's)
    int64_t arg[2] = {b, 0};
    pthread_t t;
    CHECK(pthread_create(&t, NULL, high_water_on_thread, arg) == 0, "a thread");
    for (long i = 0; slot_field(hb, 3) == 0 && i < 20000000; i++) sched_yield();
    CHECK(slot_field(hb, 3) == 1, "b's commit entered high-water wait");
    for (long i = 0; __atomic_load_n(&arg[1], __ATOMIC_ACQUIRE) == 0 && i < 20000000; i++) sched_yield();
    CHECK(__atomic_load_n(&arg[1], __ATOMIC_ACQUIRE) == 1 && slot_field(hb, 2) == 0,
          "b's commit returned under fg cap while a was still held and b's round had not run");
    sqn_wal_test_hold(0);
    pthread_join(t, NULL);
    CHECK(sqn_wal_settle(hb, 0) == 1, "b given back");
    stats(hb, o);
    CHECK(o[4] >= 1 && o[10] == 1 && o[12] > 0 && o[6] == 0,
          "b's own round (%lld) waited once (%lld, %lld us), none in the commit",
          (long long)o[4], (long long)o[10], (long long)o[12]);
    CHECK(sqn_wal_settle(ha, 0) == 1, "a given back");
    close_core(a, ha);
    close_core(b, hb);
    rm_db(pa);
    rm_db(pb);
}

static double ms_since(int64_t t0) { return (double)(now_ns() - t0) / 1e6; }

struct hard_wait_ctx {
    int64_t h;
    pthread_mutex_t lock;
    pthread_cond_t cond;
    int mono;
    int done;
};

static void *hard_water_on_thread(void *arg) {
    struct hard_wait_ctx *ctx = arg;
    on_commit((void *)(uintptr_t)ctx->h, NULL, "main", SQN_HARD_WATER_FRAMES);
    pthread_mutex_lock(&ctx->lock);
    ctx->done = 1;
    pthread_cond_broadcast(&ctx->cond);
    pthread_mutex_unlock(&ctx->lock);
    return NULL;
}

// Verifies all three high-water tiers (fg 8ms cap, per-round single-wait skip, hard-water blocking even after a
// capped wait in the same round, and bg 50ms cap on the next round), hw_wait_us telemetry, and lock-free owed tracking.
static void test_high_water_caps_and_owed(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/cap.db", dir);
    int64_t h = 0, db = open_core(path, &h), o[13];
    CHECK(sqn_wal_owed_frames(-1) == -1, "invalid handle returns -1");
    CHECK(sqn_wal_owed_frames(h) == 0, "clean slot owes 0 frames");
    sqn_wal_test_hold(1);
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 100);
    sqn_wal_test_hold(-1);
    CHECK(sqn_wal_owed_frames(h) > 0, "held slot owes frames");
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 1, "settle round 1");
    CHECK(sqn_wal_owed_frames(h) == 0, "whole checkpoint clears owed even when frames remain >= threshold");
    CHECK(sqn_wal_pause(h) == 0, "pause");
    CHECK(sqn_wal_owed_frames(h) == -1, "paused slot returns -1");
    CHECK(sqn_wal_resume(h, 1) == 0, "resume");
    CHECK(sqn_wal_owed_frames(h) == 0, "resumed whole slot owes 0");

    // Hold round 2 at point 1 while testing fg (8 ms) cap and single-wait-per-round skip.
    sqn_wal_test_hold(1);
    put_one_tx(db, 10000, SQN_THRESHOLD_FRAMES + 100);
    sqn_wal_test_hold(-1);
    stats(h, o);
    int64_t runs_r2 = o[4];
    sqn_wal_set_fg(h, 1);
    int64_t t0 = now_ns();
    on_commit((void *)(uintptr_t)h, NULL, "main", SQN_HIGH_WATER_FRAMES + 100);
    double fg_ms = ms_since(t0);
    stats(h, o);
    int64_t waits_after_fg = o[10], us_after_fg = o[12];
    CHECK(o[4] == runs_r2 && waits_after_fg == 1 && us_after_fg > 0,
          "fg high-water cap (fg=%.2fms waits=%lld us=%lld)", fg_ms, (long long)waits_after_fg, (long long)us_after_fg);

    // A second capped high-water commit during the same worker round skips waiting immediately.
    t0 = now_ns();
    on_commit((void *)(uintptr_t)h, NULL, "main", SQN_HIGH_WATER_FRAMES + 150);
    double fg2_ms = ms_since(t0);
    stats(h, o);
    CHECK(o[4] == runs_r2 && o[10] == waits_after_fg && o[12] == us_after_fg,
          "same-round commit must skip wait (runs=%lld/%lld waits=%lld/%lld us=%lld/%lld fg2=%.2fms)",
          (long long)o[4], (long long)runs_r2, (long long)o[10], (long long)waits_after_fg,
          (long long)o[12], (long long)us_after_fg, fg2_ms);

    // Hard-water (>= 48000 frames) still blocks until release even though this round already hit hw_capped_run.
    // Wait on the thread's completion event with a 600ms deadline so an early cap regression fails immediately.
    struct hard_wait_ctx ctx;
    memset(&ctx, 0, sizeof ctx);
    ctx.h = h;
    CHECK(pthread_mutex_init(&ctx.lock, NULL) == 0, "hard-wait mutex");
    init_cond(&ctx.cond, &ctx.mono);
    pthread_t rt;
    CHECK(pthread_create(&rt, NULL, hard_water_on_thread, &ctx) == 0, "hard-wait thread");
    for (long i = 0; slot_field(h, 3) < 2 && i < 20000000; i++) sched_yield();
    CHECK(slot_field(h, 3) == 2, "hard-water commit entered wait");
    t0 = now_ns();
    pthread_mutex_lock(&ctx.lock);
    struct timespec until = deadline_after(ctx.mono, t0, 600000000LL);
    while (!ctx.done) {
        if (pthread_cond_timedwait(&ctx.cond, &ctx.lock, &until) == ETIMEDOUT) break;
    }
    int still_blocked = !ctx.done;
    pthread_mutex_unlock(&ctx.lock);
    CHECK(still_blocked, "hard-water commit must stay blocked past fg/bg caps even after hw_capped_run");
    sqn_wal_test_hold(0);
    pthread_join(rt, NULL);
    double hard_ms = ms_since(t0);
    pthread_cond_destroy(&ctx.cond);
    pthread_mutex_destroy(&ctx.lock);
    printf("high_water_hard: hard=%.2fms\n", hard_ms);
    CHECK(hard_ms >= 500.0 && ctx.done == 1, "hard-water commit must block until release (got %.2fms)", hard_ms);
    CHECK(sqn_wal_settle(h, 0) == 1, "worker drained after hold release");
    CHECK(sqn_wal_owed_frames(h) == 0, "owed returns to 0 after drain");
    stats(h, o);
    CHECK(o[4] > runs_r2 && o[10] == 2 && o[12] >= 500000,
          "hard-water recorded runs=%lld waits=%lld hw_wait_us=%lld",
          (long long)o[4], (long long)o[10], (long long)o[12]);
    int64_t us_before_bg = o[12];

    // Next round (runs advanced): background cap (50 ms) waits once again.
    sqn_wal_test_hold(1);
    put_one_tx(db, 20000, SQN_THRESHOLD_FRAMES + 100);
    sqn_wal_test_hold(-1);
    stats(h, o);
    int64_t runs_bg = o[4];
    sqn_wal_set_fg(h, 0);
    t0 = now_ns();
    on_commit((void *)(uintptr_t)h, NULL, "main", SQN_HIGH_WATER_FRAMES + 200);
    double bg_ms = ms_since(t0);
    stats(h, o);
    printf("high_water_caps: fg=%.2fms fg2=%.2fms bg=%.2fms hw_wait_us=%lld\n",
           fg_ms, fg2_ms, bg_ms, (long long)o[12]);
    CHECK(bg_ms >= 40.0 && o[4] == runs_bg, "bg high-water commit must wait ~50ms and return while its round is held (got %.2fms)", bg_ms);
    CHECK(o[10] == 3 && o[12] >= us_before_bg + 40000,
          "bg waits=%lld hw_wait_us=%lld (prev=%lld)",
          (long long)o[10], (long long)o[12], (long long)us_before_bg);
    sqn_wal_test_hold(0);
    CHECK(sqn_wal_settle(h, 0) == 1, "worker drained after bg round");
    CHECK(sqn_wal_owed_frames(h) == 0, "owed returns to 0 after bg drain");
    close_core(db, h);
    rm_db(path);
}

static void *high_water_hard_on_thread(void *arg) {
    int64_t *a = arg;
    on_commit((void *)(uintptr_t)a[0], NULL, "main", SQN_HARD_WATER_FRAMES);
    __atomic_store_n(&a[1], 1, __ATOMIC_RELEASE);
    return NULL;
}

// A hard-water commit (no wait cap) whose round, under way as it looks, covered it whole: let go of as that round
// ends, never waiting for another the worker has no cause to run.
static void test_high_water_covered(const char dir[512]) {
    char path[1024];
    snprintf(path, sizeof path, "%s/m.db", dir);
    int64_t h = 0, db = open_core(path, &h), o[13];
    put_one_tx(db, 0, 100); // real WAL frames below threshold so round 1 checkpoints real pages
    sqn_wal_test_hold(4);   // (the commit's hook held after its count, before it looks at the worker)
    int64_t arg[2] = {h, 0};
    pthread_t t;
    CHECK(pthread_create(&t, NULL, high_water_hard_on_thread, arg) == 0, "a thread");
    sqn_wal_test_hold(-4);
    // a round begun now counts that commit: held as it begins
    sqn_wal_test_hold(1);
    int32_t f = 0, d = 0;
    CHECK(sqn_wal_kick(h, &f, &d) == 0, "kicked");
    sqn_wal_test_hold(-1);
    sqn_wal_test_hold(104); // the hook goes on: the worker busy, so it would wait for the round after
    for (long i = 0; slot_field(h, 3) == 0 && i < 20000000; i++) sched_yield();
    CHECK(slot_field(h, 3) == 1, "the commit waits");
    sqn_wal_test_hold(101); // the round covers the commit whole: none after it
    for (long i = 0; __atomic_load_n(&arg[1], __ATOMIC_ACQUIRE) == 0 && i < 20000000; i++) sched_yield();
    CHECK(__atomic_load_n(&arg[1], __ATOMIC_ACQUIRE) == 1, "the commit let go of as the covering round ended");
    if (__atomic_load_n(&arg[1], __ATOMIC_ACQUIRE) == 1) {
        pthread_join(t, NULL);
    } else {
        // (stuck: let it go with the slot, so the run ends to say so; the connection touched once the thread is done)
        sqn_wal_detach(h);
        pthread_join(t, NULL);
        stq_wal_hook_set(db, NULL, NULL);
        h = 0;
    }
    if (h > 0) {
        stats(h, o);
        CHECK(o[4] == 1 && o[2] == o[1], "one round (%lld), every commit home", (long long)o[4]);
        close_core(db, h);
    } else {
        stq_close(db);
    }
    rm_db(path);
}

static int cmp_d(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return x < y ? -1 : x > y;
}

static void pct(const char *what, double *v, int n) {
    qsort(v, (size_t)n, sizeof *v, cmp_d);
    printf("%s n=%d p50=%.3f p99=%.3f max=%.3f\n", what, n, v[n / 2], v[(int)((double)n * 0.99)], v[n - 1]);
}

// One step of the bench, its result checked: a failure ends the run (exit 1), never a number measured on it.
#define BENCH_OK(c, ...)                                                                                               \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            fprintf(stderr, "bench:%d: ", __LINE__);                                                                   \
            fprintf(stderr, __VA_ARGS__);                                                                              \
            fputc('\n', stderr);                                                                                       \
            return 1;                                                                                                  \
        }                                                                                                              \
    } while (0)

// One side of the comparison: rounds of a large transaction (about 26 MiB of WAL, as the field's), each followed by
// small commits and point reads, as the core's foreground writes go between them; with `mix`, rounds of a middling one
// (700 frames) and 40 small commits each, so the WAL crosses 4000 frames on any of them, as on a device, with no pause
// between rounds (the worker never waited for). The WAL file is looked at after each round's large commit and at the
// round's end, for its largest.
static int bench(const char *mode, const char *dir, int rounds, int mix) {
    char path[1024], wal[1200];
    snprintf(path, sizeof path, "%s/bench-%s.db", dir, mode);
    snprintf(wal, sizeof wal, "%s-wal", path);
    rm_db(path);
    int bg = strcmp(mode, "bg") == 0;
    int64_t db, h = 0;
    if (bg) {
        db = open_core(path, &h);
        BENCH_OK(db > 0 && h > 0, "open with the worker");
    } else {
        db = stq_open(path, FLAGS, 5000);
        BENCH_OK(db > 0, "open");
        BENCH_OK(stq_exec(db, "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; "
                              "PRAGMA wal_autocheckpoint = 4000; PRAGMA journal_size_limit = 33554432; "
                              "CREATE TABLE IF NOT EXISTS t (k INTEGER PRIMARY KEY, v BLOB)") == 0,
                 "configure");
    }
    BENCH_OK(text_is(db, "PRAGMA journal_mode", "wal"), "in WAL");
    // the rows the rounds write over, all given back before the first round
    int32_t rc = 0;
    BENCH_OK(stq_exec(db, "BEGIN IMMEDIATE") == 0, "begin");
    int64_t ins = stq_prepare(db, "INSERT INTO t (k, v) VALUES (?, zeroblob(3500))", -1, &rc);
    BENCH_OK(ins > 0, "prepare insert");
    for (int k = 0; k < 6600; k++) {
        BENCH_OK(stq_bind_int64(ins, 1, k) == 0 && stq_step(ins) == 101 && stq_reset(ins) == 0, "insert %d", k);
    }
    stq_finalize(ins);
    BENCH_OK(stq_exec(db, "COMMIT") == 0, "commit");
    if (bg) {
        int32_t f = 0, d = 0;
        (void)sqn_wal_kick(h, &f, &d);
        BENCH_OK(sqn_wal_settle(h, 1) == 1, "the rows given back before the rounds");
    } else {
        int log = -1, done = -1;
        BENCH_OK(stq_wal_checkpoint(db, 0, &log, &done) == 0 && log == done, "the rows given back before the rounds");
    }
    int small_n = mix ? 40 : 250;
    int large_rows = mix ? 700 : 6600;
    double *small = calloc((size_t)rounds * (size_t)small_n, sizeof(double));
    double *first = calloc((size_t)rounds, sizeof(double));
    double *large = calloc((size_t)rounds, sizeof(double));
    double *reads = calloc((size_t)rounds * (size_t)small_n, sizeof(double));
    BENCH_OK(small && first && large && reads, "memory");
    int ns = 0, nr = 0;
    int64_t wal_peak = file_size(wal), commits = 0;
    // (each round's rows another length than the last's: SQLite writes no page a row's update leaves as it was)
    int64_t upd = stq_prepare(db, "UPDATE t SET v = zeroblob(?) WHERE k = ?", -1, &rc);
    int64_t one = stq_prepare(db, "UPDATE t SET v = zeroblob(200) WHERE k = ?", -1, &rc);
    int64_t sel = stq_prepare(db, "SELECT length(v) FROM t WHERE k = ?", -1, &rc);
    BENCH_OK(upd > 0 && one > 0 && sel > 0, "prepare");
    int64_t all0 = now_ns();
    for (int r = 0; r < rounds; r++) {
        int64_t t0 = now_ns();
        BENCH_OK(stq_exec(db, "BEGIN IMMEDIATE") == 0, "round %d begin", r);
        for (int k = 0; k < large_rows; k++) {
            BENCH_OK(stq_bind_int64(upd, 1, 3600 + (r % 4) * 10) == 0 && stq_bind_int64(upd, 2, mix ? (r * large_rows + k) % 6600 : k) == 0 &&
                         stq_step(upd) == 101 && stq_reset(upd) == 0,
                     "round %d update %d", r, k);
        }
        BENCH_OK(stq_exec(db, "COMMIT") == 0, "round %d commit", r);
        large[r] = ms_since(t0);
        commits += 1;
        int64_t wl = file_size(wal);
        if (wl > wal_peak) wal_peak = wl;
        for (int i = 0; i < small_n; i++) {
            int64_t t1 = now_ns();
            BENCH_OK(stq_bind_int64(one, 1, (r * 7919 + i * 31) % 6600) == 0 && stq_step(one) == 101 && stq_reset(one) == 0, "round %d small %d", r, i);
            double ms = ms_since(t1);
            commits += 1;
            if (i == 0) first[r] = ms;
            small[ns++] = ms;
            int64_t t2 = now_ns();
            BENCH_OK(stq_bind_int64(sel, 1, (i * 17) % 6600) == 0 && stq_step(sel) == 100, "round %d read %d", r, i);
            BENCH_OK(stq_column_int64(sel, 0) > 0 && stq_reset(sel) == 0, "round %d read %d", r, i);
            reads[nr++] = ms_since(t2);
        }
        int64_t w = file_size(wal);
        if (w > wal_peak) wal_peak = w;
        // (the next round as a burst after the last was given back, as on a device)
        if (bg && !mix) {
            int32_t f = 0, d = 0;
            (void)sqn_wal_kick(h, &f, &d);
            BENCH_OK(sqn_wal_settle(h, 1) == 1, "round %d given back", r);
        }
    }
    double all_ms = ms_since(all0);
    stq_finalize(upd), stq_finalize(one), stq_finalize(sel);
    printf("mode=%s threshold=%d rounds=%d mix=%d wal_bytes=%lld wal_peak_bytes=%lld\n", mode, bg ? SQN_THRESHOLD_FRAMES : 4000, rounds, mix,
           (long long)file_size(wal), (long long)wal_peak);
    printf("throughput commits_per_s=%.1f wall_ms=%.3f\n", (double)commits * 1000.0 / all_ms, all_ms);
    pct("small_commit_ms", small, ns);
    pct("first_write_ms", first, rounds);
    pct("large_tx_ms", large, rounds);
    pct("point_read_ms", reads, nr);
    free(small), free(first), free(large), free(reads);
    if (bg) {
        int64_t o[13];
        stats(h, o);
        printf("worker runs=%lld wholes=%lld partials=%lld busies=%lld hook_ckpts=%lld hw_waits=%lld fallback=%lld\n", (long long)o[4], (long long)o[5],
               (long long)o[8], (long long)o[9], (long long)o[6], (long long)o[10], (long long)o[7]);
    }
    int64_t t3 = now_ns();
    int whole = text_is(db, "PRAGMA integrity_check", "ok");
    printf("integrity=%s integrity_ms=%.3f\n", whole ? "ok" : "BAD", ms_since(t3));
    int64_t t4 = now_ns();
    if (bg) {
        BENCH_OK(stq_wal_hook_set(db, NULL, NULL) == 0 && sqn_wal_detach(h) == 0, "detach");
    }
    printf("detach_ms=%.3f\n", ms_since(t4));
    int64_t t5 = now_ns();
    BENCH_OK(stq_close(db) == 0, "close");
    printf("close_ms=%.3f\n", ms_since(t5));
    rm_db(path);
    return whole ? 0 : 1;
}

// Pure deterministic mixed high-water stress test with the real C worker thread (no sleep): ~88 MiB total across two
// phases (phase 1 <= 53 MiB, settled to reset WAL before phase 2 ~35 MiB), interleaving bulk transactions with
// foreground small writes and point reads, checking every SQLite call, bounding peak WAL size, and reporting telemetry.
static void test_high_water_mixed_stress(const char dir[512]) {
    char path[1024], wal[1200];
    snprintf(path, sizeof path, "%s/mixed_stress.db", dir);
    snprintf(wal, sizeof wal, "%s-wal", path);
    rm_db(path);
    int64_t h = 0, db = open_core(path, &h), o[13];
    CHECK(db > 0 && h > 0, "mixed_stress opened and attached");
    sqn_wal_set_fg(h, 1);

    int32_t rc = 0;
    const int phase1_rounds = 6;
    const int total_rounds = 10; // ~88 MiB total across two phases (phase 1 <= 53 MiB, settled to reset WAL before phase 2 ~35 MiB)
    const int bulk_rows = 2200; // ~8 MiB+ per round
    const int fg_small_n = 25;
    int64_t ins = stq_prepare(db, "INSERT OR REPLACE INTO t (k, v) VALUES (?, zeroblob(?))", -1, &rc);
    int64_t fg_ins = stq_prepare(db, "INSERT OR REPLACE INTO t (k, v) VALUES (?, zeroblob(128))", -1, &rc);
    int64_t sel = stq_prepare(db, "SELECT length(v) FROM t WHERE k = ?", -1, &rc);
    CHECK(ins > 0 && fg_ins > 0 && sel > 0, "mixed_stress prepared statements");

    int64_t wal_peak_bytes = 0;
    double fg_small_max_ms = 0.0;
    int64_t total_t0 = now_ns();
    for (int r = 0; r < total_rounds; r++) {
        CHECK(stq_exec(db, "BEGIN IMMEDIATE") == 0, "mixed_stress round %d begin", r);
        int64_t blob_len = 3500 + (r % 4) * 10;
        for (int i = 0; i < bulk_rows; i++) {
            int64_t key = (int64_t)r * bulk_rows + i;
            CHECK(stq_bind_int64(ins, 1, key) == 0 && stq_bind_int64(ins, 2, blob_len) == 0 &&
                      stq_step(ins) == 101 && stq_reset(ins) == 0,
                  "mixed_stress round %d bulk %d", r, i);
        }
        CHECK(stq_exec(db, "COMMIT") == 0, "mixed_stress round %d commit", r);
        int64_t w = file_size(wal);
        if (w > wal_peak_bytes) wal_peak_bytes = w;

        for (int j = 0; j < fg_small_n; j++) {
            int64_t fg_key = 1000000LL + (int64_t)r * fg_small_n + j;
            int64_t t0 = now_ns();
            CHECK(stq_bind_int64(fg_ins, 1, fg_key) == 0 && stq_step(fg_ins) == 101 && stq_reset(fg_ins) == 0,
                  "mixed_stress round %d fg write %d", r, j);
            double ms = ms_since(t0);
            if (ms > fg_small_max_ms) fg_small_max_ms = ms;
            CHECK(stq_bind_int64(sel, 1, fg_key) == 0 && stq_step(sel) == 100 &&
                      stq_column_int64(sel, 0) == 128 && stq_reset(sel) == 0,
                  "mixed_stress round %d fg read %d", r, j);
        }
        w = file_size(wal);
        if (w > wal_peak_bytes) wal_peak_bytes = w;
        if (r == phase1_rounds - 1) {
            CHECK(sqn_wal_settle(h, 1) >= 0, "mixed_stress phase1 on_commit settle");
            stats(h, o);
            CHECK(o[4] >= 1 && o[5] >= 1, "mixed_stress on_commit woke worker runs=%lld wholes=%lld",
                  (long long)o[4], (long long)o[5]);
            int32_t f = 0, d = 0;
            (void)sqn_wal_kick(h, &f, &d);
            CHECK(sqn_wal_settle(h, 1) == 1, "mixed_stress phase1 worker settled");
        }
    }
    double wall_ms = ms_since(total_t0);
    stq_finalize(ins);
    stq_finalize(fg_ins);
    stq_finalize(sel);

    int32_t f = 0, d = 0;
    (void)sqn_wal_kick(h, &f, &d);
    CHECK(sqn_wal_settle(h, 1) == 1, "mixed_stress worker settled");
    stats(h, o);
    int64_t want_rows = (int64_t)total_rounds * (bulk_rows + fg_small_n);
    CHECK(one_int(db, "SELECT count(*) FROM t") == want_rows, "mixed_stress row count");
    CHECK(text_is(db, "PRAGMA integrity_check", "ok"), "mixed_stress integrity_check");
    CHECK(o[4] >= 2 && o[5] >= 2 && o[7] == 0 && o[11] >= 1,
          "mixed_stress worker runs=%lld wholes=%lld fallback=%lld wal_gen=%lld",
          (long long)o[4], (long long)o[5], (long long)o[7], (long long)o[11]);
    CHECK(wal_peak_bytes > 0 && wal_peak_bytes <= 64LL * 1024LL * 1024LL,
          "mixed_stress wal_peak_bytes=%lld out of bounds", (long long)wal_peak_bytes);
    printf("high_water_mixed_stress: wal_peak_bytes=%lld runs=%lld wholes=%lld wal_gen=%lld hw_waits=%lld hw_wait_us=%lld fg_small_max_ms=%.3f wall_ms=%.3f\n",
           (long long)wal_peak_bytes, (long long)o[4], (long long)o[5], (long long)o[11], (long long)o[10], (long long)o[12],
           fg_small_max_ms, wall_ms);
    close_core(db, h);
    rm_db(path);
}

int main(int argc, char **argv) {
    g_self = argv[0];
    if (argc == 3 && strcmp(argv[1], "--child-read") == 0) return child_read(argv[2]);
    if (argc == 3 && strcmp(argv[1], "--child-crash") == 0) return child_crash(argv[2]);
    if (stq_libversion_number() < 3051003 || !stq_has_vfs("unix-excl")) {
        fprintf(stderr, "sql_native_wal_worker_test: SQLite %d without the WAL-reset fix or unix-excl\n", stq_libversion_number());
        return 1;
    }
    if (argc >= 4 && strcmp(argv[1], "--bench") == 0) {
        return bench(argv[2], argv[3], argc >= 5 ? atoi(argv[4]) : 16, argc >= 6 && strcmp(argv[5], "mix") == 0);
    }
    const char *tmp = getenv("TMPDIR");
    struct stat info;
    if (!tmp || !*tmp || stat(tmp, &info) != 0 || !S_ISDIR(info.st_mode)) tmp = "/tmp";
    char tdir[512];
    int n = snprintf(tdir, sizeof tdir, "%s/sqn-wal-XXXXXX", tmp);
    if (n < 0 || (size_t)n >= sizeof tdir) return 1;
    if (mkdtemp(tdir) == NULL) return 1;
    test_threshold_and_cold(tdir);
    test_inherited(tdir);
    test_pause_truncate(tdir);
    test_close_reopen(tdir);
    test_fallbacks(tdir);
    test_kick_while_busy(tdir);
    test_wal_begun_again(tdir);
    test_detach_while_closing(tdir);
    test_whole_while_begun_again(tdir);
    test_backoff_kept(tdir);
    test_high_water_two(tdir);
    test_high_water_caps_and_owed(tdir);
    test_high_water_covered(tdir);
    test_high_water_mixed_stress(tdir);
    sqn_wal_shutdown();
    CHECK(sqn_wal_settle(1, 0) == -1, "nothing attached after");
    rmdir(tdir);
    if (failed) return 1;
    printf("sql_native_wal_worker_test: ok (SQLite %d, threshold %d frames)\n", stq_libversion_number(), SQN_THRESHOLD_FRAMES);
    return 0;
}
