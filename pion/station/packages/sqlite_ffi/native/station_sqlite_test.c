// Unit tests for `station_sqlite.c` (plain -DNDEBUG, ASan+UBSan, TSan).
// Uses self-contained mock `sqlite3_*` symbols so `c-shims` runs with zero external library
// dependencies while thoroughly exercising handle tables, generation UAF guards,
// `stq_stmt_readonly`, `stq_bind_parameter_count`, `stq_reset` vs `stq_clear_bindings`,
// and concurrent table access.

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <unistd.h>
#include "station_sqlite.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef _WIN32
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#if defined(__linux__)
#include <sys/syscall.h>
#endif
#endif

#define REQUIRE(cond)                                                            \
    do {                                                                         \
        if (!(cond)) {                                                           \
            fprintf(stderr, "station_sqlite_test FAIL at %s:%d: %s\n", __FILE__, \
                    __LINE__, #cond);                                            \
            exit(1);                                                             \
        }                                                                        \
    } while (0)

typedef struct sqlite3_stmt sqlite3_stmt;

#ifdef _MSC_VER
typedef __int64 mock_sqlite3_int64;
#else
typedef long long mock_sqlite3_int64;
#endif

typedef struct mock_sqlite3_io_methods mock_sqlite3_io_methods;
typedef struct mock_sqlite3_file mock_sqlite3_file;
struct mock_sqlite3_file {
    const mock_sqlite3_io_methods *pMethods;
    int sync_calls;
    int sync_fail;
    int read_calls;
    int read_fail;
    int file_size_calls;
    int file_size_fail;
    int64_t file_size;
    int64_t last_read_off;
    int last_read_len;
    uint8_t read_buf[100];
};
struct mock_sqlite3_io_methods {
    int iVersion;
    int (*xClose)(mock_sqlite3_file *);
    int (*xRead)(mock_sqlite3_file *, void *, int iAmt, mock_sqlite3_int64 iOfst);
    int (*xWrite)(mock_sqlite3_file *, const void *, int iAmt, mock_sqlite3_int64 iOfst);
    int (*xTruncate)(mock_sqlite3_file *, mock_sqlite3_int64 size);
    int (*xSync)(mock_sqlite3_file *, int flags);
    int (*xFileSize)(mock_sqlite3_file *, mock_sqlite3_int64 *pSize);
};

static int mock_file_read(mock_sqlite3_file *f, void *buf, int iAmt, mock_sqlite3_int64 iOfst) {
    f->read_calls++;
    f->last_read_off = (int64_t)iOfst;
    f->last_read_len = iAmt;
    if (f->read_fail || iAmt < 0 || iOfst < 0) {
        return 10;
    }
    if (f->file_size > 0) {
        if ((int64_t)iOfst >= f->file_size) {
            memset(buf, 0, (size_t)iAmt);
            return 522; // SQLITE_IOERR_SHORT_READ
        }
        int64_t avail = f->file_size - (int64_t)iOfst;
        int take = avail < (int64_t)iAmt ? (int)avail : iAmt;
        for (int i = 0; i < take; i++) {
            ((uint8_t *)buf)[i] = (uint8_t)(((int64_t)iOfst + i) & 0xFF);
        }
        if (take < iAmt) {
            memset((uint8_t *)buf + take, 0, (size_t)(iAmt - take));
            return 522; // SQLITE_IOERR_SHORT_READ
        }
        return 0;
    }
    if (iOfst != 0 || iAmt > (int)sizeof(f->read_buf)) {
        return 10;
    }
    memcpy(buf, f->read_buf, (size_t)iAmt);
    return 0;
}

static int mock_file_sync(mock_sqlite3_file *f, int flags) {
    (void)flags;
    f->sync_calls++;
    return f->sync_fail ? 10 : 0;
}

static int mock_file_size(mock_sqlite3_file *f, mock_sqlite3_int64 *pSize) {
    f->file_size_calls++;
    if (f->file_size_fail) {
        return 10;
    }
    *pSize = (mock_sqlite3_int64)f->file_size;
    return 0;
}

static const mock_sqlite3_io_methods g_mock_io_methods = {
    1,
    NULL,
    mock_file_read,
    NULL,
    NULL,
    mock_file_sync,
    mock_file_size,
};

static const mock_sqlite3_io_methods g_mock_io_methods_null_xread = {
    1,
    NULL,
    NULL,
    NULL,
    NULL,
    mock_file_sync,
    mock_file_size,
};

static const mock_sqlite3_io_methods g_mock_io_methods_null_xsize = {
    1,
    NULL,
    mock_file_read,
    NULL,
    NULL,
    mock_file_sync,
    NULL,
};

static const mock_sqlite3_io_methods g_mock_io_methods_v0 = {
    0,
    NULL,
    mock_file_read,
    NULL,
    NULL,
    mock_file_sync,
    mock_file_size,
};

struct sqlite3 {
    int flags;
    int no_ckpt;
    int qpsg;
    int busy_timeout;
    int changes;
    int autocommit;
    int progress_every;
    int (*progress)(void *);
    void *progress_arg;
    int (*busy)(void *, int);
    void *busy_arg;
    int cache_misses;
    int cache_writes;
    int write_status;
    int errcode;
    int ext_errcode;
    int main_txn_state;
    int temp_txn_state;
    int64_t cached; // bytes its page cache keeps (`sqlite3_db_release_memory` frees them)
    int released;
    int schema_grown; // bytes its schema holds past 2 KiB
    int schema_gone; // its schema let go of, till the test says it was read again
    int schema_reads; // `SQLITE_DBSTATUS_SCHEMA_USED` asked (SQLite walks the whole schema to answer it)
    int stmt_bytes; // what its statements hold
    int stmt_reads; // `SQLITE_DBSTATUS_STMT_USED` asked (SQLite walks every statement kept to answer it)
    sqlite3_stmt *beside; // a statement on it no handle of the table names
    mock_sqlite3_file main_file;
    int file_ctl_rc;
    int file_ctl_null;
};

struct sqlite3_stmt {
    int readonly;
    int param_count;
    int bound_mask;
    int reset_count;
    int clear_count;
    int vm_steps;
    struct sqlite3 *db;
    int pragma_busy; // `PRAGMA busy_timeout`: one row, the connection's busy timeout
};

typedef struct sqlite3 sqlite3;

// The connection the mock opened last.
static sqlite3 *g_last_opened;

#ifndef _WIN32
static const char *g_open_barrier_path = NULL;
static pthread_mutex_t g_open_barrier_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_open_barrier_cv = PTHREAD_COND_INITIALIZER;
static int g_open_barrier_entered = 0;
static int g_open_barrier_release = 0;
static int g_close_barrier_entered = 0;
static int g_close_barrier_release = 0;

#if defined(__linux__)
static const char *g_fsync_swap_trigger_path = NULL;
static const char *g_fsync_swap_next_path = NULL;
static int g_fsync_swap_fired = 0;
static const char *g_post_open_swap_trigger_path = NULL;
static const char *g_post_open_swap_next_path = NULL;
static int g_post_open_swap_fired = 0;
static uint64_t g_open_call_count = 0;
static const char *g_open_count_path = NULL;

// Deterministic test-only open wrapper (zero production hooks in station_sqlite.c):
// swaps the inode at `g_fsync_swap_trigger_path` once right before delegating to SYS_openat,
// or at `g_post_open_swap_trigger_path` right after SYS_openat returns (before fstat).
int open(const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    const char *trigger = __atomic_load_n(&g_fsync_swap_trigger_path, __ATOMIC_ACQUIRE);
    if (trigger && strcmp(path, trigger) == 0) {
        const char *next = __atomic_load_n(&g_fsync_swap_next_path, __ATOMIC_ACQUIRE);
        __atomic_store_n(&g_fsync_swap_trigger_path, NULL, __ATOMIC_RELEASE);
        if (next && rename(next, path) == 0) {
            __atomic_store_n(&g_fsync_swap_fired, 1, __ATOMIC_RELEASE);
        }
    }
    const char *cnt_path = __atomic_load_n(&g_open_count_path, __ATOMIC_ACQUIRE);
    if (cnt_path && strcmp(path, cnt_path) == 0) {
        __atomic_add_fetch(&g_open_call_count, 1u, __ATOMIC_RELEASE);
    }
    int fd = (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode);
    const char *post_trigger = __atomic_load_n(&g_post_open_swap_trigger_path, __ATOMIC_ACQUIRE);
    if (fd >= 0 && post_trigger && strcmp(path, post_trigger) == 0) {
        const char *post_next = __atomic_load_n(&g_post_open_swap_next_path, __ATOMIC_ACQUIRE);
        __atomic_store_n(&g_post_open_swap_trigger_path, NULL, __ATOMIC_RELEASE);
        if (post_next && rename(post_next, path) == 0) {
            __atomic_store_n(&g_post_open_swap_fired, 1, __ATOMIC_RELEASE);
        }
    }
    return fd;
}

static uint64_t g_stat_call_count = 0;
static const char *g_stat_eio_path = NULL;
static int g_stat_eio_seen = 0;

int stat(const char *path, struct stat *st) {
    __atomic_add_fetch(&g_stat_call_count, 1u, __ATOMIC_RELEASE);
    const char *eio_p = __atomic_load_n(&g_stat_eio_path, __ATOMIC_ACQUIRE);
    if (eio_p != NULL && strcmp(path, eio_p) == 0) {
        int n = __atomic_add_fetch(&g_stat_eio_seen, 1, __ATOMIC_ACQ_REL);
        if (n == 2) {
            errno = EIO;
            return -1;
        }
    }
    int rc = (int)syscall(SYS_newfstatat, AT_FDCWD, path, st, 0);
    if (rc != 0 && strchr(path, '/') == NULL) {
        size_t n = strlen(path);
        if (n > 3u && strcmp(path + n - 3u, ".db") == 0) {
            memset(st, 0, sizeof(*st));
            st->st_mode = S_IFREG | 0600;
            st->st_dev = 0xfeed;
            ino_t h = 1;
            for (size_t i = 0; i < n; i++) h = h * 131u + (unsigned char)path[i];
            st->st_ino = h ? h : 1;
            return 0;
        }
    }
    return rc;
}

static pthread_mutex_t g_read_barrier_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_read_barrier_cv = PTHREAD_COND_INITIALIZER;
static int g_read_barrier_arm = 0;
static int g_read_barrier_entered = 0;
static int g_read_barrier_release = 0;

ssize_t read(int fd, void *buf, size_t count) {
    if (__atomic_load_n(&g_read_barrier_arm, __ATOMIC_ACQUIRE)) {
        int expected = 1;
        if (__atomic_compare_exchange_n(&g_read_barrier_arm, &expected, 0, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
            pthread_mutex_lock(&g_read_barrier_mu);
            g_read_barrier_entered = 1;
            pthread_cond_broadcast(&g_read_barrier_cv);
            while (!g_read_barrier_release) {
                pthread_cond_wait(&g_read_barrier_cv, &g_read_barrier_mu);
            }
            pthread_mutex_unlock(&g_read_barrier_mu);
        }
    }
    return (ssize_t)syscall(SYS_read, fd, buf, count);
}

typedef struct {
    const char *path;
    int32_t rc;
} stq_read_job_t;

static void *stq_read_worker(void *arg) {
    stq_read_job_t *job = (stq_read_job_t *)arg;
    uint8_t buf[64];
    job->rc = stq_read_small_file(job->path, buf, sizeof(buf));
    return NULL;
}
#endif

static int count_open_fds_bounded(void) {
    struct rlimit rl;
    int limit = 4096;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur < (rlim_t)limit) {
        limit = (int)rl.rlim_cur;
    }
    int n = 0;
    for (int f = 0; f < limit; f++) {
        if (fcntl(f, F_GETFD) != -1) n++;
    }
    return n;
}

static void *stq_barrier_open_worker(void *arg) {
    const char *p = (const char *)arg;
    int64_t h = stq_open(p, 2 | 64 | 32768, 250);
    REQUIRE(h > 0);
    pthread_mutex_lock(&g_open_barrier_mu);
    g_close_barrier_entered = 1;
    pthread_cond_broadcast(&g_open_barrier_cv);
    while (!g_close_barrier_release) {
        pthread_cond_wait(&g_open_barrier_cv, &g_open_barrier_mu);
    }
    pthread_mutex_unlock(&g_open_barrier_mu);
    REQUIRE(stq_close(h) == 0);
    return NULL;
}

typedef struct stq_open_rc_job {
    const char *path;
    int64_t rc;
} stq_open_rc_job_t;

static void *stq_open_swap_worker(void *arg) {
    stq_open_rc_job_t *job = (stq_open_rc_job_t *)arg;
    job->rc = stq_open(job->path, 2 | 64 | 32768, 250);
    return NULL;
}
#endif

int sqlite3_config(int op, ...) {
    REQUIRE(op == 9); // SQLITE_CONFIG_MEMSTATUS
    va_list args;
    va_start(args, op);
    int enabled = va_arg(args, int);
    va_end(args);
    REQUIRE(enabled == 0);
    return 0;
}

static int64_t g_mock_open_calls = 0;
static int64_t g_mock_close_calls = 0;
static pthread_mutex_t g_derived_pause_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_derived_pause_cv = PTHREAD_COND_INITIALIZER;
static const char *g_derived_pause_path = NULL;
static int g_derived_pause_entered = 0;
static int g_derived_pause_release = 0;

int sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs) {
    (void)vfs;
    REQUIRE((flags & STQ_OPEN_DERIVED) == 0);
    __atomic_add_fetch(&g_mock_open_calls, 1, __ATOMIC_RELAXED);
#ifndef _WIN32
    pthread_mutex_lock(&g_open_barrier_mu);
    int hit_barrier = (g_open_barrier_path != NULL && filename != NULL && strcmp(filename, g_open_barrier_path) == 0);
    if (hit_barrier) {
        g_open_barrier_entered = 1;
        pthread_cond_broadcast(&g_open_barrier_cv);
        while (!g_open_barrier_release) {
            pthread_cond_wait(&g_open_barrier_cv, &g_open_barrier_mu);
        }
    }
    pthread_mutex_unlock(&g_open_barrier_mu);
#endif
    pthread_mutex_lock(&g_derived_pause_mu);
    if (g_derived_pause_path != NULL && filename != NULL && strcmp(filename, g_derived_pause_path) == 0) {
        g_derived_pause_entered = 1;
        pthread_cond_broadcast(&g_derived_pause_cv);
        while (!g_derived_pause_release) {
            pthread_cond_wait(&g_derived_pause_cv, &g_derived_pause_mu);
        }
    }
    pthread_mutex_unlock(&g_derived_pause_mu);
    if (filename == NULL || strcmp(filename, "fail_open") == 0) {
        *db = NULL;
        return 14; // SQLITE_CANTOPEN
    }
    sqlite3 *conn = (sqlite3 *)calloc(1, sizeof(sqlite3));
    if (conn == NULL) {
        return 7; // SQLITE_NOMEM
    }
    conn->flags = flags;
    conn->autocommit = 1;
    conn->main_file.pMethods = &g_mock_io_methods_null_xread;
    *db = conn;
    __atomic_store_n(&g_last_opened, conn, __ATOMIC_RELAXED);
    return 0;
}

int sqlite3_file_control(sqlite3 *db, const char *zDbName, int op, void *pArg) {
    if (db == NULL || zDbName == NULL || strcmp(zDbName, "main") != 0 || op != 7 || pArg == NULL) {
        return 1;
    }
    if (db->file_ctl_rc != 0) {
        return db->file_ctl_rc;
    }
    mock_sqlite3_file **out = (mock_sqlite3_file **)pArg;
    *out = db->file_ctl_null ? NULL : &db->main_file;
    return 0;
}

void sqlite3_progress_handler(sqlite3 *db, int n, int (*cb)(void *), void *arg) {
    db->progress_every = n;
    db->progress = n > 0 ? cb : NULL;
    db->progress_arg = n > 0 ? arg : NULL;
}

int sqlite3_db_status(sqlite3 *db, int op, int *cur, int *hiwtr, int resetFlg) {
    (void)resetFlg;
    // (what it holds: its page cache, a schema of 2 KiB and what it grew by, its statements as the test says)
    if (op == 2) {
        db->schema_reads++;
    }
    if (op == 3) {
        db->stmt_reads++;
    }
    if (op == 9) {
        *cur = db->cache_writes;
        *hiwtr = 0;
        return db->write_status;
    }
    *cur = op == 8 ? db->cache_misses : op == 1 ? (int)db->cached : op == 2 ? (db->schema_gone ? 0 : 2048 + db->schema_grown) : op == 3 ? db->stmt_bytes : 0;
    *hiwtr = 0;
    return 0;
}

// SQLite's allocator as the mock keeps it: bytes held now and the most held, the whole process's.
static int64_t g_mem_used = 1024, g_mem_high = 1024;

int64_t sqlite3_memory_used(void) { return g_mem_used; }

int64_t sqlite3_memory_highwater(int reset) {
    int64_t hi = g_mem_high;
    if (reset) {
        g_mem_high = g_mem_used;
    }
    return hi;
}

// A read that fills the connection's page cache with `pages` pages of 4 KiB.
static void mock_fill_cache(sqlite3 *db, int pages) {
    db->cached += (int64_t)pages * 4096;
    g_mem_used += (int64_t)pages * 4096;
    if (g_mem_used > g_mem_high) {
        g_mem_high = g_mem_used;
    }
}

int sqlite3_db_release_memory(sqlite3 *db) {
    g_mem_used -= db->cached;
    db->cached = 0;
    db->released++;
    return 0;
}

// Runs the VM `steps` steps as SQLite would, its progress handler looked at every `progress_every`: the step it was
// interrupted at, or -1.
static int run_steps(sqlite3 *db, int steps) {
    for (int i = 1; i <= steps; i++) {
        if (db->progress != NULL && db->progress_every > 0 && i % db->progress_every == 0 && db->progress(db->progress_arg)) {
            return i;
        }
    }
    return -1;
}

// A backup as SQLite's: refused while `dst` has a transaction open; otherwise each page in one step.
struct sqlite3_backup {
    sqlite3 *dst;
    sqlite3 *src;
    int rc;
};
typedef struct sqlite3_backup sqlite3_backup;
static int g_backups_done;

sqlite3_backup *sqlite3_backup_init(sqlite3 *dst, const char *dst_name, sqlite3 *src, const char *src_name) {
    if (dst == NULL || src == NULL || strcmp(dst_name, "main") != 0 || strcmp(src_name, "main") != 0 || !dst->autocommit) {
        return NULL;
    }
    sqlite3_backup *b = (sqlite3_backup *)calloc(1, sizeof(sqlite3_backup));
    REQUIRE(b != NULL);
    b->dst = dst;
    b->src = src;
    return b;
}

int sqlite3_backup_step(sqlite3_backup *b, int pages) {
    b->rc = pages < 0 && b->src->autocommit ? 101 : 5; // SQLITE_DONE, else SQLITE_BUSY
    return b->rc;
}

int sqlite3_backup_finish(sqlite3_backup *b) {
    int rc = b->rc == 101 ? 0 : b->rc;
    if (rc == 0) {
        g_backups_done++;
    }
    free(b);
    return rc;
}

typedef struct sqlite3_context { int result; } sqlite3_context;
typedef struct sqlite3_value { int type, len; const char *text; int64_t number; } sqlite3_value;
typedef void (*stq_scalar)(sqlite3_context *, int, sqlite3_value **);
static _Thread_local stq_scalar scalar;
static _Thread_local int reg_error, closed;

int sqlite3_create_function_v2(sqlite3 *db, const char *name, int argc, int flags, void *data,
                               stq_scalar fn, stq_scalar step, void (*last)(sqlite3_context *), void (*drop)(void *)) {
    REQUIRE(db && !strcmp(name, "stq_search_match") && argc == -1 && flags == 0x200801);
    REQUIRE(fn && !data && !step && !last && !drop);
    scalar = fn;
    return reg_error;
}

int sqlite3_value_type(sqlite3_value *v) { return v->type; }
int64_t sqlite3_value_int64(sqlite3_value *v) { return v->number; }
const unsigned char *sqlite3_value_text(sqlite3_value *v) { return (const unsigned char *)v->text; }
int sqlite3_value_bytes(sqlite3_value *v) { return v->len; }
void sqlite3_result_int(sqlite3_context *ctx, int result) { ctx->result = result; }

static int candidate(int argc, sqlite3_value **args) {
    sqlite3_context ctx = {-1};
    scalar(&ctx, argc, args);
    return ctx.result;
}

#define TEXT(s) ((sqlite3_value){3, (int)sizeof(s) - 1, (s), 0})
static void test_search_match(void) {
    REQUIRE(stq_has_search_match() == 1);
    int64_t h = stq_open(":memory:", 6, 0);
    REQUIRE(h > 0 && scalar);
    sqlite3_value spec = TEXT("E6:中文A3:kit"), mask = {.type = 1, .number = 2};
    sqlite3_value a = TEXT("中文"), b = TEXT("x\0KiT"), nil = {.type = 5};
    sqlite3_value *args[] = {&spec, &mask, &a, &b, &nil, &nil, &nil, &nil, &nil, &nil};
    REQUIRE(candidate(4, args) == 1);
    REQUIRE(candidate(3, args) == 0);
    REQUIRE(candidate(2, args) == 1 && candidate(11, args) == 1);
    spec = TEXT("E3:KiT");
    REQUIRE(candidate(4, args) == 1);
    spec = TEXT("E3:kit");
    REQUIRE(candidate(10, args) == 0);
    spec = TEXT("A2::x");
    a = TEXT("::X");
    REQUIRE(candidate(3, args) == 1);
    a = TEXT("İ");
    spec = TEXT("I1:i");
    REQUIRE(candidate(3, args) == 1);
    spec = TEXT("K1:k");
    REQUIRE(candidate(3, args) == 0);
    a = TEXT("K");
    REQUIRE(candidate(3, args) == 1);
    spec = TEXT("B2:ik");
    REQUIRE(candidate(3, args) == 1);
    a = TEXT("İ");
    REQUIRE(candidate(3, args) == 1);
    spec = TEXT("A1:z");
    a = TEXT("\\");
    b = TEXT("\\");
    REQUIRE(candidate(3, args) == 0);
    REQUIRE(candidate(4, args) == 1);
    b = nil;
    REQUIRE(candidate(4, args) == 0);
    for (int type = 1; type <= 4; type++) {
        if (type == 3) continue;
        b.type = type;
        REQUIRE(candidate(4, args) == 1);
    }
    mask.type = 3;
    REQUIRE(candidate(3, args) == 1);
    mask.type = 1;
    spec.type = 4;
    REQUIRE(candidate(3, args) == 1);
    sqlite3_value bad[] = {TEXT(""), TEXT("A"), TEXT("A:x"), TEXT("A0:"), TEXT("E1."),
        TEXT("E2:x"), TEXT("A1:z?"), TEXT("Q1:x"), TEXT("E1:\0"), TEXT("E18446744073709551617:x")};
    for (size_t j = 0; j < sizeof(bad) / sizeof(bad[0]); j++) {
        spec = bad[j];
        REQUIRE(candidate(3, args) == 1);
    }
    REQUIRE(stq_close(h) == 0);
}
#undef TEXT

static _Thread_local int no_ckpt_at_close;

int sqlite3_close_v2(sqlite3 *db) {
    no_ckpt_at_close = db != NULL ? db->no_ckpt : -1;
    __atomic_add_fetch(&g_mock_close_calls, 1, __ATOMIC_RELAXED);
    closed++;
    free(db);
    return 0;
}

