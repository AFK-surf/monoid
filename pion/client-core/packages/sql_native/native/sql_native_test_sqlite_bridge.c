// Tests only (`[link.test.<os>]`): the `sf_sqlite3_*` `station_sqlite.c` calls under `-DSTQ_USE_SF_SQLITE3`, as the
// app's `libstillfail_shell` exports them (client/shell/src/sqlite_ffi.rs), passed to the system's SQLite, which a test
// links where it has no shell.

#include <stdint.h>
#include "../../../../station/packages/sqlite_ffi/native/tmpdir_guard_test.c"
#include <errno.h>
#include <sqlite3.h>

// One test puts URI punctuation in a subdirectory. Remove the entire rig, including its parent.
void sql_native_test_rm_rf(const char *path) {
    const char *root = getenv("STILLFAIL_PION_TEST_TMP_GUARD");
    if (!root || !*root || !path || strstr(path, "..") || strncmp(path, root, strlen(root))) return;
    const char *suffix = path + strlen(root);
    if (strncmp(suffix, "/sql-native-test-", sizeof "/sql-native-test-" - 1)) return;
    char name[NAME_MAX + 1];
    size_t n = strcspn(suffix + 1, "/");
    if (n > NAME_MAX) return;
    memcpy(name, suffix + 1, n);
    name[n] = 0;
    int fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return;
    remove_tree_at(fd, name, 0);
    close(fd);
}

int sql_native_test_gone(const char *path) {
    struct stat st;
    return lstat(path, &st) == -1 && errno == ENOENT;
}

// Two words a statement may give way to (`shell_native::set_waiting`, `with_waiting`), as the test says.
static int64_t g_test_waiting[2];
const int64_t *sql_native_test_waiting_word(int i) { return &g_test_waiting[i & 1]; }
void sql_native_test_set_waiting(int i, int64_t n) { __atomic_store_n(&g_test_waiting[i & 1], n, __ATOMIC_RELEASE); }
// (the shell itself, which these tests link none of, is told the word too)
void bsh_set_waiting(const int64_t *word) { (void)word; }

// Deterministic mid-statement preemption hook for tests: when armed, counts real SQLite VM progress callbacks
// (optionally filtered to active `CREATE INDEX` statements) and sets the waiting word on the N-th callback right
// before forwarding to `station_sqlite.c`'s `budget_look`.
static int g_test_progress_armed = 0;
static int g_test_progress_slot = 0;
static int g_test_progress_only_create_index = 0;
static int64_t g_test_progress_trigger = 0;
static int64_t g_test_progress_calls = 0;
static int (*g_test_progress_cb)(void *) = NULL;
static void *g_test_progress_arg = NULL;
static sqlite3 *g_test_progress_db = NULL;

static int sql_native_test_in_create_index(sqlite3 *db) {
    if (db == NULL) return 0;
    for (sqlite3_stmt *s = sqlite3_next_stmt(db, NULL); s != NULL; s = sqlite3_next_stmt(db, s)) {
        const char *sql = sqlite3_sql(s);
        if (sql != NULL && sqlite3_stmt_busy(s) && sqlite3_strnicmp(sql, "CREATE INDEX", 12) == 0) return 1;
    }
    return 0;
}

static int sql_native_test_progress_trampoline(void *arg) {
    (void)arg;
    int (*cb)(void *) = g_test_progress_cb;
    void *cb_arg = g_test_progress_arg;
    if (__atomic_load_n(&g_test_progress_armed, __ATOMIC_ACQUIRE)) {
        if (!g_test_progress_only_create_index || sql_native_test_in_create_index(g_test_progress_db)) {
            int64_t calls = __atomic_add_fetch(&g_test_progress_calls, 1, __ATOMIC_ACQ_REL);
            if (g_test_progress_trigger > 0 && calls == g_test_progress_trigger) {
                sql_native_test_set_waiting(g_test_progress_slot, 1);
            }
        }
    }
    return cb ? cb(cb_arg) : 0;
}

void sql_native_test_arm_waiting_on_progress(int slot, int64_t trigger_call, int only_create_index) {
    __atomic_store_n(&g_test_progress_calls, 0, __ATOMIC_RELEASE);
    g_test_progress_slot = slot & 1;
    g_test_progress_only_create_index = only_create_index != 0;
    g_test_progress_trigger = trigger_call;
    __atomic_store_n(&g_test_progress_armed, 1, __ATOMIC_RELEASE);
}

