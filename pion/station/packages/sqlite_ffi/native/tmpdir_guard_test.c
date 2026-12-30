// Link only into package tests. Forked children share the parent's scratch tree.
// A killed or crashed test process never reaches its exit cleanup. Each process therefore holds a flock on its tree,
// and each exit removes the trees beside its own that no process holds.
#if defined(__linux__) || defined(__APPLE__)
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

// A tree younger than this can belong to a process that has not locked it yet, or to a test built before the lock.
#define SWEEP_MIN_AGE_SECONDS 3600
// One exit spends at most this long on the trees of others. The next exit continues.
#define SWEEP_BUDGET_SECONDS 1

static char guard_dir[PATH_MAX];
static pid_t guard_pid;
static int64_t remove_deadline;

static int64_t monotonic_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static void remove_tree_at(int parent, const char *name, unsigned depth) {
    struct stat st;
    if (depth > 128 || fstatat(parent, name, &st, AT_SYMLINK_NOFOLLOW)) return;
    if (!S_ISDIR(st.st_mode)) {
        unlinkat(parent, name, 0);
        return;
    }
    fchmodat(parent, name, 0700, AT_SYMLINK_NOFOLLOW);
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return;
    DIR *dir = fdopendir(fd);
    if (!dir) {
        close(fd);
        return;
    }
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        if (remove_deadline && monotonic_ms() >= remove_deadline) break;
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        remove_tree_at(fd, entry->d_name, depth + 1);
    }
    closedir(dir);
    unlinkat(parent, name, AT_REMOVEDIR);
}

static int is_guard_name(const char *name) {
    if (strncmp(name, "sfpt-", 5) || strlen(name) != 11) return 0;
    for (const char *c = name + 5; *c; c++)
        if (!((*c >= '0' && *c <= '9') || (*c >= 'A' && *c <= 'Z') || (*c >= 'a' && *c <= 'z'))) return 0;
    return 1;
}

void sf_pion_test_tmpdir_sweep(const char *base) {
    DIR *dir = opendir(base);
    if (!dir) return;
    remove_deadline = monotonic_ms() + SWEEP_BUDGET_SECONDS * 1000;
    time_t now = time(NULL);
    struct dirent *entry;
    while (monotonic_ms() < remove_deadline && (entry = readdir(dir))) {
        struct stat st;
        if (!is_guard_name(entry->d_name) ||
            fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW) || !S_ISDIR(st.st_mode) ||
            st.st_uid != geteuid() || now - st.st_mtime < SWEEP_MIN_AGE_SECONDS) continue;
        int fd = openat(dirfd(dir), entry->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0) continue;
        if (!flock(fd, LOCK_EX | LOCK_NB)) {
            remove_tree_at(dirfd(dir), entry->d_name, 0);
            // A tree left half removed keeps its age, so the next exit takes it up at once.
            struct timespec times[2] = {{st.st_mtime, 0}, {st.st_mtime, 0}};
            futimens(fd, times);
        }
        close(fd);
    }
    remove_deadline = 0;
    closedir(dir);
}

static void sf_pion_test_tmpdir_cleanup(void) {
    if (!guard_dir[0] || getpid() != guard_pid) return;
    if (guard_dir[0] == '/' && strlen(guard_dir) > 8 && strstr(guard_dir, "/sfpt-") &&
        strcmp(guard_dir, "/") && strcmp(guard_dir, "/tmp") &&
        strcmp(guard_dir, "/private/tmp") && strcmp(guard_dir, "/var/tmp"))
        remove_tree_at(AT_FDCWD, guard_dir, 0);
    char *name = strrchr(guard_dir, '/');
    if (name && name != guard_dir) {
        *name = '\0';
        sf_pion_test_tmpdir_sweep(guard_dir);
    }
    guard_dir[0] = '\0';
}

__attribute__((constructor, used))
static void sf_pion_test_tmpdir_init(void) {
    const char *marker = "STILLFAIL_PION_TEST_TMP_GUARD";
    if (getenv(marker) && *getenv(marker)) return;
    const char *base = getenv("TMPDIR");
    if (!base || !*base) base = getenv("TMP");
    if (!base || !*base) base = getenv("TEMP");
    // Leave space for nested Unix sockets on macOS.
    if (!base || !*base || !strncmp(base, "/var/folders/", 13) ||
        !strncmp(base, "/private/var/folders/", 21)) base = "/tmp";
    char resolved[PATH_MAX];
    if (!realpath(base, resolved) && !realpath("/tmp", resolved)) strcpy(resolved, "/tmp");
    size_t n = strlen(resolved);
    while (n && resolved[n - 1] == '/') resolved[--n] = '\0';
    if (!n) strcpy(resolved, "/tmp");
    if (snprintf(guard_dir, sizeof guard_dir, "%s/sfpt-XXXXXX", resolved) >= (int)sizeof guard_dir ||
        !mkdtemp(guard_dir)) {
        perror("test tmpdir");
        exit(EXIT_FAILURE);
    }
    guard_pid = getpid();
    // Held until the last process that shares the tree ends. A high number keeps the low ones as tests expect them.
    int held = open(guard_dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    int high = held < 0 ? -1 : fcntl(held, F_DUPFD_CLOEXEC, 200);
    if (high >= 0) {
        close(held);
        held = high;
    }
    if (held >= 0) flock(held, LOCK_EX | LOCK_NB);
    if (atexit(sf_pion_test_tmpdir_cleanup) || setenv("TMPDIR", guard_dir, 1) ||
        setenv("TMP", guard_dir, 1) || setenv("TEMP", guard_dir, 1) ||
        setenv(marker, guard_dir, 1)) {
        sf_pion_test_tmpdir_cleanup();
        exit(EXIT_FAILURE);
    }
}
#endif