static int config_rc, config_mismatch;
int sqlite3_db_config(sqlite3 *db, int op, ...) {
    if (op != 1006 && op != 1007) return 1;
    va_list args;
    va_start(args, op);
    int v = va_arg(args, int);
    if (op == 1006) db->no_ckpt = v;
    else db->qpsg = v;
    *va_arg(args, int *) = v ^ config_mismatch;
    va_end(args);
    return config_rc;
}

int sqlite3_busy_timeout(sqlite3 *db, int ms) {
    if (db != NULL) {
        db->busy_timeout = ms;
        db->busy = NULL;
        db->busy_arg = NULL;
    }
    return 0;
}

int sqlite3_busy_handler(sqlite3 *db, int (*cb)(void *, int), void *arg) {
    db->busy = cb;
    db->busy_arg = arg;
    db->busy_timeout = -1;
    return 0;
}

int sqlite3_exec(sqlite3 *db, const char *sql, void *callback, void *arg, char **errmsg) {
    (void)callback;
    (void)arg;
    (void)errmsg;
    if (db == NULL || sql == NULL) {
        return 21;
    }
    if (strcmp(sql, "PRAGMA writable_schema=RESET") == 0) {
        db->schema_gone = 1;
    }
    return 0;
}

int sqlite3_errcode(sqlite3 *db) {
    return db != NULL ? db->errcode : 0;
}

int sqlite3_extended_errcode(sqlite3 *db) {
    if (db == NULL) {
        return 0;
    }
    return db->ext_errcode != 0 ? db->ext_errcode : db->errcode;
}

const char *sqlite3_errmsg(sqlite3 *db) {
    return db != NULL ? "mock errmsg" : "out of memory";
}

const char *sqlite3_errstr(int rc) {
    return rc == 14 ? "unable to open database file" : "mock errstr";
}

int sqlite3_changes(sqlite3 *db) {
    return db != NULL ? db->changes : 0;
}

int64_t sqlite3_total_changes64(sqlite3 *db) {
    return db != NULL ? (int64_t)db->changes : 0;
}

int sqlite3_get_autocommit(sqlite3 *db) {
    return db != NULL ? db->autocommit : 1;
}

int sqlite3_txn_state(sqlite3 *db, const char *zSchema) {
    if (db == NULL) {
        return -1;
    }
    if (zSchema != NULL && strcmp(zSchema, "temp") == 0) {
        return db->temp_txn_state;
    }
    if (zSchema == NULL || strcmp(zSchema, "main") == 0) {
        return db->main_txn_state;
    }
    return 0;
}

static int g_threadsafe = 1;
int sqlite3_threadsafe(void) {
    return __atomic_load_n(&g_threadsafe, __ATOMIC_RELAXED);
}

sqlite3_stmt *sqlite3_next_stmt(sqlite3 *db, sqlite3_stmt *stmt) {
    return stmt == NULL ? db->beside : NULL;
}

static _Thread_local int ckpt_waits; // whether the last checkpoint waited for a lock another held
int sqlite3_wal_checkpoint_v2(sqlite3 *db, const char *zDb, int eMode, int *pnLog, int *pnCkpt) {
    ckpt_waits = db->busy != NULL ? db->busy(db->busy_arg, 0) : db->busy_timeout > 0;
    (void)zDb;
    (void)eMode;
    if (pnLog != NULL) *pnLog = 0;
    if (pnCkpt != NULL) *pnCkpt = 0;
    return 0;
}

int sqlite3_libversion_number(void) {
    return 3051003;
}

void *sqlite3_vfs_find(const char *name) {
    static int vfs;
    return name != NULL && strcmp(name, "unix-excl") == 0 ? &vfs : NULL;
}

// (the hook a connection was last given, and its argument)
typedef int (*wal_hook_fn)(void *, sqlite3 *, const char *, int);
static wal_hook_fn g_wal_hook_cb;
static void *g_wal_hook_arg;
void *sqlite3_wal_hook(sqlite3 *db, wal_hook_fn cb, void *arg) {
    (void)db;
    void *was = g_wal_hook_arg;
    g_wal_hook_cb = cb;
    g_wal_hook_arg = arg;
    return was;
}

int sqlite3_prepare_v2(sqlite3 *db, const char *sql, int bytes, sqlite3_stmt **stmt, const char **tail) {
    (void)tail;
    if (sql != NULL && bytes < 0) {
        bytes = (int)strlen(sql); // as SQLite reads -1: to its NUL
    }
    if (sql == NULL || bytes <= 0) {
        *stmt = NULL;
        return 1;
    }
    sqlite3_stmt *s = (sqlite3_stmt *)calloc(1, sizeof(sqlite3_stmt));
    if (s == NULL) {
        return 7;
    }
    s->readonly = (bytes >= 6 && memcmp(sql, "SELECT", 6) == 0) ? 1 : 0;
    int qmarks = 0;
    for (int i = 0; i < bytes; i++) {
        if (sql[i] == '?') {
            qmarks++;
        }
    }
    s->param_count = qmarks;
    s->db = db;
    s->pragma_busy = sql != NULL && strcmp(sql, "PRAGMA busy_timeout") == 0;
    *stmt = s;
    return 0;
}

int sqlite3_finalize(sqlite3_stmt *stmt) {
    free(stmt);
    return 0;
}

int sqlite3_reset(sqlite3_stmt *stmt) {
    if (stmt == NULL) return 21;
    stmt->reset_count++;
    return 0;
}

int sqlite3_clear_bindings(sqlite3_stmt *stmt) {
    if (stmt == NULL) return 21;
    stmt->bound_mask = 0;
    stmt->clear_count++;
    return 0;
}

int sqlite3_step(sqlite3_stmt *stmt) {
    if (stmt == NULL) return 21;
    stmt->vm_steps++;
    if (stmt->pragma_busy && stmt->vm_steps == 1) return 100; // SQLITE_ROW
    return 101; // SQLITE_DONE
}

int sqlite3_stmt_readonly(sqlite3_stmt *stmt) {
    return stmt != NULL ? stmt->readonly : 0;
}

int sqlite3_stmt_status(sqlite3_stmt *stmt, int op, int resetFlg) {
    if (stmt == NULL) return 0;
    int val = (op == 4) ? stmt->vm_steps : 0;
    if (resetFlg && op == 4) {
        stmt->vm_steps = 0;
    }
    return val;
}

int sqlite3_bind_parameter_count(sqlite3_stmt *stmt) {
    return stmt != NULL ? stmt->param_count : 0;
}

int sqlite3_bind_null(sqlite3_stmt *stmt, int i) {
    if (stmt == NULL || i < 1 || i > 30) return 21;
    stmt->bound_mask |= (1 << i);
    return 0;
}

int sqlite3_bind_int64(sqlite3_stmt *stmt, int i, int64_t v) {
    (void)v;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_bind_double(sqlite3_stmt *stmt, int i, double v) {
    (void)v;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_bind_text(sqlite3_stmt *stmt, int i, const char *v, int n, void (*destructor)(void *)) {
    (void)v;
    (void)n;
    (void)destructor;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_bind_blob(sqlite3_stmt *stmt, int i, const void *v, int n, void (*destructor)(void *)) {
    (void)v;
    (void)n;
    (void)destructor;
    return sqlite3_bind_null(stmt, i);
}

int sqlite3_column_count(sqlite3_stmt *stmt) {
    (void)stmt;
    return 0;
}

const char *sqlite3_column_name(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return "";
}

int sqlite3_column_type(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return 5;
}

int64_t sqlite3_column_int64(sqlite3_stmt *stmt, int i) {
    (void)i;
    return stmt != NULL && stmt->pragma_busy ? stmt->db->busy_timeout : 0;
}

double sqlite3_column_double(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    return 0.0;
}

// A column's value as the text and blob mocks answer it (`test_borrowed_columns`): "" and 0 else; a NULL value as
// SQLite answers a SQL NULL; the order they were asked in (a column's bytes are asked after its pointer).
static const char *g_col_value;
static int g_col_len;
static int g_col_null;
static char g_col_asked[8];
static int g_col_asks;

static void col_asked(char c) {
    if (g_col_asks < (int)sizeof(g_col_asked)) {
        g_col_asked[g_col_asks] = c;
    }
    g_col_asks++;
}

const unsigned char *sqlite3_column_text(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    col_asked('t');
    if (g_col_null) return NULL;
    return (const unsigned char *)(g_col_value != NULL ? g_col_value : "");
}

const void *sqlite3_column_blob(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    col_asked('b');
    if (g_col_null) return NULL;
    return g_col_value != NULL ? g_col_value : "";
}

int sqlite3_column_bytes(sqlite3_stmt *stmt, int i) {
    (void)stmt;
    (void)i;
    col_asked('n');
    return g_col_null ? 0 : g_col_len;
}

static void *worker_thread(void *arg) {
    int id = *(int *)arg;
    for (int iter = 0; iter < 50; iter++) {
        int64_t db = stq_open("ok.db", 2 | 64 | 32768, 250);
        REQUIRE(db > 0);
        int32_t rc = 0;
        const char *sql = (id % 2 == 0) ? "SELECT ? + ? + ?" : "INSERT INTO t VALUES (?, ?)";
        int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
        REQUIRE(st > 0 && rc == 0);
        REQUIRE(stq_stmt_readonly(st) == (id % 2 == 0 ? 1 : 0));
        REQUIRE(stq_bind_parameter_count(st) == (id % 2 == 0 ? 3 : 2));
        REQUIRE(stq_reset(st) == 0);
        REQUIRE(stq_clear_bindings(st) == 0);
        REQUIRE(stq_finalize(st) == 0);
        REQUIRE(stq_stmt_readonly(st) == 0);
        REQUIRE(stq_bind_parameter_count(st) == 0);
        REQUIRE(stq_close(db) == 0);
    }
    return NULL;
}

// The two races of the unlocked lookups (the head of station_sqlite.c): a handle closed by its holder and looked up
// again while another thread takes its slot (`stale_churn`), and a live handle stepped, bound and read while other
// threads open, prepare, finalize and close beside it (`held_live`). Under TSan neither may report; in any build a
// stale handle never reaches what took its slot.
#define CHURN_ROUNDS 2000
static int g_held_done = 0;

static void *stale_churn(void *arg) {
    int id = *(int *)arg;
    for (int i = 0; i < CHURN_ROUNDS; i++) {
        int64_t db = stq_open("churn.db", 2 | 64 | 32768, 0);
        REQUIRE(db > 0);
        int32_t rc = 0;
        const char *sql = "SELECT ? + ? + ?";
        int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
        REQUIRE(st > 0 && rc == 0);
        REQUIRE(stq_bind_int64(st, 1, (int64_t)(id * CHURN_ROUNDS + i)) == 0);
        REQUIRE(stq_bind_parameter_count(st) == 3);
        REQUIRE(stq_reset(st) == 0);
        REQUIRE(stq_finalize(st) == 0);
        REQUIRE(stq_close(db) == 0);
        // (its slots free now, maybe taken by another thread this moment: the stale handles reach nothing)
        REQUIRE(stq_bind_int64(st, 1, 1) == 21);
        REQUIRE(stq_bind_parameter_count(st) == 0);
        REQUIRE(stq_stmt_readonly(st) == 0);
        REQUIRE(stq_column_int64(st, 0) == 0);
        REQUIRE(stq_changes(db) == 0);
        REQUIRE(stq_meter_entry(db, 1, (const uint8_t *)"x", 1) == -1);
        REQUIRE(stq_finalize(st) == 21);
        REQUIRE(stq_close(db) == 21);
    }
    return NULL;
}

static void *held_live(void *arg) {
    (void)arg;
    int64_t db = stq_open("held.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    int32_t rc = 0;
    const char *sql = "SELECT ? + ?";
    int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    REQUIRE(st > 0 && rc == 0);
    while (!__atomic_load_n(&g_held_done, __ATOMIC_ACQUIRE)) {
        REQUIRE(stq_bind_int64(st, 1, 7) == 0);
        REQUIRE(stq_bind_parameter_count(st) == 2);
        REQUIRE(stq_stmt_readonly(st) == 1);
        REQUIRE(stq_reset(st) == 0);
        REQUIRE(stq_autocommit(db) == 1);
    }
    REQUIRE(stq_finalize(st) == 0);
    REQUIRE(stq_close(db) == 0);
    return NULL;
}

// The one holder thread a handle has (the head of station_sqlite.c), which this layer cannot type: every build of this
// test notes each slot's thread (`-DSTQ_OWNER_CHECK`) and another thread's use of a handle is caught.
void stq_test_on_owner_violation(void (*on)(int64_t));
static int64_t g_owner_caught = 0;
static void owner_caught(int64_t h) {
    (void)h;
    __atomic_add_fetch(&g_owner_caught, 1, __ATOMIC_RELAXED);
}

typedef struct {
    int64_t db;
    int64_t st;
    int64_t st2;
} owner_handles_t;

static void *off_owner(void *arg) {
    owner_handles_t *hs = (owner_handles_t *)arg;
    (void)stq_stmt_readonly(hs->st);
    (void)stq_bind_int64(hs->st, 1, 1);
    (void)stq_changes(hs->db);
    (void)stq_finalize(hs->st2);
    return NULL;
}

// An idle connection handed on: its new holder's thread uses and closes it, waiting as it asked.
static void *next_holder(void *arg) {
    int64_t db = *(int64_t *)arg;
    REQUIRE(stq_take_over(db, 700) == 0);
    REQUIRE(stq_changes(db) == 0);
    REQUIRE(stq_close(db) == 0);
    // (what could not be taken over is closed all the same: refused as a stale handle, no owner asked after)
    REQUIRE(stq_take_over(db, 700) == 21 && stq_close(db) == 21);
    return NULL;
}

static void test_owner_thread(void) {
    stq_test_on_owner_violation(owner_caught);
    int64_t db = stq_open("owner.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    int32_t rc = 0;
    const char *sql = "SELECT ? + ?";
    int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    int64_t st2 = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    REQUIRE(st > 0 && st2 > 0 && rc == 0);
    // (its own thread: never caught)
    REQUIRE(stq_stmt_readonly(st) == 1 && stq_changes(db) == 0);
    REQUIRE(__atomic_load_n(&g_owner_caught, __ATOMIC_RELAXED) == 0);
    owner_handles_t hs = {db, st, st2};
    pthread_t other;
    REQUIRE(pthread_create(&other, NULL, off_owner, &hs) == 0);
    REQUIRE(pthread_join(other, NULL) == 0);
    // (each of the four calls from the other thread caught: a statement read, bound, its connection read, one finalized)
    REQUIRE(__atomic_load_n(&g_owner_caught, __ATOMIC_RELAXED) == 4);
    REQUIRE(stq_finalize(st) == 0);
    REQUIRE(stq_close(db) == 0);
    db = stq_open("owner.db", 2 | 64 | 32768, 0);
    static int64_t word = 0;
    st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(db > 0 && st > 0 && stq_finalize(st) == 0);
    sqlite3_stmt *beside = NULL;
    REQUIRE(sqlite3_prepare_v2(conn, sql, -1, &beside, NULL) == 0);
    conn->beside = beside;
    REQUIRE(stq_let_go(db) == 0); // (a statement still on it, whoever prepared it)
    conn->beside = NULL;
    REQUIRE(sqlite3_finalize(beside) == 0);
    REQUIRE(stq_stop_on(db, &word) == 0 && stq_let_go(db) == 0 && stq_stop_on(db, NULL) == 0);
    conn->autocommit = 0;
    REQUIRE(stq_let_go(db) == 0);
    conn->autocommit = 1;
    __atomic_store_n(&g_threadsafe, 0, __ATOMIC_RELAXED);
    REQUIRE(stq_let_go(db) == 0);
    __atomic_store_n(&g_threadsafe, 1, __ATOMIC_RELAXED);
    int64_t held = stq_db_memory_used();
    int64_t next = stq_let_go(db);
    REQUIRE(stq_db_memory_used() == held && held > 0); // (kept, its memory still counted)
    REQUIRE(next > 0 && next != db && stq_close(db) == 21 && stq_let_go(db) == 0);
    db = next;
    REQUIRE(pthread_create(&other, NULL, next_holder, &db) == 0);
    REQUIRE(pthread_join(other, NULL) == 0);
    REQUIRE(stq_take_over(0, 0) == 21);
    REQUIRE(__atomic_load_n(&g_owner_caught, __ATOMIC_RELAXED) == 4);
    stq_test_on_owner_violation(NULL);
}

static void test_unlocked_lookups(void) {
    // (one slot closed and taken again: the old handle is refused, the new one works)
    int64_t a = stq_open("reuse.db", 2 | 64 | 32768, 0);
    REQUIRE(a > 0);
    REQUIRE(stq_close(a) == 0);
    int64_t b = stq_open("reuse.db", 2 | 64 | 32768, 0);
    REQUIRE(b > 0 && (b & 0xFFFF) == (a & 0xFFFF) && b != a);
    REQUIRE(stq_budget_arm(a, 1, -1, 0) == 21 && stq_budget_arm(b, 1, -1, 0) == 0 && stq_budget_disarm(b) == 0);
    REQUIRE(stq_close(a) == 21 && stq_close(b) == 0);
    int64_t before_dbs = stq_table_use(0), before_stmts = stq_table_use(2);
    pthread_t held;
    REQUIRE(pthread_create(&held, NULL, held_live, NULL) == 0);
    pthread_t threads[4];
    int ids[4] = {0, 1, 2, 3};
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_create(&threads[i], NULL, stale_churn, &ids[i]) == 0);
    }
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_join(threads[i], NULL) == 0);
    }
    __atomic_store_n(&g_held_done, 1, __ATOMIC_RELEASE);
    REQUIRE(pthread_join(held, NULL) == 0);
    REQUIRE(stq_table_use(0) == before_dbs && stq_table_use(2) == before_stmts);
    REQUIRE(stq_table_use(1) >= 2 && stq_table_use(3) >= 2);
}

static void test_budgets(void) {
    int64_t db = stq_open("budget.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(conn != NULL && conn->progress == NULL);
    // No budget armed: no handler, nothing interrupted.
    REQUIRE(run_steps(conn, 100000) == -1);
    // Steps: 100, looked at every 12 (an eighth of it): interrupted at the first look past 100.
    REQUIRE(stq_budget_arm(db, 100, -1, 0) == 0);
    REQUIRE(conn->progress != NULL && conn->progress_every == 12);
    REQUIRE(run_steps(conn, 100000) == 108);
    REQUIRE(stq_budget_by(db) == 1);
    REQUIRE(stq_budget_steps(db) == 108);
    REQUIRE(stq_budget_disarm(db) == 1);
    REQUIRE(conn->progress == NULL);
    // A deadline already passed: the first look.
    REQUIRE(stq_budget_arm(db, -1, 0, 0) == 0);
    REQUIRE(conn->progress_every == 1000);
    REQUIRE(run_steps(conn, 100000) == 1000);
    REQUIRE(stq_budget_disarm(db) == 2);
    // Giving way alone: not while nothing waits, within 50 steps once something does.
    static int64_t waiting = 0;
    stq_set_waiting(&waiting);
    REQUIRE(stq_budget_arm(db, -1, -1, 1) == 0);
    REQUIRE(conn->progress_every == 50);
    REQUIRE(run_steps(conn, 5000) == -1);
    __atomic_store_n(&waiting, 1, __ATOMIC_RELEASE);
    REQUIRE(run_steps(conn, 5000) == 50);
    REQUIRE(stq_budget_disarm(db) == 3);
    REQUIRE(stq_waiting_now() == 1);
    // A budget that did not run out says so.
    REQUIRE(stq_budget_arm(db, 1000000, 60000, 0) == 0);
    REQUIRE(run_steps(conn, 5000) == -1);
    REQUIRE(stq_budget_disarm(db) == 0);
    stq_set_waiting(NULL);
    REQUIRE(stq_waiting_now() == 0);
    // A budget of time bounds waiting on another's lock: given up at once past its deadline (by ms), the connection's
    // own busy timeout put back as it is let go of; one of steps alone leaves the busy timeout as it is.
    int64_t waits = stq_open("busy.db", 2 | 64 | 32768, 250);
    sqlite3 *wconn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(waits > 0 && wconn->busy_timeout == 250);
    REQUIRE(stq_budget_arm(waits, -1, 0, 0) == 0);
    REQUIRE(wconn->busy != NULL && wconn->busy(wconn->busy_arg, 0) == 0);
    REQUIRE(stq_budget_disarm(waits) == 2);
    REQUIRE(wconn->busy == NULL && wconn->busy_timeout == 250);
    REQUIRE(stq_budget_arm(waits, -1, 60000, 0) == 0);
    REQUIRE(wconn->busy(wconn->busy_arg, 0) == 1);
    // (another wait set meanwhile: the budget goes on bounding it)
    REQUIRE(stq_set_busy_timeout(waits, 0) == 0 && wconn->busy != NULL && wconn->busy(wconn->busy_arg, 0) == 0);
    REQUIRE(stq_set_busy_timeout(waits, 250) == 0 && wconn->busy != NULL && wconn->busy(wconn->busy_arg, 0) == 1);
    REQUIRE(stq_budget_disarm(waits) == 0);
    REQUIRE(stq_budget_arm(waits, 100, -1, 0) == 0);
    REQUIRE(wconn->busy == NULL && wconn->busy_timeout == 250);
    REQUIRE(stq_budget_disarm(waits) == 0);
    // (a busy timeout set since the open, as `PRAGMA busy_timeout` sets it: the one put back)
    wconn->busy_timeout = 400;
    REQUIRE(stq_budget_arm(waits, -1, 0, 0) == 0);
    REQUIRE(stq_budget_disarm(waits) == 0);
    REQUIRE(wconn->busy == NULL && wconn->busy_timeout == 400);
    REQUIRE(stq_close(waits) == 0);
    conn->cache_writes = 42;
    REQUIRE(stq_cache_writes(db) == 42);
    conn->write_status = 1;
    REQUIRE(stq_cache_writes(db) == -1);
    conn->write_status = 0;
    conn->cache_misses = 7;
    REQUIRE(stq_cache_misses(db) == 7);
    // The meter: a fingerprint's entry, statements counted to it (the connection's cache misses from its open: the
    // first statement's too), the sums taken (the table and its last statements emptied, a generation begun: an entry
    // looked up before is stale, looked up again), one connection's last statements, and a closed connection's sums
    // kept for the next take.
    int32_t prc = 0;
    int64_t st = stq_prepare(db, "SELECT 1", 8, &prc);
    REQUIRE(st > 0);
    int32_t e1 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(e1 == 0 && stq_meter_entry(db, 0x1234, (const uint8_t *)"x", 1) == 0);
    int64_t noted0 = stq_meter_noted(db);
    REQUIRE(noted0 >= 0);
    REQUIRE(stq_meter_note(st, db, e1, 40, 1000, 0) >= 0);
    conn->cache_misses = 9;
    REQUIRE(stq_meter_note(st, db, e1, 60, 2000, 1) >= 0);
    int64_t len = 0;
    char *j = (char *)stq_meter_turn(db, 1500, 3, &len);
    REQUIRE(strstr(j, "\"calls\":1") && strstr(j, "\"us\":60") && strstr(j, "\"lost\":false"));
    stq_free(j);
    // The last statements by count (`stq_meter_noted` before and after): the newest one, both, and more than were kept.
    REQUIRE(stq_meter_noted(db) == noted0 + 2);
    j = (char *)stq_meter_last(db, 1, 3, &len);
    REQUIRE(strstr(j, "\"calls\":1") && strstr(j, "\"us\":60") && strstr(j, "\"lost\":false"));
    stq_free(j);
    j = (char *)stq_meter_last(db, 2, 3, &len);
    REQUIRE(strstr(j, "\"calls\":2") && strstr(j, "\"us\":100") && strstr(j, "\"lost\":false"));
    stq_free(j);
    j = (char *)stq_meter_last(db, 0, 3, &len);
    REQUIRE(strstr(j, "\"top\":[]") && strstr(j, "\"lost\":false"));
    stq_free(j);
    j = (char *)stq_meter_last(db, 1025, 3, &len);
    REQUIRE(strstr(j, "\"lost\":true"));
    stq_free(j);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(j != NULL && strstr(j, "\"fp\":\"0000000000001234\"") && strstr(j, "\"text\":\"SELECT \\\"q\\\" ?\"") && strstr(j, "\"calls\":2") && strstr(j, "\"us\":100") && strstr(j, "\"preempted\":1") && strstr(j, "\"misses\":9"));
    stq_free(j);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"entries\":[]") != NULL);
    stq_free(j);
    j = (char *)stq_meter_turn(db, 0, 3, &len);
    REQUIRE(strstr(j, "\"top\":[]") != NULL);
    stq_free(j);
    // (taken: the statements named by count before it are no longer kept, the count left be)
    REQUIRE(stq_meter_noted(db) == noted0 + 2);
    j = (char *)stq_meter_last(db, 1, 3, &len);
    REQUIRE(strstr(j, "\"top\":[]") && strstr(j, "\"lost\":true"));
    stq_free(j);
    REQUIRE(stq_meter_note(st, db, e1, 5, 3000, 0) == -2);
    int32_t e2 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(e2 != e1 && e2 >= 0);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3000, 0) >= 0);
    // A table full and never taken: it spills (its sums to `other`, the last statements keeping their own
    // fingerprints), and the fingerprint past it has an entry of its own at once.
    for (int64_t h = 0; h < 511; h++) {
        REQUIRE(stq_meter_entry(db, 0x5000 + h, (const uint8_t *)"f", 1) >= 0);
    }
    int32_t past = stq_meter_entry(db, 0x9999, (const uint8_t *)"new", 3);
    REQUIRE(past % 1024 == 0 && past / 1024 != e2 / 1024);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3100, 0) == -2);
    REQUIRE(stq_meter_note(st, db, past, 7, 3200, 0) >= 0);
    j = (char *)stq_meter_turn(db, 2900, 3, &len);
    REQUIRE(strstr(j, "\"fp\":\"0000000000009999\"") && strstr(j, "\"text\":\"new\"") && strstr(j, "\"fp\":\"0000000000001234\"") && strstr(j, "\"text\":\"SELECT \\\"q\\\" ?\""));
    stq_free(j);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"fp\":\"0000000000009999\"") && strstr(j, "\"other\":{\"calls\":1,"));
    stq_free(j);
    e2 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3000, 0) >= 0);
    REQUIRE(stq_finalize(st) == 0);
    REQUIRE(stq_meter_note(st, db, e2, 5, 3000, 0) == -1);
    // Handed on again and again: SQLite's count of misses runs on, and each miss is told once, by the holder that had it.
    // What the last holder's budget counted is no next one's either.
    stq_free(stq_meter_take(1, &len));
    for (int k = 1; k <= 5; k++) {
        REQUIRE(stq_budget_arm(db, 100, -1, 0) == 0 && run_steps(conn, 100000) == 108 && stq_budget_disarm(db) == 1);
        REQUIRE(stq_budget_steps(db) == 108 && stq_budget_by(db) == 1);
        int64_t handed = stq_let_go(db);
        REQUIRE(handed > 0 && stq_take_over(handed, 250) == 0);
        db = handed;
        REQUIRE(stq_budget_steps(db) == 0 && stq_budget_by(db) == 0);
        st = stq_prepare(db, "SELECT 1", 8, &prc);
        e2 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT 1", 8);
        conn->cache_misses += 3;
        REQUIRE(st > 0 && stq_meter_note(st, db, e2, 5, 3000 + k, 0) >= 0 && stq_finalize(st) == 0);
    }
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"calls\":5") && strstr(j, "\"misses\":15"));
    stq_free(j);
    st = stq_prepare(db, "SELECT 1", 8, &prc);
    e2 = stq_meter_entry(db, 0x1234, (const uint8_t *)"SELECT \"q\" ?", 13);
    REQUIRE(st > 0 && stq_meter_note(st, db, e2, 5, 3000, 0) >= 0 && stq_finalize(st) == 0);
    // Closed: its budget and handle gone; a stale handle arms nothing; its sums kept for the next take.
    REQUIRE(stq_close(db) == 0);
    j = (char *)stq_meter_take(1, &len);
    REQUIRE(strstr(j, "\"calls\":1") && strstr(j, "\"us\":5"));
    stq_free(j);
    REQUIRE(stq_meter_entry(db, 1, (const uint8_t *)"x", 1) == -1);
    REQUIRE(stq_budget_arm(db, 1, -1, 0) == 21);
    REQUIRE(stq_budget_disarm(db) == 0);
    REQUIRE(stq_cache_misses(db) == 0);
    REQUIRE(stq_cache_writes(db) == 0);
}

