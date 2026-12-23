// Unit tests for `footprint_fs.c` (plain, -DNDEBUG, ASan+UBSan, TSan).
// Verifies lstat, hardlink dev/ino/nlink, symlink non-following, sorted readdir,
// exists/is_dir, non-blocking FIFO rejection in sfp_head, monotonic clock, and readdir_stat
// (same order as readdir, same answers as lstat of each joined path, directory errors).

#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif

#include "footprint_fs.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define REQUIRE(cond)                                                            \
    do {                                                                         \
        if (!(cond)) {                                                           \
            fprintf(stderr, "footprint_fs_test FAIL at %s:%d: %s\n", __FILE__,   \
                    __LINE__, #cond);                                            \
            exit(1);                                                             \
        }                                                                        \
    } while (0)

#ifndef _WIN32
#include <sys/stat.h>
#include <unistd.h>

static void write_file(const char *path, const char *content) {
    FILE *f = fopen(path, "wb");
    REQUIRE(f != NULL);
    size_t len = strlen(content);
    if (len > 0) {
        size_t written = fwrite(content, 1, len, f);
        REQUIRE(written == len);
    }
    int rc = fclose(f);
    REQUIRE(rc == 0);
}

// Checks one sfp_readdir_stat listing against sfp_readdir (same names, same order) and
// sfp_lstat of each joined path (same code and fields). Returns the number of entries.
static size_t check_readdir_stat(const char *dir) {
    int64_t slen = -1;
    int32_t serr = -2;
    unsigned char *packed = (unsigned char *)sfp_readdir_stat(dir, &slen, &serr);
    int64_t rlen = -1;
    int32_t rerr = -2;
    char *names = (char *)sfp_readdir(dir, &rlen, &rerr);
    REQUIRE(serr == rerr);
    REQUIRE(serr == SFP_OK);
    REQUIRE((packed == NULL) == (slen == 0));
    REQUIRE((names == NULL) == (rlen == 0));
    int64_t at = 0;
    int64_t npos = 0;
    size_t count = 0;
    while (at < slen) {
        REQUIRE(at + SFP_RECORD_HEAD <= slen);
        uint32_t name_len = 0;
        int32_t code = 0;
        int64_t f[5];
        uint64_t raw = 0;
        for (int i = 3; i >= 0; i--) raw = (raw << 8) | packed[at + i];
        name_len = (uint32_t)raw;
        raw = 0;
        for (int i = 3; i >= 0; i--) raw = (raw << 8) | packed[at + 4 + i];
        code = (int32_t)(uint32_t)raw;
        for (int j = 0; j < 5; j++) {
            raw = 0;
            for (int i = 7; i >= 0; i--) raw = (raw << 8) | packed[at + 8 + 8 * j + i];
            f[j] = (int64_t)raw;
        }
        REQUIRE(at + SFP_RECORD_HEAD + (int64_t)name_len <= slen);
        REQUIRE(npos < rlen);
        size_t want_len = strlen(names + npos);
        REQUIRE(want_len == name_len);
        REQUIRE(memcmp(names + npos, packed + at + SFP_RECORD_HEAD, name_len) == 0);
        char child[4096];
        int w = snprintf(child, sizeof(child), "%s/%s", dir, names + npos);
        REQUIRE(w > 0 && (size_t)w < sizeof(child));
        int64_t want[5] = {0};
        int32_t want_code = sfp_lstat(child, want);
        REQUIRE(code == want_code);
        REQUIRE(f[0] == want[0]);
        REQUIRE(f[1] == want[1]);
        REQUIRE(f[2] == want[2]);
#ifdef __APPLE__
        // APFS directories from getattrlistbulk carry nlink 1 and 0 blocks (lstat's st_blocks is 0 too).
        if (f[0] == SFP_DIR) {
            REQUIRE(f[3] == 1 || f[3] == want[3]);
            REQUIRE(f[4] == want[4]);
        } else
#endif
        {
            REQUIRE(f[3] == want[3]);
            REQUIRE(f[4] == want[4]);
        }
        npos += (int64_t)want_len + 1;
        at += SFP_RECORD_HEAD + (int64_t)name_len;
        count++;
    }
    REQUIRE(at == slen);
    REQUIRE(npos == rlen);
    sfp_free(packed);
    sfp_free(names);
    return count;
}

int main(void) {
    char tmpl[] = "/tmp/sfp_fs_test_XXXXXX";
    char *root = mkdtemp(tmpl);
    REQUIRE(root != NULL);

    char p_file[512];
    char p_link[512];
    char p_sym[512];
    char p_sub[512];
    char p_fifo[512];
    char p_fifo_sym[512];
    char p_missing[512];

    snprintf(p_file, sizeof(p_file), "%s/b_file.txt", root);
    snprintf(p_link, sizeof(p_link), "%s/a_hardlink.txt", root);
    snprintf(p_sym, sizeof(p_sym), "%s/c_symlink", root);
    snprintf(p_sub, sizeof(p_sub), "%s/d_subdir", root);
    snprintf(p_fifo, sizeof(p_fifo), "%s/e_fifo", root);
    snprintf(p_fifo_sym, sizeof(p_fifo_sym), "%s/f_fifo_sym", root);
    snprintf(p_missing, sizeof(p_missing), "%s/does_not_exist", root);

    write_file(p_file, "hello footprint\nline2\n");
    int rc_link = link(p_file, p_link);
    REQUIRE(rc_link == 0);
    int rc_sym = symlink(p_file, p_sym);
    REQUIRE(rc_sym == 0);
    int rc_mkdir = mkdir(p_sub, 0755);
    REQUIRE(rc_mkdir == 0);
    int rc_fifo = mkfifo(p_fifo, 0644);
    REQUIRE(rc_fifo == 0);
    int rc_fifo_sym = symlink(p_fifo, p_fifo_sym);
    REQUIRE(rc_fifo_sym == 0);

    // 1. lstat on regular file & hardlink: same (dev, ino), nlink >= 2.
    int64_t st_file[5] = {0};
    int64_t st_link[5] = {0};
    REQUIRE(sfp_lstat(p_file, st_file) == SFP_OK);
    REQUIRE(sfp_lstat(p_link, st_link) == SFP_OK);
    REQUIRE(st_file[0] == SFP_FILE);
    REQUIRE(st_link[0] == SFP_FILE);
    REQUIRE(st_file[1] == st_link[1]);
    REQUIRE(st_file[2] == st_link[2]);
    REQUIRE(st_file[3] >= 2);
    REQUIRE(st_link[3] >= 2);

    // 2. lstat on symlink does not follow target.
    int64_t st_sym[5] = {0};
    REQUIRE(sfp_lstat(p_sym, st_sym) == SFP_OK);
    REQUIRE(st_sym[0] == SFP_LINK);

    // 3. lstat on directory & missing path.
    int64_t st_sub[5] = {0};
    REQUIRE(sfp_lstat(p_sub, st_sub) == SFP_OK);
    REQUIRE(st_sub[0] == SFP_DIR);
    REQUIRE(sfp_lstat(p_missing, st_sub) == SFP_ENOENT);

    // 4. exists & is_dir follow symlinks.
    REQUIRE(sfp_exists(p_file) == 1);
    REQUIRE(sfp_exists(p_sym) == 1);
    REQUIRE(sfp_exists(p_missing) == 0);
    REQUIRE(sfp_is_dir(p_sub) == 1);
    REQUIRE(sfp_is_dir(p_file) == 0);
    REQUIRE(sfp_is_dir(p_missing) == 0);

    // 5. readdir returns sorted NUL-separated names without "." or "..".
    int64_t rlen = 0;
    int32_t rerr = -1;
    char *raw = (char *)sfp_readdir(root, &rlen, &rerr);
    REQUIRE(rerr == SFP_OK);
    REQUIRE(raw != NULL);
    REQUIRE(rlen > 0);
    const char *expected[] = {
        "a_hardlink.txt",
        "b_file.txt",
        "c_symlink",
        "d_subdir",
        "e_fifo",
        "f_fifo_sym",
    };
    int64_t pos = 0;
    for (size_t i = 0; i < sizeof(expected) / sizeof(expected[0]); i++) {
        REQUIRE(pos < rlen);
        REQUIRE(strcmp(raw + pos, expected[i]) == 0);
        pos += (int64_t)strlen(raw + pos) + 1;
    }
    REQUIRE(pos == rlen);
    sfp_free(raw);

    // readdir on missing path sets SFP_ENOENT.
    rlen = -1;
    rerr = 0;
    REQUIRE(sfp_readdir(p_missing, &rlen, &rerr) == NULL);
    REQUIRE(rerr == SFP_ENOENT);
    REQUIRE(rlen == 0);

    // 6. sfp_head reads regular file and symlink to regular file, and rejects FIFO/dir immediately.
    int64_t hlen = 0;
    int32_t herr = -1;
    char *head = (char *)sfp_head(p_file, 5, &hlen, &herr);
    REQUIRE(herr == 0);
    REQUIRE(hlen == 5);
    REQUIRE(head != NULL && memcmp(head, "hello", 5) == 0);
    sfp_free(head);

    head = (char *)sfp_head(p_sym, 512, &hlen, &herr);
    REQUIRE(herr == 0);
    REQUIRE(hlen == (int64_t)strlen("hello footprint\nline2\n"));
    REQUIRE(head != NULL && memcmp(head, "hello footprint\nline2\n", (size_t)hlen) == 0);
    sfp_free(head);

    // Non-blocking FIFO rejection (no writer attached): must return immediately with herr == 1.
    REQUIRE(sfp_head(p_fifo, 512, &hlen, &herr) == NULL);
    REQUIRE(herr == 1);
    REQUIRE(hlen == 0);
    REQUIRE(sfp_head(p_fifo_sym, 512, &hlen, &herr) == NULL);
    REQUIRE(herr == 1);
    REQUIRE(hlen == 0);
    REQUIRE(sfp_head(p_sub, 512, &hlen, &herr) == NULL);
    REQUIRE(herr == 1);
    REQUIRE(hlen == 0);

    // 7. Monotonic clock returns non-decreasing values.
    int64_t t1 = sfp_now_ms();
    int64_t t2 = sfp_now_ms();
    REQUIRE(t1 > 0);
    REQUIRE(t2 >= t1);
    REQUIRE(sfp_is_windows() == 0);

    // 8. readdir_stat: one call per directory answering as readdir + lstat of each joined path.
    REQUIRE(check_readdir_stat(root) == 6);
    char p_inner[600];
    char p_nested[640];
    char p_empty[512];
    char p_many[512];
    char p_locked[512];
    const char *sorted[] = { "Zed", "alpha", "inner", "inner.txt", "inner_link", "\xc3\xa9t\xc3\xa9" };
    snprintf(p_inner, sizeof(p_inner), "%s/inner", p_sub);
    snprintf(p_nested, sizeof(p_nested), "%s/inner/deep.bin", p_sub);
    snprintf(p_empty, sizeof(p_empty), "%s/empty", root);
    snprintf(p_many, sizeof(p_many), "%s/many", root);
    snprintf(p_locked, sizeof(p_locked), "%s/locked", root);
    REQUIRE(mkdir(p_inner, 0755) == 0);
    write_file(p_nested, "nested");
    for (size_t i = 0; i < sizeof(sorted) / sizeof(sorted[0]); i++) {
        char p[700];
        snprintf(p, sizeof(p), "%s/%s", p_sub, sorted[i]);
        if (strcmp(sorted[i], "inner") == 0) {
            continue;
        } else if (strcmp(sorted[i], "inner_link") == 0) {
            REQUIRE(symlink("inner", p) == 0);
        } else if (strcmp(sorted[i], "inner.txt") == 0) {
            REQUIRE(link(p_nested, p) == 0);
        } else {
            write_file(p, sorted[i]);
        }
    }
    REQUIRE(check_readdir_stat(p_sub) == 6);
    REQUIRE(check_readdir_stat(p_inner) == 1);
    {
        int64_t slen = -1;
        int32_t serr = -2;
        unsigned char *packed = (unsigned char *)sfp_readdir_stat(p_sub, &slen, &serr);
        int64_t at = 0;
        for (size_t i = 0; i < sizeof(sorted) / sizeof(sorted[0]); i++) {
            size_t n = strlen(sorted[i]);
            REQUIRE(packed[at] == (unsigned char)n);
            REQUIRE(memcmp(packed + at + SFP_RECORD_HEAD, sorted[i], n) == 0);
            at += SFP_RECORD_HEAD + (int64_t)n;
        }
        REQUIRE(at == slen);
        sfp_free(packed);
    }
    // Empty directory: NULL, length 0, SFP_OK.
    REQUIRE(mkdir(p_empty, 0755) == 0);
    {
        int64_t slen = -1;
        int32_t serr = -2;
        REQUIRE(sfp_readdir_stat(p_empty, &slen, &serr) == NULL);
        REQUIRE(slen == 0);
        REQUIRE(serr == SFP_OK);
    }
    // More entries than one getattrlistbulk buffer holds.
    REQUIRE(mkdir(p_many, 0755) == 0);
    for (int i = 0; i < 1500; i++) {
        char p[700];
        snprintf(p, sizeof(p), "%s/entry-with-a-rather-long-name-%05d.dat", p_many, (i * 7919) % 1500);
        write_file(p, (i % 3) == 0 ? "" : "x");
    }
    REQUIRE(check_readdir_stat(p_many) == 1500);
    // Readable but not searchable (0400): listed as readdir lists it, each entry's lstat EACCES.
    if (geteuid() != 0) {
        char p_ro_empty[600];
        char p_ro_full[600];
        char p_ro_child[700];
        snprintf(p_ro_empty, sizeof(p_ro_empty), "%s/ro_empty", root);
        snprintf(p_ro_full, sizeof(p_ro_full), "%s/ro_full", root);
        snprintf(p_ro_child, sizeof(p_ro_child), "%s/ro_full/child.txt", root);
        REQUIRE(mkdir(p_ro_empty, 0755) == 0);
        REQUIRE(mkdir(p_ro_full, 0755) == 0);
        write_file(p_ro_child, "child");
        REQUIRE(chmod(p_ro_empty, 0400) == 0);
        REQUIRE(chmod(p_ro_full, 0400) == 0);
        REQUIRE(check_readdir_stat(p_ro_empty) == 0);
        REQUIRE(check_readdir_stat(p_ro_full) == 1);
        int64_t slen = -1;
        int32_t serr = -2;
        unsigned char *packed = (unsigned char *)sfp_readdir_stat(p_ro_full, &slen, &serr);
        REQUIRE(serr == SFP_OK);
        REQUIRE(packed != NULL && slen == SFP_RECORD_HEAD + 9);
        REQUIRE(packed[4] == SFP_EACCES && packed[5] == 0 && packed[6] == 0 && packed[7] == 0);
        sfp_free(packed);
        REQUIRE(chmod(p_ro_full, 0755) == 0);
        REQUIRE(chmod(p_ro_empty, 0755) == 0);
        REQUIRE(unlink(p_ro_child) == 0);
        REQUIRE(rmdir(p_ro_full) == 0);
        REQUIRE(rmdir(p_ro_empty) == 0);
    }
#ifndef __APPLE__
    // A name that is not well-formed UTF-8 leaves the whole directory to readdir + lstat (-1).
    {
        char p_bad_dir[600];
        char p_bad[700];
        snprintf(p_bad_dir, sizeof(p_bad_dir), "%s/bad_utf8", root);
        snprintf(p_bad, sizeof(p_bad), "%s/bad_utf8/\xff.txt", root);
        REQUIRE(mkdir(p_bad_dir, 0755) == 0);
        write_file(p_bad, "bad");
        int64_t slen = -1;
        int32_t serr = 0;
        REQUIRE(sfp_readdir_stat(p_bad_dir, &slen, &serr) == NULL);
        REQUIRE(serr == -1);
        REQUIRE(slen == 0);
        REQUIRE(unlink(p_bad) == 0);
        const char *bad_forms[] = { "\xc0\xaf", "\xe0\x80\xaf", "\xed\xa0\x80", "\xf4\x90\x80\x80", "a\xe2\x82" };
        for (size_t i = 0; i < sizeof(bad_forms) / sizeof(bad_forms[0]); i++) {
            snprintf(p_bad, sizeof(p_bad), "%s/bad_utf8/%s", root, bad_forms[i]);
            write_file(p_bad, "bad");
            REQUIRE(sfp_readdir_stat(p_bad_dir, &slen, &serr) == NULL);
            REQUIRE(serr == -1);
            REQUIRE(unlink(p_bad) == 0);
        }
        snprintf(p_bad, sizeof(p_bad), "%s/bad_utf8/\xef\xbf\xbd\xf0\x9f\x98\x80\xe4\xb8\xad", root);
        write_file(p_bad, "good");
        REQUIRE(check_readdir_stat(p_bad_dir) == 1);
        REQUIRE(unlink(p_bad) == 0);
        REQUIRE(rmdir(p_bad_dir) == 0);
    }
#endif
    // Errors of the directory itself, as sfp_readdir answers them.
    {
        int64_t slen = -1;
        int32_t serr = 0;
        REQUIRE(sfp_readdir_stat(p_missing, &slen, &serr) == NULL);
        REQUIRE(serr == SFP_ENOENT);
        REQUIRE(slen == 0);
        REQUIRE(sfp_readdir_stat(p_file, &slen, &serr) == NULL);
        REQUIRE(serr == SFP_ENOTDIR);
        REQUIRE(sfp_readdir_stat(NULL, &slen, &serr) == NULL);
        REQUIRE(serr == SFP_ENOENT);
        REQUIRE(mkdir(p_locked, 0755) == 0);
        REQUIRE(chmod(p_locked, 0) == 0);
        if (geteuid() != 0) {
            REQUIRE(sfp_readdir_stat(p_locked, &slen, &serr) == NULL);
            REQUIRE(serr == SFP_EACCES);
            int64_t rlen = -1;
            int32_t rerr = 0;
            REQUIRE(sfp_readdir(p_locked, &rlen, &rerr) == NULL);
            REQUIRE(rerr == SFP_EACCES);
        }
        REQUIRE(chmod(p_locked, 0755) == 0);
        REQUIRE(rmdir(p_locked) == 0);
    }
    for (int i = 0; i < 1500; i++) {
        char p[700];
        snprintf(p, sizeof(p), "%s/entry-with-a-rather-long-name-%05d.dat", p_many, i);
        REQUIRE(unlink(p) == 0);
    }
    REQUIRE(rmdir(p_many) == 0);
    REQUIRE(rmdir(p_empty) == 0);
    for (size_t i = 0; i < sizeof(sorted) / sizeof(sorted[0]); i++) {
        char p[700];
        snprintf(p, sizeof(p), "%s/%s", p_sub, sorted[i]);
        if (strcmp(sorted[i], "inner") != 0) {
            REQUIRE(unlink(p) == 0);
        }
    }
    REQUIRE(unlink(p_nested) == 0);
    REQUIRE(rmdir(p_inner) == 0);

    // Cleanup.
    unlink(p_fifo_sym);
    unlink(p_fifo);
    rmdir(p_sub);
    unlink(p_sym);
    unlink(p_link);
    unlink(p_file);
    rmdir(root);

    printf("footprint_fs_test ok\n");
    return 0;
}
#else
int main(void) {
    REQUIRE(sfp_is_windows() == 1);
    int64_t slen = 5;
    int32_t serr = 0;
    REQUIRE(sfp_readdir_stat("C:\\", &slen, &serr) == NULL);
    REQUIRE(serr == -1);
    REQUIRE(slen == 0);
    REQUIRE(sfp_now_ms() >= 0);
    printf("footprint_fs_test ok (win32)\n");
    return 0;
}
#endif
