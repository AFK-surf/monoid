// Thin C bridge registering the compiled Pion `core_runtime` driver callbacks
// into `packages/core_abi/native/core_pion.c` (`host/core_api.h`),
// wiring native event-driven wake (`mb_core_register_wake` / `mb_core_wake`),
// and forwarding screen/media callbacks directly in pure C without touching the Pion heap.

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE // RUSAGE_THREAD
#endif
#include "core_former_file.h"
#include "core_offcpu.h"
#include "core_turn_watch.h"
#include "core_worker_slot.h"

#ifdef _MSC_VER
#include "win_pthread.h" // pion/base/packages/shell/native: no <pthread.h> or clock_gettime in the MSVC runtime
#else
#include <pthread.h>
#endif
#include <limits.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef __APPLE__
#include <TargetConditionals.h>
#endif
#ifdef _WIN32
#include <windows.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#include "core_api.h"

// ── Process-lifetime exclusive data-directory ownership lock (`<dir>/.core.lock`) ──
// Guarantees at most ONE live `core_runtime` instance owns `<dir>` at any time:
// - Non-blocking `flock(LOCK_EX | LOCK_NB)` (POSIX) / UTF-16 `CreateFileW` + `LockFileEx` (Windows).
// - Second instance fails fast (`0` -> `data_dir_locked`) without blocking or touching any DB.
// - Released on `pion_core_runtime_stop()` or automatically by the OS kernel on crash / `SIGKILL`.
#define PION_ACCOUNTS_MAX_BYTES (16u * 1024u * 1024u)

static _Atomic int64_t g_owner_lock_next_id = 1;
static _Atomic int64_t g_owner_lock_active_id = 0;
#ifdef _WIN32
static HANDLE g_owner_lock_handle = INVALID_HANDLE_VALUE;
#else
static int g_owner_lock_fd = -1;
#endif

static uint8_t *g_accts_buf = NULL;
static size_t g_accts_len = 0;
static _Atomic uint64_t g_accts_write_seq = 0;
static _Atomic int g_test_fail_dir_fsync = 0;

extern void mb_core_wake(void);
static void accounts_async_drain_inflight(void);
static void accounts_async_stop_and_drain(void);

static void accts_wipe(void *p, size_t n) {
    volatile uint8_t *v = (volatile uint8_t *)p;
    for (size_t i = 0; p != NULL && i < n; i++) v[i] = 0;
}

void pion_core_test_set_fail_dir_fsync(int32_t enable) {
    atomic_store_explicit(&g_test_fail_dir_fsync, enable != 0 ? 1 : 0, memory_order_release);
}

static void join_dir_file(char *out, size_t cap, const char *dir, size_t dlen, const char *name) {
    size_t pos = dlen;
    if (pos + 2 + strlen(name) >= cap) {
        out[0] = '\0';
        return;
    }
    memcpy(out, dir, pos);
#ifdef _WIN32
    if (pos > 0 && out[pos - 1] != '/' && out[pos - 1] != '\\') {
        out[pos++] = '/';
    }
#else
    if (pos > 0 && out[pos - 1] != '/') {
        out[pos++] = '/';
    }
#endif
    size_t nlen = strlen(name);
    memcpy(out + pos, name, nlen + 1);
}

#ifdef _WIN32
static int ensure_dir_recursive_wide(const wchar_t *wdir) {
    if (wdir == NULL || wdir[0] == L'\0') {
        return -1;
    }
    size_t n = wcslen(wdir);
    if (n >= 4096) {
        return -1;
    }
    wchar_t buf[4096];
    memcpy(buf, wdir, (n + 1) * sizeof(wchar_t));
    while (n > 1 && (buf[n - 1] == L'/' || buf[n - 1] == L'\\')) {
        if (n == 3 && buf[1] == L':') {
            break;
        }
        buf[--n] = L'\0';
    }
    size_t start = 0;
    if (n >= 2 && buf[1] == L':') {
        start = (n >= 3 && (buf[2] == L'/' || buf[2] == L'\\')) ? 3 : 2;
    } else if (n >= 2 && (buf[0] == L'\\' || buf[0] == L'/') && (buf[1] == L'\\' || buf[1] == L'/')) {
        // UNC prefix: skip `\\server\share\`
        size_t p = 2;
        int parts = 0;
        while (p < n && parts < 2) {
            while (p < n && buf[p] != L'\\' && buf[p] != L'/') p++;
            while (p < n && (buf[p] == L'\\' || buf[p] == L'/')) p++;
            parts++;
        }
        start = p;
    } else if (buf[0] == L'/' || buf[0] == L'\\') {
        start = 1;
    }
    for (size_t i = start; i <= n; i++) {
        if (i == n || buf[i] == L'/' || buf[i] == L'\\') {
            if (i == start) {
                continue;
            }
            wchar_t saved = buf[i];
            buf[i] = L'\0';
            if (!CreateDirectoryW(buf, NULL)) {
                DWORD err = GetLastError();
                if (err != ERROR_ALREADY_EXISTS) {
                    buf[i] = saved;
                    return -1;
                }
            }
            buf[i] = saved;
        }
    }
    return 0;
}
#else
static int ensure_dir_recursive_posix(const char *dir) {
    if (dir == NULL || dir[0] == '\0') {
        return -1;
    }
    size_t n = strlen(dir);
    if (n >= 4096) {
        return -1;
    }
    char buf[4096];
    memcpy(buf, dir, n + 1);
    while (n > 1 && buf[n - 1] == '/') {
        buf[--n] = '\0';
    }
    size_t start = (buf[0] == '/') ? 1 : 0;
    for (size_t i = start; i <= n; i++) {
        if (i == n || buf[i] == '/') {
            if (i == start) {
                continue;
            }
            char saved = buf[i];
            buf[i] = '\0';
            if (mkdir(buf, 0700) != 0 && errno != EEXIST) {
                buf[i] = saved;
                return -1;
            }
            buf[i] = saved;
        }
    }
    return 0;
}

static int fsync_fd_strict(int fd) {
    int rc;
    do {
        rc = fsync(fd);
    } while (rc != 0 && errno == EINTR);
    return (rc == 0) ? 0 : -1;
}

static int fsync_dir_strict(const char *dir_path) {
    if (atomic_load_explicit(&g_test_fail_dir_fsync, memory_order_acquire) != 0) {
        errno = EIO;
        return -1;
    }
    int dfd = open(dir_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dfd < 0) {
        return -1;
    }
    int rc = fsync_fd_strict(dfd);
    int saved = errno;
    if (close(dfd) != 0 && rc == 0) {
        return -1;
    }
    errno = saved;
    return rc;
}
#endif