// A stop word (`stq_stop_on`): looked at as a budget is, armed or not, every statement and every wait for a lock given
// up once it is said; a budget armed and let go of since leaves it watched, and the busy timeout it read kept.
static void test_stop_word(void) {
    static int64_t word = 0;
    int64_t db = stq_open("stop.db", 2 | 64 | 32768, 250);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(db > 0 && conn->busy_timeout == 250 && conn->progress == NULL);
    REQUIRE(stq_set_no_ckpt_on_close(0, 1) == 21);
    REQUIRE(stq_set_no_ckpt_on_close(db, 7) == 0 && conn->no_ckpt == 1);
    REQUIRE(stq_set_no_ckpt_on_close(db, 0) == 0 && conn->no_ckpt == 0);
    config_mismatch = 1;
    REQUIRE(stq_set_no_ckpt_on_close(db, 1) == 1);
    config_rc = 5;
    REQUIRE(stq_set_no_ckpt_on_close(db, 0) == 5);
    config_rc = config_mismatch = 0;
    REQUIRE(stq_stop_on(db, &word) == 0);
    REQUIRE(conn->progress != NULL && conn->progress_every == 1000 && conn->busy != NULL);
    // Not said: nothing given up; a wait for a lock waits as the busy timeout would.
    REQUIRE(run_steps(conn, 5000) == -1);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 1);
    // Said (as by another thread): the running statement at its next look, a wait at once.
    stq_word_store(&word, 1);
    REQUIRE(stq_word_load(&word) == 1);
    REQUIRE(run_steps(conn, 100000) == 1000);
    REQUIRE(stq_budget_by(db) == 4);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 0);
    // A budget armed and let go of: its own runs out as before, the word watched again after it, said or not.
    stq_word_store(&word, 0);
    REQUIRE(stq_budget_arm(db, 100, -1, 0) == 0);
    REQUIRE(run_steps(conn, 100000) == 108);
    REQUIRE(stq_budget_disarm(db) == 1);
    REQUIRE(conn->progress != NULL && conn->progress_every == 1000 && conn->busy != NULL);
    REQUIRE(run_steps(conn, 5000) == -1);
    // (said while a budget of time is armed: given up by the word, the budget saying why)
    REQUIRE(stq_budget_arm(db, -1, 60000, 0) == 0);
    stq_word_store(&word, 1);
    REQUIRE(run_steps(conn, 100000) == 1000);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 0);
    REQUIRE(stq_budget_disarm(db) == 4);
    // (the busy timeout the word read kept through a budget of time: a wait not given up still waits)
    stq_word_store(&word, 0);
    REQUIRE(conn->busy != NULL && conn->busy(conn->busy_arg, 0) == 1);
    // Another wait set meanwhile, the word said or not: the word goes on looking at the waits, and it is the wait it has.
    REQUIRE(stq_set_busy_timeout(db, 0) == 0);
    REQUIRE(conn->busy != NULL && conn->busy(conn->busy_arg, 0) == 0);
    stq_word_store(&word, 1);
    REQUIRE(stq_set_busy_timeout(db, 400) == 0);
    REQUIRE(conn->busy != NULL && conn->busy(conn->busy_arg, 0) == 0);
    stq_word_store(&word, 0);
    REQUIRE(conn->busy(conn->busy_arg, 0) == 1);
    // (a `PRAGMA busy_timeout` took its place: the word looks at the next wait set again)
    REQUIRE(sqlite3_busy_timeout(conn, 120) == 0 && conn->busy == NULL);
    REQUIRE(stq_set_busy_timeout(db, 400) == 0 && conn->busy != NULL);
    // No word: the connection as it was, the busy timeout it was given last.
    REQUIRE(stq_stop_on(db, NULL) == 0);
    REQUIRE(conn->progress == NULL && conn->busy == NULL && conn->busy_timeout == 400);
    REQUIRE(stq_set_busy_timeout(db, 250) == 0 && conn->busy == NULL && conn->busy_timeout == 250);
    REQUIRE(run_steps(conn, 100000) == -1);
    // Closed: a stale handle takes no word.
    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_stop_on(db, &word) == 21 && stq_set_busy_timeout(db, 1) == 21);
}

// How many times (a few ms each) a lock that stays is waited for from the `n`th on, before it is given up.
static int naps(sqlite3 *conn, int n) {
    int from = n;
    REQUIRE(conn->busy != NULL);
    while (conn->busy(conn->busy_arg, n) == 1) n++;
    return n - from;
}

// The most a connection waits for others' locks in all from when its word is said on, whatever else looks at its waits
// and whatever one of them is set to since; before that each waits as ever, its statements looked at for nothing.
static void test_waits_most(void) {
    static int64_t word = 0, stop = 0;
    int64_t db = stq_open("most.db", 2 | 64 | 32768, 20);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(db > 0 && stq_waits_most(db, &word, 10) == 0 && conn->progress == NULL);
    // Not said: none of them counted.
    for (int i = 0; i < 3; i++) REQUIRE(naps(conn, 0) >= 1);
    // Said while one is under way: that one too, from then on (10 ms are 5 of 2 ms, the wait of its own a minute).
    REQUIRE(stq_set_busy_timeout(db, 60000) == 0 && conn->busy(conn->busy_arg, 0) == 1);
    stq_word_store(&word, 1);
    int left = naps(conn, 1);
    REQUIRE(left >= 1 && left <= 5 && naps(conn, 0) == 0);
    // Nothing is left whatever comes: a wait set again, a budget, a stop word, a checkpoint that sets its own.
    REQUIRE(stq_set_busy_timeout(db, 60000) == 0 && naps(conn, 0) == 0);
    REQUIRE(stq_budget_arm(db, -1, 60000, 0) == 0 && naps(conn, 0) == 0);
    REQUIRE(stq_waits_most(db, &word, 10) == 21); // (a budget is armed)
    REQUIRE(stq_budget_disarm(db) == 0 && naps(conn, 0) == 0);
    REQUIRE(stq_stop_on(db, &stop) == 0 && conn->progress != NULL && naps(conn, 0) == 0);
    REQUIRE(stq_stop_on(db, NULL) == 0 && conn->progress == NULL && naps(conn, 0) == 0);
    REQUIRE(stq_wal_checkpoint_hard(db, 3, 500, NULL, NULL) == 0 && ckpt_waits == 0 && naps(conn, 0) == 0);
    REQUIRE(stq_let_go(db) == 0); // (nobody else's to take over)
    // Set again it is as long again; what a budget waits is of it.
    REQUIRE(stq_waits_most(db, &word, 10) == 0 && stq_budget_arm(db, -1, 60000, 0) == 0);
    left = naps(conn, 0);
    REQUIRE(left >= 1 && left <= 5 && stq_budget_disarm(db) == 0 && naps(conn, 0) == 0);
    REQUIRE(stq_waits_most(db, &word, -1) == 0 && naps(conn, 0) == 0);
    // Taken off: the connection's own wait, as it was set last.
    REQUIRE(stq_waits_most(db, NULL, 10) == 0 && conn->busy == NULL && conn->busy_timeout == 60000);
    REQUIRE(stq_close(db) == 0 && stq_waits_most(db, &word, 1) == 21);
}

