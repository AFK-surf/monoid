// POSIX calls the station_fs contract tests need beside station_sys: the process umask (modes are asserted under
// 022) and FIFOs (readers and writers must refuse them without blocking). Windows has neither; the stubs keep the
// harness linking there, and the tests that would use them only run on POSIX.

#ifndef _WIN32
#include <sys/stat.h>
#include <sys/types.h>

int sfh_umask(int mask) { return (int)umask((mode_t)mask); }

int sfh_mkfifo(const char *path, int mode) { return mkfifo(path, (mode_t)mode); }
#else
int sfh_umask(int mask) {
  (void)mask;
  return 0;
}

int sfh_mkfifo(const char *path, int mode) {
  (void)path;
  (void)mode;
  return -1;
}
#endif
