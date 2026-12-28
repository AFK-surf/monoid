// Interpose only in this executable. Production has no test flags or counters.
#define sth_dd_root real_root
#define sth_dd_probe real_probe
#define sth_dd_next real_next
#define sth_dd_range real_range
#include "../../../packages/host_shim/native/station_host.c"
#undef sth_dd_root
#undef sth_dd_probe
#undef sth_dd_next
#undef sth_dd_range
#include <assert.h>
#include <sys/xattr.h>

static atomic_int roots, reads, fail_probe, cancel_next, zero_next;

int sth_dd_root(const char *path, int64_t *out) {
    ++roots;
    return real_root(path, out);
}

int sth_dd_probe(int dir, int64_t block) {
    return atomic_exchange(&fail_probe, 0) ? -ENOSPC : real_probe(dir, block);
}

int sth_dd_next(DIR *dir, int64_t dev, int64_t lo, int64_t hi, int64_t *cursor, int64_t *meta, char *name) {
    ++reads;
    int n = real_next(dir, dev, lo, hi, cursor, meta, name);
    if (atomic_exchange(&cancel_next, 0)) sth_dd_cancel("", 0, 1);
    return n;
}

int64_t sth_dd_range(int a, int b, int64_t off, int64_t n) {
    return atomic_exchange(&zero_next, 0) ? 0 : real_range(a, b, off, n);
}

int fixture_counts(void) { return roots + reads; }
void fixture_fail(void) { fail_probe = 1; }
void fixture_cancel(void) { cancel_next = 1; }
void fixture_zero(void) { zero_next = 1; }

static void put(const char *path, int kib, int seed) {
    int fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    assert(fd >= 0);
    unsigned char buf[65536];
    for (size_t i = 0; i < sizeof(buf); ++i) buf[i] = (unsigned char)(i * 7 + seed);
    while (kib > 0) {
        int n = kib > 64 ? 64 : kib;
        assert(write(fd, buf, n * 1024) == n * 1024);
        kib -= n;
    }
    close(fd);
}

static int held;
static struct stat before;
static int attr;
void fixture_make(void) {
    // The caller supplies a new empty scratch directory on Btrfs/XFS.
    assert(!mkdir("parent", 0700) && !symlink("parent", "through"));
    assert(!mkdir("parent/root", 0700) && !mkdir("parent/root/sub", 0700));
    put("parent/root/sub/a", 128, 1);
    put("parent/root/sub/b", 128, 1);
    assert(mkdir("small", 0700) == 0);
    put("small/a", 128, 1);
    put("small/b", 128, 1);
    put("small/c", 128, 2);
    put("small/d", 128, 1);
    assert(link("small/d", "small/e") == 0 && symlink("a", "small/f") == 0);
    assert(mkdir("small/.git", 0700) == 0);
    put("small/.git/g", 128, 1);
    held = open("small/b", O_RDWR);
    assert(held >= 0 && !fstat(held, &before));
    attr = fsetxattr(held, "user.dedup", "v", 1, 0);
    int other = open("small/c", O_RDONLY);
    assert(other >= 0 && real_range(other, held, 0, 131072) == -1);
    close(other);
    assert(mkdir("resume", 0700) == 0);
    put("resume/a", 4096, 3);
    put("resume/b", 4096, 3);
    assert(mkdir("wide", 0700) == 0);
    put("wide/a", 64, 4);
    for (int i = 0; i < 50049; ++i) {
        char path[64];
        snprintf(path, sizeof(path), "wide/f%d", i);
        put(path, 0, 0);
    }
    put("wide/\xff", 64, 4);
    assert(mkdir("big", 0700) == 0);
    put("big/a", 204800, 5);
    put("big/b", 204800, 5);
}

void fixture_verify(void) {
    struct stat after;
    assert(!stat("small/b", &after) && after.st_ino == before.st_ino && after.st_nlink == 1);
    assert(after.st_mtim.tv_sec == before.st_mtim.tv_sec && after.st_mtim.tv_nsec == before.st_mtim.tv_nsec);
    unsigned char buf[131072];
    if (attr == 0) assert(fgetxattr(held, "user.dedup", buf, 1) == 1 && buf[0] == 'v');
    assert(read(held, buf, sizeof(buf)) == sizeof(buf));
    for (size_t i = 0; i < sizeof(buf); ++i) assert(buf[i] == (unsigned char)(i * 7 + 1));
    close(held);
}

void fixture_replace(void) {
    assert(!rename("resume/a", "resume/old"));
    put("resume/a", 4096, 3);
    assert(!symlink("resume", "alias"));
}
