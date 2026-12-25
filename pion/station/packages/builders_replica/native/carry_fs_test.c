// Unit tests for `carry_fs.c` (plain -Wall -Wextra -Werror, -DNDEBUG, ASan+UBSan, TSan).
// Verifies sfc_open/sfc_write/sfc_close (trunc + append + binary NUL + empty),
// sfc_utimes (sub-second precision), sfc_nlink, sfc_link (0/2 error codes),
// sfc_denied vs sfc_missing (follow=0/1, dangling symlink), sfc_dir_missing, sfc_dir_readable, sfc_lstat, sfc_listing,
// sfc_listing_stat (each field against sfc_lstat_floor's, more entries than one bulk batch, a directory read but not searched,
// a file compressed on APFS), sfc_open_read_reg + sfc_pread (no link followed, the file opened read whatever takes its name),
// sfc_write_atomic_fsync (empty, large, over a file, from threads at once leaving no temporary file, failing in a
// directory not there leaving nothing) and sfc_sync_dir (-1 for a directory it cannot open).

#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif

#include "carry_fs.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define REQUIRE(cond)                                                          \
    do {                                                                       \
        if (!(cond)) {                                                         \
            fprintf(stderr, "carry_fs_test FAIL at %s:%d: %s\n", __FILE__,     \
                    __LINE__, #cond);                                          \
            exit(1);                                                           \
        }                                                                      \
    } while (0)

#ifndef _WIN32
#include <dirent.h>
#include <fcntl.h>
#include <errno.h>
#include <pthread.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/xattr.h>
#endif

#ifndef _WIN32
// What one `sfc_listing_stat` record says.
typedef struct {
    char kind;
    int has;
    double st[3];
    char name[256];
} rec_t;

// The record at `*at` of `buf` (`n` bytes), `*at` moved past it; 0 where it does not fit.
static int rec_at(const uint8_t *buf, int64_t n, int64_t *at, rec_t *out) {
    int64_t i = *at;
    if (i + 2 > n) return 0;
    out->kind = (char)buf[i];
    out->has = buf[i + 1];
    i += 2;
    if (out->has != 0 && out->has != 1) return 0;
    if (out->has) {
        if (i + 24 > n) return 0;
        memcpy(out->st, buf + i, 24);
        i += 24;
    }
    if (i + 4 > n) return 0;
    uint32_t len = (uint32_t)buf[i] | ((uint32_t)buf[i + 1] << 8) | ((uint32_t)buf[i + 2] << 16) | ((uint32_t)buf[i + 3] << 24);
    i += 4;
    if (len == 0 || len >= sizeof(out->name) || i + (int64_t)len > n) return 0;
    memcpy(out->name, buf + i, len);
    out->name[len] = 0;
    REQUIRE(memchr(out->name, 0, len) == NULL);
    *at = i + len;
    return 1;
}

// Every record of `dir`'s listing against `sfc_lstat_floor` of its path: the same kind, and for a stat said the very same
// size, whole mode and mtime. How many entries, and how many of them regular files with a stat said (`*stated`).
static int check_listing_stat(const char *dir, int *stated) {
    int64_t n = -9;
    uint8_t *buf = sfc_listing_stat(dir, &n);
    REQUIRE(buf != NULL && n >= 0);
    int entries = 0;
    *stated = 0;
    int64_t at = 0;
    while (at < n) {
        rec_t r;
        REQUIRE(rec_at(buf, n, &at, &r));
        REQUIRE(strcmp(r.name, ".") != 0 && strcmp(r.name, "..") != 0);
        char path[1024];
        snprintf(path, sizeof(path), "%s/%s", dir, r.name);
        double out[3];
        int32_t k = sfc_lstat_floor(path, out);
        char want = k == 1 ? 'f' : k == 2 ? 'd' : k == 3 ? 'l' : k == 4 ? 'o' : '?';
        if (k > 0) REQUIRE(r.kind == want);
        if (r.has) {
            REQUIRE(r.kind == 'f' && k == 1);
            REQUIRE(r.st[0] == out[0]);
            REQUIRE(r.st[1] == out[1]);
            REQUIRE(r.st[2] == out[2]);
            (*stated)++;
        }
        entries++;
    }
    REQUIRE(at == n);
    // The same names and kinds as sfc_listing says.
    int64_t m = 0;
    uint8_t *plain = sfc_listing(dir, &m);
    REQUIRE(plain != NULL);
    int plain_entries = 0;
    for (int64_t i = 0; i < m;) {
        const char *name = (const char *)plain + i + 1;
        int found = 0;
        int64_t j = 0;
        while (j < n) {
            rec_t r;
            REQUIRE(rec_at(buf, n, &j, &r));
            if (strcmp(r.name, name) == 0) found += r.kind == (char)plain[i];
        }
        REQUIRE(found == 1);
        plain_entries++;
        i += 1 + (int64_t)strlen(name) + 1;
    }
    REQUIRE(plain_entries == entries);
    sfc_free(plain);
    sfc_free(buf);
    return entries;
}
#endif

#ifndef _WIN32
// How many entries `dir` holds (not `.` and `..`).
static int entries_in(const char *dir) {
    DIR *d = opendir(dir);
    REQUIRE(d != NULL);
    int n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") != 0 && strcmp(e->d_name, "..") != 0) n++;
    }
    closedir(d);
    return n;
}

// Whether the file at `path` holds exactly `len` bytes of `want`.
static int holds(const char *path, const uint8_t *want, size_t len) {
    FILE *f = fopen(path, "rb");
    if (f == NULL) return 0;
    uint8_t *got = (uint8_t *)malloc(len + 1);
    REQUIRE(got != NULL);
    size_t n = fread(got, 1, len + 1, f);
    fclose(f);
    int same = n == len && (len == 0 || memcmp(got, want, len) == 0);
    free(got);
    return same;
}

typedef struct {
    const char *path;
    uint8_t fill;
} atomic_writer_t;

#define ATOMIC_BYTES 4096

static void *atomic_writer(void *arg) {
    atomic_writer_t *w = (atomic_writer_t *)arg;
    uint8_t buf[ATOMIC_BYTES];
    memset(buf, w->fill, sizeof buf);
    for (int i = 0; i < 25; i++) REQUIRE(sfc_write_atomic_fsync(w->path, buf, sizeof buf, 0644) == 0);
    return NULL;
}

