// What `sql_native` needs of the system beside SQLite (`station_sqlite.c`): the databases' directory made, a database's
// files removed, how long an account's database is waited for as it opens, Windows' exclusive cross-process `<path>-lock`
// handle beside `win32` VFS, and whether a column's text is valid UTF-8 (its fast path past a lossy decode). Paths are
// UTF-8; on Windows each is taken as UTF-16 (`_wmkdir`, `_wunlink`, `CreateFileW`), so a directory under a name in any
// script is the one SQLite opens.

#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <direct.h>
#include <io.h>
#include <windows.h>
#else
#include <unistd.h>
#endif

#ifdef _WIN32
// `path` (UTF-8) as UTF-16 in a buffer of the caller's to free; NULL where it is not UTF-8 or memory runs out.
static wchar_t *wide_of(const char *path) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (n <= 0) {
        return NULL;
    }
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (w != NULL && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, w, n) <= 0) {
        free(w);
        return NULL;
    }
    return w;
}
#endif

// A failed sample must not look like a file that shrank to zero.
int64_t sqn_file_size(const char *path) {
    if (path == NULL) return -1;
#ifdef _WIN32
    struct _stat64 st;
    wchar_t *w = wide_of(path);
    if (w == NULL) return -1;
    int rc = _wstat64(w, &st);
    free(w);
#else
    struct stat st;
    int rc = stat(path, &st);
#endif
    return rc == 0 ? (int64_t)st.st_size : -1;
}

static int make_one(const char *path) {
#ifdef _WIN32
    wchar_t *w = wide_of(path);
    if (w == NULL) {
        return EINVAL;
    }
    int rc = _wmkdir(w) == 0 || errno == EEXIST ? 0 : (errno != 0 ? errno : EIO);
    free(w);
    return rc;
#else
    if (mkdir(path, 0777) == 0 || errno == EEXIST) {
        return 0;
    }
    return errno != 0 ? errno : EIO;
#endif
}

static int is_sep(char c) {
#ifdef _WIN32
    return c == '/' || c == '\\';
#else
    return c == '/';
#endif
}

#ifdef _WIN32
// After the segments of `p` from `at` on (each ended by a separator, or the end): where the next begins.
static size_t past_segments(const char *p, size_t n, size_t at, int segments) {
    while (segments-- > 0) {
        while (at < n && !is_sep(p[at])) {
            at++;
        }
        if (at < n) {
            at++;
        }
    }
    return at;
}
#endif

// How much of `path` is its root, never a directory to make: on Windows a drive (`C:`), a UNC share
// (`\\server\share\`), or either behind the long-path prefix (`\\?\C:\`, `\\?\UNC\server\share\`); elsewhere none.
static size_t root_of(const char *p, size_t n) {
#ifdef _WIN32
    size_t at = 0;
    if (n >= 4 && is_sep(p[0]) && is_sep(p[1]) && (p[2] == '?' || p[2] == '.') && is_sep(p[3])) {
        at = 4;
        if (n - at >= 4 && (p[at] == 'U' || p[at] == 'u') && (p[at + 1] == 'N' || p[at + 1] == 'n') &&
            (p[at + 2] == 'C' || p[at + 2] == 'c') && is_sep(p[at + 3])) {
            return past_segments(p, n, at + 4, 2);
        }
    } else if (n >= 2 && is_sep(p[0]) && is_sep(p[1])) {
        return past_segments(p, n, 2, 2);
    }
    if (n - at >= 2 && p[at + 1] == ':') {
        return at + 2;
    }
    return at;
#else
    (void)p;
    (void)n;
    return 0;
#endif
}