// Acquire process-lifetime exclusive ownership of `<dir>/.core.lock` (0ms non-blocking):
// - returns handle >= 1 on success
// - returns 0 if already owned by another core instance (in-process or another process)
// - returns -1 on I/O, read-only (`EROFS`), or invalid path error
int64_t pion_core_dir_owner_lock_acquire(const char *dir, int64_t dir_len) {
    if (dir == NULL || dir_len <= 0 || dir_len >= 3840) {
        return -1;
    }
    int64_t expected = 0;
    if (!atomic_compare_exchange_strong(&g_owner_lock_active_id, &expected, -1)) {
        return 0;
    }
    char dir_copy[3840];
    memcpy(dir_copy, dir, (size_t)dir_len);
    dir_copy[dir_len] = '\0';

    char lock_path[4096];
    join_dir_file(lock_path, sizeof(lock_path), dir_copy, (size_t)dir_len, ".core.lock");
    if (lock_path[0] == '\0') {
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return -1;
    }

#ifdef _WIN32
    wchar_t wdir[3840];
    wchar_t wlock[4096];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, dir_copy, -1, wdir, 3840) <= 0 ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, lock_path, -1, wlock, 4096) <= 0) {
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return -1;
    }
    if (ensure_dir_recursive_wide(wdir) != 0) {
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return -1;
    }
    HANDLE h = CreateFileW(
        wlock,
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    if (h == INVALID_HANDLE_VALUE) {
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return -1;
    }
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    if (!LockFileEx(h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, MAXDWORD, MAXDWORD, &ov)) {
        DWORD err = GetLastError();
        CloseHandle(h);
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return (err == ERROR_LOCK_VIOLATION) ? 0 : -1;
    }
    g_owner_lock_handle = h;
#else
    if (ensure_dir_recursive_posix(dir_copy) != 0) {
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return -1;
    }
    int fd = open(lock_path, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (fd < 0) {
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return -1;
    }
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        int e = errno;
        close(fd);
        atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
        return (e == EWOULDBLOCK || e == EAGAIN) ? 0 : -1;
    }
    g_owner_lock_fd = fd;
#endif
    int64_t id = atomic_fetch_add_explicit(&g_owner_lock_next_id, 1, memory_order_relaxed);
    if (id <= 0) {
        id = 1;
    }
    atomic_store_explicit(&g_owner_lock_active_id, id, memory_order_release);
    return id;
}

void pion_core_dir_owner_lock_release(int64_t handle) {
    if (handle <= 0) {
        return;
    }
    int64_t expected = handle;
    if (!atomic_compare_exchange_strong(&g_owner_lock_active_id, &expected, -1)) {
        return;
    }
    accounts_async_stop_and_drain();
#ifdef _WIN32
    if (g_owner_lock_handle != INVALID_HANDLE_VALUE) {
        HANDLE h = g_owner_lock_handle;
        g_owner_lock_handle = INVALID_HANDLE_VALUE;
        OVERLAPPED ov;
        memset(&ov, 0, sizeof(ov));
        (void)UnlockFileEx(h, 0, MAXDWORD, MAXDWORD, &ov);
        (void)CloseHandle(h);
    }
#else
    if (g_owner_lock_fd >= 0) {
        int fd = g_owner_lock_fd;
        g_owner_lock_fd = -1;
        (void)flock(fd, LOCK_UN);
        (void)close(fd);
    }
#endif
    if (g_accts_buf != NULL) {
        accts_wipe(g_accts_buf, g_accts_len);
        free(g_accts_buf);
        g_accts_buf = NULL;
    }
    g_accts_len = 0;
    atomic_store_explicit(&g_owner_lock_active_id, 0, memory_order_release);
}

// ── Atomic `<dir>/accounts` read / write / remove / dir-sync internals (safe on background thread) ──
// Returns 1 = Found, 0 = Absent (`ENOENT`), -1 = I/O, >16 MiB, or invalid path error.
static int32_t accounts_read_buf(const char *dir, int64_t dir_len, uint8_t **out_buf, size_t *out_len) {
    *out_buf = NULL;
    *out_len = 0;
    if (dir == NULL || dir_len <= 0 || dir_len >= 3840) {
        return -1;
    }
    char accts_path[4096];
    join_dir_file(accts_path, sizeof(accts_path), dir, (size_t)dir_len, "accounts");
    if (accts_path[0] == '\0') {
        return -1;
    }
#ifdef _WIN32
    wchar_t wpath[4096];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, accts_path, -1, wpath, 4096) <= 0) {
        return -1;
    }
    HANDLE h = CreateFileW(
        wpath,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? 0 : -1;
    }
    size_t cap = 4096;
    uint8_t *buf = (uint8_t *)malloc(cap);
    if (buf == NULL) {
        CloseHandle(h);
        return -1;
    }
    size_t total = 0;
    for (;;) {
        if (total == cap) {
            if (cap >= PION_ACCOUNTS_MAX_BYTES) {
                uint8_t probe = 0;
                DWORD got_extra = 0;
                if (!ReadFile(h, &probe, 1, &got_extra, NULL) || got_extra > 0) {
                    accts_wipe(buf, total);
                    free(buf);
                    CloseHandle(h);
                    return -1;
                }
                break;
            }
            size_t ncap = cap * 2;
            if (ncap > PION_ACCOUNTS_MAX_BYTES) {
                ncap = PION_ACCOUNTS_MAX_BYTES;
            }
            uint8_t *nbuf = (uint8_t *)malloc(ncap);
            if (nbuf == NULL) {
                accts_wipe(buf, total);
                free(buf);
                CloseHandle(h);
                return -1;
            }
            memcpy(nbuf, buf, total);
            accts_wipe(buf, total);
            free(buf);
            buf = nbuf;
            cap = ncap;
        }
        DWORD got = 0;
        if (!ReadFile(h, buf + total, (DWORD)(cap - total), &got, NULL)) {
            accts_wipe(buf, total);
            free(buf);
            CloseHandle(h);
            return -1;
        }
        if (got == 0) {
            break;
        }
        total += (size_t)got;
    }
    CloseHandle(h);
    *out_buf = buf;
    *out_len = total;
    return 1;
#else
    int fd = open(accts_path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return (errno == ENOENT) ? 0 : -1;
    }
    size_t cap = 4096;
    uint8_t *buf = (uint8_t *)malloc(cap);
    if (buf == NULL) {
        close(fd);
        return -1;
    }
    size_t total = 0;
    for (;;) {
        if (total == cap) {
            if (cap >= PION_ACCOUNTS_MAX_BYTES) {
                uint8_t probe = 0;
                ssize_t extra;
                do {
                    extra = read(fd, &probe, 1);
                } while (extra < 0 && errno == EINTR);
                if (extra != 0) {
                    accts_wipe(buf, total);
                    free(buf);
                    close(fd);
                    return -1;
                }
                break;
            }
            size_t ncap = cap * 2;
            if (ncap > PION_ACCOUNTS_MAX_BYTES) {
                ncap = PION_ACCOUNTS_MAX_BYTES;
            }
            uint8_t *nbuf = (uint8_t *)malloc(ncap);
            if (nbuf == NULL) {
                accts_wipe(buf, total);
                free(buf);
                close(fd);
                return -1;
            }
            memcpy(nbuf, buf, total);
            accts_wipe(buf, total);
            free(buf);
            buf = nbuf;
            cap = ncap;
        }
        ssize_t n = read(fd, buf + total, cap - total);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            accts_wipe(buf, total);
            free(buf);
            close(fd);
            return -1;
        }
        if (n == 0) {
            break;
        }
        total += (size_t)n;
    }
    close(fd);
    *out_buf = buf;
    *out_len = total;
    return 1;
#endif
}