static void test_write_atomic_fsync(const char *root) {
    char dir[512];
    char p[600];
    snprintf(dir, sizeof dir, "%s/atomic", root);
    REQUIRE(mkdir(dir, 0755) == 0);
    snprintf(p, sizeof p, "%s/leaf", dir);

    // Empty.
    REQUIRE(sfc_write_atomic_fsync(p, NULL, 0, 0644) == 0);
    REQUIRE(holds(p, (const uint8_t *)"", 0));
    struct stat st;
    REQUIRE(lstat(p, &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & 0777) == 0644);

    // Large (past one write's usual reach), over the file there.
    size_t big = (size_t)9 * 1024 * 1024 + 17;
    uint8_t *data = (uint8_t *)malloc(big);
    REQUIRE(data != NULL);
    for (size_t i = 0; i < big; i++) data[i] = (uint8_t)(i * 31 + 7);
    REQUIRE(sfc_write_atomic_fsync(p, data, (int64_t)big, 0600) == 0);
    REQUIRE(holds(p, data, big));
    REQUIRE(lstat(p, &st) == 0 && (st.st_mode & 0777) == 0600);
    // Over it again, shorter: nothing of the longer is left.
    REQUIRE(sfc_write_atomic_fsync(p, (const uint8_t *)"abc", 3, 0644) == 0);
    REQUIRE(holds(p, (const uint8_t *)"abc", 3));
    free(data);
    REQUIRE(entries_in(dir) == 1);
    REQUIRE(sfc_sync_dir(dir) == 0);

    // Threads writing one path at once: each write whole, no temporary file left.
    pthread_t th[4];
    atomic_writer_t ws[4];
    for (int i = 0; i < 4; i++) {
        ws[i].path = p;
        ws[i].fill = (uint8_t)('a' + i);
        REQUIRE(pthread_create(&th[i], NULL, atomic_writer, &ws[i]) == 0);
    }
    for (int i = 0; i < 4; i++) REQUIRE(pthread_join(th[i], NULL) == 0);
    REQUIRE(entries_in(dir) == 1);
    uint8_t first = 0;
    {
        FILE *f = fopen(p, "rb");
        REQUIRE(f != NULL && fread(&first, 1, 1, f) == 1);
        fclose(f);
    }
    REQUIRE(first >= 'a' && first <= 'd');
    uint8_t want[ATOMIC_BYTES];
    memset(want, first, sizeof want);
    REQUIRE(holds(p, want, sizeof want));

    // A directory not there: -1, nothing made; nor where the path names a directory.
    char gone[700];
    snprintf(gone, sizeof gone, "%s/nope/leaf", dir);
    REQUIRE(sfc_write_atomic_fsync(gone, (const uint8_t *)"x", 1, 0644) == -1);
    char sub[700];
    snprintf(sub, sizeof sub, "%s/sub", dir);
    REQUIRE(mkdir(sub, 0755) == 0);
    REQUIRE(sfc_write_atomic_fsync(sub, (const uint8_t *)"x", 1, 0644) == -1);
    REQUIRE(entries_in(dir) == 2);
    REQUIRE(entries_in(sub) == 0);
    REQUIRE(sfc_write_atomic_fsync(NULL, (const uint8_t *)"x", 1, 0644) == -1);
    REQUIRE(sfc_write_atomic_fsync(p, NULL, 1, 0644) == -1);
    REQUIRE(sfc_write_atomic_fsync(p, (const uint8_t *)"x", -1, 0644) == -1);
    REQUIRE(holds(p, want, sizeof want));

    // sfc_sync_dir: a directory synced; nothing there or a file: -1.
    REQUIRE(sfc_sync_dir(sub) == 0);
    char nodir[700];
    snprintf(nodir, sizeof nodir, "%s/nodir", dir);
    REQUIRE(sfc_sync_dir(nodir) == -1);
    REQUIRE(sfc_sync_dir(p) == -1);
    REQUIRE(sfc_sync_dir(NULL) == -1);
    // A directory that cannot be opened (EACCES): never taken as synced.
    if (geteuid() != 0) {
        REQUIRE(chmod(sub, 0) == 0);
        REQUIRE(sfc_sync_dir(sub) == -1);
        REQUIRE(chmod(sub, 0755) == 0);
    }

    REQUIRE(rmdir(sub) == 0);
    REQUIRE(unlink(p) == 0);
    REQUIRE(rmdir(dir) == 0);
    printf("carry_fs_test: sfc_write_atomic_fsync and sfc_sync_dir\n");
}
#endif

