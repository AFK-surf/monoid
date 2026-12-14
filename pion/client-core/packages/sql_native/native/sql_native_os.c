// What `sql_native` needs of the system beside SQLite (`station_sqlite.c`): the databases' directory made, a database's
// files removed, how long an account's database is waited for as it opens (client/shell/src/sql.rs `open_wait`), a
// monotonic clock, and whether a column's text is valid UTF-8 (its fast path past a lossy decode).

#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L // clock_gettime under -std=c11
#endif

#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <direct.h>
#include <io.h>
#include <windows.h>
#else
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#endif

static int make_one(const char *path) {
#ifdef _WIN32
    if (_mkdir(path) == 0 || errno == EEXIST) {
        return 0;
    }
#else
    if (mkdir(path, 0777) == 0 || errno == EEXIST) {
        return 0;
    }
#endif
    return errno != 0 ? errno : EIO;
}

static int is_sep(char c) {
#ifdef _WIN32
    return c == '/' || c == '\\';
#else
    return c == '/';
#endif
}

// `path` and every directory above it made where they are not (`std::fs::create_dir_all`): 0, or the error number.
int32_t sqn_mkdir_p(const char *path) {
    if (path == NULL || path[0] == '\0') {
        return EINVAL;
    }
    size_t n = strlen(path);
    char *buf = (char *)malloc(n + 1);
    if (buf == NULL) {
        return ENOMEM;
    }
    memcpy(buf, path, n + 1);
    for (size_t i = 1; i < n; i++) {
        if (is_sep(buf[i]) && !is_sep(buf[i - 1])) {
#ifdef _WIN32
            // ("C:" alone is a drive, not a directory to make)
            if (i == 2 && buf[1] == ':') {
                continue;
            }
#endif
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
    if (_unlink(path) == 0 || errno == ENOENT) {
        return 0;
    }
#else
    if (unlink(path) == 0 || errno == ENOENT) {
        return 0;
    }
#endif
    return errno != 0 ? errno : EIO;
}

// How long (ms) an account's database is waited for as it opens: none in a window of the app's own (`MBUI_WINDOW`
// set), which holds them all as long as it runs; else as long as a statement waits.
int32_t sqn_open_wait_ms(void) {
    const char *w = getenv("MBUI_WINDOW");
    return w != NULL && w[0] != '\0' ? 0 : 5000;
}

// The monotonic clock in microseconds.
int64_t sqn_mono_us(void) {
#ifdef _WIN32
    static LARGE_INTEGER freq;
    LARGE_INTEGER now;
    if (freq.QuadPart == 0) {
        QueryPerformanceFrequency(&freq);
    }
    QueryPerformanceCounter(&now);
    return (int64_t)((now.QuadPart / freq.QuadPart) * 1000000 + ((now.QuadPart % freq.QuadPart) * 1000000) / freq.QuadPart);
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + (int64_t)ts.tv_nsec / 1000;
#endif
}

// Whether `len` bytes at `p` are well-formed UTF-8 (RFC 3629: no overlong forms, surrogates or code points past
// U+10FFFF), so they are taken as they are, never decoded with replacements.
int32_t sqn_utf8_valid(const uint8_t *p, int64_t len) {
    if (p == NULL) {
        return len <= 0;
    }
    int64_t i = 0;
    while (i < len) {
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
