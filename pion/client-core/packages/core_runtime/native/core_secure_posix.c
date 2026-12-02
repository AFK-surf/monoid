// still.fail's `secure.*` for the Pion core on Linux (core_secure.h), as apps/mbui/src/host/linux_core.c keeps them
// where it has no Secret Service: files of `<data>/secure` readable by this user alone (0700 directory, 0600 files,
// written whole or not at all), one a key (its UTF-8 in hex, `.user` after a `user` one's: read only as it was kept).
// A value linux_core.c kept in the Secret Service (its `<file>.kr` marker there) is not read as none: get and delete
// fail ("Secret Service unavailable"), as linux_core.c's do in a session without one, so nothing is overwritten.
// Nothing asks the person here (secure.ask → {}; client/core-ts host.ts `secureAsk`), and nothing was kept before
// (secure.past → no values). Android's are the Keystore's (apps/mbui CoreHost), not wired here: every call fails
// closed there.
#include "core_secure.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) { return cs_open(dir, dir_len); }

#ifdef __ANDROID__
static const char *refused(void) { return "secure: the Android Keystore is not wired to this core"; }
#else
static const char *refused(void) { return NULL; }
#endif

// <data>/secure of the call's snapshot (malloc'd), else NULL; `*gen` the call's generation.
static char *secure_dir(uint64_t *gen) {
  char *d = cs_snapshot(gen);
  if (!d) return NULL;
  size_t n = strlen(d);
  char *s = (char *)malloc(n + 8);
  if (!s) abort();
  memcpy(s, d, n);
  memcpy(s + n, "/secure", 8);
  free(d);
  return s;
}

// <data>/secure/<the key's UTF-8 in hex>[.user]<suffix> (malloc'd)
static char *secure_path(const char *dir, const char *key, int user, const char *suffix) {
  size_t n = strlen(dir), k = strlen(key);
  char *p = (char *)malloc(n + 1 + 2 * k + 5 + strlen(suffix) + 1);
  if (!p) abort();
  char *at = p + sprintf(p, "%s/", dir);
  for (size_t i = 0; i < k; i++) at += sprintf(at, "%02x", (unsigned char)key[i]);
  sprintf(at, "%s%s", user ? ".user" : "", suffix);
  return p;
}

// 1 and the bytes (malloc'd), 0 none, -1 failed (why in `why`).
static int secure_get(const char *dir, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  char *path = secure_path(dir, key, user, ""), *kr = secure_path(dir, key, user, ".kr");
  int marked = access(kr, F_OK) == 0;
  int kr_errno = errno;
  free(kr);
  if (marked) {
    snprintf(why, wl, "secure.get: Secret Service unavailable");
    free(path);
    return -1;
  }
  if (kr_errno != ENOENT) {
    snprintf(why, wl, "secure.get: %s", strerror(kr_errno));
    free(path);
    return -1;
  }
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  free(path);
  if (fd < 0) {
    if (errno == ENOENT) return 0;
    snprintf(why, wl, "secure.get: not read (%s)", strerror(errno));
    return -1;
  }
  size_t cap = 256, n = 0;
  uint8_t *b = (uint8_t *)malloc(cap);
  if (!b) abort();
  for (;;) {
    if (n == cap) {
      uint8_t *grown = (uint8_t *)malloc(cap * 2);
      if (!grown) abort();
      memcpy(grown, b, n);
      cs_wipe(b, n);
      free(b);
      b = grown;
      cap *= 2;
    }
    ssize_t r = read(fd, b + n, cap - n);
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) {
      snprintf(why, wl, "secure.get: not read (%s)", strerror(errno));
      close(fd);
      cs_wipe(b, n);
      free(b);
      return -1;
    }
    if (r == 0) break;
    n += (size_t)r;
  }
  close(fd);
  *out = b;
  *len = n;
  return 1;
}

static int mkdirs(const char *dir) {
  char *p = strdup(dir);
  if (!p) abort();
  for (char *s = p + 1; *s; s++) {
    if (*s != '/') continue;
    *s = 0;
    if (mkdir(p, 0700) != 0 && errno != EEXIST) {
      free(p);
      return 0;
    }
    *s = '/';
  }
  int ok = mkdir(p, 0700) == 0 || errno == EEXIST;
  free(p);
  return ok;
}

// (a test's own fsync, to make one fail: fsync outside tests)
#ifndef CORE_SECURE_FSYNC
#define CORE_SECURE_FSYNC(fd) fsync(fd)
#endif