int main(void) {
    char tmpl[] = "/tmp/sfc_fs_test_XXXXXX";
    char *root = mkdtemp(tmpl);
    REQUIRE(root != NULL);

    char p_file[512];
    char p_link[512];
    char p_dangling[512];
    char p_sub[512];
    char p_missing[512];
    char p_noaccess_file[512];
    char p_noaccess_dir[512];

    snprintf(p_file, sizeof(p_file), "%s/data.bin", root);
    snprintf(p_link, sizeof(p_link), "%s/data.link", root);
    snprintf(p_dangling, sizeof(p_dangling), "%s/dangling", root);
    snprintf(p_sub, sizeof(p_sub), "%s/sub", root);
    snprintf(p_missing, sizeof(p_missing), "%s/missing", root);
    snprintf(p_noaccess_file, sizeof(p_noaccess_file), "%s/secret.txt", root);
    snprintf(p_noaccess_dir, sizeof(p_noaccess_dir), "%s/secret_dir", root);

    // Set an old mtime before each entry change, even on a coarse clock.
    int64_t a[8] = {0}, b[8] = {0};
    REQUIRE(sfc_dir_stamp(NULL, a) == 0);
    REQUIRE(sfc_dir_stamp(root, NULL) == 0);
    REQUIRE(sfc_dir_stamp(p_missing, a) == 0 && memcmp(a, b, sizeof(a)) == 0);
    REQUIRE(sfc_utimes(root, 1000000000.0) == 0);
    REQUIRE(sfc_dir_stamp(root, a) == 1 && a[3] == 1000000000 && a[7] > a[3]);
    REQUIRE(sfc_close(sfc_open(p_file, 0)) == 0);
    REQUIRE(sfc_dir_stamp(p_file, b) == 0);
    REQUIRE(sfc_dir_stamp(root, b) == 1 && memcmp(a, b, 7 * sizeof(*a)) != 0);
    REQUIRE(sfc_utimes(root, 1000000000.0) == 0);
    REQUIRE(sfc_dir_stamp(root, a) == 1);
    REQUIRE(rename(p_file, p_link) == 0);
    REQUIRE(sfc_dir_stamp(root, b) == 1 && memcmp(a, b, 7 * sizeof(*a)) != 0);
    REQUIRE(sfc_utimes(root, 1000000000.0) == 0);
    REQUIRE(sfc_dir_stamp(root, a) == 1);
    REQUIRE(unlink(p_link) == 0);
    REQUIRE(sfc_dir_stamp(root, b) == 1 && memcmp(a, b, 7 * sizeof(*a)) != 0);
    REQUIRE(mkdir(p_sub, 0700) == 0 && symlink(p_sub, p_link) == 0);
    REQUIRE(sfc_dir_stamp(p_link, a) == 0 && unlink(p_link) == 0);
    REQUIRE(sfc_dir_stamp(p_sub, a) == 1);
    REQUIRE(chmod(p_sub, 0755) == 0);
    REQUIRE(sfc_dir_stamp(p_sub, b) == 1 && a[2] != b[2]);
    REQUIRE(sfc_utimes(p_sub, 1000000000.0) == 0);
    REQUIRE(sfc_dir_stamp(p_sub, a) == 1 && a[3] != b[3]);
    REQUIRE(mkdir(p_link, 0700) == 0 && rename(p_link, p_sub) == 0);
    REQUIRE(sfc_dir_stamp(p_sub, b) == 1 && a[1] != b[1]);
    REQUIRE(rmdir(p_sub) == 0);

    // 1. sfc_open / sfc_write / sfc_close: binary NUL, append, truncate, empty write.
    const uint8_t part1[] = {'A', 0x00, 'B', '\n'};
    const uint8_t part2[] = {'C', 'D'};
    int32_t fd = sfc_open(p_file, 0);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part1, (int64_t)sizeof(part1)) == 0);
    REQUIRE(sfc_write(fd, NULL, 0) == 0);
    REQUIRE(sfc_write(fd, NULL, 4) == -1);
    REQUIRE(sfc_write(fd, part1, -1) == -1);
    REQUIRE(sfc_close(fd) == 0);

    fd = sfc_open(p_file, 1);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part2, (int64_t)sizeof(part2)) == 0);
    REQUIRE(sfc_close(fd) == 0);

    FILE *f = fopen(p_file, "rb");
    REQUIRE(f != NULL);
    uint8_t buf[16] = {0};
    size_t got = fread(buf, 1, sizeof(buf), f);
    REQUIRE(fclose(f) == 0);
    REQUIRE(got == 6);
    REQUIRE(buf[0] == 'A' && buf[1] == 0x00 && buf[2] == 'B' && buf[3] == '\n' && buf[4] == 'C' && buf[5] == 'D');

    // Truncate overwrites.
    fd = sfc_open(p_file, 0);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part2, (int64_t)sizeof(part2)) == 0);
    REQUIRE(sfc_close(fd) == 0);
    struct stat st;
    REQUIRE(lstat(p_file, &st) == 0);
    REQUIRE(st.st_size == 2);

    // 2. sfc_utimes: sub-second precision (both seconds and nanoseconds).
    REQUIRE(sfc_utimes(p_file, 1700000123.456) == 0);
    REQUIRE(lstat(p_file, &st) == 0);
    REQUIRE((int64_t)st.st_mtime == 1700000123LL);
#if defined(__APPLE__)
    long nsec = st.st_mtimespec.tv_nsec;
#else
    long nsec = st.st_mtim.tv_nsec;