// `path` and every directory above it made where they are not (`std::fs::create_dir_all`), its root (`root_of`) never
// asked for: 0, or the error number.
int32_t sqn_mkdir_p(const char *path) {
    if (path == NULL || path[0] == '\0') {
        return EINVAL;
    }
    size_t n = strlen(path);
    size_t root = root_of(path, n);
    if (root >= n) {
        return 0;
    }
    char *buf = (char *)malloc(n + 1);
    if (buf == NULL) {
        return ENOMEM;
    }
    memcpy(buf, path, n + 1);
    for (size_t i = root + 1; i < n; i++) {
        if (is_sep(buf[i]) && !is_sep(buf[i - 1])) {
            buf[i] = '\0';
            int rc = make_one(buf);
            buf[i] = path[i];
            if (rc != 0) {
                free(buf);
                return rc;
            }
        }
    }
    int rc = is_sep(buf[n - 1]) ? 0 : make_one(buf);
    free(buf);
    return rc;
}

// `path` removed: 0 where it is gone or was never there, else the error number.
int32_t sqn_unlink_if_exists(const char *path) {
    if (path == NULL) {
        return EINVAL;
    }
#ifdef _WIN32
    wchar_t *w = wide_of(path);
    if (w == NULL) {
        return EINVAL;
    }
    int rc = _wunlink(w) == 0 || errno == ENOENT ? 0 : (errno != 0 ? errno : EIO);
    free(w);
    return rc;
#else
    if (unlink(path) == 0 || errno == ENOENT) {
        return 0;
    }
    return errno != 0 ? errno : EIO;
#endif
}

// How long (ms) an account's database is waited for as it opens: none in a window of the app's own (`INVAR_WINDOW`
// set), which holds them all as long as it runs; else as long as a statement waits.
int32_t sqn_open_wait_ms(void) {
#ifdef _WIN32
    wchar_t w[2];
    return GetEnvironmentVariableW(L"INVAR_WINDOW", w, 2) > 0 ? 0 : 5000;
#else
    const char *w = getenv("INVAR_WINDOW");
    return w != NULL && w[0] != '\0' ? 0 : 5000;
#endif
}

#ifdef _WIN32
// Whether UTF-8 `path` names a UNC share (`\\server\...`, `//server/...`, `\\?\UNC\...`, `\\.\UNC\...`) or a drive
// mapped to a remote volume (`GetDriveTypeW(...) == DRIVE_REMOTE`). Used to keep `locking_mode = NORMAL` + `-shm`
// off SMB / redirected Roaming folders.
static int sqn_win_is_remote_path(const char *path) {
    if (path == NULL || path[0] == '\0') {
        return 0;
    }
    size_t n = strlen(path);
    size_t at = 0;
    if (n >= 4 && is_sep(path[0]) && is_sep(path[1]) && (path[2] == '?' || path[2] == '.') && is_sep(path[3])) {
        at = 4;
        if (n - at >= 4 && (path[at] == 'U' || path[at] == 'u') && (path[at + 1] == 'N' || path[at + 1] == 'n') &&
            (path[at + 2] == 'C' || path[at + 2] == 'c') && is_sep(path[at + 3])) {
            return 1;
        }
    } else if (n >= 2 && is_sep(path[0]) && is_sep(path[1])) {
        return 1;
    }
    if (n - at >= 2 && ((path[at] >= 'A' && path[at] <= 'Z') || (path[at] >= 'a' && path[at] <= 'z')) &&
        path[at + 1] == ':') {
        wchar_t root[4] = {(wchar_t)(unsigned char)path[at], L':', L'\\', L'\0'};
        return GetDriveTypeW(root) == DRIVE_REMOTE;
    }
    return 0;
}

// Whether an opened file handle resides on a remote protocol (covers junctions and symlinks pointing to SMB shares).
static int sqn_win_is_remote_handle(HANDLE h) {
    FILE_REMOTE_PROTOCOL_INFO rpi;
    memset(&rpi, 0, sizeof rpi);
    return GetFileInformationByHandleEx(h, FileRemoteProtocolInfo, &rpi, sizeof rpi) && rpi.Protocol != 0;
}
#endif

