// Test-only: which trees the exit sweep of tmpdir_guard_test.c removes. 0 on Windows, which has no guard.
#if defined(__linux__) || defined(__APPLE__)
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

void sf_pion_test_tmpdir_sweep(const char *base);

static int tree(const char *base, const char *name, time_t age) {
  char path[PATH_MAX];
  snprintf(path, sizeof path, "%s/%s", base, name);
  if (mkdir(path, 0700)) return -1;
  int root = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (root < 0 || mkdirat(root, "sub", 0700)) return -1;
  int file = openat(root, "sub/file", O_WRONLY | O_CREAT | O_CLOEXEC, 0600);
  if (file < 0 || close(file) || fchmodat(root, "sub", 0500, 0)) return -1;
  time_t at = time(NULL) - age;
  struct timespec times[2] = {{at, 0}, {at, 0}};
  return futimens(root, times) ? -1 : root;
}

static int stands(const char *base, const char *name) {
  char path[PATH_MAX];
  struct stat st;
  snprintf(path, sizeof path, "%s/%s", base, name);
  return !lstat(path, &st);
}

// 0 when only the old tree nobody holds is gone, else the number of the first step that failed.
int hm_test_tmpdir_sweep(const char *base) {
  int left = tree(base, "sfpt-left00", 7200);
  int held = tree(base, "sfpt-held00", 7200);
  int young = tree(base, "sfpt-young0", 0);
  int other = tree(base, "sfpt-other-tree", 7200);
  if (left < 0 || held < 0 || young < 0 || other < 0) return 1;
  if (flock(held, LOCK_EX | LOCK_NB)) return 2;
  sf_pion_test_tmpdir_sweep(base);
  if (stands(base, "sfpt-left00")) return 3;
  if (!stands(base, "sfpt-held00")) return 4;
  if (!stands(base, "sfpt-young0")) return 5;
  if (!stands(base, "sfpt-other-tree")) return 6;
  close(held);
  sf_pion_test_tmpdir_sweep(base);
  if (stands(base, "sfpt-held00")) return 7;
  close(left);
  close(young);
  close(other);
  return 0;
}
#else
int hm_test_tmpdir_sweep(const char *base) {
  (void)base;
  return 0;
}
#endif