// `path`'s directory entries made durable (fsync of the directory itself): 0 once done, else errno.
static int sync_dir(const char *path) {
  int fd = open(path, O_RDONLY | O_CLOEXEC
#ifdef O_DIRECTORY
                          | O_DIRECTORY
#endif
  );
  if (fd < 0) return errno;
  int e = CORE_SECURE_FSYNC(fd) != 0 ? errno : 0;
  if (close(fd) != 0 && !e) e = errno;
  return e;
}

// `dir`'s parent, malloc'd ("/" or "." where it has none).
static char *parent_of(const char *dir) {
  const char *cut = strrchr(dir, '/');
  char *p;
  if (!cut || cut == dir) {
    p = strdup(cut ? "/" : ".");
    if (!p) abort();
    return p;
  }
  size_t n = (size_t)(cut - dir);
  p = (char *)malloc(n + 1);
  if (!p) abort();
  memcpy(p, dir, n);
  p[n] = 0;
  return p;
}

static int secure_set(const char *dir, const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  // kept in the Secret Service by linux_core.c (its marker): not written over in a file here
  char *kr = secure_path(dir, key, user, ".kr");
  int marked = access(kr, F_OK) == 0;
  int kr_errno = errno;
  free(kr);
  if (marked) {
    snprintf(why, wl, "secure.set: Secret Service unavailable");
    return 0;
  }
  if (kr_errno != ENOENT) {
    snprintf(why, wl, "secure.set: %s", strerror(kr_errno));
    return 0;
  }
  if (!mkdirs(dir)) {
    snprintf(why, wl, "secure.set: not written (%s)", strerror(errno));
    return 0;
  }
  // the directory's own entry in its parent made durable first, on every set (as linux_core.c does): a set after one
  // whose parent sync failed finds the directory there, and must not take it as durable
  {
    char *parent = parent_of(dir);
    int e = sync_dir(parent);
    free(parent);
    if (e) {
      snprintf(why, wl, "secure.set: not written (parent directory not synced: %s)", strerror(e));
      return 0;
    }
  }
  char *path = secure_path(dir, key, user, ""), *tmp = secure_path(dir, key, user, ".new");
  // whole or not at all, readable by this user alone
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  int saved = fd < 0 ? errno : 0;
  for (size_t put = 0; !saved && put < blen;) {
    ssize_t w = write(fd, bytes + put, blen - put);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) saved = w < 0 ? errno : EIO;
    else put += (size_t)w;
  }
  if (fd >= 0) {
    if (!saved && CORE_SECURE_FSYNC(fd) != 0) saved = errno;
    if (close(fd) != 0 && !saved) saved = errno;
  }
  if (!saved && rename(tmp, path) != 0) saved = errno;
  // the rename made durable before the set is said done: a caller deleting what it moved here (an app's plain key file)
  // only after this answer never loses both to a power cut
  if (!saved) saved = sync_dir(dir);
  if (saved) {
    snprintf(why, wl, "secure.set: not written (%s)", strerror(saved));
    remove(tmp);
  }
  free(tmp);
  free(path);
  return !saved;
}

// Both values under `key`, whichever there is. Missing files are idempotent; real deletion failures, or a value kept in
// the Secret Service (its `.kr` marker), fail.
static int secure_delete(const char *dir, const char *key, char *why, size_t wl) {
  int ok = 1;
  for (int user = 0; user < 2; user++) {
    char *path = secure_path(dir, key, user, ""), *kr = secure_path(dir, key, user, ".kr");
    if (remove(path) != 0 && errno != ENOENT) {
      if (ok) snprintf(why, wl, "secure.delete: %s", strerror(errno));
      ok = 0;
    }
    if (access(kr, F_OK) == 0) {
      if (ok) snprintf(why, wl, "secure.delete: Secret Service unavailable");
      ok = 0;
    } else if (errno != ENOENT) {
      if (ok) snprintf(why, wl, "secure.delete: %s", strerror(errno));
      ok = 0;
    }
    free(kr);
    free(path);
  }
  return ok;
}