// Exclusive cross-process lock beside a Windows database (`<path>-lock`): keeps another process (such as an
// `INVAR_WINDOW` child) out while the core and WAL worker connections inside this process share the `win32` VFS under
// `locking_mode = NORMAL`. Returns a handle (> 0) when held, 0 when busy past `wait_ms`, or -1 on remote volumes or
// other OS errors (caller falls back to SQLite `EXCLUSIVE`). On Unix, `unix-excl` enforces this inside SQLite, so this
// returns 1.
int64_t sqn_win_lock_open(const char *path, int32_t wait_ms) {
#ifdef _WIN32
    if (path == NULL || path[0] == '\0' || sqn_win_is_remote_path(path)) {
        return -1;
    }
    size_t n = strlen(path);
    char *lock_path = (char *)malloc(n + 6);
    if (lock_path == NULL) {
        return -1;
    }
    memcpy(lock_path, path, n);
    memcpy(lock_path + n, "-lock", 6);
    wchar_t *wlock = wide_of(lock_path);
    free(lock_path);
    if (wlock == NULL) {
        return -1;
    }
    uint64_t t0 = GetTickCount64();
    for (;;) {
        HANDLE h = CreateFileW(
            wlock,
            GENERIC_WRITE,
            0, // dwShareMode = 0: exclusive across processes; released by the kernel on exit or crash
            NULL,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_HIDDEN,
            NULL);
        if (h != INVALID_HANDLE_VALUE) {
            free(wlock);
            if (sqn_win_is_remote_handle(h)) {
                CloseHandle(h);
                return -1;
            }
            return (int64_t)(uintptr_t)h;
        }
        DWORD err = GetLastError();
        if (err != ERROR_SHARING_VIOLATION && err != ERROR_LOCK_VIOLATION) {
            free(wlock);
            return -1;
        }
        if (wait_ms <= 0 || GetTickCount64() - t0 >= (uint64_t)wait_ms) {
            free(wlock);
            return 0;
        }
        Sleep(10);
    }
#else
    (void)path;
    (void)wait_ms;
    return 1;
#endif
}

void sqn_win_lock_close(int64_t h) {
#ifdef _WIN32
    if (h > 0) {
        CloseHandle((HANDLE)(uintptr_t)h);
    }
#else
    (void)h;
#endif
}

// Whether `len` bytes at `p` are well-formed UTF-8 (RFC 3629: no overlong forms, surrogates or code points past
// U+10FFFF), so they are taken as they are, never decoded with replacements. ASCII is passed over eight bytes at a time
// (a word read with `memcpy`: no alignment or aliasing assumed), a word with any high bit read a byte at a time.
int32_t sqn_utf8_valid(const uint8_t *p, int64_t len) {
    if (p == NULL) {
        return len <= 0;
    }
    int64_t i = 0;
    while (i < len) {
        if (len - i >= 8) {
            uint64_t w;
            memcpy(&w, p + i, 8);
            if ((w & UINT64_C(0x8080808080808080)) == 0) {
                i += 8;
                continue;
            }
        }
        uint8_t c = p[i];
        if (c < 0x80) {
            i++;
            continue;
        }
        int need;
        uint8_t lo = 0x80, hi = 0xBF;
        if (c >= 0xC2 && c <= 0xDF) {
            need = 1;
        } else if (c >= 0xE0 && c <= 0xEF) {
            need = 2;
            if (c == 0xE0) {
                lo = 0xA0;
            } else if (c == 0xED) {
                hi = 0x9F;
            }
        } else if (c >= 0xF0 && c <= 0xF4) {
            need = 3;
            if (c == 0xF0) {
                lo = 0x90;
            } else if (c == 0xF4) {
                hi = 0x8F;
            }
        } else {
            return 0;
        }
        if (len - i <= need) {
            return 0;
        }
        if (p[i + 1] < lo || p[i + 1] > hi) {
            return 0;
        }
        for (int k = 2; k <= need; k++) {
            if ((p[i + k] & 0xC0) != 0x80) {
                return 0;
            }
        }
        i += need + 1;
    }
    return 1;
}