#endif
    REQUIRE(nsec >= 455000000L && nsec <= 457000000L);
    REQUIRE(sfc_utimes(p_missing, 1700000000.0) == -1);

    // 3. sfc_nlink and sfc_link (0 on success, 1 on EPERM/EXDEV fallback, 2 on EEXIST and ENOENT).
    REQUIRE(sfc_nlink(p_file) == 1);
    REQUIRE(sfc_nlink(p_missing) == -1);
    REQUIRE(sfc_link(p_file, p_link) == 0);
    REQUIRE(sfc_nlink(p_file) == 2);
    REQUIRE(sfc_nlink(p_link) == 2);
    REQUIRE(sfc_link(p_file, p_link) == 2); // EEXIST must return 2 (never 1)
    REQUIRE(sfc_link(p_missing, p_link) == 2); // ENOENT must return 2

    // 4. sfc_missing (follow=0 vs follow=1 on dangling symlink).
    REQUIRE(symlink(p_missing, p_dangling) == 0);
    REQUIRE(sfc_missing(p_file, 0) == 0);
    REQUIRE(sfc_missing(p_file, 1) == 0);
    REQUIRE(sfc_missing(p_missing, 0) == 1);
    REQUIRE(sfc_missing(p_missing, 1) == 1);
    REQUIRE(sfc_missing(p_dangling, 0) == 0); // link itself exists
    REQUIRE(sfc_missing(p_dangling, 1) == 1); // target is missing

    // 5. sfc_dir_missing, sfc_dir_readable, and deterministic sfc_link == 1 (EPERM on directory hardlink).
    REQUIRE(mkdir(p_sub, 0755) == 0);
    char p_dir_link[512];
    snprintf(p_dir_link, sizeof(p_dir_link), "%s/sub_hardlink", root);
    REQUIRE(sfc_link(p_sub, p_dir_link) == 1); // EPERM on directory hardlink -> fallback-to-copy (1)
    REQUIRE(sfc_dir_missing(p_sub) == 0);
    REQUIRE(sfc_dir_missing(p_missing) == 1);
    REQUIRE(sfc_dir_missing(p_file) == 1); // regular file is ENOTDIR -> missing as dir
    REQUIRE(sfc_dir_readable(p_sub) == 1);
    REQUIRE(sfc_dir_readable(p_missing) == 1);
    REQUIRE(sfc_dir_readable(p_file) == 1);

    // 6. sfc_denied vs sfc_missing on chmod 0000 (skip if running as root).
    fd = sfc_open(p_noaccess_file, 0);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part2, 2) == 0);
    REQUIRE(sfc_close(fd) == 0);
    REQUIRE(mkdir(p_noaccess_dir, 0755) == 0);

    if (geteuid() != 0) {
        REQUIRE(chmod(p_noaccess_file, 0000) == 0);
        REQUIRE(chmod(p_noaccess_dir, 0000) == 0);
        REQUIRE(sfc_denied(p_noaccess_file, 0) == 1);
        REQUIRE(sfc_denied(p_missing, 0) == 0);
        REQUIRE(sfc_denied(p_noaccess_dir, 1) == 1);
        REQUIRE(sfc_denied(p_missing, 1) == 0);
        REQUIRE(sfc_missing(p_noaccess_file, 0) == 0);
        REQUIRE(sfc_dir_missing(p_noaccess_dir) == 0);
        REQUIRE(sfc_dir_readable(p_noaccess_dir) == 0);
        REQUIRE(chmod(p_noaccess_file, 0644) == 0);
        REQUIRE(chmod(p_noaccess_dir, 0755) == 0);
    }

    // 7. sfc_is_file (regular file, symlink to file, dir, symlink to dir, dangling, missing, NULL).
    char p_file_sym[512];
    char p_dir_sym[512];
    snprintf(p_file_sym, sizeof(p_file_sym), "%s/sym_to_file", root);
    snprintf(p_dir_sym, sizeof(p_dir_sym), "%s/sym_to_dir", root);
    REQUIRE(symlink(p_file, p_file_sym) == 0);
    REQUIRE(symlink(p_sub, p_dir_sym) == 0);
    REQUIRE(sfc_is_file(p_file) == 1);
    REQUIRE(sfc_is_file(p_file_sym) == 1);
    REQUIRE(sfc_is_file(p_sub) == 0);
    REQUIRE(sfc_is_file(p_dir_sym) == 0);
    REQUIRE(sfc_is_file(p_dangling) == 0);
    REQUIRE(sfc_is_file(p_missing) == 0);
    REQUIRE(sfc_is_file(NULL) == 0);
    REQUIRE(unlink(p_file_sym) == 0);
    REQUIRE(unlink(p_dir_sym) == 0);

    // 8. sfc_file_stamp & sfc_file_fnv64 (racy-git stamp, 50ms window, FNV-1a vectors, chmod 000, atomic replace).
    {
        uint8_t stamp1[256] = {0};
        uint8_t stamp2[256] = {0};
        uint64_t h = 0;
        REQUIRE(sfc_file_stamp(p_missing, stamp1, (int32_t)sizeof(stamp1)) == 0);
        REQUIRE(sfc_file_stamp(p_sub, stamp1, (int32_t)sizeof(stamp1)) == -1);
        REQUIRE(sfc_file_stamp(NULL, stamp1, (int32_t)sizeof(stamp1)) == -1);
        REQUIRE(sfc_file_stamp(p_file, NULL, 256) == -1);
        REQUIRE(sfc_file_stamp(p_file, stamp1, 4) == -1);

        char p_fnv[512];
        snprintf(p_fnv, sizeof(p_fnv), "%s/fnv.txt", root);
        fd = sfc_open(p_fnv, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(sfc_file_fnv64(p_fnv, &h) == 0);
        REQUIRE(h == 14695981039346656037ULL);

        const uint8_t foobar[] = {'f', 'o', 'o', 'b', 'a', 'r'};
        fd = sfc_open(p_fnv, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, foobar, 6) == 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(sfc_file_fnv64(p_fnv, &h) == 0);
        REQUIRE(h == 0x85944171f73967e8ULL);
        REQUIRE(sfc_file_fnv64(p_missing, &h) == -1);
        REQUIRE(sfc_file_fnv64(NULL, &h) == -1);
        REQUIRE(sfc_file_fnv64(p_fnv, NULL) == -1);

        int32_t rc1 = sfc_file_stamp(p_fnv, stamp1, (int32_t)sizeof(stamp1));
        REQUIRE(rc1 == 1 || rc1 == 2);
        REQUIRE(strlen((const char *)stamp1) > 10);

        // Atomic replace with equal-length content and preserved mtime must change stamp (ino/ctime).
        char p_fnv_tmp[512];
        snprintf(p_fnv_tmp, sizeof(p_fnv_tmp), "%s/fnv.tmp", root);
        const uint8_t foobaz[] = {'f', 'o', 'o', 'b', 'a', 'z'};
        fd = sfc_open(p_fnv_tmp, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, foobaz, 6) == 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(rename(p_fnv_tmp, p_fnv) == 0);
        int32_t rc2 = sfc_file_stamp(p_fnv, stamp2, (int32_t)sizeof(stamp2));
        REQUIRE(rc2 == 1 || rc2 == 2);
        REQUIRE(strcmp((const char *)stamp1, (const char *)stamp2) != 0);

        if (geteuid() != 0) {
            REQUIRE(chmod(p_fnv, 0000) == 0);
            REQUIRE(sfc_file_stamp(p_fnv, stamp1, (int32_t)sizeof(stamp1)) == -1);
            REQUIRE(sfc_file_fnv64(p_fnv, &h) == -1);
            REQUIRE(chmod(p_fnv, 0644) == 0);
        }
        REQUIRE(unlink(p_fnv) == 0);
    }

    // 8b. Security hardening: O_NOFOLLOW & O_NONBLOCK + fstat(S_ISREG) on sfc_open, sfc_denied, sfc_file_fnv64.
    {
        char p_ext[512];
        char p_sym_open[512];
        char p_sym_fnv[512];
        char p_fifo[512];
        snprintf(p_ext, sizeof(p_ext), "%s/ext_secret.txt", root);
        snprintf(p_sym_open, sizeof(p_sym_open), "%s/sym_open", root);
        snprintf(p_sym_fnv, sizeof(p_sym_fnv), "%s/sym_fnv", root);
        snprintf(p_fifo, sizeof(p_fifo), "%s/test.fifo", root);

        const uint8_t secret[] = {'S', 'E', 'C', 'R', 'E', 'T'};
        fd = sfc_open(p_ext, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, secret, (int64_t)sizeof(secret)) == 0);
        REQUIRE(sfc_close(fd) == 0);

        // sfc_open must refuse to follow a symlink (O_NOFOLLOW) and must leave target untouched.
        REQUIRE(symlink(p_ext, p_sym_open) == 0);
        REQUIRE(sfc_open(p_sym_open, 0) == -1);
        REQUIRE(sfc_open(p_sym_open, 1) == -1);
        FILE *ef = fopen(p_ext, "rb");
        REQUIRE(ef != NULL);
        uint8_t ebuf[16] = {0};
        size_t egot = fread(ebuf, 1, sizeof(ebuf), ef);
        REQUIRE(fclose(ef) == 0);
        REQUIRE(egot == sizeof(secret) && memcmp(ebuf, secret, sizeof(secret)) == 0);

        // sfc_file_fnv64 must refuse symlinks (O_NOFOLLOW) and non-regular files (FIFO without blocking).
        REQUIRE(symlink(p_ext, p_sym_fnv) == 0);
        uint64_t h = 0;
        REQUIRE(sfc_file_fnv64(p_sym_fnv, &h) == -1);
        // sfc_open must refuse FIFO without blocking and reject existing file on append=2 (O_EXCL).
        REQUIRE(mkfifo(p_fifo, 0600) == 0);
        REQUIRE(sfc_open(p_fifo, 0) == -1);
        REQUIRE(sfc_open(p_fifo, 1) == -1);
        REQUIRE(sfc_open(p_ext, 2) == -1);
        REQUIRE(sfc_file_fnv64(p_fifo, &h) == -1);
        // sfc_denied must not block on FIFO and must not follow symlink to chmod 0000 file.
        REQUIRE(sfc_denied(p_fifo, 0) == 0);
        if (geteuid() != 0) {
            REQUIRE(chmod(p_ext, 0000) == 0);
            REQUIRE(sfc_denied(p_sym_fnv, 0) == 0);
            REQUIRE(chmod(p_ext, 0644) == 0);
        }

        // sfc_publish_excl must refuse to overwrite an existing destination (returns 1) and publish when absent (returns 0).
        char p_pub_src[512];
        char p_pub_dst[512];
        snprintf(p_pub_src, sizeof(p_pub_src), "%s/pub_src.tmp", root);
        snprintf(p_pub_dst, sizeof(p_pub_dst), "%s/pub_dst.txt", root);
        fd = sfc_open(p_pub_src, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, secret, (int64_t)sizeof(secret)) == 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(sfc_publish_excl(p_pub_src, p_ext) == 1);
        REQUIRE(sfc_publish_excl(p_pub_src, p_pub_dst) == 0);
        REQUIRE(unlink(p_pub_dst) == 0);

        REQUIRE(unlink(p_fifo) == 0);
        REQUIRE(unlink(p_sym_fnv) == 0);
        REQUIRE(unlink(p_sym_open) == 0);
        REQUIRE(unlink(p_ext) == 0);
    }

    // 9. NULL safety & sfc_open_excl / sfc_fsync.
    REQUIRE(sfc_open(NULL, 0) == -1);
    REQUIRE(sfc_open_excl(NULL, 0600) == -1);
    REQUIRE(sfc_open_excl(p_file, 0600) == -1);
    char p_excl[512];
    snprintf(p_excl, sizeof(p_excl), "%s/excl.bin", root);
    int efd = sfc_open_excl(p_excl, 0600);
    REQUIRE(efd >= 0);
    REQUIRE(sfc_write(efd, (const uint8_t *)"ok", 2) == 0);
    REQUIRE(sfc_fsync(efd) == 0);
    REQUIRE(sfc_close(efd) == 0);
    REQUIRE(sfc_open_excl(p_excl, 0600) == -1);
    unlink(p_excl);

    // 10. sfc_mkdir_excl: creates 0700 dir, fails on existing file/dir without destroying existing entry.
    REQUIRE(sfc_mkdir_excl(NULL) == -1);
    REQUIRE(sfc_mkdir_excl(p_file) == -1);
    REQUIRE(lstat(p_file, &st) == 0 && S_ISREG(st.st_mode));
    char p_stage[512];
    snprintf(p_stage, sizeof(p_stage), "%s/stage-0700", root);
    REQUIRE(sfc_mkdir_excl(p_stage) == 0);
    REQUIRE(lstat(p_stage, &st) == 0 && S_ISDIR(st.st_mode));
    REQUIRE((st.st_mode & 0777) == 0700);
    REQUIRE(sfc_mkdir_excl(p_stage) == -1);
    REQUIRE(lstat(p_stage, &st) == 0 && S_ISDIR(st.st_mode));
    rmdir(p_stage);
    REQUIRE(sfc_utimes(NULL, 0.0) == -1);
    REQUIRE(sfc_nlink(NULL) == -1);
    REQUIRE(sfc_link(NULL, p_link) == 2);
    REQUIRE(sfc_denied(NULL, 0) == 0);
    REQUIRE(sfc_missing(NULL, 0) == 0);
    REQUIRE(sfc_dir_missing(NULL) == 0);
    REQUIRE(sfc_dir_readable(NULL) == 0);

    // 11. sfc_lstat: kinds, size, whole mode and mtime in ms as the shell's fs.lstat says them.
    {
        double out[3];
        REQUIRE(sfc_lstat(NULL, out) == 0);
        REQUIRE(sfc_lstat(p_missing, out) == 0);
        REQUIRE(sfc_lstat(p_file, out) == 1);
        struct stat fst;
        REQUIRE(lstat(p_file, &fst) == 0);
        REQUIRE(out[0] == (double)fst.st_size);
        REQUIRE(out[1] == (double)(uint32_t)fst.st_mode);
#ifdef __APPLE__
        REQUIRE(out[2] == (double)fst.st_mtimespec.tv_sec * 1e3 + (double)fst.st_mtimespec.tv_nsec / 1e6);
#else
        REQUIRE(out[2] == (double)fst.st_mtim.tv_sec * 1e3 + (double)fst.st_mtim.tv_nsec / 1e6);
#endif
        REQUIRE(sfc_lstat(p_link, out) == 1); // a hard link
        REQUIRE(sfc_lstat(p_dangling, out) == 3);
        REQUIRE(sfc_lstat(p_sub, out) == 2);
        // Nothing there (0) apart from not known (-1): a file under a file is not there, one under a directory that
        // may be read but not searched (0444) cannot be told.
        char p_under_file[600];
        snprintf(p_under_file, sizeof(p_under_file), "%s/x", p_file);
        REQUIRE(sfc_lstat(p_under_file, out) == 0);
        char p_locked[512];
        char p_locked_file[600];
        snprintf(p_locked, sizeof(p_locked), "%s/locked", root);
        snprintf(p_locked_file, sizeof(p_locked_file), "%s/c", p_locked);
        REQUIRE(mkdir(p_locked, 0755) == 0);
        int32_t lfd = sfc_open(p_locked_file, 0);
        REQUIRE(lfd >= 0);
        REQUIRE(sfc_close(lfd) == 0);
        REQUIRE(chmod(p_locked, 0444) == 0);
        if (geteuid() != 0) {
            REQUIRE(sfc_lstat(p_locked_file, out) == -1);
            REQUIRE(sfc_missing(p_locked_file, 0) == 0);
        }
        REQUIRE(chmod(p_locked, 0755) == 0);
        REQUIRE(sfc_lstat(p_locked_file, out) == 1);
        REQUIRE(unlink(p_locked_file) == 0);
        REQUIRE(rmdir(p_locked) == 0);
    }

    // 12. sfc_listing: every entry once with its kind (links not followed), none of "." and "..", NULL for no dir.
    {
        int64_t n = 0;
        REQUIRE(sfc_listing(p_missing, &n) == NULL && n == -1);
        REQUIRE(sfc_listing(p_file, &n) == NULL && n == -1);
        REQUIRE(sfc_listing(NULL, &n) == NULL && n == -1);
        uint8_t *buf = sfc_listing(root, &n);
        REQUIRE(buf != NULL && n > 0);
        int seen_file = 0, seen_link = 0, seen_dangling = 0, seen_sub = 0, entries = 0;
        int64_t i = 0;
        while (i < n) {
            char kind = (char)buf[i];
            const char *name = (const char *)buf + i + 1;
            REQUIRE(strcmp(name, ".") != 0 && strcmp(name, "..") != 0);
            if (strcmp(name, "data.bin") == 0) seen_file += kind == 'f';
            if (strcmp(name, "data.link") == 0) seen_link += kind == 'f';
            if (strcmp(name, "dangling") == 0) seen_dangling += kind == 'l';
            if (strcmp(name, "sub") == 0) seen_sub += kind == 'd';
            entries++;
            i += 1 + (int64_t)strlen(name) + 1;
        }
        REQUIRE(i == n);
        REQUIRE(seen_file == 1 && seen_link == 1 && seen_dangling == 1 && seen_sub == 1 && entries >= 4);
        sfc_free(buf);
        char p_bad[512];
        snprintf(p_bad, sizeof(p_bad), "%s/sub/bad\xff", root);
        errno = 0;
        int32_t bfd = sfc_open(p_bad, 0);
        if (bfd < 0 && errno == EILSEQ) {
            // A file system that refuses names not UTF-8 (APFS) cannot hold one to list.
            printf("carry_fs_test: names not UTF-8 refused here, sfc_listing's fallback not checked\n");
        } else {
            REQUIRE(bfd >= 0 && sfc_close(bfd) == 0);
            REQUIRE(sfc_listing(p_sub, &n) == NULL && n == -2);
            REQUIRE(unlink(p_bad) == 0);
        }
        buf = sfc_listing(p_sub, &n);
        REQUIRE(buf != NULL && n == 0);
        sfc_free(buf);
    }

    // 13. sfc_listing_stat: every entry with its kind, each regular file's stat as sfc_lstat_floor says it, none of "." and
    // "..", -1 for no directory, an empty one empty, more entries than one getattrlistbulk batch, a directory that may be
    // read but not searched listed with no stat, a name not UTF-8 left to the caller.
    {
        int64_t n = 0;
        REQUIRE(sfc_listing_stat(p_missing, &n) == NULL && n == -1);
        REQUIRE(sfc_listing_stat(p_file, &n) == NULL && n == -1);
        REQUIRE(sfc_listing_stat(NULL, &n) == NULL && n == -1);
        REQUIRE(sfc_listing_stat(root, NULL) == NULL);
        int stated = 0;
        int entries = check_listing_stat(root, &stated);
        REQUIRE(entries >= 4 && stated >= 2); // data.bin and its hard link data.link at least
        uint8_t *buf = sfc_listing_stat(p_sub, &n);
        REQUIRE(buf != NULL && n == 0);
        sfc_free(buf);

        char p_many[512];
        snprintf(p_many, sizeof(p_many), "%s/many", root);
        REQUIRE(mkdir(p_many, 0755) == 0);
        const int files = 3000;
        char p_entry[700];
        for (int i = 0; i < files; i++) {
            snprintf(p_entry, sizeof(p_entry), "%s/msg-%05d-\xe6\xb6\x88\xe6\x81\xaf.json", p_many, i);
            int32_t mfd = sfc_open(p_entry, 0);
            REQUIRE(mfd >= 0);
            uint8_t body[64];
            memset(body, 'x', sizeof(body));
            REQUIRE(sfc_write(mfd, body, (int64_t)(i % 64)) == 0);
            REQUIRE(sfc_close(mfd) == 0);
            if (i % 7 == 0) REQUIRE(chmod(p_entry, 0600) == 0);
            if (i % 11 == 0) REQUIRE(sfc_utimes(p_entry, 1700000000.123 + i) == 0);
        }
        snprintf(p_entry, sizeof(p_entry), "%s/dir", p_many);
        REQUIRE(mkdir(p_entry, 0700) == 0);
        snprintf(p_entry, sizeof(p_entry), "%s/to-file", p_many);
        REQUIRE(symlink("msg-00001-\xe6\xb6\x88\xe6\x81\xaf.json", p_entry) == 0);
        snprintf(p_entry, sizeof(p_entry), "%s/fifo", p_many);
        REQUIRE(mkfifo(p_entry, 0644) == 0);
        entries = check_listing_stat(p_many, &stated);
        REQUIRE(entries == files + 3);
        REQUIRE(stated == files);

        // Read but not searched (0400): listed whole, no stat said (each lstat then tells why), as readdir lists it.
        if (geteuid() != 0) {
            REQUIRE(chmod(p_many, 0400) == 0);
            buf = sfc_listing_stat(p_many, &n);
            REQUIRE(buf != NULL && n > 0);
            int64_t at = 0;
            int seen = 0, files_seen = 0;
            while (at < n) {
                rec_t r;
                REQUIRE(rec_at(buf, n, &at, &r));
                REQUIRE(r.has == 0);
                files_seen += r.kind == 'f';
                seen++;
            }
            REQUIRE(seen == files + 3);
            REQUIRE(files_seen == files); // (their kind said without their stat)
            sfc_free(buf);
            REQUIRE(chmod(p_many, 0755) == 0);
        }
        for (int i = 0; i < files; i++) {
            snprintf(p_entry, sizeof(p_entry), "%s/msg-%05d-\xe6\xb6\x88\xe6\x81\xaf.json", p_many, i);
            REQUIRE(unlink(p_entry) == 0);
        }
        snprintf(p_entry, sizeof(p_entry), "%s/dir", p_many);
        REQUIRE(rmdir(p_entry) == 0);
        snprintf(p_entry, sizeof(p_entry), "%s/to-file", p_many);
        REQUIRE(unlink(p_entry) == 0);
        snprintf(p_entry, sizeof(p_entry), "%s/fifo", p_many);
        REQUIRE(unlink(p_entry) == 0);
        REQUIRE(rmdir(p_many) == 0);

        char p_bad[512];
        snprintf(p_bad, sizeof(p_bad), "%s/sub/bad\xff", root);
        errno = 0;
        int32_t bfd = sfc_open(p_bad, 0);
        if (bfd < 0 && errno == EILSEQ) {
            printf("carry_fs_test: names not UTF-8 refused here, sfc_listing_stat's fallback not checked\n");
        } else {
            REQUIRE(bfd >= 0 && sfc_close(bfd) == 0);
            REQUIRE(sfc_listing_stat(p_sub, &n) == NULL && n == -2);
            REQUIRE(unlink(p_bad) == 0);
        }
    }

    // 14. sfc_open_read_reg + sfc_pread: a regular file opened with its stat as sfc_lstat_floor says it, read by offset; a link
    // (to a file outside), a directory, a FIFO or nothing refused without reading; a link put at its name after it was
    // opened changes nothing read.
    {
        char p_secret[512], p_reg[512], p_swap[512], p_fifo[512];
        snprintf(p_secret, sizeof(p_secret), "%s/secret-outside", root);
        snprintf(p_reg, sizeof(p_reg), "%s/reg.bin", root);
        snprintf(p_swap, sizeof(p_swap), "%s/reg.swap", root);
        snprintf(p_fifo, sizeof(p_fifo), "%s/reg.fifo", root);
        const char secret[] = "SECRET-BYTES";
        int32_t sfd = sfc_open(p_secret, 0);
        REQUIRE(sfd >= 0 && sfc_write(sfd, (const uint8_t *)secret, (int64_t)strlen(secret)) == 0 && sfc_close(sfd) == 0);
        uint8_t body[10000];
        for (size_t i = 0; i < sizeof(body); i++) body[i] = (uint8_t)(i * 7 + 3);
        int32_t wfd = sfc_open(p_reg, 0);
        REQUIRE(wfd >= 0 && sfc_write(wfd, body, (int64_t)sizeof(body)) == 0 && sfc_close(wfd) == 0);
        struct timespec times[2] = {{1797952595, 0}, {1797952595, 110999900}};
        REQUIRE(utimensat(AT_FDCWD, p_reg, times, 0) == 0);
        double st[3], lst[3];
        REQUIRE(sfc_open_read_reg(NULL, st) == -1);
        REQUIRE(sfc_open_read_reg(p_reg, NULL) == -1);
        int32_t rfd = sfc_open_read_reg(p_reg, st);
        REQUIRE(rfd >= 0);
        REQUIRE(sfc_lstat(p_reg, lst) == 1 && lst[2] == 1797952595111.0);
        REQUIRE(sfc_lstat_floor(p_reg, lst) == 1 && lst[2] == 1797952595110.0);
        REQUIRE(st[2] == 1797952595110.0);
        int64_t len, at = 0;
        uint8_t *list = sfc_listing_stat(root, &len);
        REQUIRE(list != NULL);
        int found = 0;
        while (at < len) {
            rec_t entry;
            REQUIRE(rec_at(list, len, &at, &entry));
            if (strcmp(entry.name, "reg.bin") == 0) {
                REQUIRE(entry.has && entry.st[2] == 1797952595110.0);
                found++;
            }
        }
        sfc_free(list);
        REQUIRE(found == 1);
        REQUIRE(st[0] == lst[0] && st[1] == lst[1] && st[2] == lst[2]);
        uint8_t got[4096];
        REQUIRE(sfc_pread(rfd, got, 4096, 0) == 4096 && memcmp(got, body, 4096) == 0);
        REQUIRE(sfc_pread(rfd, got, 4096, 8192) == 10000 - 8192 && memcmp(got, body + 8192, 10000 - 8192) == 0);
        REQUIRE(sfc_pread(rfd, got, 4096, 10000) == 0);
        REQUIRE(sfc_pread(rfd, got, -1, 0) == -1 && sfc_pread(rfd, got, 1, -1) == -1 && sfc_pread(rfd, NULL, 1, 0) == -1);
        // Its name taken by a link to the file outside after it was opened: the file opened is still what is read.
        REQUIRE(rename(p_reg, p_swap) == 0);
        REQUIRE(symlink(p_secret, p_reg) == 0);
        REQUIRE(sfc_pread(rfd, got, 4096, 0) == 4096 && memcmp(got, body, 4096) == 0);
        REQUIRE(sfc_close(rfd) == 0);
        // Opened again at its name, now a link: refused, nothing read.
        REQUIRE(sfc_open_read_reg(p_reg, st) == -1);
        REQUIRE(sfc_open_read_reg(p_sub, st) == -1);
        REQUIRE(sfc_open_read_reg(p_missing, st) == -1);
        REQUIRE(sfc_open_read_reg(p_dangling, st) == -1);
        REQUIRE(mkfifo(p_fifo, 0644) == 0);
        REQUIRE(sfc_open_read_reg(p_fifo, st) == -1); // (O_NONBLOCK: never waits for a writer)
        if (geteuid() != 0) {
            REQUIRE(chmod(p_swap, 0) == 0);
            REQUIRE(sfc_open_read_reg(p_swap, st) == -1);
            REQUIRE(chmod(p_swap, 0644) == 0);
        }
        REQUIRE(unlink(p_fifo) == 0 && unlink(p_reg) == 0 && unlink(p_swap) == 0 && unlink(p_secret) == 0);
    }

