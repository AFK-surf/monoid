// Real-SQLite Windows concurrency test for `sql_native_wal_worker.c` over `win_pthread.h`, `sql_native_os.c`,
// `station_sqlite.c`, and the real bundled `stillfail_shell.dll` (SQLite 3.51.3+):
//   clang -O2 -DSTQ_USE_SF_SQLITE3 -c pion/station/packages/sqlite_ffi/native/station_sqlite.c -o station_sqlite.obj
//   clang -O2 -Wall -Wextra -Werror -DSTQ_USE_SF_SQLITE3 -Ipion/base/packages/shell/native \
//     pion/client-core/packages/sql_native/native/sql_native_wal_worker_win_real_test.c \
//     pion/client-core/packages/sql_native/native/sql_native_os.c station_sqlite.obj \
//     stillfail_shell.dll.lib -o t.exe && ./t.exe
#ifndef _WIN32
#error "sql_native_wal_worker_win_real_test.c is Windows-only"
#endif

#include <stdio.h>

#include "sql_native_wal_worker.c"
#include "../../../../station/packages/sqlite_ffi/native/station_sqlite.h"

extern int64_t sqn_file_size(const char *path);
extern int32_t sqn_mkdir_p(const char *path);
extern int32_t sqn_unlink_if_exists(const char *path);
extern int64_t sqn_win_lock_open(const char *path, int32_t wait_ms);
extern void sqn_win_lock_close(int64_t h);

static int g_failed = 0;
#define CHECK(c, ...)                                                                                                  \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            g_failed = 1;                                                                                              \
            fprintf(stderr, "sql_native_wal_worker_win_real_test:%d: ", __LINE__);                                     \
            fprintf(stderr, __VA_ARGS__);                                                                              \
            fputc('\n', stderr);                                                                                       \
        }                                                                                                              \
    } while (0)

#define OPEN_FLAGS_RAW (0x2 | 0x4 | 0x8000) // OPEN_READWRITE | OPEN_CREATE | OPEN_NO_MUTEX (no OPEN_URI)
#define CKPT_TRUNCATE 3

static wchar_t *utf8_to_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (w != NULL && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) {
        free(w);
        return NULL;
    }
    return w;
}

static void rm_dir_utf8(const char *path) {
    wchar_t *w = utf8_to_wide(path);
    if (w != NULL) {
        RemoveDirectoryW(w);
        free(w);
    }
}

static void rm_db_files(const char *path) {
    const char *exts[] = {"", "-wal", "-shm", "-journal", "-lock"};
    size_t n = strlen(path);
    char *buf = (char *)malloc(n + 16);
    if (buf == NULL) return;
    for (size_t i = 0; i < sizeof exts / sizeof exts[0]; i++) {
        size_t en = strlen(exts[i]);
        memcpy(buf, path, n);
        memcpy(buf + n, exts[i], en + 1);
        (void)sqn_unlink_if_exists(buf);
    }
    free(buf);
}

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

static void put_one_tx(int64_t db, int64_t from, int frames) {
    CHECK(stq_exec(db, "BEGIN IMMEDIATE") == 0, "BEGIN IMMEDIATE failed");
    int32_t rc = 0;
    int64_t st = stq_prepare(db, "INSERT OR REPLACE INTO t (k, v) VALUES (?, zeroblob(?))", -1, &rc);
    CHECK(st != 0, "prepare insert failed (rc=%d)", (int)rc);
    if (st != 0) {
        for (int i = 0; i < frames; i++) {
            stq_bind_int64(st, 1, from + i);
            stq_bind_int64(st, 2, 3500);
            int src = stq_step(st);
            CHECK(src == 101, "insert step %d failed (rc=%d)", i, src);
            stq_reset(st);
        }
        stq_finalize(st);
    }
    CHECK(stq_exec(db, "COMMIT") == 0, "COMMIT failed");
}

static int child_lock_try_from_env(void) {
    DWORD need = GetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", NULL, 0);
    if (need == 0) return 31;
    wchar_t *w = (wchar_t *)malloc((size_t)need * sizeof(wchar_t));
    if (w == NULL) return 32;
    if (GetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", w, need) == 0) {
        free(w);
        return 33;
    }
    int u8n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    char *u8 = u8n > 0 ? (char *)malloc((size_t)u8n) : NULL;
    if (u8 == NULL || WideCharToMultiByte(CP_UTF8, 0, w, -1, u8, u8n, NULL, NULL) <= 0) {
        free(u8);
        free(w);
        return 34;
    }
    free(w);
    int64_t h = sqn_win_lock_open(u8, 0);
    free(u8);
    if (h == 0) return 10;
    if (h > 0) {
        sqn_win_lock_close(h);
        return 20;
    }
    return 30;
}

