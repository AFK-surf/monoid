// core_secure_posix.c's own test (Linux, macOS): secure.set → get (the same bytes, a 0600 file named by the key's
// hex) → get as the person's ({none}) → getMany ({sizes:[n,-1]}) → delete → get ({none}); a value's file there but not
// read (a directory, unreadable, its directory not looked into) is an error, never none; a value linux_core.c kept
// in the Secret Service (its `.kr` marker) is refused, never read as none; an answer to a call made before close is
// dropped. Each answer taken as the core takes it (pion_core_secure_take, after mb_core_wake).
// cc -Wall -Wextra -Werror core_secure_posix_test.c -lpthread
// fsync as core_secure_posix.c makes it, counted, the `fail_fsync`th one failing (EIO) once.
#include <errno.h>
#include <unistd.h>
static int fsyncs, fail_fsync;
static int test_fsync(int fd) {
  fsyncs++;
  if (fail_fsync && fsyncs == fail_fsync) {
    fail_fsync = 0;
    errno = EIO;
    return -1;
  }
  return fsync(fd);
}
#define CORE_SECURE_FSYNC(fd) test_fsync(fd)
#include "core_secure_posix.c"

#include <stdio.h>

static int wakes, bad;
void mb_core_wake(void) { wakes++; }

#define CHECK(c, ...)               \
  do {                              \
    if (!(c)) {                     \
      printf("FAIL: " __VA_ARGS__); \
      printf("\n");                 \
      bad = 1;                      \
    }                               \
  } while (0)

typedef struct {
  int64_t id;
  int kind;
  char text[256];
  uint8_t bytes[256];
  size_t blen;
} taken;

static taken take_one(int64_t want) {
  taken t;
  memset(&t, 0, sizeof t);
  t.kind = -1;
  int64_t n = 0;
  uint8_t *f = (uint8_t *)pion_core_secure_take(&n);
  if (!f) {
    printf("FAIL: no answer for %lld\n", (long long)want);
    bad = 1;
    return t;
  }
  uint64_t id = 0;
  for (int i = 0; i < 8; i++) id |= (uint64_t)f[i] << (8 * i);
  uint32_t tn = 0;
  for (int i = 0; i < 4; i++) tn |= (uint32_t)f[9 + i] << (8 * i);
  t.id = (int64_t)id;
  t.kind = f[8];
  memcpy(t.text, f + 13, tn < 255 ? tn : 255);
  t.blen = (size_t)n - 13 - tn;
  memcpy(t.bytes, f + 13 + tn, t.blen < 256 ? t.blen : 256);
  pion_core_secure_free(f, n);
  CHECK(t.id == want, "answer id %lld, not %lld", (long long)t.id, (long long)want);
  int64_t more = 0;
  CHECK(pion_core_secure_take(&more) == NULL, "a second answer for %lld", (long long)want);
  return t;
}

#define KEY(s) s, (int64_t)strlen(s)