// A checkpoint that waits a time of its own puts the connection's wait back, and what looks at it goes on looking.
static void test_checkpoint_hard(void) {
    static int64_t stop = 0;
    int64_t db = stq_open("hard.db", 2 | 64 | 32768, 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(db > 0 && stq_wal_checkpoint_hard(db, 3, 500, NULL, NULL) == 0 && ckpt_waits == 1);
    REQUIRE(conn->busy == NULL && conn->busy_timeout == 0);
    REQUIRE(stq_stop_on(db, &stop) == 0);
    REQUIRE(stq_wal_checkpoint_hard(db, 3, 500, NULL, NULL) == 0 && ckpt_waits == 1 && naps(conn, 0) == 0);
    REQUIRE(stq_set_busy_timeout(db, 250) == 0);
    REQUIRE(stq_wal_checkpoint_hard(db, 3, 500, NULL, NULL) == 0 && ckpt_waits == 1);
    REQUIRE(conn->busy != NULL && conn->busy(conn->busy_arg, 0) == 1);
    stq_word_store(&stop, 1);
    REQUIRE(stq_wal_checkpoint_hard(db, 3, 500, NULL, NULL) == 0 && ckpt_waits == 0 && naps(conn, 0) == 0);
    REQUIRE(stq_stop_on(db, NULL) == 0 && conn->busy == NULL && conn->busy_timeout == 250);
    REQUIRE(stq_close(db) == 0 && stq_wal_checkpoint_hard(db, 3, 500, NULL, NULL) == 21);
}

// The allocator's bytes and its most, the whole process's, and one connection's clean pages let go on its thread: a
// handle closed or never opened is refused, nothing freed.
static void test_release_memory(void) {
    int64_t db = stq_open("release.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    int64_t base = stq_memory_used();
    REQUIRE(base > 0);
    REQUIRE(stq_memory_highwater(0) >= base);
    // (a table written and scanned whole: its pages kept by the connection's cache)
    mock_fill_cache(conn, 256);
    int64_t full = stq_memory_used();
    REQUIRE(full == base + 256 * 4096);
    REQUIRE(stq_memory_highwater(0) >= full);
    REQUIRE(stq_db_release_memory(db) == 0);
    REQUIRE(conn->released == 1 && conn->cached == 0);
    int64_t after = stq_memory_used();
    REQUIRE(after < full && after == base);
    // (the most stays till it is reset, then it is what is held now)
    REQUIRE(stq_memory_highwater(1) >= full);
    REQUIRE(stq_memory_highwater(0) == after);
    // (nothing kept: let go again, nothing more freed)
    REQUIRE(stq_db_release_memory(db) == 0 && stq_memory_used() == after);
    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_db_release_memory(db) == 21);
    REQUIRE(stq_db_release_memory(0) == 21);
    REQUIRE(stq_db_release_memory(-1) == 21);
}

// A connection gone idle keeps no schema: counted so at once, its own settings untouched, and counted again at the first
// statement that brought it back; in a transaction only its pages go.
static void test_rest(void) {
    int64_t before = stq_db_memory_used();
    int64_t db = stq_open("rest.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    int32_t rc = 0;
    int64_t sel = stq_prepare(db, "SELECT a FROM t", -1, &rc);
    REQUIRE(sel > 0 && rc == 0);
    REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
    int64_t word = 0;
    REQUIRE(stq_stop_on(db, &word) == 0);
    mock_fill_cache(conn, 4);
    conn->autocommit = 0;
    REQUIRE(stq_db_rest(db) == 0);
    REQUIRE(!conn->schema_gone && conn->cached == 0 && stq_db_memory_used() == before + 2048);
    conn->autocommit = 1;
    mock_fill_cache(conn, 4);
    REQUIRE(stq_db_rest(db) == 0);
    REQUIRE(conn->schema_gone && conn->cached == 0 && stq_db_memory_used() == before);
    REQUIRE(conn->progress != NULL && conn->busy != NULL);
    // (a statement that needs no schema leaves it gone, the next one is counted at once)
    REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
    REQUIRE(stq_db_memory_used() == before);
    conn->schema_gone = 0;
    REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
    REQUIRE(stq_db_memory_used() == before + 2048);
    int reads = conn->schema_reads;
    REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
    REQUIRE(conn->schema_reads == reads);
    REQUIRE(stq_finalize(sel) == 0 && stq_close(db) == 0);
    REQUIRE(stq_db_rest(db) == 21 && stq_db_rest(0) == 21);
}

// `stq_refresh_cache_mem`: updates only the slot's cached page-cache bytes immediately (no 64-tick wait), does not
// walk schema/stmt status or clear stale flags or advance the tick counter, and returns 0 on closed/invalid handles.
static void test_refresh_cache_mem(void) {
    int64_t before = stq_db_memory_used();
    int64_t db = stq_open("refresh_cache.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    int32_t rc = 0;
    int64_t sel = stq_prepare(db, "SELECT a FROM t", -1, &rc);
    REQUIRE(sel > 0 && rc == 0);
    // Tick 0: refreshes schema (2048), stmt (0), cache (0).
    REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
    int64_t base_slot = stq_db_memory_used() - before;
    REQUIRE(base_slot == 2048);
    int schema_reads = conn->schema_reads;
    int stmt_reads = conn->stmt_reads;

    // Tick 1: DDL marks schema stale without re-reading schema yet; grow mock schema to verify stale survives.
    conn->schema_grown = 1024;
    REQUIRE(stq_exec(db, "CREATE TABLE x(a)") == 0);
    REQUIRE(conn->schema_reads == schema_reads && conn->stmt_reads == stmt_reads);

    // Fill 64 pages (no 64-tick statement run): stq_db_memory_used stays stale until stq_refresh_cache_mem.
    mock_fill_cache(conn, 64);
    REQUIRE(stq_db_memory_used() == before + 2048);
    int64_t refreshed = stq_refresh_cache_mem(db);
    REQUIRE(refreshed == 2048 + 64 * 4096);
    REQUIRE(stq_db_memory_used() == before + refreshed);
    REQUIRE(conn->schema_reads == schema_reads && conn->stmt_reads == stmt_reads);

    // Tick counter untouched: 61 more steps (ticks 2..62) do not re-read schema; 62nd step (tick 63) doesn't; tick 64 does.
    for (int i = 0; i < 62; i++) {
        REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
        REQUIRE(conn->schema_reads == schema_reads);
    }
    REQUIRE(stq_step(sel) == 101 && stq_reset(sel) == 0);
    REQUIRE(conn->schema_reads == schema_reads + 1);
    REQUIRE(stq_db_memory_used() == before + 2048 + 1024 + 64 * 4096);

    REQUIRE(stq_finalize(sel) == 0 && stq_close(db) == 0);
    REQUIRE(stq_refresh_cache_mem(db) == 0);
    REQUIRE(stq_refresh_cache_mem(0) == 0);
    REQUIRE(stq_refresh_cache_mem(-1) == 0);
}

static void *sum_db_memory(void *arg) {
    int64_t most = 0;
    for (int i = 0; i < 2000; i++) {
        int64_t n = stq_db_memory_used();
        most = n > most ? n : most;
    }
    *(int64_t *)arg = most;
    return NULL;
}

// What each connection holds, read by its holder thread on open, on a statement run (the first and every 64th) and
// at once on a release, summed by any thread with no lock; a closed one counts nothing.
static void test_db_memory(void) {
    int64_t before = stq_db_memory_used();
    int64_t db = stq_open("dbmem.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(stq_db_memory_used() == before + 2048);
    mock_fill_cache(conn, 16);
    // (not read till a statement runs)
    REQUIRE(stq_db_memory_used() == before + 2048);
    REQUIRE(stq_exec(db, "CREATE TABLE t(a)") == 0);
    int64_t filled = before + 2048 + 16 * 4096;
    REQUIRE(stq_db_memory_used() == filled);
    REQUIRE(stq_db_memory_highwater(0) >= filled);
    // (statements run whole read it again every 64th: 63 more leave it, the 64th reads the cache grown)
    mock_fill_cache(conn, 16);
    int32_t rc = 0;
    int64_t st = stq_prepare(db, "SELECT a FROM t", -1, &rc);
    REQUIRE(st > 0 && rc == 0);
    pthread_t reader;
    int64_t seen = 0;
    REQUIRE(pthread_create(&reader, NULL, sum_db_memory, &seen) == 0);
    for (int i = 0; i < 63; i++) {
        REQUIRE(stq_step(st) == 101);
        REQUIRE(stq_reset(st) == 0);
    }
    REQUIRE(stq_db_memory_used() == filled);
    REQUIRE(stq_step(st) == 101);
    int64_t grown = filled + 16 * 4096;
    REQUIRE(stq_db_memory_used() == grown);
    REQUIRE(pthread_join(reader, NULL) == 0);
    REQUIRE(seen >= filled && seen <= grown);
    REQUIRE(stq_finalize(st) == 0);
    // (a release shown at once; the most stays till reset)
    REQUIRE(stq_db_release_memory(db) == 0);
    REQUIRE(stq_db_memory_used() == before + 2048);
    REQUIRE(stq_db_memory_highwater(1) >= grown);
    REQUIRE(stq_db_memory_highwater(0) == before + 2048);
    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_db_memory_used() == before);
    // (the allocator's own count kept where it answers)
    REQUIRE(stq_memory_used() > 0);
}

// Text and blobs borrowed where SQLite holds them: its own pointer, its length after it, nothing for a stale handle or
// an empty or NULL value; the copying readers still answer the same bytes.
static void test_borrowed_columns(void) {
    int64_t db = stq_open("borrow.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);
    int32_t rc = 0;
    const char *sql = "SELECT v FROM t";
    int64_t st = stq_prepare(db, sql, (int32_t)strlen(sql), &rc);
    REQUIRE(st > 0 && rc == 0);
    static const char value[] = "h\xc3\xa9llo\0tail";
    g_col_value = value;
    g_col_len = (int)sizeof(value) - 1;
    for (int blob = 0; blob < 2; blob++) {
        int64_t n = -7;
        g_col_asks = 0;
        const void *p = blob ? stq_column_blob_borrowed(st, 0, &n) : stq_column_text_borrowed(st, 0, &n);
        REQUIRE(p == (const void *)value && n == g_col_len);
        REQUIRE(g_col_asks == 2 && g_col_asked[0] == (blob ? 'b' : 't') && g_col_asked[1] == 'n');
        int64_t cn = 0;
        void *c = blob ? stq_column_blob(st, 0, &cn) : stq_column_text(st, 0, &cn);
        REQUIRE(c != NULL && c != (void *)value && cn == n && memcmp(c, p, (size_t)n) == 0);
        stq_free(c);
        // (no length asked for: still the pointer)
        REQUIRE((blob ? stq_column_blob_borrowed(st, 0, NULL) : stq_column_text_borrowed(st, 0, NULL)) == (const void *)value);
    }
    // (an empty value and a SQL NULL: nothing, 0)
    g_col_len = 0;
    int64_t n = -7;
    REQUIRE(stq_column_text_borrowed(st, 0, &n) == NULL && n == 0);
    n = -7;
    REQUIRE(stq_column_blob_borrowed(st, 0, &n) == NULL && n == 0);
    g_col_len = 5;
    g_col_null = 1;
    n = -7;
    REQUIRE(stq_column_text_borrowed(st, 0, &n) == NULL && n == 0);
    n = -7;
    REQUIRE(stq_column_blob_borrowed(st, 0, &n) == NULL && n == 0);
    g_col_null = 0;
    // (a stale or unknown handle: nothing, SQLite not asked)
    REQUIRE(stq_finalize(st) == 0);
    g_col_asks = 0;
    n = -7;
    REQUIRE(stq_column_text_borrowed(st, 0, &n) == NULL && n == 0);
    n = -7;
    REQUIRE(stq_column_blob_borrowed(st, 0, &n) == NULL && n == 0);
    n = -7;
    REQUIRE(stq_column_text_borrowed(0, 0, &n) == NULL && n == 0);
    n = -7;
    REQUIRE(stq_column_blob_borrowed(-1, 0, &n) == NULL && n == 0);
    REQUIRE(g_col_asks == 0);
    g_col_value = NULL;
    g_col_len = 0;
    REQUIRE(stq_close(db) == 0);
}

// Runs `st` whole `n` times.
static void run_whole(int64_t st, int n) {
    for (int i = 0; i < n; i++) {
        REQUIRE(stq_step(st) == 101);
        REQUIRE(stq_reset(st) == 0);
    }
}

// A connection's schema is walked again only where a statement of its own may have changed it (one beginning
// CREATE, DROP, ALTER, ATTACH, DETACH or VACUUM, after blanks and comments), or every 64th paced read for another's;
// its cache on every paced read as before.
static void test_db_memory_schema(void) {
    int64_t before = stq_db_memory_used();
    int64_t db = stq_open("dbschema.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(conn->schema_reads == 1);
    REQUIRE(stq_exec(db, "CREATE TABLE t(a)") == 0); // tick 0: read whole
    REQUIRE(conn->schema_reads == 2 && stq_db_memory_used() == before + 2048);
    int32_t rc = 0;
    int64_t sel = stq_prepare(db, "SELECT a FROM t", -1, &rc);
    REQUIRE(sel > 0 && rc == 0);
    // (grown by another connection: the cache read at tick 64, the schema as it was)
    conn->schema_grown = 1024;
    mock_fill_cache(conn, 1);
    run_whole(sel, 64);
    REQUIRE(conn->schema_reads == 2 && stq_db_memory_used() == before + 2048 + 4096);
    // (statements that change no schema mark none: a savepoint, a write, a column named created_at)
    REQUIRE(stq_exec(db, "SAVEPOINT s; INSERT INTO t(a) VALUES('drop'); RELEASE s") == 0);
    int64_t ins = stq_prepare(db, " UPDATE t SET a = created_at", -1, &rc);
    REQUIRE(ins > 0 && rc == 0);
    run_whole(ins, 1);
    // (its own index made, in lower case after a comment: read again at the next paced read, tick 128)
    int64_t idx = stq_prepare(db, "  /* an index */ -- of a\n create index i on t(a)", -1, &rc);
    REQUIRE(idx > 0 && rc == 0);
    run_whole(idx, 1);
    REQUIRE(conn->schema_reads == 2);
    run_whole(sel, 60);
    REQUIRE(conn->schema_reads == 2 && stq_db_memory_used() == before + 2048 + 4096);
    run_whole(sel, 1);
    REQUIRE(conn->schema_reads == 3 && stq_db_memory_used() == before + 3072 + 4096);
    // (a script's second statement dropping a table marks it too: read at tick 192)
    conn->schema_grown = 0;
    REQUIRE(stq_exec(db, "SELECT 1;\n\tDrop TABLE t") == 0);
    run_whole(sel, 62);
    REQUIRE(conn->schema_reads == 3);
    run_whole(sel, 1);
    REQUIRE(conn->schema_reads == 4 && stq_db_memory_used() == before + 2048 + 4096);
    // (another's change read at the latest every 64th paced read: tick 64 * 64)
    conn->schema_grown = 512;
    run_whole(sel, 64 * 64 - 193);
    REQUIRE(conn->schema_reads == 4 && stq_db_memory_used() == before + 2048 + 4096);
    run_whole(sel, 1);
    REQUIRE(conn->schema_reads == 5 && stq_db_memory_used() == before + 2560 + 4096);
    // (a release reads it whole at once)
    conn->schema_grown = 0;
    REQUIRE(stq_db_release_memory(db) == 0);
    REQUIRE(conn->schema_reads == 6 && stq_db_memory_used() == before + 2048);
    REQUIRE(stq_finalize(sel) == 0 && stq_finalize(ins) == 0 && stq_finalize(idx) == 0);
    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_db_memory_used() == before);
}

// A connection's statements are walked again only at the paced read after one was prepared or finalized. What the ones
// kept grow by as they run, none prepared since, is read with the schema: every 64th paced read.
static void test_db_memory_stmts(void) {
    int64_t before = stq_db_memory_used();
    int64_t db = stq_open("dbstmts.db", 2 | 64 | 32768, 0);
    REQUIRE(db > 0);
    sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    int64_t base = before + 2048;
    REQUIRE(conn->stmt_reads == 1 && stq_db_memory_used() == base);
    int32_t rc = 0;
    int64_t a = stq_prepare(db, "SELECT a FROM t", -1, &rc);
    REQUIRE(a > 0 && rc == 0);
    conn->stmt_bytes = 1000;
    run_whole(a, 1); // tick 0: read whole
    REQUIRE(conn->stmt_reads == 2 && stq_db_memory_used() == base + 1000);
    // (none prepared since: the cache read at tick 64, the statements not walked)
    mock_fill_cache(conn, 1);
    run_whole(a, 64);
    REQUIRE(conn->stmt_reads == 2 && stq_db_memory_used() == base + 1000 + 4096);
    // (another prepared: read at tick 128, once)
    int64_t b = stq_prepare(db, "SELECT b FROM t", -1, &rc);
    REQUIRE(b > 0 && rc == 0);
    conn->stmt_bytes = 1700;
    run_whole(b, 63);
    REQUIRE(conn->stmt_reads == 2 && stq_db_memory_used() == base + 1000 + 4096);
    run_whole(b, 1);
    REQUIRE(conn->stmt_reads == 3 && stq_db_memory_used() == base + 1700 + 4096);
    // (one refused marks nothing; one finalized is let go of at tick 192)
    REQUIRE(stq_prepare(db, NULL, -1, &rc) == 0);
    REQUIRE(stq_finalize(b) == 0);
    conn->stmt_bytes = 1000;
    run_whole(a, 64);
    REQUIRE(conn->stmt_reads == 4 && stq_db_memory_used() == base + 1000 + 4096);
    // (the one kept grown, a long value bound to it, none prepared or finalized: read by tick 64 * 64 and not before)
    conn->stmt_bytes = 900000;
    run_whole(a, 64 * 64 - 193);
    REQUIRE(conn->stmt_reads == 4 && stq_db_memory_used() == base + 1000 + 4096);
    run_whole(a, 1);
    REQUIRE(conn->stmt_reads == 5 && stq_db_memory_used() == base + 900000 + 4096);
    REQUIRE(stq_db_memory_highwater(0) >= base + 900000 + 4096);
    // (grown again and a release: read at once)
    conn->stmt_bytes = 950000;
    REQUIRE(stq_db_release_memory(db) == 0);
    REQUIRE(conn->stmt_reads == 6 && stq_db_memory_used() == base + 950000);
    // (a statement outliving its connection: its slot, another's by then, is not marked)
    REQUIRE(stq_close(db) == 0 && stq_db_memory_used() == before);
    int64_t next = stq_open("dbstmts2.db", 2 | 64 | 32768, 0);
    REQUIRE(next > 0);
    conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
    REQUIRE(stq_exec(next, "SELECT 1") == 0);
    REQUIRE(conn->stmt_reads == 2 && stq_finalize(a) == 0);
    for (int i = 0; i < 64; i++) {
        REQUIRE(stq_exec(next, "SELECT 1") == 0);
    }
    REQUIRE(conn->stmt_reads == 2);
    REQUIRE(stq_close(next) == 0 && stq_db_memory_used() == before);
}

static void test_file_id(void) {
    char path[] = "stq-file-XXXXXX";
    int fd = mkstemp(path);
    REQUIRE(fd >= 0);
    int64_t dev = 0, ino = 0;
    REQUIRE(stq_file_id(path, &dev, &ino) == 1 && ino != 0);
    REQUIRE(close(fd) == 0);
    REQUIRE(unlink(path) == 0);
    REQUIRE(stq_file_id(path, &dev, &ino) == 0);
    REQUIRE(stq_file_id(".", &dev, &ino) == 0);
}

// The WAL hook set and let go of on a connection held, never on one closed; the version and VFS as SQLite says them.
static int test_hook_cb(void *arg, sqlite3 *db, const char *name, int frames) {
    (void)arg, (void)db, (void)name, (void)frames;
    return 0;
}

static void test_wal_hook(void) {
    REQUIRE(stq_libversion_number() == 3051003);
    REQUIRE(stq_has_vfs("unix-excl") == 1 && stq_has_vfs("nope") == 0 && stq_has_vfs(NULL) == 0);
    int64_t db = stq_open("ok.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);
    int arg = 7;
    REQUIRE(stq_wal_hook_set(db, test_hook_cb, &arg) == 0);
    REQUIRE(g_wal_hook_cb == test_hook_cb && g_wal_hook_arg == &arg);
    REQUIRE(stq_wal_hook_set(db, NULL, &arg) == 0);
    REQUIRE(g_wal_hook_cb == NULL && g_wal_hook_arg == NULL);
    REQUIRE(stq_close(db) == 0);
    g_wal_hook_cb = NULL;
    REQUIRE(stq_wal_hook_set(db, test_hook_cb, &arg) == 21);
    REQUIRE(g_wal_hook_cb == NULL);
}

#ifndef _WIN32
static void *stq_stamp_tsan_worker(void *arg) {
    const char *db_path = (const char *)arg;
    int64_t w0 = 0, w1 = 0, w2 = 0, w3 = 0;
    for (int i = 0; i < 40; i++) {
        int64_t h = stq_open(db_path, 6, 0);
        REQUIRE(h > 0);
        (void)stq_file_stamp(db_path, &w0, &w1, &w2, &w3);
        REQUIRE(stq_close(h) == 0);
    }
    return NULL;
}
#endif

static void test_handover_close(void) {
    int64_t first = stq_open("first.db", 6, 0);
    int64_t second = stq_open("second.db", 6, 0);
    REQUIRE(first > 0 && second > 0);
    stq_set_no_ckpt_on_close_all(1);
    REQUIRE(stq_close(first) == 0 && no_ckpt_at_close == 1);
    stq_set_no_ckpt_on_close_all(0);
    REQUIRE(stq_close(second) == 0 && no_ckpt_at_close == 0);
}

typedef struct stq_takeover_job {
    int64_t handle;
    int32_t take_rc;
    int64_t used_while_held;
    int32_t close_rc;
} stq_takeover_job_t;

static void *stq_derived_takeover_worker(void *arg) {
    stq_takeover_job_t *job = (stq_takeover_job_t *)arg;
    job->take_rc = stq_take_over(job->handle, 100);
    job->used_while_held = stq_table_use(4);
    job->close_rc = stq_close(job->handle);
    return NULL;
}

typedef struct stq_derived_race_shared {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int done_open;
    int release_close;
} stq_derived_race_shared_t;

typedef struct stq_derived_race_job {
    stq_derived_race_shared_t *shared;
    const char *path;
    int64_t handle;
    int32_t close_rc;
} stq_derived_race_job_t;

static void *stq_derived_race_worker(void *arg) {
    stq_derived_race_job_t *job = (stq_derived_race_job_t *)arg;
    job->handle = stq_open(job->path, 6 | STQ_OPEN_DERIVED, 0);
    pthread_mutex_lock(&job->shared->mu);
    job->shared->done_open++;
    pthread_cond_broadcast(&job->shared->cv);
    while (!job->shared->release_close) {
        pthread_cond_wait(&job->shared->cv, &job->shared->mu);
    }
    pthread_mutex_unlock(&job->shared->mu);
    if (job->handle > 0) {
        job->close_rc = stq_close(job->handle);
    }
    return NULL;
}

typedef struct stq_derived_stress_shared {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int done_open;
    int release_close;
    int total_threads;
} stq_derived_stress_shared_t;

typedef struct stq_derived_stress_job {
    stq_derived_stress_shared_t *shared;
    int ok_count;
    int nomem_count;
} stq_derived_stress_job_t;

static void *stq_derived_stress_worker(void *arg) {
    stq_derived_stress_job_t *job = (stq_derived_stress_job_t *)arg;
    int64_t handles[16];
    int n = 0;
    for (int i = 0; i < 16; i++) {
        int64_t h = stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0);
        int64_t cur = stq_table_use(4);
        int64_t peak = stq_table_use(5);
        REQUIRE(cur <= (int64_t)STQ_MAX_DERIVED_DBS);
        REQUIRE(peak <= (int64_t)STQ_MAX_DERIVED_DBS);
        if (h > 0) {
            handles[n++] = h;
            job->ok_count++;
        } else {
            REQUIRE(h == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
            job->nomem_count++;
        }
    }
    pthread_mutex_lock(&job->shared->mu);
    job->shared->done_open++;
    if (job->shared->done_open >= job->shared->total_threads) {
        pthread_cond_broadcast(&job->shared->cv);
    }
    while (!job->shared->release_close) {
        pthread_cond_wait(&job->shared->cv, &job->shared->mu);
    }
    pthread_mutex_unlock(&job->shared->mu);
    for (int i = 0; i < n; i++) {
        REQUIRE(stq_close(handles[i]) == 0);
    }
    return NULL;
}

static void test_derived_slot_budget(void) {
    REQUIRE(STQ_MAX_DBS == 256u);
    REQUIRE(STQ_RESERVED_PRIMARY_DBS == 64u);
    REQUIRE(STQ_MAX_DERIVED_DBS == 64u);
    REQUIRE(STQ_OPEN_DERIVED == 0x40000000);
    REQUIRE(STQ_ERR_DERIVED_POOL_LIMIT == 1007);
    {
        int64_t dlen = 0;
        void *dstr = stq_errstr(STQ_ERR_DERIVED_POOL_LIMIT, &dlen);
        REQUIRE(dstr != NULL && dlen == 18 && memcmp(dstr, "derived_pool_limit", 18) == 0);
        stq_free(dstr);
    }
    REQUIRE(stq_table_use(0) == 0);
    REQUIRE(stq_table_use(4) == 0);
    REQUIRE(stq_table_use(6) == -1);

    // 0. Failure-path rollbacks: open error (-14) and missing-file BUSY (-5) release derived reservation.
    {
        REQUIRE(stq_open("fail_open", 6 | STQ_OPEN_DERIVED, 0) == -14);
        REQUIRE(stq_table_use(0) == 0 && stq_table_use(4) == 0);
#ifndef _WIN32
        REQUIRE(stq_open("no_such_dir_stq_rb/missing.db", 6 | STQ_OPEN_DERIVED, 0) == -5);
        REQUIRE(stq_table_use(0) == 0 && stq_table_use(4) == 0);
#endif
    }

    // 1. Derived hard cap (64): 65th fast-rejects without calling sqlite3_open_v2; primary still succeeds.
    {
        int64_t derived[STQ_MAX_DERIVED_DBS];
        for (uint32_t i = 0; i < STQ_MAX_DERIVED_DBS; i++) {
            derived[i] = stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0);
            REQUIRE(derived[i] > 0);
            sqlite3 *conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
            REQUIRE(conn != NULL && (conn->flags & STQ_OPEN_DERIVED) == 0);
        }
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);
        REQUIRE(stq_table_use(5) == (int64_t)STQ_MAX_DERIVED_DBS);
        int64_t calls_before = __atomic_load_n(&g_mock_open_calls, __ATOMIC_RELAXED);
        REQUIRE(stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0) == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
        REQUIRE(__atomic_load_n(&g_mock_open_calls, __ATOMIC_RELAXED) == calls_before);

        int64_t primary = stq_open(":memory:", 6, 0);
        REQUIRE(primary > 0);
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);
        REQUIRE(stq_close(primary) == 0);

        // 2. let_go -> take_over -> close keeps derived count steady until close, then frees slot.
        int64_t handed = stq_let_go(derived[0]);
        REQUIRE(handed > 0);
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);
        REQUIRE(stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0) == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
        stq_takeover_job_t tjob = { handed, -1, -1, -1 };
        pthread_t tth;
        REQUIRE(pthread_create(&tth, NULL, stq_derived_takeover_worker, &tjob) == 0);
        REQUIRE(pthread_join(tth, NULL) == 0);
        REQUIRE(tjob.take_rc == 0 && tjob.used_while_held == (int64_t)STQ_MAX_DERIVED_DBS && tjob.close_rc == 0);
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS - 1);
        derived[0] = stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0);
        REQUIRE(derived[0] > 0);
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);
        for (uint32_t i = 0; i < STQ_MAX_DERIVED_DBS; i++) {
            REQUIRE(stq_close(derived[i]) == 0);
        }
        REQUIRE(stq_table_use(4) == 0);
        REQUIRE(stq_table_use(5) == (int64_t)STQ_MAX_DERIVED_DBS);
    }

    // 3. Reserved primary slots (64): at 192 primaries derived fast-rejects; primaries fill to 256.
    {
        int64_t primaries[STQ_MAX_DBS];
        uint32_t soft_limit = STQ_MAX_DBS - STQ_RESERVED_PRIMARY_DBS;
        for (uint32_t i = 0; i < soft_limit; i++) {
            primaries[i] = stq_open(":memory:", 6, 0);
            REQUIRE(primaries[i] > 0);
        }
        int64_t calls_before = __atomic_load_n(&g_mock_open_calls, __ATOMIC_RELAXED);
        REQUIRE(stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0) == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
        REQUIRE(__atomic_load_n(&g_mock_open_calls, __ATOMIC_RELAXED) == calls_before);

        for (uint32_t i = soft_limit; i < STQ_MAX_DBS; i++) {
            primaries[i] = stq_open(":memory:", 6, 0);
            REQUIRE(primaries[i] > 0);
        }
        REQUIRE(stq_table_use(0) == (int64_t)STQ_MAX_DBS);
        REQUIRE(stq_open(":memory:", 6, 0) == -7);
        REQUIRE(stq_close(primaries[STQ_MAX_DBS - 1]) == 0);
        REQUIRE(stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0) == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
        for (uint32_t i = soft_limit - 1; i < STQ_MAX_DBS - 1; i++) {
            REQUIRE(stq_close(primaries[i]) == 0);
        }
        int64_t d = stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0);
        REQUIRE(d > 0);
        REQUIRE(stq_table_use(4) == 1);
        REQUIRE(stq_close(d) == 0);
        for (uint32_t i = 0; i < soft_limit - 1; i++) {
            REQUIRE(stq_close(primaries[i]) == 0);
        }
        REQUIRE(stq_table_use(0) == 0 && stq_table_use(4) == 0);
    }

    // 4. In-flight derived reservation at 63/64: 64th paused inside sqlite3_open_v2 blocks 65th BEFORE open_v2.
    {
        int64_t held[STQ_MAX_DERIVED_DBS - 1];
        for (uint32_t i = 0; i < STQ_MAX_DERIVED_DBS - 1; i++) {
            held[i] = stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0);
            REQUIRE(held[i] > 0);
        }
        const char *pause_path = ":memory:";
#ifndef _WIN32
        char rdir[] = "/tmp/stq_drv_pause_XXXXXX";
        char rfile[256];
        REQUIRE(mkdtemp(rdir) != NULL);
        int fds_base = count_open_fds_bounded();
        snprintf(rfile, sizeof(rfile), "%s/derived.db", rdir);
        int fd = open(rfile, O_CREAT | O_RDWR, 0600);
        REQUIRE(fd >= 0);
        close(fd);
        pause_path = rfile;
#endif
        pthread_mutex_lock(&g_derived_pause_mu);
        g_derived_pause_path = pause_path;
        g_derived_pause_entered = 0;
        g_derived_pause_release = 0;
        pthread_mutex_unlock(&g_derived_pause_mu);

        stq_derived_race_shared_t rshared = { PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0, 0 };
        stq_derived_race_job_t rj = { &rshared, pause_path, 0, 0 };
        pthread_t rth;
        REQUIRE(pthread_create(&rth, NULL, stq_derived_race_worker, &rj) == 0);

        pthread_mutex_lock(&g_derived_pause_mu);
        while (!g_derived_pause_entered) {
            pthread_cond_wait(&g_derived_pause_cv, &g_derived_pause_mu);
        }
        pthread_mutex_unlock(&g_derived_pause_mu);

        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);
        REQUIRE(stq_table_use(5) == (int64_t)STQ_MAX_DERIVED_DBS);
        int64_t calls_before = __atomic_load_n(&g_mock_open_calls, __ATOMIC_RELAXED);
        REQUIRE(stq_open(":memory:", 6 | STQ_OPEN_DERIVED, 0) == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
        REQUIRE(__atomic_load_n(&g_mock_open_calls, __ATOMIC_RELAXED) == calls_before);

        pthread_mutex_lock(&g_derived_pause_mu);
        g_derived_pause_release = 1;
        pthread_cond_broadcast(&g_derived_pause_cv);
        pthread_mutex_unlock(&g_derived_pause_mu);

        pthread_mutex_lock(&rshared.mu);
        while (rshared.done_open < 1) {
            pthread_cond_wait(&rshared.cv, &rshared.mu);
        }
        pthread_mutex_unlock(&rshared.mu);

        pthread_mutex_lock(&g_derived_pause_mu);
        g_derived_pause_path = NULL;
        pthread_mutex_unlock(&g_derived_pause_mu);

        REQUIRE(rj.handle > 0);
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);

        pthread_mutex_lock(&rshared.mu);
        rshared.release_close = 1;
        pthread_cond_broadcast(&rshared.cv);
        pthread_mutex_unlock(&rshared.mu);
        REQUIRE(pthread_join(rth, NULL) == 0);
        REQUIRE(rj.close_rc == 0);
        for (uint32_t i = 0; i < STQ_MAX_DERIVED_DBS - 1; i++) {
            REQUIRE(stq_close(held[i]) == 0);
        }
        REQUIRE(stq_table_use(0) == 0 && stq_table_use(4) == 0);
        REQUIRE(stq_table_use(5) == (int64_t)STQ_MAX_DERIVED_DBS);
#ifndef _WIN32
        unlink(rfile);
        rmdir(rdir);
        REQUIRE(count_open_fds_bounded() == fds_base);