static int32_t accounts_write_atomic_impl(
    const char *dir,
    int64_t dir_len,
    const uint8_t *bytes,
    int64_t len) {
    if (dir == NULL || dir_len <= 0 || dir_len >= 3840 || len < 0 ||
        (uint64_t)len > (uint64_t)PION_ACCOUNTS_MAX_BYTES || (len > 0 && bytes == NULL)) {
        return -1;
    }
    char dir_copy[3840];
    memcpy(dir_copy, dir, (size_t)dir_len);
    dir_copy[dir_len] = '\0';

    char accts_path[4096];
    join_dir_file(accts_path, sizeof(accts_path), dir_copy, (size_t)dir_len, "accounts");
    uint64_t seq = atomic_fetch_add_explicit(&g_accts_write_seq, 1, memory_order_relaxed) + 1;
    char tmp_name[128];
#ifdef _WIN32
    snprintf(tmp_name, sizeof(tmp_name), "accounts.partial.%lu.%llu",
             (unsigned long)GetCurrentProcessId(), (unsigned long long)seq);
#else
    snprintf(tmp_name, sizeof(tmp_name), "accounts.partial.%ld.%llu",
             (long)getpid(), (unsigned long long)seq);
#endif
    char tmp_path[4096];
    join_dir_file(tmp_path, sizeof(tmp_path), dir_copy, (size_t)dir_len, tmp_name);
    if (accts_path[0] == '\0' || tmp_path[0] == '\0') {
        return -1;
    }

#ifdef _WIN32
    wchar_t wdir[3840];
    wchar_t wtmp[4096];
    wchar_t wdst[4096];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, dir_copy, -1, wdir, 3840) <= 0 ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, tmp_path, -1, wtmp, 4096) <= 0 ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, accts_path, -1, wdst, 4096) <= 0) {
        return -1;
    }
    if (ensure_dir_recursive_wide(wdir) != 0) {
        return -1;
    }
    (void)DeleteFileW(wtmp);
    HANDLE h = CreateFileW(wtmp, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        return -1;
    }
    size_t off = 0;
    while (off < (size_t)len) {
        DWORD wrote = 0;
        if (!WriteFile(h, bytes + off, (DWORD)((size_t)len - off), &wrote, NULL) || wrote == 0) {
            CloseHandle(h);
            (void)DeleteFileW(wtmp);
            return -1;
        }
        off += (size_t)wrote;
    }
    if (!FlushFileBuffers(h)) {
        CloseHandle(h);
        (void)DeleteFileW(wtmp);
        return -1;
    }
    CloseHandle(h);
    if (!MoveFileExW(wtmp, wdst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        (void)DeleteFileW(wtmp);
        return -1;
    }
    return 0;
#else
    if (ensure_dir_recursive_posix(dir_copy) != 0) {
        return -1;
    }
    (void)unlink(tmp_path);
    int fd = open(tmp_path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) {
        return -1;
    }
    size_t off = 0;
    while (off < (size_t)len) {
        ssize_t n = write(fd, bytes + off, (size_t)len - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            close(fd);
            (void)unlink(tmp_path);
            return -1;
        }
        off += (size_t)n;
    }
    if (fsync_fd_strict(fd) != 0) {
        close(fd);
        (void)unlink(tmp_path);
        return -1;
    }
    if (close(fd) != 0) {
        (void)unlink(tmp_path);
        return -1;
    }
    if (rename(tmp_path, accts_path) != 0) {
        (void)unlink(tmp_path);
        return -1;
    }
    if (fsync_dir_strict(dir_copy) != 0) {
        return -2;
    }
    return 0;
#endif
}

// Zero-block atomic removal of `<dir>/accounts` (used as ENOSPC-safe fallback when clearing the last account).
// Returns 0 = confirmed durable, -1 = unlink failed before removal, -2 = unlink succeeded but dir fsync failed.
static int32_t accounts_remove_atomic_impl(const char *dir, int64_t dir_len) {
    if (dir == NULL || dir_len <= 0 || dir_len >= 3840) {
        return -1;
    }
    char dir_copy[3840];
    memcpy(dir_copy, dir, (size_t)dir_len);
    dir_copy[dir_len] = '\0';
    char accts_path[4096];
    join_dir_file(accts_path, sizeof(accts_path), dir_copy, (size_t)dir_len, "accounts");
    if (accts_path[0] == '\0') {
        return -1;
    }
#ifdef _WIN32
    wchar_t wpath[4096];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, accts_path, -1, wpath, 4096) <= 0) {
        return -1;
    }
    if (DeleteFileW(wpath)) {
        return 0;
    }
    DWORD err = GetLastError();
    return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? 0 : -1;
#else
    if (unlink(accts_path) != 0 && errno != ENOENT) {
        return -1;
    }
    if (fsync_dir_strict(dir_copy) != 0) {
        return -2;
    }
    return 0;
#endif
}

// Explicitly fsync `<dir>` to reconcile a post-replace `-2` (uncertain dir fsync) state.
static int32_t accounts_sync_dir_impl(const char *dir, int64_t dir_len) {
    if (dir == NULL || dir_len <= 0 || dir_len >= 3840) {
        return -1;
    }
    char dir_copy[3840];
    memcpy(dir_copy, dir, (size_t)dir_len);
    dir_copy[dir_len] = '\0';
#ifdef _WIN32
    if (atomic_load_explicit(&g_test_fail_dir_fsync, memory_order_acquire) != 0) {
        return -1;
    }
    wchar_t wdir[3840];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, dir_copy, -1, wdir, 3840) <= 0) {
        return -1;
    }
    DWORD attrs = GetFileAttributesW(wdir);
    return (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) ? 0 : -1;
#else
    return (fsync_dir_strict(dir_copy) == 0) ? 0 : -1;
#endif
}

// ── Single-FIFO background thread for `<dir>/accounts` async I/O ──
typedef struct accts_op {
    int64_t id, dir_len;
    uint64_t gen;
    int32_t rc;
    int is_read, flag;
    char *dir;
    uint8_t *buf;
    size_t len;
    struct accts_op *next;
} accts_op_t;

static pthread_mutex_t g_accts_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_accts_cv = PTHREAD_COND_INITIALIZER;
static pthread_t g_accts_thread;
static int g_accts_started = 0, g_accts_stopping = 0, g_accts_busy = 0;
static uint64_t g_accts_async_gen = 1;
static accts_op_t *g_accts_req_h = NULL, *g_accts_req_t = NULL, *g_accts_done_h = NULL, *g_accts_done_t = NULL;

static void accts_free_op(accts_op_t *op) {
    accts_wipe(op->buf, op->len); free(op->buf); free(op->dir); free(op);
}

static void accts_push(accts_op_t **h, accts_op_t **t, accts_op_t *op) {
    op->next = NULL;
    if (*t != NULL) (*t)->next = op; else *h = op;
    *t = op;
}

static accts_op_t *accts_pop(accts_op_t **h, accts_op_t **t) {
    accts_op_t *op = *h;
    if (op != NULL && (*h = op->next) == NULL) *t = NULL;
    return op;
}

static void *accounts_async_worker(void *arg) {
    (void)arg;
    pthread_mutex_lock(&g_accts_mu);
    for (;;) {
        while (g_accts_req_h == NULL && !g_accts_stopping) pthread_cond_wait(&g_accts_cv, &g_accts_mu);
        accts_op_t *op = accts_pop(&g_accts_req_h, &g_accts_req_t);
        if (op == NULL) break;
        g_accts_busy = 1;
        pthread_mutex_unlock(&g_accts_mu);

        if (op->is_read) {
            op->rc = (op->flag && accounts_sync_dir_impl(op->dir, op->dir_len) != 0)
                ? -2 : accounts_read_buf(op->dir, op->dir_len, &op->buf, &op->len);
        } else {
            op->rc = accounts_write_atomic_impl(op->dir, op->dir_len, op->buf, (int64_t)op->len);
            if (op->rc == -1 && op->flag) op->rc = accounts_remove_atomic_impl(op->dir, op->dir_len);
            accts_wipe(op->buf, op->len); free(op->buf); op->buf = NULL; op->len = 0;
        }
        free(op->dir); op->dir = NULL;

        pthread_mutex_lock(&g_accts_mu);
        accts_push(&g_accts_done_h, &g_accts_done_t, op);
        g_accts_busy = 0;
        int notify = !g_accts_stopping;
        pthread_cond_broadcast(&g_accts_cv);
        pthread_mutex_unlock(&g_accts_mu);
        if (notify) mb_core_wake();
        pthread_mutex_lock(&g_accts_mu);
    }
    pthread_mutex_unlock(&g_accts_mu);
    return NULL;
}