int64_t sql_native_test_progress_calls(void) {
    return __atomic_load_n(&g_test_progress_calls, __ATOMIC_ACQUIRE);
}

void sql_native_test_disarm_progress(void) {
    __atomic_store_n(&g_test_progress_armed, 0, __ATOMIC_RELEASE);
    g_test_progress_only_create_index = 0;
    g_test_progress_trigger = 0;
    __atomic_store_n(&g_test_progress_calls, 0, __ATOMIC_RELEASE);
}

static int g_test_fail_qpsg = 0;
static int64_t g_test_qpsg_fail_hits = 0;
static int64_t g_test_close_calls = 0;

void sql_native_test_fail_qpsg(int mode) {
    __atomic_store_n(&g_test_fail_qpsg, mode, __ATOMIC_RELEASE);
}

void sql_native_test_reset_qpsg_counters(void) {
    __atomic_store_n(&g_test_qpsg_fail_hits, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_test_close_calls, 0, __ATOMIC_RELEASE);
}

int64_t sql_native_test_qpsg_fail_hits(void) {
    return __atomic_load_n(&g_test_qpsg_fail_hits, __ATOMIC_ACQUIRE);
}

int64_t sql_native_test_close_calls(void) {
    return __atomic_load_n(&g_test_close_calls, __ATOMIC_ACQUIRE);
}