#endif
    }

    // 5. Reserved-slot rollback on 191->192 race: in-flight derived fails recheck, closes db, rolls back count & stamp.
    {
        uint32_t soft_limit = STQ_MAX_DBS - STQ_RESERVED_PRIMARY_DBS;
        int64_t primaries[STQ_MAX_DBS - STQ_RESERVED_PRIMARY_DBS];
        for (uint32_t i = 0; i < soft_limit - 1; i++) {
            primaries[i] = stq_open(":memory:", 6, 0);
            REQUIRE(primaries[i] > 0);
        }
        const char *rb_path = "derived_rb.db";
#ifndef _WIN32
        char rdir[] = "/tmp/stq_drv_rb_XXXXXX";
        char rfile[256];
        REQUIRE(mkdtemp(rdir) != NULL);
        int fds_base = count_open_fds_bounded();
        snprintf(rfile, sizeof(rfile), "%s/rollback.db", rdir);
        int fd = open(rfile, O_CREAT | O_RDWR, 0600);
        REQUIRE(fd >= 0);
        close(fd);
        rb_path = rfile;
#endif
        int64_t closes_before = __atomic_load_n(&g_mock_close_calls, __ATOMIC_RELAXED);
        pthread_mutex_lock(&g_derived_pause_mu);
        g_derived_pause_path = rb_path;
        g_derived_pause_entered = 0;
        g_derived_pause_release = 0;
        pthread_mutex_unlock(&g_derived_pause_mu);

        stq_derived_race_shared_t rshared = { PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0, 1 };
        stq_derived_race_job_t rj = { &rshared, rb_path, 0, 0 };
        pthread_t rth;
        REQUIRE(pthread_create(&rth, NULL, stq_derived_race_worker, &rj) == 0);

        pthread_mutex_lock(&g_derived_pause_mu);
        while (!g_derived_pause_entered) {
            pthread_cond_wait(&g_derived_pause_cv, &g_derived_pause_mu);
        }
        pthread_mutex_unlock(&g_derived_pause_mu);

        REQUIRE(stq_table_use(4) == 1);
        primaries[soft_limit - 1] = stq_open(":memory:", 6, 0);
        REQUIRE(primaries[soft_limit - 1] > 0);
        REQUIRE(stq_table_use(0) == (int64_t)soft_limit);

        pthread_mutex_lock(&g_derived_pause_mu);
        g_derived_pause_release = 1;
        pthread_cond_broadcast(&g_derived_pause_cv);
        pthread_mutex_unlock(&g_derived_pause_mu);

        REQUIRE(pthread_join(rth, NULL) == 0);
        pthread_mutex_lock(&g_derived_pause_mu);
        g_derived_pause_path = NULL;
        pthread_mutex_unlock(&g_derived_pause_mu);

        REQUIRE(rj.handle == -(int64_t)STQ_ERR_DERIVED_POOL_LIMIT);
        REQUIRE(__atomic_load_n(&g_mock_close_calls, __ATOMIC_RELAXED) == closes_before + 1);
        REQUIRE(stq_table_use(4) == 0);
        REQUIRE(stq_table_use(0) == (int64_t)soft_limit);
        for (uint32_t i = 0; i < soft_limit; i++) {
            REQUIRE(stq_close(primaries[i]) == 0);
        }
        REQUIRE(stq_table_use(0) == 0 && stq_table_use(4) == 0);
#ifndef _WIN32
        unlink(rfile);
        rmdir(rdir);
        REQUIRE(count_open_fds_bounded() == fds_base);
#endif
    }

    // 6. Concurrent contention: 8 threads x 16 derived attempts (128 total), primary unblocked.
    {
        stq_derived_stress_shared_t shared = { PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0, 0, 8 };
        stq_derived_stress_job_t jobs[8];
        pthread_t threads[8];
        for (int i = 0; i < 8; i++) {
            jobs[i].shared = &shared;
            jobs[i].ok_count = 0;
            jobs[i].nomem_count = 0;
            REQUIRE(pthread_create(&threads[i], NULL, stq_derived_stress_worker, &jobs[i]) == 0);
        }
        pthread_mutex_lock(&shared.mu);
        while (shared.done_open < shared.total_threads) {
            pthread_cond_wait(&shared.cv, &shared.mu);
        }
        pthread_mutex_unlock(&shared.mu);
        REQUIRE(stq_table_use(4) == (int64_t)STQ_MAX_DERIVED_DBS);
        REQUIRE(stq_table_use(5) == (int64_t)STQ_MAX_DERIVED_DBS);
        int64_t primary = stq_open(":memory:", 6, 0);
        REQUIRE(primary > 0);
        REQUIRE(stq_close(primary) == 0);

        pthread_mutex_lock(&shared.mu);
        shared.release_close = 1;
        pthread_cond_broadcast(&shared.cv);
        pthread_mutex_unlock(&shared.mu);

        int total_ok = 0, total_nomem = 0;
        for (int i = 0; i < 8; i++) {
            REQUIRE(pthread_join(threads[i], NULL) == 0);
            total_ok += jobs[i].ok_count;
            total_nomem += jobs[i].nomem_count;
        }
        REQUIRE(total_ok == (int)STQ_MAX_DERIVED_DBS);
        REQUIRE(total_nomem == 128 - (int)STQ_MAX_DERIVED_DBS);
        REQUIRE(stq_table_use(0) == 0 && stq_table_use(4) == 0);
        REQUIRE(stq_table_use(5) <= (int64_t)STQ_MAX_DERIVED_DBS);
    }
}

int main(void) {
    test_handover_close();
    test_search_match();
    test_file_id();
    test_wal_hook();
    REQUIRE(stq_disable_memstatus() == 0);
    test_borrowed_columns();
    test_db_memory();
    test_db_memory_schema();
    test_db_memory_stmts();
    test_release_memory();
    test_rest();
    test_refresh_cache_mem();
    test_budgets();
    test_stop_word();
    test_waits_most();
    test_checkpoint_hard();
    test_unlocked_lookups();
    test_owner_thread();
    // 1. Open failure returns negative rc; errstr works.
    int64_t bad_db = stq_open("fail_open", 2 | 64 | 32768, 250);
    REQUIRE(bad_db == -14);
    int64_t elen = 0;
    void *estr = stq_errstr(14, &elen);
    REQUIRE(estr != NULL && elen > 0);
    stq_free(estr);

    // 2. Valid open, prepare SELECT (readonly=1, params=2) and INSERT (readonly=0, params=3).
    int64_t db = stq_open("test.db", 2 | 64 | 32768, 250);
    REQUIRE(db > 0);

    int32_t rc = 0;
    const char *sel_sql = "SELECT a, b FROM t WHERE x = ? AND y = ?";
    int64_t sel = stq_prepare(db, sel_sql, (int32_t)strlen(sel_sql), &rc);
    REQUIRE(sel > 0 && rc == 0);
    REQUIRE(stq_stmt_readonly(sel) == 1);
    REQUIRE(stq_bind_parameter_count(sel) == 2);

    const char *ins_sql = "INSERT INTO t VALUES (?, ?, ?)";
    int64_t ins = stq_prepare(db, ins_sql, (int32_t)strlen(ins_sql), &rc);
    REQUIRE(ins > 0 && rc == 0);
    REQUIRE(stq_stmt_readonly(ins) == 0);
    REQUIRE(stq_bind_parameter_count(ins) == 3);

    // 3. Finalize invalidates handles; post-finalize queries return 0 safely (no UAF).
    REQUIRE(stq_finalize(sel) == 0);
    REQUIRE(stq_finalize(sel) == 21); // SQLITE_MISUSE
    REQUIRE(stq_stmt_readonly(sel) == 0);
    REQUIRE(stq_bind_parameter_count(sel) == 0);

    REQUIRE(stq_finalize(ins) == 0);
    REQUIRE(stq_stmt_readonly(0) == 0);
    REQUIRE(stq_bind_parameter_count(0) == 0);
    REQUIRE(stq_stmt_readonly(-1) == 0);
    REQUIRE(stq_bind_parameter_count(-1) == 0);

    REQUIRE(stq_close(db) == 0);
    REQUIRE(stq_close(db) == 21);

    // 4. Multi-threaded handle table stress (TSan verification).
    pthread_t threads[4];
    int ids[4] = {0, 1, 2, 3};
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_create(&threads[i], NULL, worker_thread, &ids[i]) == 0);
    }
    for (int i = 0; i < 4; i++) {
        REQUIRE(pthread_join(threads[i], NULL) == 0);
    }

    // 5. ECMAScript shortest-decimal double formatting (`stq_format_js_double`).
    struct {
        double v;
        const char *want;
    } fmt_cases[] = {
        {0.0, "0"},
        {-0.0, "0"},
        {1.0, "1"},
        {100.0, "100"},
        {1.5, "1.5"},
        {-1.5, "-1.5"},
        {0.00001, "0.00001"},
        {0.000001, "0.000001"},
        {1e-7, "1e-7"},
        {1.5e-7, "1.5e-7"},
        {1e20, "100000000000000000000"},
        {1e21, "1e+21"},
        {1.8531501765868567e21, "1.8531501765868567e+21"},
        {9007199254740992.0, "9007199254740992"},
        // Asymmetric rounding boundaries (powers of two where upper half-ULP is 2x lower).
        {5.960464477539063e-8, "5.960464477539063e-8"},   // 2^-24
        {-5.960464477539063e-8, "-5.960464477539063e-8"}, // -2^-24
        {2.9802322387695312e-8, "2.9802322387695312e-8"}, // 2^-25
        {2.220446049250313e-16, "2.220446049250313e-16"}, // 2^-52 (DBL_EPSILON)
        {1.1102230246251565e-16, "1.1102230246251565e-16"}, // 2^-53
        {2.2250738585072014e-308, "2.2250738585072014e-308"}, // 2^-1022 (DBL_MIN)
        {5e-324, "5e-324"},                               // 2^-1074 (DBL_TRUE_MIN)
    };
    for (size_t i = 0; i < sizeof(fmt_cases) / sizeof(fmt_cases[0]); i++) {
        int64_t flen = 0;
        char *fstr = (char *)stq_format_js_double(fmt_cases[i].v, &flen);
        REQUIRE(fstr != NULL);
        REQUIRE((size_t)flen == strlen(fmt_cases[i].want));
        REQUIRE(memcmp(fstr, fmt_cases[i].want, (size_t)flen) == 0);
        stq_free(fstr);
    }
    // Non-finite doubles -> "null".
    double zero_d = 0.0;
    double nonfinite[3] = {0.0 / zero_d, 1.0 / zero_d, -1.0 / zero_d};
    for (int i = 0; i < 3; i++) {
        int64_t flen = 0;
        char *fstr = (char *)stq_format_js_double(nonfinite[i], &flen);
        REQUIRE(fstr != NULL && flen == 4 && memcmp(fstr, "null", 4) == 0);
        stq_free(fstr);
    }

    // 6. Exhaustive equivalence verification of binary-search + fast-int stq_format_js_double
    //    against the original linear reference over powers of 2 (±1 ULP), realistic costs, and
    //    random IEEE-754 bit patterns.
    {
        uint64_t rng = 0x9e3779b97f4a7c15ULL;
        const int total_rand = 20000;
        for (int kind = 0; kind < 3; kind++) {
            int count = (kind == 0) ? 2098 * 3 : (kind == 1 ? 5000 : total_rand);
            for (int idx = 0; idx < count; idx++) {
                double v = 0.0;
                if (kind == 0) {
                    // Every power of 2 (subnormals + normals) and ±1 ULP around it.
                    int exp_idx = idx / 3;
                    int delta = (idx % 3) - 1;
                    uint64_t bits = 0;
                    if (exp_idx < 52) {
                        bits = 1ULL << exp_idx;
                    } else {
                        uint64_t e = (uint64_t)(exp_idx - 51);
                        if (e >= 2047ULL) {
                            continue;
                        }
                        bits = e << 52;
                    }
                    if (delta < 0 && bits > 0) {
                        bits -= 1ULL;
                    } else if (delta > 0 && bits < 0x7fefffffffffffffULL) {
                        bits += 1ULL;
                    }
                    if (idx & 1) {
                        bits |= (1ULL << 63);
                    }
                    memcpy(&v, &bits, sizeof(v));
                } else if (kind == 1) {
                    // Realistic token/cost doubles and integer boundaries.
                    rng ^= rng >> 12;
                    rng ^= rng << 25;
                    rng ^= rng >> 27;
                    uint64_t r = rng * 2685821657736338717ULL;
                    if (idx < 256) {
                        v = (double)((int64_t)(9007199254740991LL - idx));
                    } else if (idx < 512) {
                        v = -(double)((int64_t)(9007199254740991LL - (idx - 256)));
                    } else {
                        double tokens = (double)(r % 1000000000ULL);
                        double price = (double)((r >> 32) % 100ULL + 1ULL) * 0.25;
                        v = (tokens * price) / 1.0e6;
                    }
                } else {
                    rng ^= rng >> 12;
                    rng ^= rng << 25;
                    rng ^= rng >> 27;
                    uint64_t bits = rng * 2685821657736338717ULL;
                    memcpy(&v, &bits, sizeof(v));
                }
                int64_t got_len = 0;
                char *got = (char *)stq_format_js_double(v, &got_len);
                REQUIRE(got != NULL && got_len > 0 && got_len < 64);
                char got_z[64];
                memcpy(got_z, got, (size_t)got_len);
                got_z[got_len] = '\0';
                stq_free(got);

                if (v != v || (v - v) != 0.0) {
                    REQUIRE(strcmp(got_z, "null") == 0);
                } else if (v == 0.0) {
                    REQUIRE(strcmp(got_z, "0") == 0);
                } else {
                    // Must round-trip identically via strtod!
                    REQUIRE(strtod(got_z, NULL) == v);
                    // Verify shortest-precision match against linear reference for non-integers.
                    double ax = v < 0.0 ? -v : v;
                    if (!(ax <= 9007199254740991.0 && (double)(int64_t)ax == ax)) {
                        int ref_prec = -1;
                        for (int prec = 0; prec <= 16; prec++) {
                            char sci[64];
                            snprintf(sci, sizeof(sci), "%.*e", prec, ax);
                            if (strtod(sci, NULL) == ax) {
                                ref_prec = prec;
                                break;
                            }
                            char c0[32];
                            int ck = 0;
                            const char *p = sci;
                            while (*p != '\0' && *p != 'e' && *p != 'E') {
                                if (*p >= '0' && *p <= '9' && ck < 31) c0[ck++] = *p;
                                p++;
                            }
                            c0[ck] = '\0';
                            int cexp = (*p == 'e' || *p == 'E') ? atoi(p + 1) : 0;
                            char up[32];
                            memcpy(up, c0, (size_t)ck + 1);
                            int up_exp = cexp;
                            int carry = 1;
                            for (int j = ck - 1; j >= 0 && carry; j--) {
                                if (up[j] == '9') up[j] = '0';
                                else { up[j]++; carry = 0; }
                            }
                            if (carry) {
                                up[0] = '1';
                                for (int j = 1; j < ck; j++) up[j] = '0';
                                up_exp = cexp + 1;
                            }
                            char up_sci[64];
                            int up_p = 0;
                            up_sci[up_p++] = up[0];
                            if (ck > 1) {
                                up_sci[up_p++] = '.';
                                memcpy(up_sci + up_p, up + 1, (size_t)(ck - 1));
                                up_p += ck - 1;
                            }
                            snprintf(up_sci + up_p, sizeof(up_sci) - (size_t)up_p, "e%+03d", up_exp);
                            if (strtod(up_sci, NULL) == ax) {
                                ref_prec = prec;
                                break;
                            }
                            char dn[32];
                            memcpy(dn, c0, (size_t)ck + 1);
                            int dn_exp = cexp;
                            int all_zero = 1;
                            for (int j = 1; j < ck; j++) {
                                if (dn[j] != '0') { all_zero = 0; break; }
                            }
                            if (dn[0] == '1' && all_zero) {
                                for (int j = 0; j < ck; j++) dn[j] = '9';
                                dn_exp = cexp - 1;
                            } else {
                                int borrow = 1;
                                for (int j = ck - 1; j >= 0 && borrow; j--) {
                                    if (dn[j] == '0') dn[j] = '9';
                                    else { dn[j]--; borrow = 0; }
                                }
                            }
                            char dn_sci[64];
                            int dn_p = 0;
                            dn_sci[dn_p++] = dn[0];
                            if (ck > 1) {
                                dn_sci[dn_p++] = '.';
                                memcpy(dn_sci + dn_p, dn + 1, (size_t)(ck - 1));
                                dn_p += ck - 1;
                            }
                            snprintf(dn_sci + dn_p, sizeof(dn_sci) - (size_t)dn_p, "e%+03d", dn_exp);
                            if (strtod(dn_sci, NULL) == ax) {
                                ref_prec = prec;
                                break;
                            }
                        }
                        REQUIRE(ref_prec >= 0);
                        // Count significant digits in got_z (excluding sign, leading 0s, '.', exponent)
                        const char *q = got_z;
                        if (*q == '-') q++;
                        int sig = 0;
                        int seen_nz = 0;
                        int trailing_z = 0;
                        while (*q != '\0' && *q != 'e' && *q != 'E') {
                            if (*q >= '0' && *q <= '9') {
                                if (*q != '0') {
                                    seen_nz = 1;
                                    sig += trailing_z + 1;
                                    trailing_z = 0;
                                } else if (seen_nz) {
                                    trailing_z++;
                                }
                            }
                            q++;
                        }
                        REQUIRE(sig <= ref_prec + 1);
                    }
                }
            }
        }
    }

    // Verify stq_stmt_status count, reset, and invalid-handle safety.
    {
        int64_t sdb = stq_open(":memory:", 6, 0);
        REQUIRE(sdb > 0);
        int32_t prc = 0;
        const char *q = "SELECT 1";
        int64_t ss = stq_prepare(sdb, q, (int32_t)strlen(q), &prc);
        REQUIRE(ss > 0 && prc == 0);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 0);
        REQUIRE(stq_step(ss) == 101);
        REQUIRE(stq_step(ss) == 101);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 2);
        REQUIRE(stq_stmt_status(ss, 4, 1) == 2);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 0);
        REQUIRE(stq_finalize(ss) == 0);
        REQUIRE(stq_stmt_status(ss, 4, 0) == 0);
        REQUIRE(stq_close(sdb) == 0);
    }

    // stq_backup: whole in one step; misuse on a bad, closed or same handle; SQLite's code where it refuses.
    {
        int64_t dst = stq_open("dst.db", 6, 0);
        sqlite3 *dst_conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
        int64_t src = stq_open(":memory:", 6, 0);
        sqlite3 *src_conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
        REQUIRE(dst > 0 && src > 0);
        REQUIRE(stq_backup(dst, src) == 0 && g_backups_done == 1);
        REQUIRE(stq_backup(dst, dst) == 21);
        REQUIRE(stq_backup(0, src) == 21 && stq_backup(dst, -1) == 21);
        dst_conn->autocommit = 0; // a transaction open on dst: refused at init
        dst_conn->errcode = 0;
        REQUIRE(stq_backup(dst, src) == 1);
        dst_conn->errcode = 8; // SQLITE_READONLY: exact errcode preserved
        REQUIRE(stq_backup(dst, src) == 8);
        dst_conn->errcode = 0;
        dst_conn->autocommit = 1;
        src_conn->autocommit = 0; // src writing: the step's code, not finish's
        REQUIRE(stq_backup(dst, src) == 5 && g_backups_done == 1);
        src_conn->autocommit = 1;
        REQUIRE(stq_close(src) == 0);
        REQUIRE(stq_backup(dst, src) == 21);
        REQUIRE(stq_close(dst) == 0);
    }

    // stq_file_stamp: Rollback mode, WAL mode, WAL missing -shm (no fallback), -shm mismatch, bad magic/version.
    {
        char dir_tmpl[] = "/tmp/stq_stamp_test_XXXXXX";
        char *dir = mkdtemp(dir_tmpl);
        REQUIRE(dir != NULL);
        char db_path[256];
        char shm_path[264];
        snprintf(db_path, sizeof(db_path), "%s/test.db", dir);
        snprintf(shm_path, sizeof(shm_path), "%s/test.db-shm", dir);

        int64_t w0 = 0, w1 = 0, w2 = 0, w3 = 0;
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 0);
        REQUIRE(stq_file_stamp("", &w0, &w1, &w2, &w3) == 0);
        REQUIRE(stq_file_stamp(NULL, &w0, &w1, &w2, &w3) == 0);

        // Bad magic
        uint8_t hdr[100];
        memset(hdr, 0, sizeof(hdr));
        memcpy(hdr, "Not SQLite hdr!", 16);
        hdr[18] = 1;
        hdr[19] = 1;
        FILE *fp = fopen(db_path, "wb");
        REQUIRE(fp != NULL && fwrite(hdr, 1, sizeof(hdr), fp) == sizeof(hdr));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 0);

        // Mode 1 (Rollback journal)
        memset(hdr, 0, sizeof(hdr));
        memcpy(hdr, "SQLite format 3", 16);
        hdr[18] = 1;
        hdr[19] = 1;
        // change=0x01020304, db_size=0x00000010, fl_trunk=0x00000005, fl_cnt=0x00000002, schema=0x00000007
        hdr[24] = 0x01; hdr[25] = 0x02; hdr[26] = 0x03; hdr[27] = 0x04;
        hdr[31] = 0x10;
        hdr[35] = 0x05;
        hdr[39] = 0x02;
        hdr[43] = 0x07;
        fp = fopen(db_path, "wb");
        REQUIRE(fp != NULL && fwrite(hdr, 1, sizeof(hdr), fp) == sizeof(hdr));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 1);
        REQUIRE(w0 == (int64_t)((1ULL << 32) | 0x01020304ULL));
        REQUIRE(w1 == (int64_t)((0x10ULL << 32) | 0x07ULL));
        REQUIRE(w2 == (int64_t)((0x05ULL << 32) | 0x02ULL));
        REQUIRE(w3 == 0);

        // Mode 2 (WAL) without -shm: MUST return 0, never fall back to Mode 1!
        hdr[18] = 2;
        hdr[19] = 2;
        fp = fopen(db_path, "wb");
        REQUIRE(fp != NULL && fwrite(hdr, 1, sizeof(hdr), fp) == sizeof(hdr));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 0);

        // Mode 2 (WAL) with valid -shm
        uint8_t shm[96];
        memset(shm, 0, sizeof(shm));
        uint32_t i_ver = 3007000u, i_chg = 42u, mx_fr = 7u, n_pg = 12u;
        uint32_t ck0 = 0x11223344u, ck1 = 0x55667788u, s0 = 0xAABBCCDDu, s1 = 0x13579BDFu;
        uint16_t sz_pg = 4096u;
        memcpy(shm + 0, &i_ver, 4);
        memcpy(shm + 8, &i_chg, 4);
        shm[12] = 1u;
        shm[13] = 0u;
        memcpy(shm + 14, &sz_pg, 2);
        memcpy(shm + 16, &mx_fr, 4);
        memcpy(shm + 20, &n_pg, 4);
        memcpy(shm + 24, &ck0, 4);
        memcpy(shm + 28, &ck1, 4);
        memcpy(shm + 32, &s0, 4);
        memcpy(shm + 36, &s1, 4);
        memcpy(shm + 48, shm, 48);
        fp = fopen(shm_path, "wb");
        REQUIRE(fp != NULL && fwrite(shm, 1, sizeof(shm), fp) == sizeof(shm));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 1);
        REQUIRE(w0 == (int64_t)((2ULL << 32) | 42ULL));
        REQUIRE(w1 == (int64_t)((7ULL << 32) | 12ULL));
        REQUIRE(w2 == (int64_t)(((uint64_t)ck0 << 32) | (uint64_t)ck1));
        REQUIRE(w3 == (int64_t)(((uint64_t)s0 << 32) | (uint64_t)s1));

        // -shm double-buffer mismatch -> 0
        shm[48 + 8] ^= 0xFF;
        fp = fopen(shm_path, "wb");
        REQUIRE(fp != NULL && fwrite(shm, 1, sizeof(shm), fp) == sizeof(shm));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 0);

        // -shm bad iVersion -> 0
        uint32_t bad_ver = 1234u;
        memcpy(shm + 0, &bad_ver, 4);
        memcpy(shm + 48, shm, 48);
        fp = fopen(shm_path, "wb");
        REQUIRE(fp != NULL && fwrite(shm, 1, sizeof(shm), fp) == sizeof(shm));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 0);

        // Unsupported header version -> 0
        hdr[18] = 3;
        hdr[19] = 3;
        fp = fopen(db_path, "wb");
        REQUIRE(fp != NULL && fwrite(hdr, 1, sizeof(hdr), fp) == sizeof(hdr));
        fclose(fp);
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 0);

        unlink(shm_path);
        unlink(db_path);
        rmdir(dir);
    }