static void accounts_async_drain_inflight(void) {
    pthread_mutex_lock(&g_accts_mu);
    while (g_accts_req_h != NULL || g_accts_busy) pthread_cond_wait(&g_accts_cv, &g_accts_mu);
    pthread_mutex_unlock(&g_accts_mu);
}

static void accounts_async_stop_and_drain(void) {
    pthread_t th;
    memset(&th, 0, sizeof(th));
    pthread_mutex_lock(&g_accts_mu);
    int join = g_accts_started;
    if (join) { g_accts_stopping = 1; th = g_accts_thread; pthread_cond_broadcast(&g_accts_cv); }
    pthread_mutex_unlock(&g_accts_mu);
    if (join) (void)pthread_join(th, NULL);

    pthread_mutex_lock(&g_accts_mu);
    g_accts_started = g_accts_stopping = 0;
    g_accts_async_gen++;
    accts_op_t *cur = g_accts_done_h;
    g_accts_done_h = g_accts_done_t = NULL;
    pthread_mutex_unlock(&g_accts_mu);
    while (cur != NULL) { accts_op_t *next = cur->next; accts_free_op(cur); cur = next; }
}

static int32_t accounts_async_enqueue(
    int64_t id, int is_read, int flag,
    const char *dir, int64_t dir_len, const uint8_t *bytes, int64_t len) {
    if (id <= 0 || dir == NULL || dir_len <= 0 || dir_len >= 3840) return 0;
    if (!is_read && (len < 0 || (uint64_t)len > (uint64_t)PION_ACCOUNTS_MAX_BYTES || (len > 0 && bytes == NULL))) return 0;
    accts_op_t *op = (accts_op_t *)calloc(1, sizeof(*op));
    if (op == NULL || (op->dir = (char *)malloc((size_t)dir_len + 1)) == NULL) { free(op); return 0; }
    memcpy(op->dir, dir, (size_t)dir_len); op->dir[dir_len] = '\0'; op->dir_len = dir_len;
    if (!is_read && len > 0) {
        if ((op->buf = (uint8_t *)malloc((size_t)len)) == NULL) { accts_free_op(op); return 0; }
        memcpy(op->buf, bytes, (size_t)len); op->len = (size_t)len;
    }
    op->id = id; op->is_read = is_read; op->flag = flag;
    pthread_mutex_lock(&g_accts_mu);
    if (g_accts_stopping || (!g_accts_started && pthread_create(&g_accts_thread, NULL, accounts_async_worker, NULL) != 0)) {
        pthread_mutex_unlock(&g_accts_mu); accts_free_op(op); return 0;
    }
    g_accts_started = 1; op->gen = g_accts_async_gen;
    accts_push(&g_accts_req_h, &g_accts_req_t, op);
    pthread_cond_signal(&g_accts_cv);
    pthread_mutex_unlock(&g_accts_mu);
    return 1;
}

int32_t pion_core_accounts_async_write(int64_t id, const char *dir, int64_t dir_len, const uint8_t *bytes, int64_t len, int32_t remove_if_empty) {
    return accounts_async_enqueue(id, 0, remove_if_empty != 0, dir, dir_len, bytes, len);
}
int32_t pion_core_accounts_async_read(int64_t id, const char *dir, int64_t dir_len, int32_t sync_dir_first) {
    return accounts_async_enqueue(id, 1, sync_dir_first != 0, dir, dir_len, NULL, 0);
}
int32_t pion_core_accounts_async_take(int64_t *out_id, int32_t *out_rc) {
    if (out_id == NULL || out_rc == NULL) return 0;
    for (;;) {
        pthread_mutex_lock(&g_accts_mu);
        accts_op_t *op = accts_pop(&g_accts_done_h, &g_accts_done_t);
        uint64_t cur_gen = g_accts_async_gen;
        pthread_mutex_unlock(&g_accts_mu);
        if (op == NULL) return 0;
        if (op->gen != cur_gen) { accts_free_op(op); continue; }
        if (op->is_read) {
            accts_wipe(g_accts_buf, g_accts_len); free(g_accts_buf);
            g_accts_buf = op->buf; g_accts_len = op->len; op->buf = NULL; op->len = 0;
        }
        *out_id = op->id; *out_rc = op->rc; accts_free_op(op);
        return 1;
    }
}
void pion_core_accounts_async_wait_idle(void) { accounts_async_drain_inflight(); }

int32_t pion_core_accounts_read(const char *dir, int64_t dir_len) {
    accounts_async_drain_inflight();
    accts_wipe(g_accts_buf, g_accts_len); free(g_accts_buf); g_accts_buf = NULL; g_accts_len = 0;
    return accounts_read_buf(dir, dir_len, &g_accts_buf, &g_accts_len);
}
const uint8_t *pion_core_accounts_data(void) { return g_accts_buf; }
int64_t pion_core_accounts_len(void) { return (int64_t)g_accts_len; }
int32_t pion_core_accounts_write_atomic(const char *dir, int64_t dir_len, const uint8_t *bytes, int64_t len) {
    accounts_async_drain_inflight(); return accounts_write_atomic_impl(dir, dir_len, bytes, len);
}
int32_t pion_core_accounts_remove_atomic(const char *dir, int64_t dir_len) {
    accounts_async_drain_inflight(); return accounts_remove_atomic_impl(dir, dir_len);
}
int32_t pion_core_accounts_sync_dir(const char *dir, int64_t dir_len) {
    accounts_async_drain_inflight(); return accounts_sync_dir_impl(dir, dir_len);
}

// ── Bounded rotating persistent diagnostic log (`<dir>/logs/core.log`, `core.1.log`) ──
// Default limit is 1 MiB per file (2 MiB total with one rotated backup).
// Opened only after `<dir>/.core.lock` succeeds so competing instances never race rotation.
// Unopened (e.g. unit tests) or best-effort failures silently fall back to `stderr`.
#define PION_CORE_LOG_MAX_BYTES (1048576u)

static size_t g_log_max_bytes = PION_CORE_LOG_MAX_BYTES;
static uint64_t g_log_bytes = 0;
#ifdef _WIN32
static SRWLOCK g_log_mu = SRWLOCK_INIT;
static HANDLE g_log_handle = INVALID_HANDLE_VALUE;
static wchar_t g_wlog_path[4096];
static wchar_t g_wlog_1_path[4096];

static void log_lock(void) { AcquireSRWLockExclusive(&g_log_mu); }
static void log_unlock(void) { ReleaseSRWLockExclusive(&g_log_mu); }

static void log_close_locked(void) {
    if (g_log_handle != INVALID_HANDLE_VALUE) {
        CloseHandle(g_log_handle);
        g_log_handle = INVALID_HANDLE_VALUE;
    }
    g_log_bytes = 0;
    g_log_max_bytes = PION_CORE_LOG_MAX_BYTES;
    g_wlog_path[0] = L'\0';
    g_wlog_1_path[0] = L'\0';
}