int sf_sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs) {
    int rc = sqlite3_open_v2(filename, db, flags, vfs);
    if (rc == SQLITE_OK && db != NULL && *db != NULL) {
        int mode = __atomic_load_n(&g_test_fail_qpsg, __ATOMIC_ACQUIRE);
        int out = 0;
        int qrc;
        if (mode == 1) {
            out = 1;
            qrc = SQLITE_ERROR;
            __atomic_add_fetch(&g_test_qpsg_fail_hits, 1, __ATOMIC_ACQ_REL);
        } else {
            qrc = sqlite3_db_config(*db, SQLITE_DBCONFIG_ENABLE_QPSG, 1, &out);
            if (mode == 2 && qrc == SQLITE_OK) {
                out = 0;
                __atomic_add_fetch(&g_test_qpsg_fail_hits, 1, __ATOMIC_ACQ_REL);
            }
        }
        if (qrc != SQLITE_OK) return qrc;
        if (out != 1) return SQLITE_ERROR;
    }
    return rc;
}
int sf_sqlite3_close_v2(sqlite3 *db) {
    if (db != NULL) {
        __atomic_add_fetch(&g_test_close_calls, 1, __ATOMIC_ACQ_REL);
    }
    return sqlite3_close_v2(db);
}
int sf_sqlite3_busy_timeout(sqlite3 *db, int ms) { return sqlite3_busy_timeout(db, ms); }
int sf_sqlite3_exec(sqlite3 *db, const char *sql, int (*callback)(void *, int, char **, char **), void *arg, char **errmsg) { return sqlite3_exec(db, sql, callback, arg, errmsg); }
const char *sf_sqlite3_errmsg(sqlite3 *db) { return sqlite3_errmsg(db); }
int sf_sqlite3_errcode(sqlite3 *db) { return sqlite3_errcode(db); }
const char *sf_sqlite3_errstr(int rc) { return sqlite3_errstr(rc); }
int sf_sqlite3_changes(sqlite3 *db) { return sqlite3_changes(db); }
sqlite3_int64 sf_sqlite3_total_changes64(sqlite3 *db) { return sqlite3_total_changes64(db); }
int sf_sqlite3_get_autocommit(sqlite3 *db) { return sqlite3_get_autocommit(db); }
int sf_sqlite3_wal_checkpoint_v2(sqlite3 *db, const char *zDb, int eMode, int *pnLog, int *pnCkpt) { return sqlite3_wal_checkpoint_v2(db, zDb, eMode, pnLog, pnCkpt); }
sqlite3_backup *sf_sqlite3_backup_init(sqlite3 *dst, const char *dst_name, sqlite3 *src, const char *src_name) { return sqlite3_backup_init(dst, dst_name, src, src_name); }
int sf_sqlite3_backup_step(sqlite3_backup *b, int pages) { return sqlite3_backup_step(b, pages); }
int sf_sqlite3_backup_finish(sqlite3_backup *b) { return sqlite3_backup_finish(b); }
int sf_sqlite3_prepare_v2(sqlite3 *db, const char *sql, int bytes, sqlite3_stmt **stmt, const char **tail) { return sqlite3_prepare_v2(db, sql, bytes, stmt, tail); }
int sf_sqlite3_finalize(sqlite3_stmt *stmt) { return sqlite3_finalize(stmt); }
int sf_sqlite3_reset(sqlite3_stmt *stmt) { return sqlite3_reset(stmt); }
int sf_sqlite3_clear_bindings(sqlite3_stmt *stmt) { return sqlite3_clear_bindings(stmt); }
int sf_sqlite3_step(sqlite3_stmt *stmt) { return sqlite3_step(stmt); }
int sf_sqlite3_stmt_readonly(sqlite3_stmt *stmt) { return sqlite3_stmt_readonly(stmt); }
int sf_sqlite3_stmt_status(sqlite3_stmt *stmt, int op, int resetFlg) { return sqlite3_stmt_status(stmt, op, resetFlg); }
void sf_sqlite3_progress_handler(sqlite3 *db, int n, int (*cb)(void *), void *arg) {
    if (n > 0 && cb != NULL && __atomic_load_n(&g_test_progress_armed, __ATOMIC_ACQUIRE)) {
        g_test_progress_cb = cb;
        g_test_progress_arg = arg;
        g_test_progress_db = db;
        sqlite3_progress_handler(db, n, sql_native_test_progress_trampoline, NULL);
        return;
    }
    sqlite3_progress_handler(db, n, cb, arg);
}
int sf_sqlite3_busy_handler(sqlite3 *db, int (*cb)(void *, int), void *arg) { return sqlite3_busy_handler(db, cb, arg); }
int sf_sqlite3_db_status(sqlite3 *db, int op, int *cur, int *hiwtr, int resetFlg) { return sqlite3_db_status(db, op, cur, hiwtr, resetFlg); }
int sf_sqlite3_bind_parameter_count(sqlite3_stmt *stmt) { return sqlite3_bind_parameter_count(stmt); }
int sf_sqlite3_bind_null(sqlite3_stmt *stmt, int i) { return sqlite3_bind_null(stmt, i); }
int sf_sqlite3_bind_int64(sqlite3_stmt *stmt, int i, sqlite3_int64 v) { return sqlite3_bind_int64(stmt, i, v); }
int sf_sqlite3_bind_double(sqlite3_stmt *stmt, int i, double v) { return sqlite3_bind_double(stmt, i, v); }
int sf_sqlite3_bind_text(sqlite3_stmt *stmt, int i, const char *v, int n, void (*destructor)(void *)) { return sqlite3_bind_text(stmt, i, v, n, destructor); }
int sf_sqlite3_bind_blob(sqlite3_stmt *stmt, int i, const void *v, int n, void (*destructor)(void *)) { return sqlite3_bind_blob(stmt, i, v, n, destructor); }
int sf_sqlite3_column_count(sqlite3_stmt *stmt) { return sqlite3_column_count(stmt); }
const char *sf_sqlite3_column_name(sqlite3_stmt *stmt, int i) { return sqlite3_column_name(stmt, i); }
int sf_sqlite3_column_type(sqlite3_stmt *stmt, int i) { return sqlite3_column_type(stmt, i); }
sqlite3_int64 sf_sqlite3_column_int64(sqlite3_stmt *stmt, int i) { return sqlite3_column_int64(stmt, i); }
double sf_sqlite3_column_double(sqlite3_stmt *stmt, int i) { return sqlite3_column_double(stmt, i); }
const unsigned char *sf_sqlite3_column_text(sqlite3_stmt *stmt, int i) { return sqlite3_column_text(stmt, i); }
const void *sf_sqlite3_column_blob(sqlite3_stmt *stmt, int i) { return sqlite3_column_blob(stmt, i); }
int sf_sqlite3_column_bytes(sqlite3_stmt *stmt, int i) { return sqlite3_column_bytes(stmt, i); }
int sf_sqlite3_libversion_number(void) { return sqlite3_libversion_number(); }
void *sf_sqlite3_vfs_find(const char *name) { return sqlite3_vfs_find(name); }
void *sf_sqlite3_wal_hook(sqlite3 *db, int (*cb)(void *, sqlite3 *, const char *, int), void *arg) { return sqlite3_wal_hook(db, cb, arg); }