#ifndef _WIN32
    // POSIX fcntl(F_SETLK) lock survival across stq_file_stamp (verified from forked child
    // because same-process F_GETLK always returns F_UNLCK), plus bounded fd lifecycle and
    // concurrent open/stamp/close stress for TSan.
    {
        char dir[] = "/tmp/stq_fcntl_XXXXXX";
        REQUIRE(mkdtemp(dir) != NULL);
        char db_path[256], shm_path[256];
        snprintf(db_path, sizeof(db_path), "%s/wal.db", dir);
        snprintf(shm_path, sizeof(shm_path), "%s/wal.db-shm", dir);

        uint8_t hdr[100];
        memset(hdr, 0, sizeof(hdr));
        memcpy(hdr, "SQLite format 3", 16);
        hdr[18] = 2;
        hdr[19] = 2;
        FILE *fp = fopen(db_path, "wb");
        REQUIRE(fp != NULL && fwrite(hdr, 1, sizeof(hdr), fp) == sizeof(hdr));
        fclose(fp);

        uint8_t shm[96];
        memset(shm, 0, sizeof(shm));
        uint32_t i_ver = 3007000u, i_chg = 7u, mx_fr = 3u, n_pg = 5u;
        uint16_t sz_pg = 4096u;
        memcpy(shm + 0, &i_ver, 4);
        memcpy(shm + 8, &i_chg, 4);
        shm[12] = 1u;
        shm[13] = 0u;
        memcpy(shm + 14, &sz_pg, 2);
        memcpy(shm + 16, &mx_fr, 4);
        memcpy(shm + 20, &n_pg, 4);
        memcpy(shm + 48, shm, 48);
        fp = fopen(shm_path, "wb");
        REQUIRE(fp != NULL && fwrite(shm, 1, sizeof(shm), fp) == sizeof(shm));
        fclose(fp);

        // (a) Hold F_WRLCK on both .db and .db-shm while stq_open is active; 10x stq_file_stamp
        // must NOT release either lock (verified via fork() + F_GETLK).
        int lock_db_fd = open(db_path, O_RDWR);
        int lock_shm_fd = open(shm_path, O_RDWR);
        REQUIRE(lock_db_fd >= 0 && lock_shm_fd >= 0);
        struct flock fl;
        memset(&fl, 0, sizeof(fl));
        fl.l_type = F_WRLCK;
        fl.l_whence = SEEK_SET;
        fl.l_start = 1073741824; // SQLite PENDING_BYTE
        fl.l_len = 1;
        REQUIRE(fcntl(lock_db_fd, F_SETLK, &fl) == 0);
        fl.l_start = 120; // SQLite WAL_WRITE_LOCK
        fl.l_len = 1;
        REQUIRE(fcntl(lock_shm_fd, F_SETLK, &fl) == 0);

        int64_t h = stq_open(db_path, 6, 0);
        REQUIRE(h > 0);
        int64_t w0 = 0, w1 = 0, w2 = 0, w3 = 0;
        for (int i = 0; i < 10; i++) {
            REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 1);
            REQUIRE(w0 == (int64_t)((2ULL << 32) | 7ULL));
        }

        pid_t parent_pid = getpid();
        pid_t child = fork();
        REQUIRE(child >= 0);
        if (child == 0) {
            int cdb = open(db_path, O_RDWR);
            int cshm = open(shm_path, O_RDWR);
            if (cdb < 0 || cshm < 0) _exit(2);
            struct flock q;
            memset(&q, 0, sizeof(q));
            q.l_type = F_WRLCK;
            q.l_whence = SEEK_SET;
            q.l_start = 1073741824;
            q.l_len = 1;
            if (fcntl(cdb, F_GETLK, &q) != 0 || q.l_type != F_WRLCK || q.l_pid != parent_pid) _exit(3);
            memset(&q, 0, sizeof(q));
            q.l_type = F_WRLCK;
            q.l_whence = SEEK_SET;
            q.l_start = 120;
            q.l_len = 1;
            if (fcntl(cshm, F_GETLK, &q) != 0 || q.l_type != F_WRLCK || q.l_pid != parent_pid) _exit(4);
            close(cdb);
            close(cshm);
            _exit(0);
        }
        int status = 0;
        REQUIRE(waitpid(child, &status, 0) == child);
        REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == 0);

        REQUIRE(stq_close(h) == 0);
        close(lock_db_fd);
        close(lock_shm_fd);

        // (b) 50 rounds of stq_open + stq_file_stamp + stq_close must not leak fds.
        int probe0 = open("/dev/null", O_RDONLY);
        REQUIRE(probe0 >= 0);
        close(probe0);
        reg_error = 7;
        int before = closed;
        REQUIRE(stq_open(db_path, 6, 0) == -7 && closed == before + 1);
        reg_error = 0;
        // A leaked stamp reference would keep both descriptors open after this read.
        REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 1);
        int probe = open("/dev/null", O_RDONLY);
        REQUIRE(probe == probe0);
        close(probe);
        for (int r = 0; r < 50; r++) {
            int64_t rh = stq_open(db_path, 6, 0);
            REQUIRE(rh > 0);
            REQUIRE(stq_file_stamp(db_path, &w0, &w1, &w2, &w3) == 1);
            REQUIRE(stq_close(rh) == 0);
        }
        int probe1 = open("/dev/null", O_RDONLY);
        REQUIRE(probe1 >= 0);
        close(probe1);
        REQUIRE(probe1 <= probe0 + 2);

        // (c) Concurrent stq_open / stq_file_stamp / stq_close across 4 threads (for TSan).
        pthread_t threads[4];
        for (int t = 0; t < 4; t++) {
            REQUIRE(pthread_create(&threads[t], NULL, stq_stamp_tsan_worker, db_path) == 0);
        }
        for (int t = 0; t < 4; t++) {
            REQUIRE(pthread_join(threads[t], NULL) == 0);
        }
        int probe2 = open("/dev/null", O_RDONLY);
        REQUIRE(probe2 >= 0);
        close(probe2);
        REQUIRE(probe2 <= probe0 + 2);

        // (d) stq_fsync_file, stq_write_file_atomic, and O_NONBLOCK FIFO rejection in stq_read_small_file.
        {
            char fs_path[192];
            char fifo_path[192];
            char buf[64];
            const char *payload = "v=1\nmeta_crc=42\n";
            snprintf(fs_path, sizeof(fs_path), "%s/seal.tmpcheck", dir);
            snprintf(fifo_path, sizeof(fifo_path), "%s/fifo.seal", dir);
            REQUIRE(stq_fsync_file(fs_path) == 0);
            REQUIRE(stq_write_file_atomic(fs_path, (const uint8_t *)payload, (int32_t)strlen(payload)) == 1);
            REQUIRE(stq_fsync_file(fs_path) == 1);
            REQUIRE(stq_read_small_file(fs_path, (uint8_t *)buf, (int32_t)sizeof(buf)) == (int32_t)strlen(payload));
            REQUIRE(memcmp(buf, payload, strlen(payload)) == 0);
            REQUIRE(mkfifo(fifo_path, 0600) == 0);
            REQUIRE(stq_read_small_file(fifo_path, (uint8_t *)buf, (int32_t)sizeof(buf)) == -1);
            unlink(fifo_path);
            unlink(fs_path);
        }

        // (e) stq_read_small_file POSIX lock-safety checks (symlink/hardlink/open-swap on DB & SHM).
        {
            pid_t ppid = getpid();
            {
                char sm_db[192], sm_shm[192], big_db[192];
                char sym_db[192], sym_shm[192], hl_sm[192], hl_big[192], hl_shm[192];
                char swap_reg[192], hl_swap[192];
                uint8_t rbuf[512];
                uint8_t hdr[100];
                memset(hdr, 0, sizeof(hdr));
                memcpy(hdr, "SQLite format 3", 16);
                hdr[18] = 2;
                hdr[19] = 2;
                snprintf(sm_db, sizeof(sm_db), "%s/rs_small.db", dir);
                snprintf(sm_shm, sizeof(sm_shm), "%s/rs_small.db-shm", dir);
                snprintf(big_db, sizeof(big_db), "%s/rs_big.db", dir);
                snprintf(sym_db, sizeof(sym_db), "%s/rs_sym_db.seal", dir);
                snprintf(sym_shm, sizeof(sym_shm), "%s/rs_sym_shm.seal", dir);
                snprintf(hl_sm, sizeof(hl_sm), "%s/rs_hl_sm.seal", dir);
                snprintf(hl_big, sizeof(hl_big), "%s/rs_hl_big.seal", dir);
                snprintf(hl_shm, sizeof(hl_shm), "%s/rs_hl_shm.seal", dir);
                snprintf(swap_reg, sizeof(swap_reg), "%s/rs_swap.seal", dir);
                snprintf(hl_swap, sizeof(hl_swap), "%s/rs_hl_swap.seal", dir);
                int fds_rs_base = count_open_fds_bounded();
                int smfd = open(sm_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                int shfd = open(sm_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                int bgfd = open(big_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                REQUIRE(smfd >= 0 && shfd >= 0 && bgfd >= 0);
                REQUIRE(write(smfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                uint8_t shm_pad[128];
                memset(shm_pad, 0, sizeof(shm_pad));
                uint32_t iver = 3007000u;
                uint16_t szpg = 4096u;
                memcpy(shm_pad + 0, &iver, 4);
                shm_pad[12] = 1u;
                shm_pad[13] = 0u;
                memcpy(shm_pad + 14, &szpg, 2);
                memcpy(shm_pad + 48, shm_pad, 48);
                REQUIRE(write(shfd, shm_pad, sizeof(shm_pad)) == (ssize_t)sizeof(shm_pad));
                uint8_t big_pad[600];
                memset(big_pad, 2, sizeof(big_pad));
                REQUIRE(write(bgfd, big_pad, sizeof(big_pad)) == (ssize_t)sizeof(big_pad));
                int64_t smh = stq_open(sm_db, 2 | 64 | 32768, 250);
                int64_t bgh = stq_open(big_db, 2 | 64 | 32768, 250);
                REQUIRE(smh > 0 && bgh > 0);
                struct flock rfl;
                memset(&rfl, 0, sizeof(rfl));
                rfl.l_type = F_WRLCK;
                rfl.l_whence = SEEK_SET;
                rfl.l_start = 0;
                rfl.l_len = 1;
                REQUIRE(fcntl(smfd, F_SETLK, &rfl) == 0);
                REQUIRE(fcntl(shfd, F_SETLK, &rfl) == 0);
                REQUIRE(fcntl(bgfd, F_SETLK, &rfl) == 0);
                int64_t sw0 = 0, sw1 = 0, sw2 = 0, sw3 = 0;
                REQUIRE(stq_file_stamp_handle(smh, sm_db, &sw0, &sw1, &sw2, &sw3) == 1);
                REQUIRE(symlink(sm_db, sym_db) == 0);
                REQUIRE(symlink(sm_shm, sym_shm) == 0);
                REQUIRE(link(sm_db, hl_sm) == 0);
                REQUIRE(link(big_db, hl_big) == 0);
                REQUIRE(link(sm_shm, hl_shm) == 0);
                REQUIRE(link(sm_db, hl_swap) == 0);
                int regfd = open(swap_reg, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                REQUIRE(regfd >= 0);
                REQUIRE(write(regfd, "ok", 2) == 2);
                close(regfd);
                // 1. Symlinks to locked DB & SHM rejected.
                REQUIRE(stq_read_small_file(sym_db, rbuf, sizeof(rbuf)) == -1);
                REQUIRE(stq_read_small_file(sym_shm, rbuf, sizeof(rbuf)) == -1);
                // 2. Hardlinks to locked small DB, big DB, & SHM rejected.
                REQUIRE(stq_read_small_file(hl_sm, rbuf, sizeof(rbuf)) == -1);
                REQUIRE(stq_read_small_file(hl_big, rbuf, sizeof(rbuf)) == -1);
                REQUIRE(stq_read_small_file(hl_shm, rbuf, sizeof(rbuf)) == -1);
                // 3. Linux deterministic lstat->open swap of regular small file to hardlink of locked small DB.
#if defined(__linux__)
                __atomic_store_n(&g_fsync_swap_fired, 0, __ATOMIC_RELEASE);
                __atomic_store_n(&g_fsync_swap_next_path, hl_swap, __ATOMIC_RELEASE);
                __atomic_store_n(&g_fsync_swap_trigger_path, swap_reg, __ATOMIC_RELEASE);
                REQUIRE(stq_read_small_file(swap_reg, rbuf, sizeof(rbuf)) == -1);
                __atomic_store_n(&g_fsync_swap_trigger_path, NULL, __ATOMIC_RELEASE);
                __atomic_store_n(&g_fsync_swap_next_path, NULL, __ATOMIC_RELEASE);
                REQUIRE(__atomic_load_n(&g_fsync_swap_fired, __ATOMIC_ACQUIRE) == 1);
#endif
                // Child verifies all three F_WRLCK locks remain held.
                pid_t cpid2 = fork();
                REQUIRE(cpid2 >= 0);
                if (cpid2 == 0) {
                    const char *chk[3] = { sm_db, sm_shm, big_db };
                    for (int ci = 0; ci < 3; ci++) {
                        int cfd = open(chk[ci], O_RDWR | O_CLOEXEC);
                        if (cfd < 0) _exit(10 + ci);
                        struct flock qfl;
                        memset(&qfl, 0, sizeof(qfl));
                        qfl.l_type = F_WRLCK;
                        qfl.l_whence = SEEK_SET;
                        qfl.l_start = 0;
                        qfl.l_len = 1;
                        if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(20 + ci);
                        int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                        close(cfd);
                        if (!held) _exit(30 + ci);
                    }
                    _exit(0);
                }
                int rs_wstatus = 0;
                REQUIRE(waitpid(cpid2, &rs_wstatus, 0) == cpid2);
                REQUIRE(WIFEXITED(rs_wstatus) && WEXITSTATUS(rs_wstatus) == 0);
                REQUIRE(stq_close(smh) == 0);
                REQUIRE(stq_close(bgh) == 0);
                REQUIRE(stq_file_stamp_handle(smh, sm_db, &sw0, &sw1, &sw2, &sw3) == 0);
                close(smfd);
                close(shfd);
                close(bgfd);
                unlink(sym_db);
                unlink(sym_shm);
                unlink(hl_sm);
                unlink(hl_big);
                unlink(hl_shm);
                unlink(hl_swap);
                unlink(swap_reg);
                unlink(sm_db);
                unlink(sm_shm);
                unlink(big_db);
                REQUIRE(count_open_fds_bounded() == fds_rs_base);

#if defined(__linux__)
                // Pre-stamp SHM: created AFTER stq_open without calling stq_file_stamp;
                // swapping it in during stq_read_small_file returns -1, preserves F_WRLCK, and reclaims on close.
                {
                    char pre_db[192], pre_shm[192], pre_reg[192], pre_hl[192];
                    snprintf(pre_db, sizeof(pre_db), "%s/pre_db.db", dir);
                    snprintf(pre_shm, sizeof(pre_shm), "%s/pre_db.db-shm", dir);
                    snprintf(pre_reg, sizeof(pre_reg), "%s/pre_reg.seal", dir);
                    snprintf(pre_hl, sizeof(pre_hl), "%s/pre_hl.seal", dir);
                    int fds_pre = count_open_fds_bounded();
                    int pdfd = open(pre_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(pdfd >= 0);
                    REQUIRE(write(pdfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                    int64_t pdh = stq_open(pre_db, 2 | 64 | 32768, 250);
                    REQUIRE(pdh > 0);
                    int psfd = open(pre_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(psfd >= 0);
                    uint8_t zero_page[512];
                    memset(zero_page, 0, sizeof(zero_page));
                    for (int pi = 0; pi < 64; pi++) {
                        REQUIRE(write(psfd, zero_page, sizeof(zero_page)) == (ssize_t)sizeof(zero_page));
                    }
                    struct flock pfl;
                    memset(&pfl, 0, sizeof(pfl));
                    pfl.l_type = F_WRLCK;
                    pfl.l_whence = SEEK_SET;
                    pfl.l_start = 0;
                    pfl.l_len = 1;
                    REQUIRE(fcntl(psfd, F_SETLK, &pfl) == 0);
                    int prfd = open(pre_reg, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(prfd >= 0);
                    REQUIRE(write(prfd, "ok", 2) == 2);
                    close(prfd);
                    REQUIRE(link(pre_shm, pre_hl) == 0);
                    __atomic_store_n(&g_fsync_swap_fired, 0, __ATOMIC_RELEASE);
                    __atomic_store_n(&g_fsync_swap_next_path, pre_hl, __ATOMIC_RELEASE);
                    __atomic_store_n(&g_fsync_swap_trigger_path, pre_reg, __ATOMIC_RELEASE);
                    REQUIRE(stq_read_small_file(pre_reg, rbuf, sizeof(rbuf)) == -1);
                    __atomic_store_n(&g_fsync_swap_trigger_path, NULL, __ATOMIC_RELEASE);
                    __atomic_store_n(&g_fsync_swap_next_path, NULL, __ATOMIC_RELEASE);
                    REQUIRE(__atomic_load_n(&g_fsync_swap_fired, __ATOMIC_ACQUIRE) == 1);
                    // Bounded-FD regression: 20 repeated swaps of non-managed regular single-link files while pre_db stays open
                    // (both pre-open rename and post-open/pre-fstat atomic unlink-replace).
                    int fds_rep_base = count_open_fds_bounded();
                    for (int ri = 0; ri < 20; ri++) {
                        char rep_a[192], rep_b[192];
                        snprintf(rep_a, sizeof(rep_a), "%s/rep_a_%d.seal", dir, ri);
                        snprintf(rep_b, sizeof(rep_b), "%s/rep_b_%d.seal", dir, ri);
                        int ra = open(rep_a, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int rb = open(rep_b, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(ra >= 0 && rb >= 0);
                        REQUIRE(write(ra, "a", 1) == 1 && write(rb, "b", 1) == 1);
                        close(ra);
                        close(rb);
                        __atomic_store_n(&g_fsync_swap_fired, 0, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_fsync_swap_next_path, rep_b, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_fsync_swap_trigger_path, rep_a, __ATOMIC_RELEASE);
                        REQUIRE(stq_read_small_file(rep_a, rbuf, sizeof(rbuf)) == -1);
                        __atomic_store_n(&g_fsync_swap_trigger_path, NULL, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_fsync_swap_next_path, NULL, __ATOMIC_RELEASE);
                        REQUIRE(__atomic_load_n(&g_fsync_swap_fired, __ATOMIC_ACQUIRE) == 1);
                        unlink(rep_a);
                        unlink(rep_b);
                        REQUIRE(count_open_fds_bounded() == fds_rep_base);
                    }
                    // P2-1: post-SYS_openat / pre-fstat atomic rename covering the opened inode (st_nlink == 0).
                    for (int ri = 0; ri < 20; ri++) {
                        char rep_a[192], rep_b[192];
                        snprintf(rep_a, sizeof(rep_a), "%s/post_rep_a_%d.seal", dir, ri);
                        snprintf(rep_b, sizeof(rep_b), "%s/post_rep_b_%d.seal", dir, ri);
                        int ra = open(rep_a, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int rb = open(rep_b, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(ra >= 0 && rb >= 0);
                        REQUIRE(write(ra, "a", 1) == 1 && write(rb, "b", 1) == 1);
                        close(ra);
                        close(rb);
                        __atomic_store_n(&g_post_open_swap_fired, 0, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_post_open_swap_next_path, rep_b, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_post_open_swap_trigger_path, rep_a, __ATOMIC_RELEASE);
                        REQUIRE(stq_read_small_file(rep_a, rbuf, sizeof(rbuf)) == -1);
                        __atomic_store_n(&g_post_open_swap_trigger_path, NULL, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_post_open_swap_next_path, NULL, __ATOMIC_RELEASE);
                        REQUIRE(__atomic_load_n(&g_post_open_swap_fired, __ATOMIC_ACQUIRE) == 1);
                        unlink(rep_a);
                        unlink(rep_b);
                        REQUIRE(count_open_fds_bounded() == fds_rep_base);
                    }
                    pid_t pcpid = fork();
                    REQUIRE(pcpid >= 0);
                    if (pcpid == 0) {
                        int cfd = open(pre_shm, O_RDWR | O_CLOEXEC);
                        if (cfd < 0) _exit(2);
                        struct flock qfl;
                        memset(&qfl, 0, sizeof(qfl));
                        qfl.l_type = F_WRLCK;
                        qfl.l_whence = SEEK_SET;
                        qfl.l_start = 0;
                        qfl.l_len = 1;
                        if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(3);
                        int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                        close(cfd);
                        _exit(held ? 0 : 4);
                    }
                    int pwst = 0;
                    REQUIRE(waitpid(pcpid, &pwst, 0) == pcpid);
                    REQUIRE(WIFEXITED(pwst) && WEXITSTATUS(pwst) == 0);
                    REQUIRE(stq_close(pdh) == 0);
                    close(psfd);
                    close(pdfd);
                    unlink(pre_hl);
                    unlink(pre_reg);
                    unlink(pre_shm);
                    unlink(pre_db);
                    REQUIRE(count_open_fds_bounded() == fds_pre);
                }

                // Warmed normal stq_read_small_file and normal stq_close perform zero extra stat() calls.
                {
                    char sp_a[192], sp_b[192], sp_cur[192];
                    snprintf(sp_a, sizeof(sp_a), "%s/sp_a.db", dir);
                    snprintf(sp_b, sizeof(sp_b), "%s/sp_b.db", dir);
                    snprintf(sp_cur, sizeof(sp_cur), "%s/history-current", dir);
                    int fds_sp = count_open_fds_bounded();
                    int fa = open(sp_a, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    int fb = open(sp_b, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    int fc = open(sp_cur, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(fa >= 0 && fb >= 0 && fc >= 0);
                    REQUIRE(write(fa, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                    REQUIRE(write(fb, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                    REQUIRE(write(fc, "v2:1", 4) == 4);
                    close(fc);
                    // Verify our stat() interposer is live on stq_open.
                    __atomic_store_n(&g_stat_call_count, 0u, __ATOMIC_RELEASE);
                    int64_t ha = stq_open(sp_a, 2 | 64 | 32768, 250);
                    int64_t hb = stq_open(sp_b, 2 | 64 | 32768, 250);
                    REQUIRE(ha > 0 && hb > 0);
                    REQUIRE(__atomic_load_n(&g_stat_call_count, __ATOMIC_ACQUIRE) > 0u);
                    // Stamp sp_a (with a valid WAL SHM header) while leaving sp_b unstamped.
                    char sp_a_shm[192];
                    snprintf(sp_a_shm, sizeof(sp_a_shm), "%s/sp_a.db-shm", dir);
                    int fas = open(sp_a_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(fas >= 0);
                    uint8_t shm_hdr[96];
                    memset(shm_hdr, 0, sizeof(shm_hdr));
                    uint32_t sp_iver = 3007000u, sp_chg = 1u, sp_npg = 1u;
                    uint16_t sp_szpg = 4096u;
                    memcpy(shm_hdr + 0, &sp_iver, 4);
                    memcpy(shm_hdr + 8, &sp_chg, 4);
                    shm_hdr[12] = 1u;
                    memcpy(shm_hdr + 14, &sp_szpg, 2);
                    memcpy(shm_hdr + 20, &sp_npg, 4);
                    memcpy(shm_hdr + 48, shm_hdr, 48);
                    REQUIRE(write(fas, shm_hdr, sizeof(shm_hdr)) == (ssize_t)sizeof(shm_hdr));
                    close(fas);
                    int64_t sw[4] = {0, 0, 0, 0};
                    sqlite3 *ha_conn = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
                    (void)ha_conn;
                    REQUIRE(stq_file_stamp_handle(ha, sp_a, &sw[0], &sw[1], &sw[2], &sw[3]) == 1);
                    // Verify xRead path reads header with ZERO open() calls on sp_a.
                    char sp_xr[192], sp_xr_shm[192];
                    snprintf(sp_xr, sizeof(sp_xr), "%s/sp_xr.db", dir);
                    snprintf(sp_xr_shm, sizeof(sp_xr_shm), "%s/sp_xr.db-shm", dir);
                    int fxr = open(sp_xr, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    int fxrs = open(sp_xr_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(fxr >= 0 && fxrs >= 0);
                    REQUIRE(write(fxr, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                    REQUIRE(write(fxrs, shm_hdr, sizeof(shm_hdr)) == (ssize_t)sizeof(shm_hdr));
                    close(fxrs);
                    close(fxr);
                    int64_t hxr = stq_open(sp_xr, 2 | 64 | 32768, 250);
                    REQUIRE(hxr > 0);
                    sqlite3 *cxr = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
                    REQUIRE(cxr != NULL);
                    cxr->main_file.pMethods = &g_mock_io_methods;
                    memcpy(cxr->main_file.read_buf, hdr, sizeof(hdr));
                    cxr->main_file.read_calls = 0;
                    __atomic_store_n(&g_open_call_count, 0u, __ATOMIC_RELEASE);
                    __atomic_store_n(&g_open_count_path, sp_xr, __ATOMIC_RELEASE);
                    int64_t xrw[4] = {0, 0, 0, 0};
                    REQUIRE(stq_file_stamp_handle(hxr, sp_xr, &xrw[0], &xrw[1], &xrw[2], &xrw[3]) == 1);
                    __atomic_store_n(&g_open_count_path, NULL, __ATOMIC_RELEASE);
                    REQUIRE(cxr->main_file.read_calls == 1);
                    REQUIRE(__atomic_load_n(&g_open_call_count, __ATOMIC_ACQUIRE) == 0u);
                    REQUIRE(stq_close(hxr) == 0);
                    unlink(sp_xr_shm);
                    unlink(sp_xr);
                    // Warm up.
                    REQUIRE(stq_read_small_file(sp_cur, rbuf, sizeof(rbuf)) == 4);
                    // Measure single normal read: must execute zero extra stat() calls.
                    __atomic_store_n(&g_stat_call_count, 0u, __ATOMIC_RELEASE);
                    REQUIRE(stq_read_small_file(sp_cur, rbuf, sizeof(rbuf)) == 4);
                    REQUIRE(__atomic_load_n(&g_stat_call_count, __ATOMIC_ACQUIRE) == 0u);
                    // Measure normal stq_close(hb) and stq_close(ha): must execute zero extra stat() calls.
                    __atomic_store_n(&g_stat_call_count, 0u, __ATOMIC_RELEASE);
                    REQUIRE(stq_close(hb) == 0);
                    REQUIRE(__atomic_load_n(&g_stat_call_count, __ATOMIC_ACQUIRE) == 0u);
                    __atomic_store_n(&g_stat_call_count, 0u, __ATOMIC_RELEASE);
                    REQUIRE(stq_close(ha) == 0);
                    REQUIRE(__atomic_load_n(&g_stat_call_count, __ATOMIC_ACQUIRE) == 0u);
                    close(fb);
                    close(fa);
                    unlink(sp_cur);
                    unlink(sp_b);
                    unlink(sp_a_shm);
                    unlink(sp_a);
                    REQUIRE(count_open_fds_bounded() == fds_sp);
                }

                // stq_file_stamp_handle: stamped & unstamped DBs return 0 after main DB replacement
                // (without opening B) and leave original -shm F_WRLCK intact.
                {
                    uint8_t wal_shm_page[512];
                    memset(wal_shm_page, 0, sizeof(wal_shm_page));
                    uint32_t v_iver = 3007000u, v_chg = 3u, v_npg = 2u;
                    uint16_t v_szpg = 4096u;
                    memcpy(wal_shm_page + 0, &v_iver, 4);
                    memcpy(wal_shm_page + 8, &v_chg, 4);
                    wal_shm_page[12] = 1u;
                    memcpy(wal_shm_page + 14, &v_szpg, 2);
                    memcpy(wal_shm_page + 20, &v_npg, 4);
                    memcpy(wal_shm_page + 48, wal_shm_page, 48);

                    for (int mode_stamped = 0; mode_stamped < 2; mode_stamped++) {
                        char p2_db[192], p2_old[192], p2_shm[192];
                        snprintf(p2_db, sizeof(p2_db), "%s/hsh_%d.db", dir, mode_stamped);
                        snprintf(p2_old, sizeof(p2_old), "%s/hsh_%d_old.db", dir, mode_stamped);
                        snprintf(p2_shm, sizeof(p2_shm), "%s/hsh_%d.db-shm", dir, mode_stamped);
                        int fds_p12 = count_open_fds_bounded();
                        int afd = open(p2_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(afd >= 0);
                        REQUIRE(write(afd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        int64_t ah = stq_open(p2_db, 2 | 64 | 32768, 250);
                        REQUIRE(ah > 0);
                        int sfd = open(p2_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(sfd >= 0);
                        REQUIRE(write(sfd, wal_shm_page, sizeof(wal_shm_page)) == (ssize_t)sizeof(wal_shm_page));
                        struct flock sfl;
                        memset(&sfl, 0, sizeof(sfl));
                        sfl.l_type = F_WRLCK;
                        sfl.l_whence = SEEK_SET;
                        sfl.l_start = 120;
                        sfl.l_len = 1;
                        REQUIRE(fcntl(sfd, F_SETLK, &sfl) == 0);
                        if (mode_stamped) {
                            int64_t tw[4] = {0, 0, 0, 0};
                            REQUIRE(stq_file_stamp_handle(ah, p2_db, &tw[0], &tw[1], &tw[2], &tw[3]) == 1);
                        }
                        // Replace ONLY main DB file with a distinct-inode WAL DB B (without calling stq_open(B)).
                        REQUIRE(rename(p2_db, p2_old) == 0);
                        int bfd = open(p2_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(bfd >= 0);
                        REQUIRE(write(bfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        int64_t tw2[4] = {0, 0, 0, 0};
                        REQUIRE(stq_file_stamp_handle(ah, p2_db, &tw2[0], &tw2[1], &tw2[2], &tw2[3]) == 0);
                        pid_t cpid = fork();
                        REQUIRE(cpid >= 0);
                        if (cpid == 0) {
                            int cfd = open(p2_shm, O_RDWR | O_CLOEXEC);
                            if (cfd < 0) _exit(2);
                            struct flock qfl;
                            memset(&qfl, 0, sizeof(qfl));
                            qfl.l_type = F_WRLCK;
                            qfl.l_whence = SEEK_SET;
                            qfl.l_start = 120;
                            qfl.l_len = 1;
                            if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(3);
                            int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                            close(cfd);
                            _exit(held ? 0 : 4);
                        }
                        int wst = 0;
                        REQUIRE(waitpid(cpid, &wst, 0) == cpid);
                        REQUIRE(WIFEXITED(wst) && WEXITSTATUS(wst) == 0);
                        REQUIRE(stq_close(ah) == 0);
                        REQUIRE(stq_file_stamp_handle(ah, p2_db, &tw2[0], &tw2[1], &tw2[2], &tw2[3]) == 0);
                        close(bfd);
                        close(sfd);
                        close(afd);
                        unlink(p2_shm);
                        unlink(p2_db);
                        unlink(p2_old);
                        REQUIRE(count_open_fds_bounded() == fds_p12);
                    }

                    // P1-1: mismatched main DB (xRead == NULL) and mismatched -shm during first stamp of A
                    // must NEVER be hung on A's retired_fds; stq_close(A) must preserve B's & B-shm's F_WRLCK.
                    for (int swap_shm = 0; swap_shm < 2; swap_shm++) {
                        char a_db[192], a_shm[192], b_db[192], b_shm[192];
                        snprintf(a_db, sizeof(a_db), "%s/p11a_%d.db", dir, swap_shm);
                        snprintf(a_shm, sizeof(a_shm), "%s/p11a_%d.db-shm", dir, swap_shm);
                        snprintf(b_db, sizeof(b_db), "%s/p11b_%d.db", dir, swap_shm);
                        snprintf(b_shm, sizeof(b_shm), "%s/p11b_%d.db-shm", dir, swap_shm);
                        int fds_p11 = count_open_fds_bounded();
                        int afd = open(a_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bfd = open(b_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int asfd = open(a_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bsfd = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(afd >= 0 && bfd >= 0 && asfd >= 0 && bsfd >= 0);
                        REQUIRE(write(afd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(bfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(asfd, wal_shm_page, sizeof(wal_shm_page)) == (ssize_t)sizeof(wal_shm_page));
                        REQUIRE(write(bsfd, wal_shm_page, sizeof(wal_shm_page)) == (ssize_t)sizeof(wal_shm_page));
                        close(asfd);
                        int64_t ah = stq_open(a_db, 2 | 64 | 32768, 250);
                        REQUIRE(ah > 0);
                        sqlite3 *ac = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
                        REQUIRE(ac != NULL);
                        ac->main_file.pMethods = &g_mock_io_methods_null_xread;
                        int64_t bh = stq_open(b_db, 2 | 64 | 32768, 250);
                        REQUIRE(bh > 0);
                        struct flock bfl;
                        memset(&bfl, 0, sizeof(bfl));
                        bfl.l_type = F_WRLCK;
                        bfl.l_whence = SEEK_SET;
                        bfl.l_start = 120;
                        bfl.l_len = 1;
                        REQUIRE(fcntl(bfd, F_SETLK, &bfl) == 0);
                        REQUIRE(fcntl(bsfd, F_SETLK, &bfl) == 0);
                        const char *trig = swap_shm ? a_shm : a_db;
                        const char *src = swap_shm ? b_shm : b_db;
                        __atomic_store_n(&g_fsync_swap_fired, 0, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_fsync_swap_next_path, src, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_fsync_swap_trigger_path, trig, __ATOMIC_RELEASE);
                        int64_t sw11[4] = {0, 0, 0, 0};
                        int rc11 = stq_file_stamp_handle(ah, a_db, &sw11[0], &sw11[1], &sw11[2], &sw11[3]);
                        __atomic_store_n(&g_fsync_swap_trigger_path, NULL, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_fsync_swap_next_path, NULL, __ATOMIC_RELEASE);
                        REQUIRE(__atomic_load_n(&g_fsync_swap_fired, __ATOMIC_ACQUIRE) == 1);
                        REQUIRE(rc11 == 0);
                        if (swap_shm) {
                            // Quarantined mismatched SHM inode must NOT be reclaimed on a second call before closing A.
                            int64_t sw11_b[4] = {0, 0, 0, 0};
                            REQUIRE(stq_file_stamp_handle(ah, a_db, &sw11_b[0], &sw11_b[1], &sw11_b[2], &sw11_b[3]) == 0);
                        }
                        // Close A while B stays open: B's and B-shm's F_WRLCK must BOTH survive!
                        REQUIRE(stq_close(ah) == 0);
                        pid_t cpid = fork();
                        REQUIRE(cpid >= 0);
                        if (cpid == 0) {
                            const char *chk[2] = { swap_shm ? b_db : a_db, swap_shm ? a_shm : b_shm };
                            for (int ci = 0; ci < 2; ci++) {
                                int cfd = open(chk[ci], O_RDWR | O_CLOEXEC);
                                if (cfd < 0) _exit(10 + ci);
                                struct flock qfl;
                                memset(&qfl, 0, sizeof(qfl));
                                qfl.l_type = F_WRLCK;
                                qfl.l_whence = SEEK_SET;
                                qfl.l_start = 120;
                                qfl.l_len = 1;
                                if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(20 + ci);
                                int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                                close(cfd);
                                if (!held) _exit(30 + ci);
                            }
                            _exit(0);
                        }
                        int wst = 0;
                        REQUIRE(waitpid(cpid, &wst, 0) == cpid);
                        REQUIRE(WIFEXITED(wst) && WEXITSTATUS(wst) == 0);
                        REQUIRE(stq_close(bh) == 0);
                        close(bsfd);
                        close(bfd);
                        close(afd);
                        unlink(a_shm);
                        unlink(b_shm);
                        unlink(a_db);
                        unlink(b_db);
                        REQUIRE(count_open_fds_bounded() == fds_p11);
                    }

                    // P1-1a: stq_open pre/post inode swap returns -SQLITE_BUSY (-5) without publishing uncounted handle.
                    {
                        char op_a[192], op_b[192];
                        snprintf(op_a, sizeof(op_a), "%s/op_swap_a.db", dir);
                        snprintf(op_b, sizeof(op_b), "%s/op_swap_b.db", dir);
                        int fds_op = count_open_fds_bounded();
                        int fopa = open(op_a, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int fopb = open(op_b, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(fopa >= 0 && fopb >= 0);
                        REQUIRE(write(fopa, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(fopb, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        close(fopa);
                        close(fopb);
                        pthread_mutex_lock(&g_open_barrier_mu);
                        g_open_barrier_path = op_a;
                        g_open_barrier_entered = 0;
                        g_open_barrier_release = 0;
                        pthread_mutex_unlock(&g_open_barrier_mu);
                        stq_open_rc_job_t ojob = { op_a, 0 };
                        pthread_t oth;
                        REQUIRE(pthread_create(&oth, NULL, stq_open_swap_worker, &ojob) == 0);
                        pthread_mutex_lock(&g_open_barrier_mu);
                        while (!g_open_barrier_entered) {
                            pthread_cond_wait(&g_open_barrier_cv, &g_open_barrier_mu);
                        }
                        pthread_mutex_unlock(&g_open_barrier_mu);
                        REQUIRE(rename(op_b, op_a) == 0);
                        pthread_mutex_lock(&g_open_barrier_mu);
                        g_open_barrier_release = 1;
                        g_open_barrier_path = NULL;
                        pthread_cond_broadcast(&g_open_barrier_cv);
                        pthread_mutex_unlock(&g_open_barrier_mu);
                        REQUIRE(pthread_join(oth, NULL) == 0);
                        REQUIRE(ojob.rc == -5);
                        unlink(op_a);
                        REQUIRE(count_open_fds_bounded() == fds_op);
                    }

                    // Test 1 (P1-1): 2nd stat() on existing file returns EIO -> stq_open returns -SQLITE_BUSY (-5).
                    {
                        char eio_db[192];
                        snprintf(eio_db, sizeof(eio_db), "%s/stat_eio.db", dir);
                        int fds_eio = count_open_fds_bounded();
                        int fe = open(eio_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(fe >= 0);
                        REQUIRE(write(fe, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        close(fe);
                        __atomic_store_n(&g_stat_eio_seen, 0, __ATOMIC_RELEASE);
                        __atomic_store_n(&g_stat_eio_path, eio_db, __ATOMIC_RELEASE);
                        int64_t er = stq_open(eio_db, 2 | 64 | 32768, 250);
                        __atomic_store_n(&g_stat_eio_path, NULL, __ATOMIC_RELEASE);
                        REQUIRE(__atomic_load_n(&g_stat_eio_seen, __ATOMIC_ACQUIRE) == 2);
                        REQUIRE(er == -5);
                        unlink(eio_db);
                        REQUIRE(count_open_fds_bounded() == fds_eio);
                    }

                    // Test 2 (P1-2a): direct rename(b_shm, a_shm) with NO open() interposer:
                    //   0 = existing SHM at open, 1 = late SHM on stq_exec, 2 = late SHM on prepare + step.
                    for (int late_shm = 0; late_shm < 3; late_shm++) {
                        char a_db[192], a_shm[192], b_db[192], b_shm[192];
                        snprintf(a_db, sizeof(a_db), "%s/p11b_a_%d.db", dir, late_shm);
                        snprintf(a_shm, sizeof(a_shm), "%s/p11b_a_%d.db-shm", dir, late_shm);
                        snprintf(b_db, sizeof(b_db), "%s/p11b_b_%d.db", dir, late_shm);
                        snprintf(b_shm, sizeof(b_shm), "%s/p11b_b_%d.db-shm", dir, late_shm);
                        int fds_b = count_open_fds_bounded();
                        uint8_t b_shm_hdr[96];
                        memset(b_shm_hdr, 0, sizeof(b_shm_hdr));
                        uint32_t b_iver = 3007000u, b_chg = 1u, b_npg = 1u;
                        uint16_t b_szpg = 4096u;
                        memcpy(b_shm_hdr + 0, &b_iver, 4);
                        memcpy(b_shm_hdr + 8, &b_chg, 4);
                        b_shm_hdr[12] = 1u;
                        memcpy(b_shm_hdr + 14, &b_szpg, 2);
                        memcpy(b_shm_hdr + 20, &b_npg, 4);
                        memcpy(b_shm_hdr + 48, b_shm_hdr, 48);
                        int afd = open(a_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bfd = open(b_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int asfd = open(a_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(afd >= 0 && bfd >= 0 && asfd >= 0);
                        REQUIRE(write(afd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(bfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(asfd, b_shm_hdr, sizeof(b_shm_hdr)) == (ssize_t)sizeof(b_shm_hdr));
                        close(asfd);
                        int bsfd = -1;
                        if (late_shm == 0) {
                            bsfd = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                            REQUIRE(bsfd >= 0);
                            REQUIRE(write(bsfd, b_shm_hdr, sizeof(b_shm_hdr)) == (ssize_t)sizeof(b_shm_hdr));
                        }
                        int64_t ah = stq_open(a_db, 2 | 64 | 32768, 250);
                        int64_t bh = stq_open(b_db, 2 | 64 | 32768, 250);
                        REQUIRE(ah > 0 && bh > 0);
                        if (late_shm == 1) {
                            bsfd = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                            REQUIRE(bsfd >= 0);
                            REQUIRE(write(bsfd, b_shm_hdr, sizeof(b_shm_hdr)) == (ssize_t)sizeof(b_shm_hdr));
                            REQUIRE(stq_exec(bh, "SELECT 1") == 0);
                        } else if (late_shm == 2) {
                            int32_t prc = -1;
                            int64_t st = stq_prepare(bh, "BEGIN IMMEDIATE", -1, &prc);
                            REQUIRE(st > 0 && prc == 0);
                            bsfd = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                            REQUIRE(bsfd >= 0);
                            REQUIRE(write(bsfd, b_shm_hdr, sizeof(b_shm_hdr)) == (ssize_t)sizeof(b_shm_hdr));
                            REQUIRE(stq_step(st) == 101);
                            REQUIRE(stq_finalize(st) == 0);
                        }
                        struct flock bfl;
                        memset(&bfl, 0, sizeof(bfl));
                        bfl.l_type = F_WRLCK;
                        bfl.l_whence = SEEK_SET;
                        bfl.l_start = 120;
                        bfl.l_len = 1;
                        REQUIRE(fcntl(bsfd, F_SETLK, &bfl) == 0);
                        REQUIRE(rename(b_shm, a_shm) == 0);
                        int64_t swb[4] = {0, 0, 0, 0};
                        REQUIRE(stq_file_stamp_handle(ah, a_db, &swb[0], &swb[1], &swb[2], &swb[3]) == 0);
                        REQUIRE(stq_close(ah) == 0);
                        pid_t cpid = fork();
                        REQUIRE(cpid >= 0);
                        if (cpid == 0) {
                            int cfd = open(a_shm, O_RDWR | O_CLOEXEC);
                            if (cfd < 0) _exit(10);
                            struct flock qfl;
                            memset(&qfl, 0, sizeof(qfl));
                            qfl.l_type = F_WRLCK;
                            qfl.l_whence = SEEK_SET;
                            qfl.l_start = 120;
                            qfl.l_len = 1;
                            if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(20);
                            int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                            close(cfd);
                            _exit(held ? 0 : 30);
                        }
                        int wst = 0;
                        REQUIRE(waitpid(cpid, &wst, 0) == cpid);
                        REQUIRE(WIFEXITED(wst) && WEXITSTATUS(wst) == 0);
                        REQUIRE(stq_close(bh) == 0);
                        close(bsfd);
                        close(bfd);
                        close(afd);
                        unlink(a_shm);
                        unlink(a_db);
                        unlink(b_db);
                        REQUIRE(count_open_fds_bounded() == fds_b);
                    }

                    // Test 3 (P1-2b): B's immutable SHM X moved to a_shm, fresh SHM Y placed at b_shm.
                    // Reading B stamp must return 0 without overwriting X with Y; A must reject X and preserve B's lock.
                    {
                        char a_db[192], a_shm[192], b_db[192], b_shm[192], y_shm[192];
                        snprintf(a_db, sizeof(a_db), "%s/t3_a.db", dir);
                        snprintf(a_shm, sizeof(a_shm), "%s/t3_a.db-shm", dir);
                        snprintf(b_db, sizeof(b_db), "%s/t3_b.db", dir);
                        snprintf(b_shm, sizeof(b_shm), "%s/t3_b.db-shm", dir);
                        snprintf(y_shm, sizeof(y_shm), "%s/t3_y.db-shm", dir);
                        int fds_t3 = count_open_fds_bounded();
                        uint8_t s_hdr[96];
                        memset(s_hdr, 0, sizeof(s_hdr));
                        uint32_t s_iver = 3007000u, s_chg = 1u, s_npg = 1u;
                        uint16_t s_szpg = 4096u;
                        memcpy(s_hdr + 0, &s_iver, 4);
                        memcpy(s_hdr + 8, &s_chg, 4);
                        s_hdr[12] = 1u;
                        memcpy(s_hdr + 14, &s_szpg, 2);
                        memcpy(s_hdr + 20, &s_npg, 4);
                        memcpy(s_hdr + 48, s_hdr, 48);
                        int afd = open(a_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bfd = open(b_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bsfd = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int ysfd = open(y_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(afd >= 0 && bfd >= 0 && bsfd >= 0 && ysfd >= 0);
                        REQUIRE(write(afd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(bfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(bsfd, s_hdr, sizeof(s_hdr)) == (ssize_t)sizeof(s_hdr));
                        REQUIRE(write(ysfd, s_hdr, sizeof(s_hdr)) == (ssize_t)sizeof(s_hdr));
                        close(ysfd);
                        int64_t ah = stq_open(a_db, 2 | 64 | 32768, 250);
                        int64_t bh = stq_open(b_db, 2 | 64 | 32768, 250);
                        REQUIRE(ah > 0 && bh > 0);
                        struct flock bfl;
                        memset(&bfl, 0, sizeof(bfl));
                        bfl.l_type = F_WRLCK;
                        bfl.l_whence = SEEK_SET;
                        bfl.l_start = 120;
                        bfl.l_len = 1;
                        REQUIRE(fcntl(bsfd, F_SETLK, &bfl) == 0);
                        REQUIRE(rename(b_shm, a_shm) == 0);
                        REQUIRE(rename(y_shm, b_shm) == 0);
                        int64_t sw3[4] = {0, 0, 0, 0};
                        REQUIRE(stq_file_stamp_handle(bh, b_db, &sw3[0], &sw3[1], &sw3[2], &sw3[3]) == 0);
                        REQUIRE(stq_file_stamp_handle(ah, a_db, &sw3[0], &sw3[1], &sw3[2], &sw3[3]) == 0);
                        REQUIRE(stq_close(ah) == 0);
                        pid_t cpid = fork();
                        REQUIRE(cpid >= 0);
                        if (cpid == 0) {
                            int cfd = open(a_shm, O_RDWR | O_CLOEXEC);
                            if (cfd < 0) _exit(10);
                            struct flock qfl;
                            memset(&qfl, 0, sizeof(qfl));
                            qfl.l_type = F_WRLCK;
                            qfl.l_whence = SEEK_SET;
                            qfl.l_start = 120;
                            qfl.l_len = 1;
                            if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(20);
                            int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                            close(cfd);
                            _exit(held ? 0 : 30);
                        }
                        int wst = 0;
                        REQUIRE(waitpid(cpid, &wst, 0) == cpid);
                        REQUIRE(WIFEXITED(wst) && WEXITSTATUS(wst) == 0);
                        REQUIRE(stq_close(bh) == 0);
                        close(bsfd);
                        close(bfd);
                        close(afd);
                        unlink(a_shm);
                        unlink(b_shm);
                        unlink(a_db);
                        unlink(b_db);
                        REQUIRE(count_open_fds_bounded() == fds_t3);
                    }

                    // Test 4 (P1-3 + P2): A caches SHM X at P; replace P main DB twice opening B and C
                    // (3 distinct DB inodes sharing X, C holds F_WRLCK at 120). Closing A then B must keep
                    // C's lock alive; closing C returns open FDs to baseline.
                    {
                        char p_db[192], p_shm[192], q_db[192], r_db[192];
                        snprintf(p_db, sizeof(p_db), "%s/t4_p.db", dir);
                        snprintf(p_shm, sizeof(p_shm), "%s/t4_p.db-shm", dir);
                        snprintf(q_db, sizeof(q_db), "%s/t4_q.db", dir);
                        snprintf(r_db, sizeof(r_db), "%s/t4_r.db", dir);
                        int fds_t4 = count_open_fds_bounded();
                        uint8_t s_hdr[96];
                        memset(s_hdr, 0, sizeof(s_hdr));
                        uint32_t s_iver = 3007000u, s_chg = 1u, s_npg = 1u;
                        uint16_t s_szpg = 4096u;
                        memcpy(s_hdr + 0, &s_iver, 4);
                        memcpy(s_hdr + 8, &s_chg, 4);
                        s_hdr[12] = 1u;
                        memcpy(s_hdr + 14, &s_szpg, 2);
                        memcpy(s_hdr + 20, &s_npg, 4);
                        memcpy(s_hdr + 48, s_hdr, 48);
                        int fa4 = open(p_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int fb4 = open(q_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int fc4 = open(r_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int fs4 = open(p_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(fa4 >= 0 && fb4 >= 0 && fc4 >= 0 && fs4 >= 0);
                        REQUIRE(write(fa4, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(fb4, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(fc4, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(fs4, s_hdr, sizeof(s_hdr)) == (ssize_t)sizeof(s_hdr));
                        int64_t ha4 = stq_open(p_db, 2 | 64 | 32768, 250);
                        REQUIRE(ha4 > 0);
                        int64_t sw4[4] = {0, 0, 0, 0};
                        REQUIRE(stq_file_stamp_handle(ha4, p_db, &sw4[0], &sw4[1], &sw4[2], &sw4[3]) == 1);
                        REQUIRE(rename(q_db, p_db) == 0);
                        int64_t hb4 = stq_open(p_db, 2 | 64 | 32768, 250);
                        REQUIRE(hb4 > 0);
                        REQUIRE(rename(r_db, p_db) == 0);
                        int64_t hc4 = stq_open(p_db, 2 | 64 | 32768, 250);
                        REQUIRE(hc4 > 0);
                        struct flock cfl;
                        memset(&cfl, 0, sizeof(cfl));
                        cfl.l_type = F_WRLCK;
                        cfl.l_whence = SEEK_SET;
                        cfl.l_start = 120;
                        cfl.l_len = 1;
                        REQUIRE(fcntl(fs4, F_SETLK, &cfl) == 0);
                        for (int step = 0; step < 2; step++) {
                            REQUIRE(stq_close(step == 0 ? ha4 : hb4) == 0);
                            pid_t cpid = fork();
                            REQUIRE(cpid >= 0);
                            if (cpid == 0) {
                                int cfd = open(p_shm, O_RDWR | O_CLOEXEC);
                                if (cfd < 0) _exit(10);
                                struct flock qfl;
                                memset(&qfl, 0, sizeof(qfl));
                                qfl.l_type = F_WRLCK;
                                qfl.l_whence = SEEK_SET;
                                qfl.l_start = 120;
                                qfl.l_len = 1;
                                if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(20);
                                int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                                close(cfd);
                                _exit(held ? 0 : 30);
                            }
                            int wst = 0;
                            REQUIRE(waitpid(cpid, &wst, 0) == cpid);
                            REQUIRE(WIFEXITED(wst) && WEXITSTATUS(wst) == 0);
                        }
                        REQUIRE(stq_close(hc4) == 0);
                        close(fs4);
                        close(fc4);
                        close(fb4);
                        close(fa4);
                        unlink(p_shm);
                        unlink(p_db);
                        REQUIRE(count_open_fds_bounded() == fds_t4);
                    }

                    // Test 5 (recheck guard): journal_mode SQL while DB is still in WAL mode (hdr[18..19]={2,2})
                    // must NOT clear has_shm_id or close B's cached shm_fd even if b_shm was renamed away;
                    // once xRead reports rollback/memory ({1,1}) and b_shm is absent, PRAGMA journal_mode=MEMORY
                    // clears has_shm_id and drains old shm_fd without leaking FDs.
                    {
                        char a_db[192], a_shm[192], b_db[192], b_shm[192];
                        snprintf(a_db, sizeof(a_db), "%s/t5_a.db", dir);
                        snprintf(a_shm, sizeof(a_shm), "%s/t5_a.db-shm", dir);
                        snprintf(b_db, sizeof(b_db), "%s/t5_b.db", dir);
                        snprintf(b_shm, sizeof(b_shm), "%s/t5_b.db-shm", dir);
                        int fds_t5 = count_open_fds_bounded();
                        uint8_t s_hdr[96];
                        memset(s_hdr, 0, sizeof(s_hdr));
                        uint32_t s_iver = 3007000u, s_chg = 1u, s_npg = 1u;
                        uint16_t s_szpg = 4096u;
                        memcpy(s_hdr + 0, &s_iver, 4);
                        memcpy(s_hdr + 8, &s_chg, 4);
                        s_hdr[12] = 1u;
                        memcpy(s_hdr + 14, &s_szpg, 2);
                        memcpy(s_hdr + 20, &s_npg, 4);
                        memcpy(s_hdr + 48, s_hdr, 48);
                        int afd = open(a_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bfd = open(b_db, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        int bsfd = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(afd >= 0 && bfd >= 0 && bsfd >= 0);
                        REQUIRE(write(afd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(bfd, hdr, sizeof(hdr)) == (ssize_t)sizeof(hdr));
                        REQUIRE(write(bsfd, s_hdr, sizeof(s_hdr)) == (ssize_t)sizeof(s_hdr));
                        int64_t ah = stq_open(a_db, 2 | 64 | 32768, 250);
                        REQUIRE(ah > 0);
                        int64_t bh = stq_open(b_db, 2 | 64 | 32768, 250);
                        REQUIRE(bh > 0);
                        sqlite3 *bc = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
                        REQUIRE(bc != NULL);
                        bc->main_file.pMethods = &g_mock_io_methods;
                        memcpy(bc->main_file.read_buf, hdr, sizeof(hdr)); // WAL {2,2}
                        bc->main_file.read_calls = 0;
                        int64_t sw5[4] = {0, 0, 0, 0};
                        REQUIRE(stq_file_stamp_handle(bh, b_db, &sw5[0], &sw5[1], &sw5[2], &sw5[3]) == 1);
                        int fds_b_cached = count_open_fds_bounded();
                        struct flock bfl;
                        memset(&bfl, 0, sizeof(bfl));
                        bfl.l_type = F_WRLCK;
                        bfl.l_whence = SEEK_SET;
                        bfl.l_start = 120;
                        bfl.l_len = 1;
                        REQUIRE(fcntl(bsfd, F_SETLK, &bfl) == 0);
                        REQUIRE(rename(b_shm, a_shm) == 0);
                        int rc_before = bc->main_file.read_calls;
                        REQUIRE(stq_exec(bh, "PRAGMA journal_mode = WAL") == 0);
                        REQUIRE(stq_exec(bh, "SELECT 'journal_mode=MEMORY'") == 0);
                        REQUIRE(bc->main_file.read_calls >= rc_before + 2);
                        REQUIRE(count_open_fds_bounded() == fds_b_cached);
                        // A must still be blocked from claiming a_shm, and B's lock must survive closing A.
                        REQUIRE(stq_file_stamp_handle(ah, a_db, &sw5[0], &sw5[1], &sw5[2], &sw5[3]) == 0);
                        REQUIRE(stq_close(ah) == 0);
                        pid_t cpid = fork();
                        REQUIRE(cpid >= 0);
                        if (cpid == 0) {
                            int cfd = open(a_shm, O_RDWR | O_CLOEXEC);
                            if (cfd < 0) _exit(10);
                            struct flock qfl;
                            memset(&qfl, 0, sizeof(qfl));
                            qfl.l_type = F_WRLCK;
                            qfl.l_whence = SEEK_SET;
                            qfl.l_start = 120;
                            qfl.l_len = 1;
                            if (fcntl(cfd, F_GETLK, &qfl) != 0) _exit(20);
                            int held = (qfl.l_type == F_WRLCK && qfl.l_pid == ppid);
                            close(cfd);
                            _exit(held ? 0 : 30);
                        }
                        int wst = 0;
                        REQUIRE(waitpid(cpid, &wst, 0) == cpid);
                        REQUIRE(WIFEXITED(wst) && WEXITSTATUS(wst) == 0);
                        // Positive path: SQLite really exited WAL ({1,1}) and b_shm is absent -> clears & drains shm_fd.
                        bc->main_file.read_buf[18] = 1;
                        bc->main_file.read_buf[19] = 1;
                        REQUIRE(stq_exec(bh, "PRAGMA journal_mode = MEMORY") == 0);
                        REQUIRE(count_open_fds_bounded() == fds_b_cached - 1);
                        // Re-entering WAL with a new b_shm binds cleanly.
                        bc->main_file.read_buf[18] = 2;
                        bc->main_file.read_buf[19] = 2;
                        int bsfd2 = open(b_shm, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                        REQUIRE(bsfd2 >= 0);
                        REQUIRE(write(bsfd2, s_hdr, sizeof(s_hdr)) == (ssize_t)sizeof(s_hdr));
                        close(bsfd2);
                        REQUIRE(stq_file_stamp_handle(bh, b_db, &sw5[0], &sw5[1], &sw5[2], &sw5[3]) == 1);
                        REQUIRE(stq_close(bh) == 0);
                        close(bsfd);
                        close(bfd);
                        close(afd);
                        unlink(a_shm);
                        unlink(b_shm);
                        unlink(a_db);
                        unlink(b_db);
                        REQUIRE(count_open_fds_bounded() == fds_t5);
                    }
                }

                // g_opening_retired reservation accounting (len + reserved <= cap) with 5 concurrent/serial FDs.
                {
                    char res_other[192], res_small[192];
                    snprintf(res_other, sizeof(res_other), "%s/res_other.db", dir);
                    snprintf(res_small, sizeof(res_small), "%s/res_small.seal", dir);
                    int rsf = open(res_small, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(rsf >= 0);
                    REQUIRE(write(rsf, "hello", 5) == 5);
                    close(rsf);
                    int rof = open(res_other, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
                    REQUIRE(rof >= 0);
                    close(rof);
                    int fds_res_base = count_open_fds_bounded();
                    pthread_mutex_lock(&g_open_barrier_mu);
                    g_open_barrier_path = res_other;
                    g_open_barrier_entered = 0;
                    g_open_barrier_release = 0;
                    g_close_barrier_entered = 0;
                    g_close_barrier_release = 0;
                    pthread_mutex_unlock(&g_open_barrier_mu);
                    pthread_t bth;
                    REQUIRE(pthread_create(&bth, NULL, stq_barrier_open_worker, res_other) == 0);
                    pthread_mutex_lock(&g_open_barrier_mu);
                    while (!g_open_barrier_entered) {
                        pthread_cond_wait(&g_open_barrier_cv, &g_open_barrier_mu);
                    }
                    pthread_mutex_unlock(&g_open_barrier_mu);
                    // Fill 3 slots (cap - 1 = 3).
                    REQUIRE(stq_read_small_file(res_small, rbuf, sizeof(rbuf)) == 5);
                    REQUIRE(stq_read_small_file(res_small, rbuf, sizeof(rbuf)) == 5);
                    REQUIRE(stq_read_small_file(res_small, rbuf, sizeof(rbuf)) == 5);
                    // Start thread A paused inside read(), while main runs read #5 and returns first.
                    pthread_mutex_lock(&g_read_barrier_mu);
                    g_read_barrier_entered = 0;
                    g_read_barrier_release = 0;
                    pthread_mutex_unlock(&g_read_barrier_mu);
                    __atomic_store_n(&g_read_barrier_arm, 1, __ATOMIC_RELEASE);
                    stq_read_job_t job_a = { res_small, -1 };
                    pthread_t th_a;
                    REQUIRE(pthread_create(&th_a, NULL, stq_read_worker, &job_a) == 0);
                    pthread_mutex_lock(&g_read_barrier_mu);
                    while (!g_read_barrier_entered) {
                        pthread_cond_wait(&g_read_barrier_cv, &g_read_barrier_mu);
                    }
                    pthread_mutex_unlock(&g_read_barrier_mu);
                    REQUIRE(stq_read_small_file(res_small, rbuf, sizeof(rbuf)) == 5);
                    pthread_mutex_lock(&g_read_barrier_mu);
                    g_read_barrier_release = 1;
                    pthread_cond_broadcast(&g_read_barrier_cv);
                    pthread_mutex_unlock(&g_read_barrier_mu);
                    REQUIRE(pthread_join(th_a, NULL) == 0);
                    REQUIRE(job_a.rc == 5);
                    REQUIRE(count_open_fds_bounded() == fds_res_base + 5);
                    // Release stq_open barrier; wait BEFORE stq_close so open's success path drains all 5 FDs.
                    pthread_mutex_lock(&g_open_barrier_mu);
                    g_open_barrier_release = 1;
                    pthread_cond_broadcast(&g_open_barrier_cv);
                    while (!g_close_barrier_entered) {
                        pthread_cond_wait(&g_open_barrier_cv, &g_open_barrier_mu);
                    }
                    pthread_mutex_unlock(&g_open_barrier_mu);
                    REQUIRE(count_open_fds_bounded() == fds_res_base);
                    pthread_mutex_lock(&g_open_barrier_mu);
                    g_close_barrier_release = 1;
                    pthread_cond_broadcast(&g_open_barrier_cv);
                    pthread_mutex_unlock(&g_open_barrier_mu);
                    REQUIRE(pthread_join(bth, NULL) == 0);
                    pthread_mutex_lock(&g_open_barrier_mu);
                    g_open_barrier_path = NULL;
                    pthread_mutex_unlock(&g_open_barrier_mu);
                    unlink(res_small);
                    unlink(res_other);
                    REQUIRE(count_open_fds_bounded() == fds_res_base);
                }
#endif
            }
        }

        unlink(shm_path);
        unlink(db_path);
        rmdir(dir);
    }
#endif

    // stq_sync_main: invokes sqlite3_file.pMethods->xSync exactly once on valid handle, rejects closed/error handles.
    {
        int64_t sh = stq_open(":memory:", 6, 0);
        REQUIRE(sh > 0);
        sqlite3 *sc = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
        REQUIRE(sc != NULL);
        REQUIRE(sc->main_file.sync_calls == 0);
        REQUIRE(stq_sync_main(sh) == 1);
        REQUIRE(sc->main_file.sync_calls == 1);
        sc->main_file.sync_fail = 1;
        REQUIRE(stq_sync_main(sh) == 0);
        REQUIRE(sc->main_file.sync_calls == 2);
        sc->main_file.sync_fail = 0;
        sc->file_ctl_null = 1;
        REQUIRE(stq_sync_main(sh) == 0);
        sc->file_ctl_null = 0;
        sc->file_ctl_rc = 1;
        REQUIRE(stq_sync_main(sh) == 0);
        sc->file_ctl_rc = 0;
        REQUIRE(stq_close(sh) == 0);
        REQUIRE(stq_sync_main(sh) == 0);
    }

    // stq_set_qpsg: enable, disable, mismatch, error, invalid handle.
    {
        int64_t qh = stq_open(":memory:", 6, 0);
        REQUIRE(qh > 0);
        REQUIRE(stq_set_qpsg(qh, 1) == 0);
        REQUIRE(stq_set_qpsg(qh, 0) == 0);
        config_mismatch = 1;
        REQUIRE(stq_set_qpsg(qh, 1) == 1);
        config_mismatch = 0;
        config_rc = 5;
        REQUIRE(stq_set_qpsg(qh, 1) == 5);
        config_rc = 0;
        REQUIRE(stq_close(qh) == 0);
        REQUIRE(stq_set_qpsg(qh, 1) == 21);
    }

    // stq_main_file_size & stq_preheat_main_chunk: reads through SQLite's own VFS handle
    // with zero extra FDs opened/closed, handles aligned/tail chunks, EOF short read, and errors.
    {
        int64_t ph = stq_open(":memory:", 6, 0);
        REQUIRE(ph > 0);
        sqlite3 *pc = __atomic_load_n(&g_last_opened, __ATOMIC_RELAXED);
        REQUIRE(pc != NULL);
        pc->main_file.pMethods = &g_mock_io_methods;
        pc->main_file.file_size = 600000;
#ifndef _WIN32
        int fds_before = count_open_fds_bounded();
#endif
        REQUIRE(stq_main_file_size(ph) == 600000);
        REQUIRE(pc->main_file.file_size_calls == 1);

        uint8_t *pbuf = (uint8_t *)malloc(262144);
        REQUIRE(pbuf != NULL);
        // Full aligned chunk.
        REQUIRE(stq_preheat_main_chunk(ph, 0, 262144, pbuf) == 262144);
        REQUIRE(pc->main_file.last_read_off == 0 && pc->main_file.last_read_len == 262144);
        REQUIRE(pbuf[0] == 0 && pbuf[255] == 255);
        // Second full chunk.
        REQUIRE(stq_preheat_main_chunk(ph, 262144, 262144, pbuf) == 262144);
        // Exact non-aligned tail chunk (600000 - 524288 = 75712).
        REQUIRE(stq_preheat_main_chunk(ph, 524288, 75712, pbuf) == 75712);
        REQUIRE(pc->main_file.last_read_off == 524288 && pc->main_file.last_read_len == 75712);
        // Read past EOF triggers SQLITE_IOERR_SHORT_READ -> returns 0 (EOF).
        REQUIRE(stq_preheat_main_chunk(ph, 524288, 262144, pbuf) == 0);
        REQUIRE(stq_preheat_main_chunk(ph, 600000, 4096, pbuf) == 0);
#ifndef _WIN32
        REQUIRE(count_open_fds_bounded() == fds_before);
#endif
        // Read I/O error -> -1.
        pc->main_file.read_fail = 1;
        REQUIRE(stq_preheat_main_chunk(ph, 0, 4096, pbuf) == -1);
        pc->main_file.read_fail = 0;
        // Invalid arguments -> -1 without calling xRead.
        int calls_before = pc->main_file.read_calls;
        REQUIRE(stq_preheat_main_chunk(ph, -1, 4096, pbuf) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, 0, pbuf) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, -4, pbuf) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, 1048577, pbuf) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, 4096, NULL) == -1);
        REQUIRE(pc->main_file.read_calls == calls_before);
        // Negative/error file_size and missing methods/iVersion < 1 -> -1.
        pc->main_file.file_size = -5;
        REQUIRE(stq_main_file_size(ph) == -1);
        pc->main_file.file_size = 600000;
        pc->main_file.file_size_fail = 1;
        REQUIRE(stq_main_file_size(ph) == -1);
        pc->main_file.file_size_fail = 0;
        pc->main_file.pMethods = &g_mock_io_methods_null_xsize;
        REQUIRE(stq_main_file_size(ph) == -1);
        pc->main_file.pMethods = &g_mock_io_methods_null_xread;
        REQUIRE(stq_preheat_main_chunk(ph, 0, 4096, pbuf) == -1);
        pc->main_file.pMethods = &g_mock_io_methods_v0;
        REQUIRE(stq_main_file_size(ph) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, 4096, pbuf) == -1);
        pc->main_file.pMethods = &g_mock_io_methods;
        pc->file_ctl_null = 1;
        REQUIRE(stq_main_file_size(ph) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, 4096, pbuf) == -1);
        pc->file_ctl_null = 0;
        REQUIRE(stq_close(ph) == 0);
        // Closed handle -> -1.
        REQUIRE(stq_main_file_size(ph) == -1);
        REQUIRE(stq_preheat_main_chunk(ph, 0, 4096, pbuf) == -1);
        free(pbuf);
    }

    // stq_close automatically enables NO_CKPT_ON_CLOSE when the bound stop word is said,
    // even if set_no_ckpt_on_close was never called explicitly; unsaid stop word leaves it 0.
    {
        int64_t sw = 0;
        int64_t h1 = stq_open(":memory:", 6, 0);
        REQUIRE(h1 > 0);
        REQUIRE(stq_stop_on(h1, &sw) == 0);
        no_ckpt_at_close = -1;
        REQUIRE(stq_close(h1) == 0);
        REQUIRE(no_ckpt_at_close == 0);

        int64_t h2 = stq_open(":memory:", 6, 0);
        REQUIRE(h2 > 0);
        REQUIRE(stq_stop_on(h2, &sw) == 0);
        stq_word_store(&sw, 1);
        no_ckpt_at_close = -1;
        REQUIRE(stq_close(h2) == 0);
        REQUIRE(no_ckpt_at_close == 1);
    }

    // stq_extended_errcode returns extended errcode for live handles, falls back to errcode, and returns 0 for invalid/closed handles.
    {
        REQUIRE(stq_extended_errcode(0) == 0);
        REQUIRE(stq_extended_errcode(-1) == 0);
        REQUIRE(stq_extended_errcode(999999) == 0);
        int64_t eh = stq_open(":memory:", 6, 0);
        REQUIRE(eh > 0);
        sqlite3 *ec = g_last_opened;
        REQUIRE(ec != NULL);
        REQUIRE(stq_extended_errcode(eh) == 0);
        ec->errcode = 5;
        ec->ext_errcode = 0;
        REQUIRE(stq_extended_errcode(eh) == 5);
        ec->ext_errcode = 517;
        REQUIRE(stq_extended_errcode(eh) == 517);
        REQUIRE(stq_close(eh) == 0);
        REQUIRE(stq_extended_errcode(eh) == 0);
        int64_t eh2 = stq_open(":memory:", 6, 0);
        REQUIRE(eh2 > 0);
        g_last_opened->ext_errcode = 261;
        REQUIRE(stq_extended_errcode(eh) == 0);
        REQUIRE(stq_extended_errcode(eh2) == 261);
        REQUIRE(stq_close(eh2) == 0);
    }

    // stq_main_write_txn checks sqlite3_txn_state(db, "main") == SQLITE_TXN_WRITE (2), ignoring temp writes.
    {
        REQUIRE(stq_main_write_txn(0) == 0);
        REQUIRE(stq_main_write_txn(-1) == 0);
        REQUIRE(stq_main_write_txn(999999) == 0);
        int64_t th = stq_open(":memory:", 6, 0);
        REQUIRE(th > 0);
        sqlite3 *tc = g_last_opened;
        REQUIRE(tc != NULL);
        tc->main_txn_state = 0;
        tc->temp_txn_state = 0;
        REQUIRE(stq_main_write_txn(th) == 0);
        tc->main_txn_state = 1; // SQLITE_TXN_READ
        tc->temp_txn_state = 2; // SQLITE_TXN_WRITE on temp only
        REQUIRE(stq_main_write_txn(th) == 0);
        tc->main_txn_state = 2; // SQLITE_TXN_WRITE on main
        tc->temp_txn_state = 0;
        REQUIRE(stq_main_write_txn(th) == 1);
        REQUIRE(stq_close(th) == 0);
        REQUIRE(stq_main_write_txn(th) == 0);
        int64_t th2 = stq_open(":memory:", 6, 0);
        REQUIRE(th2 > 0);
        g_last_opened->main_txn_state = 2;
        REQUIRE(stq_main_write_txn(th) == 0);
        REQUIRE(stq_main_write_txn(th2) == 1);
        REQUIRE(stq_close(th2) == 0);
    }

    test_derived_slot_budget();

    printf("station_sqlite_test: ALL PASSED\n");
    return 0;
}