static HANDLE log_open_file_win(const wchar_t *wpath, int trunc, uint64_t *out_size) {
    HANDLE h = CreateFileW(
        wpath,
        FILE_APPEND_DATA,
        FILE_SHARE_READ,
        NULL,
        trunc ? CREATE_NEW : OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    if (h == INVALID_HANDLE_VALUE) {
        return INVALID_HANDLE_VALUE;
    }
    BY_HANDLE_FILE_INFORMATION info;
    if (GetFileType(h) != FILE_TYPE_DISK ||
        !GetFileInformationByHandle(h, &info) ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) {
        CloseHandle(h);
        return INVALID_HANDLE_VALUE;
    }
    LARGE_INTEGER sz;
    if (!GetFileSizeEx(h, &sz) || sz.QuadPart < 0) {
        CloseHandle(h);
        return INVALID_HANDLE_VALUE;
    }
    *out_size = (uint64_t)sz.QuadPart;
    return h;
}

static int log_write_all_win(HANDLE h, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        size_t rem = len - off;
        DWORD chunk = rem > (size_t)0x40000000u ? (DWORD)0x40000000u : (DWORD)rem;
        DWORD wrote = 0;
        if (!WriteFile(h, buf + off, chunk, &wrote, NULL) || wrote == 0) {
            return -1;
        }
        off += (size_t)wrote;
    }
    return 0;
}
#else
static pthread_mutex_t g_log_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_log_fd = -1;
static char g_log_path[4096];
static char g_log_1_path[4096];

static void log_lock(void) { (void)pthread_mutex_lock(&g_log_mu); }
static void log_unlock(void) { (void)pthread_mutex_unlock(&g_log_mu); }

static void log_close_locked(void) {
    if (g_log_fd >= 0) {
        (void)close(g_log_fd);
        g_log_fd = -1;
    }
    g_log_bytes = 0;
    g_log_max_bytes = PION_CORE_LOG_MAX_BYTES;
    g_log_path[0] = '\0';
    g_log_1_path[0] = '\0';
}

static int log_open_file_posix(const char *path, int trunc, uint64_t *out_size) {
    int flags = O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK;
    if (trunc) {
        flags |= O_EXCL;
    }
    int fd = open(path, flags, 0600);
    if (fd < 0) {
        return -1;
    }
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
        (void)close(fd);
        return -1;
    }
    if ((st.st_mode & 0777) != 0600) {
        (void)fchmod(fd, 0600);
    }
    *out_size = st.st_size > 0 ? (uint64_t)st.st_size : 0;
    return fd;
}

static int log_write_all_posix(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -1;
        }
        if (n == 0) {
            return -1;
        }
        off += (size_t)n;
    }
    return 0;
}
#endif

static size_t format_utc_iso8601(char out[64]) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) {
        memcpy(out, "1970-01-01T00:00:00.000Z", 25);
        return 24;
    }
    time_t sec = ts.tv_sec;
    long ms = ts.tv_nsec / 1000000L;
    if (ms < 0) ms = 0;
    if (ms > 999) ms = 999;
    struct tm utc;
#ifdef _WIN32
    if (gmtime_s(&utc, &sec) != 0) {
        memcpy(out, "1970-01-01T00:00:00.000Z", 25);
        return 24;
    }
#else
    if (gmtime_r(&sec, &utc) == NULL) {
        memcpy(out, "1970-01-01T00:00:00.000Z", 25);
        return 24;
    }
#endif
    int year = utc.tm_year + 1900;
    int mon = utc.tm_mon + 1;
    int day = utc.tm_mday;
    int hour = utc.tm_hour;
    int min = utc.tm_min;
    int s = utc.tm_sec;
    if (year < 0 || year > 9999) year = 1970;
    if (mon < 1 || mon > 12) mon = 1;
    if (day < 1 || day > 31) day = 1;
    if (hour < 0 || hour > 23) hour = 0;
    if (min < 0 || min > 59) min = 0;
    if (s < 0 || s > 60) s = 0;
    int n = snprintf(out, 64, "%04d-%02d-%02dT%02d:%02d:%02d.%03ldZ",
                     year, mon, day, hour, min, s, ms);
    if (n <= 0 || n >= 64) {
        memcpy(out, "1970-01-01T00:00:00.000Z", 25);
        return 24;
    }
    return (size_t)n;
}