int main(void) {
  char root[512];
  const char *tmp = getenv("TMPDIR");
  snprintf(root, sizeof root, "%s/core-secure-posix-%d/core", tmp && *tmp ? tmp : "/tmp", (int)getpid());
  pion_core_secure_get(100, KEY("k"), 0, KEY(""));
  taken t0 = take_one(100);
  CHECK(t0.kind == 2 && !strcmp(t0.text, CS_NO_DIR), "get before open: %s", t0.text);
  CHECK(pion_core_secure_open("", 0) == 0, "an empty directory opened");
  pion_core_secure_delete(101, KEY("k"));
  t0 = take_one(101);
  CHECK(t0.kind == 2 && !strcmp(t0.text, CS_NO_DIR), "delete with no directory: %s", t0.text);
  CHECK(pion_core_secure_open(KEY(root)) == 1, "open");
  const uint8_t value[] = {1, 2, 3, 250, 0, 7};
  // the parent directory's sync failing (the secure directory just made): the set fails, and the next set, finding the
  // directory there, syncs its parent again before it is said done (parent, the value, the secure directory)
  fsyncs = 0;
  fail_fsync = 1;
  pion_core_secure_set(102, KEY("parent-sync"), 0, value, sizeof value);
  t0 = take_one(102);
  CHECK(t0.kind == 2 && strstr(t0.text, "parent directory not synced") != NULL, "a parent not synced: %d %s", t0.kind, t0.text);
  fsyncs = 0;
  pion_core_secure_set(103, KEY("parent-sync"), 0, value, sizeof value);
  t0 = take_one(103);
  CHECK(t0.kind == 0 && fsyncs == 3, "the set after it: %d %s, %d fsyncs (parent, value, directory)", t0.kind, t0.text, fsyncs);
  // the secure directory's sync failing after the rename: not said done
  fsyncs = 0;
  fail_fsync = 3;
  pion_core_secure_set(104, KEY("parent-sync"), 0, value, sizeof value);
  t0 = take_one(104);
  CHECK(t0.kind == 2, "a directory not synced after the rename said done: %s", t0.text);
  pion_core_secure_delete(105, KEY("parent-sync"));
  t0 = take_one(105);
  wakes = 0;
  pion_core_secure_set(1, KEY("secure-test"), 0, value, sizeof value);
  taken t = take_one(1);
  CHECK(t.kind == 0 && !strcmp(t.text, "{}") && wakes == 1, "set: %d %s (%d wakes)", t.kind, t.text, wakes);
  char path[700];
  snprintf(path, sizeof path, "%s/secure/7365637572652d74657374", root);
  struct stat st;
  CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600, "kept as a 0600 file named by its hex");
  pion_core_secure_get(2, KEY("secure-test"), 0, KEY(""));
  t = take_one(2);
  CHECK(t.kind == 1 && t.blen == sizeof value && !memcmp(t.bytes, value, sizeof value), "get: %d %s", t.kind, t.text);
  pion_core_secure_get(3, KEY("secure-test"), 1, KEY("test"));
  t = take_one(3);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "get as the person's: %s", t.text);
  const char keys[] = "secure-test\0secure-test-missing\0";
  pion_core_secure_get_many(4, keys, sizeof keys - 1, 0, KEY(""));
  t = take_one(4);
  CHECK(t.kind == 1 && !strcmp(t.text, "{\"sizes\":[6,-1]}") && t.blen == 6, "getMany: %s", t.text);
  pion_core_secure_get_many(5, "a\0\0", 3, 0, KEY(""));
  t = take_one(5);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.getMany: bad key"), "getMany of an empty key: %s", t.text);
  pion_core_secure_ask(6, KEY("test"));
  t = take_one(6);
  CHECK(t.kind == 0 && !strcmp(t.text, "{}"), "ask: %s", t.text);
  pion_core_secure_delete(7, KEY("secure-test"));
  t = take_one(7);
  CHECK(t.kind == 0, "delete: %s", t.text);
  pion_core_secure_get(8, KEY("secure-test"), 0, KEY(""));
  t = take_one(8);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "get after delete: %s", t.text);
  // kept in the Secret Service by linux_core.c: refused, not none
  snprintf(path, sizeof path, "%s/secure/6b72.kr", root);
  int fd = open(path, O_WRONLY | O_CREAT, 0600);
  CHECK(fd >= 0, "marker");
  if (fd >= 0) close(fd);
  pion_core_secure_get(9, KEY("kr"), 0, KEY(""));
  t = take_one(9);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: Secret Service unavailable"), "marked get: %s", t.text);
  pion_core_secure_delete(10, KEY("kr"));
  t = take_one(10);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.delete: Secret Service unavailable"), "marked delete: %s", t.text);
  pion_core_secure_set(12, KEY("kr"), 0, value, sizeof value);
  t = take_one(12);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.set: Secret Service unavailable"), "marked set: %s", t.text);
  snprintf(path, sizeof path, "%s/secure/6b72", root);
  CHECK(access(path, F_OK) != 0, "a marked set wrote its value in a file");
  snprintf(path, sizeof path, "%s/secure/6b72.kr", root);
  remove(path);
  // a key with a line break, or none: refused
  pion_core_secure_set(13, KEY("k\nuser"), 0, value, sizeof value);
  t = take_one(13);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.set: bad key"), "set of a key with \\n: %s", t.text);
  pion_core_secure_get(14, KEY("k\r"), 0, KEY(""));
  t = take_one(14);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: bad key"), "get of a key with \\r: %s", t.text);
  pion_core_secure_get_many(15, "a\nb\0", 4, 0, KEY(""));
  t = take_one(15);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.getMany: bad key"), "getMany of a key with \\n: %s", t.text);
  pion_core_secure_delete(16, "", 0);
  t = take_one(16);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.delete: no key"), "delete of no key: %s", t.text);
  // a value's file there but not read (a directory in its place, one not readable) is an error, never none: taken
  // as none, a caller would make a key anew in place of the person's
  snprintf(path, sizeof path, "%s/secure/6c6f636b2d7369676e6572", root);
  CHECK(mkdir(path, 0700) == 0, "a directory in a value's place not made");
  pion_core_secure_get(17, KEY("lock-signer"), 0, KEY(""));
  t = take_one(17);
  CHECK(t.kind == 2, "a directory in a value's place taken as %s", t.text);
  pion_core_secure_get_many(18, "lock-signer\0", 12, 0, KEY(""));
  t = take_one(18);
  CHECK(t.kind == 2, "getMany of a directory in a value's place taken as %s", t.text);
  rmdir(path);
  if (geteuid() != 0) {
    pion_core_secure_set(19, KEY("lock-signer"), 0, value, sizeof value);
    t = take_one(19);
    CHECK(t.kind == 0, "set: %s", t.text);
    chmod(path, 0000);
    pion_core_secure_get(20, KEY("lock-signer"), 0, KEY(""));
    t = take_one(20);
    CHECK(t.kind == 2, "an unreadable value taken as %s", t.text);
    chmod(path, 0600);
    remove(path);
  }
  // the secure directory not looked into: an error, not none
  if (geteuid() != 0) {
    snprintf(path, sizeof path, "%s/secure", root);
    chmod(path, 0000);
    pion_core_secure_get(21, KEY("lock-signer"), 0, KEY(""));
    t = take_one(21);
    CHECK(t.kind == 2, "a secure directory not looked into taken as %s", t.text);
    chmod(path, 0700);
  }
  // answers to calls made before a close are dropped
  uint64_t old = cs_now_gen();
  pion_core_secure_close();
  cs_answer(old, 11, "{}", NULL, NULL, 0, 0);
  int64_t left = 0;
  CHECK(pion_core_secure_take(&left) == NULL, "an answer from before close");
  snprintf(path, sizeof path, "%s/secure", root);
  rmdir(path);
  rmdir(root);
  printf("core_secure_posix_test: %s\n", bad ? "FAILED" : "ok");
  return bad;
}