#ifdef __APPLE__
    // 15. A file APFS keeps compressed (UF_COMPRESSED; `ditto --hfsCompression` compresses nothing on macOS 27, so it
    // is made as decmpfs keeps one: an empty file, its bytes in a type 1 `com.apple.decmpfs` header, then the flag): its
    // listing's stat as sfc_lstat_floor says it, and sfc_open_read_reg reads its bytes.
    {
        char p_cdir[512], p_packed[600];
        snprintf(p_cdir, sizeof(p_cdir), "%s/compressed", root);
        REQUIRE(mkdir(p_cdir, 0755) == 0);
        snprintf(p_packed, sizeof(p_packed), "%s/packed.txt", p_cdir);
        int32_t cfd = sfc_open(p_packed, 0);
        REQUIRE(cfd >= 0 && sfc_close(cfd) == 0);
        enum { PLAIN = 3000 };
        uint8_t hdr[16 + PLAIN];
        memcpy(hdr, "fpmc", 4);
        uint32_t type = 1;
        uint64_t size = PLAIN;
        memcpy(hdr + 4, &type, 4);
        memcpy(hdr + 8, &size, 8);
        memset(hdr + 16, 'a', PLAIN);
        if (setxattr(p_packed, "com.apple.decmpfs", hdr, sizeof(hdr), 0, XATTR_NOFOLLOW) == 0) {
            REQUIRE(chflags(p_packed, UF_COMPRESSED) == 0);
            struct stat cst;
            REQUIRE(lstat(p_packed, &cst) == 0 && (cst.st_flags & UF_COMPRESSED) != 0 && cst.st_size == PLAIN);
            int stated = 0;
            REQUIRE(check_listing_stat(p_cdir, &stated) == 1 && stated == 1);
            double out[3], st[3];
            REQUIRE(sfc_lstat_floor(p_packed, out) == 1 && out[0] == (double)PLAIN);
            int32_t rfd = sfc_open_read_reg(p_packed, st);
            REQUIRE(rfd >= 0 && st[0] == out[0] && st[1] == out[1] && st[2] == out[2]);
            uint8_t got[PLAIN];
            REQUIRE(sfc_pread(rfd, got, PLAIN, 0) == PLAIN && memcmp(got, hdr + 16, PLAIN) == 0);
            REQUIRE(sfc_next_data(rfd, 0) == -2);
            REQUIRE(sfc_close(rfd) == 0);
            printf("carry_fs_test: a UF_COMPRESSED file listed with its stat as sfc_lstat_floor says it, read whole\n");
        } else {
            REQUIRE(errno == ENOTSUP || errno == EPERM);
            printf("carry_fs_test: no decmpfs here (not APFS), UF_COMPRESSED not checked\n");
        }
        REQUIRE(unlink(p_packed) == 0 && rmdir(p_cdir) == 0);
    }
