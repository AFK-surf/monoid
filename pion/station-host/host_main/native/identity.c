// Publish only a complete, private seed. Concurrent first starts use the
// winner's inode. Never replace a damaged or unreadable existing identity.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef __APPLE__
#include <sys/random.h>
#endif
#include <sys/stat.h>
#include <unistd.h>

static int fill_seed_random(unsigned char *out, size_t len) {
#ifdef __APPLE__
  arc4random_buf(out, len);
  return 1;
#else
  return getrandom(out, len, 0) == (ssize_t)len;
#endif
}

int host_seed(const char *dir, unsigned char seed[32]) {
  int d = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (d < 0) return -1;
  int fd = openat(d, "secret.key", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0 && errno == ENOENT) {
    char *temp;
    if (asprintf(&temp, "%s/.seed-XXXXXX", dir) < 0) { close(d); return -1; }
    int t = mkostemp(temp, O_CLOEXEC);
    if (t >= 0) {
      if (fill_seed_random(seed, 32) && write(t, seed, 32) == 32 && fsync(t) == 0) {
        if (linkat(AT_FDCWD, temp, d, "secret.key", 0) == 0 || errno == EEXIST)
          fd = openat(d, "secret.key", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
      }
      close(t);
      unlink(temp);
    }
    free(temp);
  }
  close(d);
  if (fd < 0) return -1;
  struct stat st;
  int ok = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == 32 && read(fd, seed, 32) == 32;
  close(fd);
  return ok ? 0 : -1;
}