// The call's directory and generation, or NULL once its fault (a bad key, no directory, Android) is answered.
static char *ready(uint64_t *gen, int64_t id, const char *op, const char *key, int64_t key_len, int keyed) {
  char *dir = secure_dir(gen);
  const char *no = refused();
  int fault = keyed ? cs_key_fault(key, key_len) : 0;
  char why[64];
  if (fault) {
    snprintf(why, sizeof why, "%s: %s", op, fault == 1 ? "no key" : "bad key");
    cs_answer(*gen, id, NULL, why, NULL, 0, 0);
  } else if (no) {
    cs_answer(*gen, id, NULL, no, NULL, 0, 0);
  } else if (!dir) {
    cs_answer(*gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
  }
  if (fault || no || !dir) {
    free(dir);
    return NULL;
  }
  return dir;
}

void pion_core_secure_get(int64_t id, const char *key_p, int64_t key_len, int32_t user, const char *reason, int64_t reason_len) {
  (void)reason;
  (void)reason_len;
  uint64_t gen = 0;
  char *dir = ready(&gen, id, "secure.get", key_p, key_len, 1);
  if (!dir) return;
  char *key = cs_str(key_p, key_len);
  char why[300] = "";
  uint8_t *out = NULL;
  size_t len = 0;
  int got = secure_get(dir, key, user != 0, &out, &len, why, sizeof why);
  if (got > 0) cs_answer(gen, id, "{}", NULL, out, len, 1);
  else if (got == 0) cs_answer(gen, id, "{\"none\":true}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, NULL, why, NULL, 0, 0);
  if (out) cs_wipe(out, len), free(out);
  free(key);
  free(dir);
}

void pion_core_secure_get_many(int64_t id, const char *keys_p, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len) {
  (void)reason;
  (void)reason_len;
  uint64_t gen = 0;
  const char **keys = NULL;
  int64_t n = cs_split_keys(keys_p, keys_len, &keys);
  if (n < 0) {
    free(secure_dir(&gen));
    cs_answer(gen, id, NULL, "secure.getMany: bad key", NULL, 0, 0);
    return;
  }
  char *dir = ready(&gen, id, "secure.getMany", NULL, 0, 0);
  if (!dir) {
    free(keys);
    return;
  }
  char why[300] = "";
  uint8_t **vals = (uint8_t **)calloc((size_t)n + 1, sizeof *vals);
  size_t *lens = (size_t *)calloc((size_t)n + 1, sizeof *lens);
  int *got = (int *)calloc((size_t)n + 1, sizeof *got);
  if (!vals || !lens || !got) abort();
  int failed = 0;
  size_t total = 0;
  for (int64_t i = 0; i < n && !failed; i++) {
    int g = secure_get(dir, keys[i], user != 0, &vals[i], &lens[i], why, sizeof why);
    if (g < 0) failed = 1;
    else if (g > 0) got[i] = 1, total += lens[i];
  }
  if (failed) {
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
  } else {
    uint8_t *all = (uint8_t *)malloc(total ? total : 1);
    if (!all) abort();
    size_t at = 0;
    for (int64_t i = 0; i < n; i++)
      if (got[i] && lens[i]) memcpy(all + at, vals[i], lens[i]), at += lens[i];
    char *json = cs_sizes_json((size_t)n, lens, got);
    cs_answer(gen, id, json, NULL, all, total, 1);
    free(json);
    cs_wipe(all, total);
    free(all);
  }
  for (int64_t i = 0; i < n; i++)
    if (vals[i]) cs_wipe(vals[i], lens[i]), free(vals[i]);
  free(vals);
  free(lens);
  free(got);
  free(keys);
  free(dir);
}

void pion_core_secure_set(int64_t id, const char *key_p, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len) {
  uint64_t gen = 0;
  char *dir = ready(&gen, id, "secure.set", key_p, key_len, 1);
  if (!dir) return;
  char *key = cs_str(key_p, key_len);
  char why[300] = "";
  static const uint8_t none = 0;
  if (secure_set(dir, key, user != 0, bytes ? bytes : &none, bytes && bytes_len > 0 ? (size_t)bytes_len : 0, why, sizeof why))
    cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, NULL, why, NULL, 0, 0);
  free(key);
  free(dir);
}

void pion_core_secure_delete(int64_t id, const char *key_p, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = ready(&gen, id, "secure.delete", key_p, key_len, 1);
  if (!dir) return;
  char *key = cs_str(key_p, key_len);
  char why[300] = "";
  if (secure_delete(dir, key, why, sizeof why)) cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, NULL, why, NULL, 0, 0);
  free(key);
  free(dir);
}

void pion_core_secure_past(int64_t id, const char *key_p, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = ready(&gen, id, "secure.past", key_p, key_len, 1);
  if (!dir) return;
  cs_answer(gen, id, "{\"sizes\":[]}", NULL, NULL, 0, 1);
  free(dir);
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
  (void)reason;
  (void)reason_len;
  uint64_t gen = cs_now_gen();
  const char *no = refused();
  cs_answer(gen, id, no ? NULL : "{}", no, NULL, 0, 0);
}