static int32_t pion_core_log_open_with_limit(const char *dir, int64_t len, size_t max_bytes) {
    log_lock();
    log_close_locked();
    if (dir == NULL || len <= 0 || len >= 3840 || max_bytes == 0) {
        log_unlock();
        return 0;
    }
    char dir_copy[3840];
    memcpy(dir_copy, dir, (size_t)len);
    dir_copy[len] = '\0';

    char logs_dir[4096];
    char log_path[4096];
    char log_1_path[4096];
    join_dir_file(logs_dir, sizeof(logs_dir), dir_copy, (size_t)len, "logs");
    if (logs_dir[0] == '\0') {
        log_unlock();
        return 0;
    }
    size_t ldlen = strlen(logs_dir);
    join_dir_file(log_path, sizeof(log_path), logs_dir, ldlen, "core.log");
    join_dir_file(log_1_path, sizeof(log_1_path), logs_dir, ldlen, "core.1.log");
    if (log_path[0] == '\0' || log_1_path[0] == '\0') {
        log_unlock();
        return 0;
    }

#ifdef _WIN32
    wchar_t wlogs[4096];
    wchar_t wlog[4096];
    wchar_t wlog1[4096];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, logs_dir, -1, wlogs, 4096) <= 0 ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, log_path, -1, wlog, 4096) <= 0 ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, log_1_path, -1, wlog1, 4096) <= 0) {
        log_unlock();
        return 0;
    }
    if (ensure_dir_recursive_wide(wlogs) != 0) {
        log_unlock();
        return 0;
    }
    DWORD attrs = GetFileAttributesW(wlogs);
    if (attrs == INVALID_FILE_ATTRIBUTES ||
        (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
        (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        log_unlock();
        return 0;
    }
    uint64_t sz = 0;
    HANDLE h = log_open_file_win(wlog, 0, &sz);
    if (h == INVALID_HANDLE_VALUE) {
        log_unlock();
        return 0;
    }
    g_log_handle = h;
    g_log_bytes = sz;
    g_log_max_bytes = max_bytes;
    memcpy(g_wlog_path, wlog, (wcslen(wlog) + 1) * sizeof(wchar_t));
    memcpy(g_wlog_1_path, wlog1, (wcslen(wlog1) + 1) * sizeof(wchar_t));
#else
    if (ensure_dir_recursive_posix(logs_dir) != 0) {
        log_unlock();
        return 0;
    }
    struct stat dst;
    if (lstat(logs_dir, &dst) != 0 || !S_ISDIR(dst.st_mode)) {
        log_unlock();
        return 0;
    }
    if ((dst.st_mode & 0777) != 0700) {
        (void)chmod(logs_dir, 0700);
    }
    uint64_t sz = 0;
    int fd = log_open_file_posix(log_path, 0, &sz);
    if (fd < 0) {
        log_unlock();
        return 0;
    }
    g_log_fd = fd;
    g_log_bytes = sz;
    g_log_max_bytes = max_bytes;
    memcpy(g_log_path, log_path, strlen(log_path) + 1);
    memcpy(g_log_1_path, log_1_path, strlen(log_1_path) + 1);
#endif
    log_unlock();
    return 1;
}

int32_t pion_core_log_open(const char *dir, int64_t len) {
    return pion_core_log_open_with_limit(dir, len, PION_CORE_LOG_MAX_BYTES);
}

void pion_core_log_close(void) {
    log_lock();
    log_close_locked();
    log_unlock();
}

void pion_core_log_warn(const char *msg, int64_t len) {
    if (msg == NULL || len <= 0) {
        return;
    }
    size_t msg_len = (size_t)len;
    if (msg_len <= (size_t)INT_MAX) {
        fprintf(stderr, "[pion-core] %.*s\n", (int)msg_len, msg);
    } else {
        fputs("[pion-core] ", stderr);
        (void)fwrite(msg, 1, msg_len, stderr);
        fputc('\n', stderr);
    }

    log_lock();
#ifdef _WIN32
    if (g_log_handle == INVALID_HANDLE_VALUE) {
        log_unlock();
        return;
    }
#else
    if (g_log_fd < 0) {
        log_unlock();
        return;
    }
#endif
    char ts[64];
    size_t ts_len = format_utc_iso8601(ts);
    static const char k_tag[] = " [pion-core] ";
    const size_t tag_len = sizeof(k_tag) - 1;
    size_t prefix_len = ts_len + tag_len;
    size_t max_bytes = g_log_max_bytes;
    if (max_bytes <= prefix_len + 1) {
        log_unlock();
        return;
    }
    size_t body_cap = max_bytes - prefix_len - 1;
    size_t body_len = msg_len;
    if (body_len > body_cap) {
        body_len = body_cap;
        size_t back = 0;
        while (body_len > 0 && back < 3 && (((unsigned char)msg[body_len]) & 0xC0u) == 0x80u) {
            body_len--;
            back++;
        }
    }
    size_t line_len = prefix_len + body_len + 1;
    char stack_buf[2048];
    char *line_buf = stack_buf;
    int heap_alloc = 0;
    if (line_len > sizeof(stack_buf)) {
        line_buf = (char *)malloc(line_len);
        if (line_buf == NULL) {
            log_unlock();
            return;
        }
        heap_alloc = 1;
    }
    memcpy(line_buf, ts, ts_len);
    memcpy(line_buf + ts_len, k_tag, tag_len);
    for (size_t i = 0; i < body_len; i++) {
        char c = msg[i];
        line_buf[prefix_len + i] = (c == '\r' || c == '\n' || c == '\0') ? ' ' : c;
    }
    line_buf[prefix_len + body_len] = '\n';

#ifdef _WIN32
    if (g_log_bytes > 0 && g_log_bytes > (uint64_t)(max_bytes - line_len)) {
        CloseHandle(g_log_handle);
        g_log_handle = INVALID_HANDLE_VALUE;
        if (!MoveFileExW(g_wlog_path, g_wlog_1_path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
            log_close_locked();
            log_unlock();
            if (heap_alloc) free(line_buf);
            return;
        }
        uint64_t sz = 0;
        HANDLE nh = log_open_file_win(g_wlog_path, 1, &sz);
        if (nh == INVALID_HANDLE_VALUE) {
            log_close_locked();
            log_unlock();
            if (heap_alloc) free(line_buf);
            return;
        }
        g_log_handle = nh;
        g_log_bytes = 0;
    }
    if (log_write_all_win(g_log_handle, line_buf, line_len) == 0) {
        g_log_bytes += (uint64_t)line_len;
    } else {
        log_close_locked();
    }
#else
    if (g_log_bytes > 0 && g_log_bytes > (uint64_t)(max_bytes - line_len)) {
        (void)close(g_log_fd);
        g_log_fd = -1;
        if (rename(g_log_path, g_log_1_path) != 0) {
            log_close_locked();
            log_unlock();
            if (heap_alloc) free(line_buf);
            return;
        }
        uint64_t sz = 0;
        int nfd = log_open_file_posix(g_log_path, 1, &sz);
        if (nfd < 0) {
            log_close_locked();
            log_unlock();
            if (heap_alloc) free(line_buf);
            return;
        }
        g_log_fd = nfd;
        g_log_bytes = 0;
    }
    if (log_write_all_posix(g_log_fd, line_buf, line_len) == 0) {
        g_log_bytes += (uint64_t)line_len;
    } else {
        log_close_locked();
    }
#endif
    log_unlock();
    if (heap_alloc) {
        free(line_buf);
    }
}

#ifdef __APPLE__
extern int mb_perf_on(void) __attribute__((weak_import));
extern void mb_perf_note(const char *text) __attribute__((weak_import));
#endif

int32_t pion_core_perf_on(void) {
#ifdef __APPLE__
    return mb_perf_on != NULL && mb_perf_note != NULL && mb_perf_on();
#else
    return 0;
#endif
}

void pion_core_perf_note(const char *line, int64_t len) {
#ifdef __APPLE__
    char text[4096];
    if (line == NULL || len <= 0 || len >= (int64_t)sizeof(text) || !pion_core_perf_on()) {
        return;
    }
    memcpy(text, line, (size_t)len);
    text[len] = '\0';
    mb_perf_note(text);
#else
    (void)line;
    (void)len;
#endif
}

int64_t pion_core_wall_now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

// A monotonic clock in microseconds, for what the core times of its own work (`sync` `timed_part`: a chat's opening
// told by its parts, `stillfail.ms.*`); the wall clock above jumps and counts whole milliseconds.
// Apple's `CLOCK_MONOTONIC` keeps ticking while the device sleeps; `CLOCK_UPTIME_RAW` pauses, matching Linux/Android
// `CLOCK_MONOTONIC`.
int64_t pion_core_mono_us(void) {
    struct timespec ts;
#if defined(__APPLE__) && defined(CLOCK_UPTIME_RAW)
    if (clock_gettime(CLOCK_UPTIME_RAW, &ts) != 0) {
        return 0;
    }
#else
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
#endif
    return (int64_t)ts.tv_sec * 1000000LL + (int64_t)(ts.tv_nsec / 1000L);
}

// A continuous monotonic clock in microseconds that keeps ticking while the device sleeps, for credential age and
// renewal intervals that must not pause during suspend.
// Linux/Android use `CLOCK_BOOTTIME` (falling back to `CLOCK_MONOTONIC`); Apple and other platforms use `CLOCK_MONOTONIC`.
int64_t pion_core_continuous_us(void) {
    struct timespec ts;
#if defined(__linux__) && defined(CLOCK_BOOTTIME)
    if (clock_gettime(CLOCK_BOOTTIME, &ts) != 0) {
        if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
            return 0;
        }
    }
#else
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
#endif
    return (int64_t)ts.tv_sec * 1000000LL + (int64_t)(ts.tv_nsec / 1000L);
}

// The CPU time the calling thread (the core's) has run, in microseconds: beside the monotonic clock, it tells the
// core's own work from the time it was off the CPU (`chat.open`'s `cpu_ms` beside `work_ms`). -1 where none is known.
int64_t pion_core_thread_cpu_us(void) {
#ifdef _WIN32
    FILETIME created, exited, kernel, user;
    if (!GetThreadTimes(GetCurrentThread(), &created, &exited, &kernel, &user)) {
        return -1;
    }
    uint64_t k = ((uint64_t)kernel.dwHighDateTime << 32) | kernel.dwLowDateTime;
    uint64_t u = ((uint64_t)user.dwHighDateTime << 32) | user.dwLowDateTime;
    return (int64_t)((k + u) / 10ULL);
#else
    struct timespec ts;
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts) != 0) {
        return -1;
    }
    return (int64_t)ts.tv_sec * 1000000LL + (int64_t)(ts.tv_nsec / 1000L);
