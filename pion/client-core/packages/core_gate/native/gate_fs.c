/* What `core_gate` needs of the file system that a Pion `World` does not give: a private temporary directory
 * (`gate_mkdtemp`, `mkdtemp(3)`: made by this call alone, `0700`) and its removal whole (`gate_rm_rf`, never following
 * a symbolic link out of it). */

#define _XOPEN_SOURCE 700
/* (macOS hides `mkdtemp` under a strict `_XOPEN_SOURCE` unless its own extensions are asked for too) */
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#endif
#include <ftw.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* `<prefix>XXXXXX` made a new directory: its path (malloc'd, `*out_len` bytes), or NULL. */
char *gate_mkdtemp(const char *prefix, int64_t *out_len) {
  size_t n = strlen(prefix);
  char *path = malloc(n + 7);
  if (path == NULL) return NULL;
  memcpy(path, prefix, n);
  memcpy(path + n, "XXXXXX", 7);
  if (mkdtemp(path) == NULL) {
    free(path);
    return NULL;
  }
  *out_len = (int64_t)strlen(path);
  return path;
}

void gate_free(void *p) { free(p); }

static int gate_rm_one(const char *path, const struct stat *sb, int flag, struct FTW *ftw) {
  (void)sb;
  (void)ftw;
  return (flag == FTW_DP ? rmdir(path) : unlink(path)) == 0 ? 0 : -1;
}

/* `path` and all under it gone: 0, else -1. */
int gate_rm_rf(const char *path) {
  return nftw(path, gate_rm_one, 16, FTW_DEPTH | FTW_PHYS);
}

/* Size in bytes of `path`, or 0 if it does not exist. */
int64_t gate_file_size(const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) return 0;
  return (int64_t)st.st_size;
}