static int run_child_lock_try(const char *path) {
    wchar_t exe[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, exe, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return -1;
    wchar_t *wpath = utf8_to_wide(path);
    if (wpath == NULL) return -1;
    wchar_t cmd[MAX_PATH + 64];
    int len = swprintf(cmd, sizeof cmd / sizeof cmd[0], L"\"%ls\" --child-lock-try", exe);
    if (len < 0 || (size_t)len >= sizeof cmd / sizeof cmd[0]) {
        free(wpath);
        return -1;
    }
    SetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", wpath);
    free(wpath);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof si);
    si.cb = sizeof si;
    memset(&pi, 0, sizeof pi);
    BOOL ok = CreateProcessW(exe, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi);
    SetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", NULL);
    if (!ok) return -1;
    DWORD wait_rc = WaitForSingleObject(pi.hProcess, 10000);
    DWORD code = 99;
    if (wait_rc != WAIT_OBJECT_0 || !GetExitCodeProcess(pi.hProcess, &code)) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return -1;
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int)code;
}

static int64_t g_pause_target = 0;
static volatile LONG g_pause_done = 0;

static void *pause_thread(void *arg) {
    (void)arg;
    CHECK(sqn_wal_pause(g_pause_target) == 0, "sqn_wal_pause failed");
    InterlockedExchange(&g_pause_done, 1);
    return NULL;
}