#endif
}

// The calling thread's voluntary and involuntary context switches, 31 bits each as `nv << 31 | niv`; -1 where unknown.
int64_t pion_core_thread_csw(void) {
#if defined(__linux__) && defined(RUSAGE_THREAD)
    struct rusage ru;
    return getrusage(RUSAGE_THREAD, &ru) != 0 ? -1
        : (int64_t)((((uint64_t)ru.ru_nvcsw & 0x7FFFFFFFULL) << 31) | ((uint64_t)ru.ru_nivcsw & 0x7FFFFFFFULL));
#else
    return -1;
#endif
}

// The calling thread's minor and major page faults, 31 bits each as `minflt << 31 | majflt`; -1 where unknown.
int64_t pion_core_thread_faults(void) {
    return pion_core_offcpu_faults_raw();
}

// The calling thread's cumulative run-queue wait time in microseconds from Linux schedstat; -1 where unknown or disabled.
int64_t pion_core_thread_sched_wait_us(void) {
    return pion_core_offcpu_sched_wait_us_raw();
}

// Return a trace-local thread token (never exported), or zero if unavailable.
// out[0..4] holds run-queue wait (us), voluntary and involuntary switches,
// major faults and input blocks (512 bytes), respectively. Each unknown counter is -1.
int64_t pion_core_open_sample(int64_t *out) {
#if defined(__linux__) && defined(RUSAGE_THREAD)
    struct rusage ru;
    int ok = getrusage(RUSAGE_THREAD, &ru) == 0;
    out[0] = pion_core_offcpu_sched_wait_us_raw();
    out[1] = ok ? ru.ru_nvcsw : -1;
    out[2] = ok ? ru.ru_nivcsw : -1;
    out[3] = ok ? ru.ru_majflt : -1;
    out[4] = ok ? ru.ru_inblock : -1; // 512-byte blocks, always zero without CONFIG_TASK_IO_ACCOUNTING.
    return (int64_t)(uintptr_t)pthread_self();
#else
    (void)out;
    return 0;
#endif
}

// The calling thread's POSIX nice value (-20..19); 1000 (`PION_CORE_NICE_UNKNOWN`) where unknown.
int32_t pion_core_thread_nice(void) {
    return pion_core_offcpu_nice_raw();
}

// The whole process's CPU time, and how long the machine was suspended, in microseconds; -1 where unknown.
int64_t pion_core_process_cpu_us(void) {
    return pion_core_offcpu_process_cpu_us_raw();
}

int64_t pion_core_asleep_us(void) {
    return pion_core_offcpu_asleep_us_raw();
}

// A turn of the core's thread begins and ends (`core_turn_watch.h`), and what was seen of the one that ended last where
// it was slow: at most `cap` bytes of JSON into `out`, its length, 0 where nothing was (every platform but Android).
void pion_core_turn_begin(void) {
    ctw_begin();
}

void pion_core_turn_end(void) {
    ctw_end();
}

int64_t pion_core_turn_seen(char *out, int64_t cap) {
    return out == NULL || cap <= 0 ? 0 : ctw_take(out, (size_t)cap);
}

int32_t pion_core_dscp_supported(void) {
#if defined(__linux__) || defined(__ANDROID__) || (defined(__APPLE__) && defined(TARGET_OS_OSX) && TARGET_OS_OSX)
    return 1;
#else
    return 0;
#endif
}

int32_t pion_core_utc_offset_min(int64_t ms) {
    time_t sec = (time_t)(ms / 1000LL);
    struct tm lt;
#ifdef _WIN32
    // No `tm_gmtoff`: the local broken-down time read back as UTC is `sec` plus the offset (DST included).
    if (localtime_s(&lt, &sec) != 0) {
        return 0;
    }
    return (int32_t)((_mkgmtime(&lt) - sec) / 60);
#else
    if (localtime_r(&sec, &lt) == NULL) {
        return 0;
    }
    return (int32_t)(lt.tm_gmtoff / 60L);
#endif
}

// Exported by `packages/core_runtime/src/core_runtime.pion` (`pub extern "C" fn`; Pion `Int` is `int32_t`).
// When linked into a pure-Pion host executable (`-DPION_CORE_IN_PION_APP`), `pionc`'s generated
// `main` has already initialized `core_runtime` and all transitive package constants before entry.
// Standalone C hosts link core_runtime_direct. Initialize both packages before installing the driver.
#ifndef PION_CORE_IN_PION_APP
extern void pion_pkg_0L21_core_uruntime_udirect_init_consts(void);
extern void pion_sql_native_install(void);
#endif
extern int mb_core_started_for_push(void);
extern void pion_core_runtime_set_droppass_config(
    const char *url,
    int64_t url_len,
    const char *vault_id,
    int64_t vault_id_len,
    const char *bearer,
    int64_t bearer_len);
extern int32_t pion_core_runtime_start(
    const char *data_dir, int64_t data_dir_len, const char *cloud_origin, int64_t cloud_origin_len, int32_t beta);
extern int32_t pion_core_runtime_start_mode(
    const char *data_dir,
    int64_t data_dir_len,
    const char *cloud_origin,
    int64_t cloud_origin_len,
    int32_t beta, int32_t push_only);
extern void pion_core_runtime_send(
    const char *json,
    int64_t len,
    const uint8_t *bytes,
    int64_t blen);
extern void pion_core_runtime_stop(void);
extern int64_t pion_core_runtime_on_wake(void);

// Exported by `pion/base/packages/shell/native/shell_pion.c` (pure C, thread-safe)
typedef void (*bsh_say_fn)(
    void *ctx,
    const uint8_t *json,
    size_t json_len,
    const uint8_t *bytes,
    size_t bytes_len);
typedef uint8_t (*bsh_media_fn)(
    void *ctx,
    uint64_t call,
    uint8_t kind,
    uint8_t key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t bytes_len);

extern void bsh_on_wake(void (*woke)(void *), void *ctx);
extern void bsh_on_say(bsh_say_fn say, void *ctx);
extern void bsh_on_media(bsh_media_fn media, void *ctx);
extern int32_t bsh_screen_ack(double call, double ts);
extern int32_t bsh_screen_ack_wait(double call, double ts, uint32_t wait_us);
extern int32_t bsh_screen_input(double call, const uint8_t *json, size_t len);

// Driver & native wake ABI from `packages/core_abi/native/core_pion.c`
typedef void (*mb_core_driver_start_fn)(const char *, const char *, int, void *);
typedef void (*mb_core_driver_send_fn)(const char *, size_t, const uint8_t *, size_t, void *);
typedef void (*mb_core_driver_stop_fn)(void *);
typedef int (*mb_core_driver_screen_ack_fn)(double, double, void *);
typedef int (*mb_core_driver_screen_ack_wait_fn)(double, double, uint32_t, void *);
typedef int (*mb_core_driver_screen_input_fn)(double, const uint8_t *, size_t, void *);
typedef int64_t (*mb_core_driver_wake_fn)(void *user_ctx);