#endif

    // 16. sfc_next_data: invalid args, empty, dense, all-hole trailing ENXIO, leading data + trailing hole, unaligned
    // middle data, and >2 GiB sparse hole. Filesystems without SEEK_DATA or hole support may return -2 or offset.
    {
        char p_sp[512];
        double st[3];
        struct stat sb;
        REQUIRE(sfc_next_data(-1, 0) == -2);
        snprintf(p_sp, sizeof(p_sp), "%s/sparse.bin", root);

        // Empty file.
        int32_t fd = sfc_open(p_sp, 0);
        REQUIRE(fd >= 0 && sfc_close(fd) == 0);
        int32_t rfd = sfc_open_read_reg(p_sp, st);
        REQUIRE(rfd >= 0);
        REQUIRE(sfc_next_data(rfd, -1) == -2);
        REQUIRE(sfc_next_data(rfd, 0) == -2);
        REQUIRE(sfc_close(rfd) == 0);

        // Dense 16 KiB file.
        uint8_t dense[16384];
        memset(dense, 0x5a, sizeof(dense));
        fd = sfc_open(p_sp, 0);
        REQUIRE(fd >= 0 && sfc_write(fd, dense, (int64_t)sizeof(dense)) == 0 && sfc_close(fd) == 0);
        rfd = sfc_open_read_reg(p_sp, st);
        REQUIRE(rfd >= 0);
        int64_t nd = sfc_next_data(rfd, 0);
        REQUIRE(nd == -2 || nd == 0);
        nd = sfc_next_data(rfd, 4096);
        REQUIRE(nd == -2 || nd == 4096);
        REQUIRE(sfc_next_data(rfd, (int64_t)sizeof(dense)) == -2);
        REQUIRE(sfc_close(rfd) == 0);

        // All-hole 8 MiB file (ENXIO -> st_size).
        const int64_t m8 = 8LL * 1024 * 1024;
        fd = sfc_open(p_sp, 0);
        REQUIRE(fd >= 0 && ftruncate(fd, (off_t)m8) == 0 && sfc_close(fd) == 0);
        rfd = sfc_open_read_reg(p_sp, st);
        REQUIRE(rfd >= 0 && fstat(rfd, &sb) == 0);
        nd = sfc_next_data(rfd, 0);
        if (sb.st_blocks == 0) {
            REQUIRE(nd == -2 || nd == m8);
        } else {
            REQUIRE(nd == -2 || (nd >= 0 && nd <= m8));
        }
        REQUIRE(sfc_next_data(rfd, m8) == -2);
        REQUIRE(sfc_close(rfd) == 0);

        // Leading data [0, 4096) + trailing hole [4096, 8 MiB) (ENXIO after data).
        fd = sfc_open(p_sp, 0);
        REQUIRE(fd >= 0 && sfc_write(fd, dense, 4096) == 0 && ftruncate(fd, (off_t)m8) == 0 && sfc_close(fd) == 0);
        rfd = sfc_open_read_reg(p_sp, st);
        REQUIRE(rfd >= 0 && fstat(rfd, &sb) == 0);
        nd = sfc_next_data(rfd, 0);
        REQUIRE(nd == -2 || nd == 0);
        nd = sfc_next_data(rfd, 1024 * 1024);
        if (nd != -2) REQUIRE(nd >= 1024 * 1024 && nd <= m8);
        if (nd == m8) printf("carry_fs_test: sfc_next_data ENXIO trailing hole -> %lld\n", (long long)nd);
        REQUIRE(sfc_close(rfd) == 0);

        // Mixed unaligned middle data: [0, 8 MiB) hole, [8 MiB + 123, +77) data, [.., 16 MiB) hole, [16 MiB, +4096) data.
        const int64_t m16 = 16LL * 1024 * 1024;
        const int64_t mid = m8 + 123;
        fd = sfc_open(p_sp, 0);
        REQUIRE(fd >= 0 && ftruncate(fd, (off_t)(m16 + 4096)) == 0);
        REQUIRE(pwrite(fd, dense, 77, (off_t)mid) == 77);
        REQUIRE(pwrite(fd, dense, 4096, (off_t)m16) == 4096);
        REQUIRE(sfc_close(fd) == 0);
        rfd = sfc_open_read_reg(p_sp, st);
        REQUIRE(rfd >= 0);
        nd = sfc_next_data(rfd, 0);
        REQUIRE(nd == -2 || (nd >= 0 && nd <= mid));
        int64_t after_mid = mid + 1024 * 1024;
        nd = sfc_next_data(rfd, after_mid);
        REQUIRE(nd == -2 || (nd >= after_mid && nd <= m16));
        nd = sfc_next_data(rfd, m16);
        REQUIRE(nd == -2 || nd == m16);
        REQUIRE(sfc_next_data(rfd, m16 + 4096) == -2);
        REQUIRE(sfc_close(rfd) == 0);

        // >2 GiB sparse hole + 4 KiB trailing data.
        const int64_t g2 = 2147483648LL;
        fd = sfc_open(p_sp, 0);
        REQUIRE(fd >= 0 && ftruncate(fd, (off_t)(g2 + 4096)) == 0);
        REQUIRE(pwrite(fd, dense, 4096, (off_t)g2) == 4096);
        REQUIRE(sfc_close(fd) == 0);
        rfd = sfc_open_read_reg(p_sp, st);
        REQUIRE(rfd >= 0);
        nd = sfc_next_data(rfd, 0);
        REQUIRE(nd == -2 || (nd >= 0 && nd <= g2));
        if (nd == g2) printf("carry_fs_test: sfc_next_data 2 GiB hole -> %lld\n", (long long)nd);
        nd = sfc_next_data(rfd, g2);
        REQUIRE(nd == -2 || nd == g2);
        REQUIRE(sfc_next_data(rfd, g2 + 4096) == -2);
        REQUIRE(sfc_close(rfd) == 0);
        REQUIRE(unlink(p_sp) == 0);
    }

    test_write_atomic_fsync(root);

    // Cleanup.
    REQUIRE(unlink(p_file) == 0);
    REQUIRE(unlink(p_link) == 0);
    REQUIRE(unlink(p_dangling) == 0);
    REQUIRE(unlink(p_noaccess_file) == 0);
    REQUIRE(rmdir(p_sub) == 0);
    REQUIRE(rmdir(p_noaccess_dir) == 0);
    REQUIRE(rmdir(root) == 0);

    printf("carry_fs_test OK\n");
    return 0;
}
#else
int main(void) {
    printf("carry_fs_test skipped on _WIN32\n");
    return 0;
}
#endif