static void run_case(const char *path, const char *label, int exercise_pause_truncate) {
    char wal_path[MAX_PATH + 280];
    char shm_path[MAX_PATH + 280];
    snprintf(wal_path, sizeof wal_path, "%s-wal", path);
    snprintf(shm_path, sizeof shm_path, "%s-shm", path);
    rm_db_files(path);

    int64_t lk = sqn_win_lock_open(path, 5000);
    CHECK(lk > 0, "%s: win_lock_open failed (%lld)", label, (long long)lk);

    uint64_t t0 = GetTickCount64();
    int child_busy = run_child_lock_try(path);
    uint64_t child_ms = GetTickCount64() - t0;
    CHECK(child_busy == 10, "%s: child lock busy expected 10, got %d", label, child_busy);
    CHECK(child_ms < 2000, "%s: child fast-fail took %llu ms", label, (unsigned long long)child_ms);

    int64_t db = stq_open(path, OPEN_FLAGS_RAW, 5000);
    CHECK(db > 0, "%s: stq_open raw failed (%lld)", label, (long long)db);
    if (db <= 0) {
        sqn_win_lock_close(lk);
        return;
    }
    CHECK(stq_exec(db, "PRAGMA locking_mode = NORMAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; "
                       "PRAGMA wal_autocheckpoint = 0; PRAGMA journal_size_limit = 33554432; "
                       "CREATE TABLE t (k INTEGER PRIMARY KEY, v BLOB);") == 0,
          "%s: configure PRAGMAs failed", label);
    CHECK(text_is(db, "PRAGMA locking_mode", "normal"), "%s: locking_mode must be normal", label);
    CHECK(text_is(db, "PRAGMA journal_mode", "wal"), "%s: journal_mode must be wal", label);

    int64_t h = sqn_wal_attach(db, path, 0);
    CHECK(h > 0, "%s: sqn_wal_attach(is_uri=0) failed", label);

    int64_t size_before = sqn_file_size(path);
    put_one_tx(db, 0, SQN_THRESHOLD_FRAMES + 100);
    CHECK(sqn_wal_settle(h, 0) == 1, "%s: settle whole after real PASSIVE checkpoint", label);
    int64_t st[12];
    memset(st, 0, sizeof st);
    CHECK(sqn_wal_stats(h, st) == 0, "%s: stats failed", label);
    CHECK(st[4] >= 1 && st[5] >= 1 && st[6] == 0 && st[7] == 0 && st[3] > 0,
          "%s: unexpected stats runs=%lld wholes=%lld hook=%lld fb=%lld done=%lld",
          label, (long long)st[4], (long long)st[5], (long long)st[6], (long long)st[7], (long long)st[3]);
    int64_t size_after = sqn_file_size(path);
    CHECK(size_after > size_before, "%s: main db must grow after PASSIVE checkpoint (%lld -> %lld)",
          label, (long long)size_before, (long long)size_after);
    CHECK(sqn_file_size(shm_path) > 0, "%s: -shm must exist under locking_mode = NORMAL", label);

    int64_t expected_rows = SQN_THRESHOLD_FRAMES + 100;
    if (exercise_pause_truncate) {
        // Hold worker mid-flight before a real checkpoint, verify pause waits and closes worker connection,
        // then run core TRUNCATE checkpoint and resume(1) cleanly.
        sqn_wal_test_hold(1);
        put_one_tx(db, expected_rows, SQN_THRESHOLD_FRAMES + 100);
        expected_rows += SQN_THRESHOLD_FRAMES + 100;
        sqn_wal_test_hold(-1);

        g_pause_target = h;
        InterlockedExchange(&g_pause_done, 0);
        pthread_t pt;
        CHECK(pthread_create(&pt, NULL, pause_thread, NULL) == 0, "%s: pthread_create pause_thread failed", label);
        int saw_paused = 0;
        for (int i = 0; i < 20000000; i++) {
            pthread_mutex_lock(&g_lock);
            sqn_slot_t *s = slot_of(h);
            saw_paused = s != NULL && s->paused == 1 && s->busy == 1;
            pthread_mutex_unlock(&g_lock);
            if (saw_paused) break;
            SwitchToThread();
        }
        CHECK(saw_paused, "%s: pause_thread must block on busy worker", label);
        CHECK(InterlockedCompareExchange(&g_pause_done, 0, 0) == 0, "%s: pause returned before worker finished", label);

        sqn_wal_test_hold(101);
        CHECK(pthread_join(pt, NULL) == 0, "%s: pthread_join pause_thread failed", label);
        CHECK(InterlockedCompareExchange(&g_pause_done, 0, 0) == 1, "%s: pause did not complete", label);
        pthread_mutex_lock(&g_lock);
        sqn_slot_t *sp = slot_of(h);
        CHECK(sp != NULL && sp->wdb == NULL, "%s: pause must close worker connection", label);
        pthread_mutex_unlock(&g_lock);

        int32_t log_f = -1, ckpt_f = -1;
        int32_t crc = stq_wal_checkpoint(db, CKPT_TRUNCATE, &log_f, &ckpt_f);
        CHECK(crc == 0 && log_f >= 0 && ckpt_f == log_f,
              "%s: core TRUNCATE checkpoint failed (rc=%d log=%d ckpt=%d)", label, (int)crc, (int)log_f, (int)ckpt_f);
        CHECK(sqn_file_size(wal_path) == 0, "%s: -wal must be truncated to 0 (%lld)",
              label, (long long)sqn_file_size(wal_path));

        put_one_tx(db, expected_rows, 50);
        expected_rows += 50;
        CHECK(sqn_wal_resume(h, 1) == 0, "%s: resume(1) failed", label);

        put_one_tx(db, expected_rows, SQN_THRESHOLD_FRAMES + 100);
        expected_rows += SQN_THRESHOLD_FRAMES + 100;
        CHECK(sqn_wal_settle(h, 0) == 1, "%s: settle whole after resume(1)", label);
    }

    CHECK(one_int(db, "SELECT count(*) FROM t") == expected_rows, "%s: row count mismatch", label);
    CHECK(text_is(db, "PRAGMA integrity_check", "ok"), "%s: integrity_check failed", label);

    CHECK(stq_wal_hook_set(db, NULL, NULL) == 0, "%s: clear wal hook failed", label);
    CHECK(sqn_wal_detach(h) == 0, "%s: detach failed", label);
    CHECK(stq_close(db) == 0, "%s: stq_close failed", label);
    CHECK(sqn_file_size(shm_path) == -1, "%s: -shm must disappear after close (%lld)",
          label, (long long)sqn_file_size(shm_path));

    sqn_win_lock_close(lk);
    int child_free = run_child_lock_try(path);
    CHECK(child_free == 20, "%s: child after lock close expected 20, got %d", label, child_free);

    rm_db_files(path);
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--child-lock-try") == 0) {
        return child_lock_try_from_env();
    }
    int32_t ver = stq_libversion_number();
    CHECK(ver >= 3051003, "expected bundled SQLite >= 3051003, got %d", (int)ver);
    CHECK(stq_has_vfs("win32") == 1, "expected win32 VFS");
    CHECK(sqn_wal_supported() == 1, "expected sqn_wal_supported() == 1");

    char tmp[MAX_PATH];
    DWORD tn = GetTempPathA(MAX_PATH, tmp);
    if (tn == 0 || tn >= MAX_PATH) return 1;
    while (tn > 0 && (tmp[tn - 1] == '\\' || tmp[tn - 1] == '/')) {
        tmp[--tn] = '\0';
    }
    char dir[MAX_PATH + 128];
    char db_ascii[MAX_PATH + 200];
    char dir_uni[MAX_PATH + 180];
    char db_uni[MAX_PATH + 240];
    snprintf(dir, sizeof dir, "%s\\sqn-win-real-%lu-%llu", tmp, (unsigned long)GetCurrentProcessId(),
             (unsigned long long)GetTickCount64());
    snprintf(db_ascii, sizeof db_ascii, "%s\\acct.db", dir);
    snprintf(dir_uni, sizeof dir_uni, "%s\\\xE4\xB8\xAD\xE6\x96\x87#a%%20b%%2", dir);
    snprintf(db_uni, sizeof db_uni, "%s\\acct.db", dir_uni);

    CHECK(sqn_mkdir_p(dir_uni) == 0, "mkdir_p failed");
    run_case(db_ascii, "ascii", 1);
    run_case(db_uni, "unicode+#%", 0);
    sqn_wal_shutdown();
    rm_dir_utf8(dir_uni);
    rm_dir_utf8(dir);

    if (g_failed) return 1;
    printf("sql_native_wal_worker_win_real_test: ok (SQLite %d, threshold %d frames)\n",
           (int)ver, (int)SQN_THRESHOLD_FRAMES);
    return 0;
}