typedef struct mb_core_driver {
    mb_core_driver_start_fn on_start;
    mb_core_driver_send_fn on_send;
    mb_core_driver_stop_fn on_stop;
    mb_core_driver_screen_ack_fn on_screen_ack;
    mb_core_driver_screen_input_fn on_screen_input;
    void *user_ctx;
} mb_core_driver_t;

extern void mb_core_register_driver(const mb_core_driver_t *driver);
extern void mb_core_register_wake(mb_core_driver_wake_fn on_wake, void *user_ctx);
extern void mb_core_register_trim(void (*on_trim_thread)(void), void (*on_trim_all)(void));
// The Pion runtime's slab trims (its `pion_rt.c`, linked into every program this file is): `pion_rt_trim` gives back
// every thread's cached memory it can reach, `pion_rt_trim_thread` the calling thread's, and only once a trim was asked.
extern void pion_rt_trim(void);
extern void pion_rt_trim_thread(void);
extern void mb_core_register_screen_ack_wait(mb_core_driver_screen_ack_wait_fn on_screen_ack_wait, void *user_ctx);
extern void mb_core_wake(void);
extern int mb_core_emit(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern int mb_core_deliver_media(
    uint64_t call,
    int kind,
    int key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t len);

static pthread_once_t g_pion_consts_once = PTHREAD_ONCE_INIT;
static _Atomic int g_bridge_active = 0;

static void init_pion_consts_once(void) {
#ifndef PION_CORE_IN_PION_APP
    pion_pkg_0L21_core_uruntime_udirect_init_consts();
    pion_sql_native_install();
#endif
}

static int64_t bridge_on_wake(void *user_ctx) {
    (void)user_ctx;
    if (!atomic_load(&g_bridge_active)) {
        return -1;
    }
    return pion_core_runtime_on_wake();
}

static void bridge_on_shell_wake(void *ctx) {
    (void)ctx;
    if (!atomic_load(&g_bridge_active)) {
        return;
    }
    mb_core_wake();
}

static void bridge_on_shell_say(
    void *ctx,
    const uint8_t *json,
    size_t json_len,
    const uint8_t *bytes,
    size_t bytes_len) {
    (void)ctx;
    if (!atomic_load(&g_bridge_active)) {
        return;
    }
    (void)mb_core_emit((const char *)json, json_len, bytes, bytes_len);
}

static uint8_t bridge_on_shell_media(
    void *ctx,
    uint64_t call,
    uint8_t kind,
    uint8_t key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t bytes_len) {
    (void)ctx;
    if (!atomic_load(&g_bridge_active)) {
        return 0;
    }
    return mb_core_deliver_media(call, (int)kind, (int)key, seq, ts, bytes, bytes_len) ? 1 : 0;
}

static void bridge_on_start(const char *data_dir, const char *cloud_origin, int beta, void *user_ctx) {
    (void)user_ctx;
    (void)pthread_once(&g_pion_consts_once, init_pion_consts_once);
    atomic_store(&g_bridge_active, 1);
    int64_t dlen = data_dir != NULL ? (int64_t)strlen(data_dir) : 0;
    int64_t clen = cloud_origin != NULL ? (int64_t)strlen(cloud_origin) : 0;
    const char *dp_url = getenv("DROPPASS_SYNC_URL");
    const char *dp_vault = getenv("DROPPASS_VAULT_ID");
    const char *dp_bearer = getenv("DROPPASS_BEARER_TOKEN");
    if (dp_url != NULL && dp_url[0] != '\0') {
        pion_core_runtime_set_droppass_config(
            dp_url,
            (int64_t)strlen(dp_url),
            dp_vault != NULL ? dp_vault : "",
            dp_vault != NULL ? (int64_t)strlen(dp_vault) : 0,
            dp_bearer != NULL ? dp_bearer : "",
            dp_bearer != NULL ? (int64_t)strlen(dp_bearer) : 0);
    } else {
        pion_core_runtime_set_droppass_config("", 0, "", 0, "", 0);
    }
    int32_t ok = mb_core_started_for_push()
        ? pion_core_runtime_start_mode(data_dir, dlen, cloud_origin, clen, (int32_t)beta, 1)
        : pion_core_runtime_start(data_dir, dlen, cloud_origin, clen, (int32_t)beta);
    if (ok != 0) {
        bsh_on_wake(bridge_on_shell_wake, NULL);
        bsh_on_say(bridge_on_shell_say, NULL);
        bsh_on_media(bridge_on_shell_media, NULL);
        mb_core_wake();
    }
}

static void bridge_on_send(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *user_ctx) {
    (void)user_ctx;
    pion_core_runtime_send(json, (int64_t)len, bytes, (int64_t)blen);
}

static void bridge_on_stop(void *user_ctx) {
    (void)user_ctx;
    atomic_store(&g_bridge_active, 0);
    bsh_on_media(NULL, NULL);
    bsh_on_say(NULL, NULL);
    bsh_on_wake(NULL, NULL);
    pion_core_runtime_set_droppass_config("", 0, "", 0, "", 0);
    pion_core_runtime_stop();
}

static int bridge_on_screen_ack(double call, double ts, void *user_ctx) {
    (void)user_ctx;
    return (int)bsh_screen_ack(call, ts);
}

static int bridge_on_screen_ack_wait(double call, double ts, uint32_t wait_us, void *user_ctx) {
    (void)user_ctx;
    return (int)bsh_screen_ack_wait(call, ts, wait_us);
}

static int bridge_on_screen_input(double call, const uint8_t *json, size_t len, void *user_ctx) {
    (void)user_ctx;
    return (int)bsh_screen_input(call, json, len);
}

void mb_core_attach_pion_runtime(void) {
    mb_core_driver_t drv = {
        bridge_on_start,
        bridge_on_send,
        bridge_on_stop,
        bridge_on_screen_ack,
        bridge_on_screen_input,
        NULL,
    };
    mb_core_register_driver(&drv);
    mb_core_register_screen_ack_wait(bridge_on_screen_ack_wait, NULL);
    mb_core_register_wake(bridge_on_wake, NULL);
    // The core's thread keeps its freed memory until it trims itself: it does as it goes to sleep after work, wholly
    // at most every 30 s (`core_pion.c` `mb_core_register_trim`).
    mb_core_register_trim(pion_rt_trim_thread, pion_rt_trim);
}

// ── E2E driver host hooks ──
// Production builds always return fixed safe constants (zero STILLFAIL_E2E_* env reads).
// E2E builds compile this unit with -DPION_CORE_E2E_HOOKS and link core_secure_e2e.c.
#ifndef PION_CORE_E2E_HOOKS
int32_t pion_core_e2e_device_mode(void) { return 0; }
int32_t pion_core_e2e_handover_auto(void) { return 0; }
int32_t pion_core_e2e_handover_by_tests(void) { return 0; }
int32_t pion_core_e2e_trace_requests(void) { return 0; }
int32_t pion_core_e2e_use_mesh(void) { return 0; }
// The Hub's stream head / keepalive / probe grace timers in ms (`which` 0, 1, 2) a test shortens; 0 keeps the
// production one (`hub_wire.pion` `HubClientPool::set_timeouts`).
int32_t pion_core_e2e_hub_timeout_ms(int32_t which) {
    (void)which;
    return 0;
}
int32_t pion_core_e2e_trace_export_ms(void) { return 0; }
void pion_core_e2e_emit_trace_line(const char *line, int64_t len) {
    (void)line;
    (void)len;
}
#endif
