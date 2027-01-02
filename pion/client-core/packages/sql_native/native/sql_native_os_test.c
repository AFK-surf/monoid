// sql_native_os.c's filesystem helpers, wait for an account's database as it opens (Invar starts a window of its own
// with INVAR_WINDOW: linux_life.h, mac_app.m, win_life.h), and Windows' exclusive `<path>-lock` cross-process lock.
// Run by pion-ui.yml on Linux (beside core_secure_posix_test.c) and on Windows (pion-app-host-windows-arm64):
//   cc -Wall -Wextra -Werror pion/client-core/packages/sql_native/native/sql_native_os_test.c -o t && ./t
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>

#include "sql_native_os.c"

static int failed;
#define CHECK(c, ...)                                                                                                  \
  do {                                                                                                                 \
    if (!(c)) {                                                                                                        \
      failed = 1;                                                                                                      \
      fprintf(stderr, "sql_native_os_test: " __VA_ARGS__);                                                             \
    }                                                                                                                  \
  } while (0)

#ifdef _WIN32

static int child_lock_try(const char *path) {
  int64_t h = sqn_win_lock_open(path, 0);
  if (h == 0) return 10;
  if (h > 0) {
    sqn_win_lock_close(h);
    return 20;
  }
  return 30;
}

static int run_child_lock_try(const char *path) {
  wchar_t exe[MAX_PATH];
  DWORD n = GetModuleFileNameW(NULL, exe, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) return -1;
  wchar_t *wpath = wide_of(path);
  if (wpath == NULL) return -1;
  wchar_t cmd[MAX_PATH + 64];
  int len = swprintf(cmd, sizeof cmd / sizeof cmd[0], L"\"%ls\" --child-lock-try", exe);
  if (len < 0 || (size_t)len >= sizeof cmd / sizeof cmd[0]) {
    free(wpath);
    return -1;
  }
  SetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", wpath);
  free(wpath);
  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  memset(&pi, 0, sizeof pi);
  BOOL ok = CreateProcessW(exe, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi);
  SetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", NULL);
  if (!ok) {
    return -1;
  }
  DWORD wait_rc = WaitForSingleObject(pi.hProcess, 10000);
  DWORD code = 99;
  if (wait_rc != WAIT_OBJECT_0 || !GetExitCodeProcess(pi.hProcess, &code)) {
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return -1;
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return (int)code;
}

static int child_lock_try_from_env(void) {
  DWORD need = GetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", NULL, 0);
  if (need == 0) return 31;
  wchar_t *w = (wchar_t *)malloc((size_t)need * sizeof(wchar_t));
  if (w == NULL) return 32;
  if (GetEnvironmentVariableW(L"SQN_CHILD_LOCK_PATH", w, need) == 0) {
    free(w);
    return 33;
  }
  int u8n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *u8 = u8n > 0 ? (char *)malloc((size_t)u8n) : NULL;
  if (u8 == NULL || WideCharToMultiByte(CP_UTF8, 0, w, -1, u8, u8n, NULL, NULL) <= 0) {
    free(u8);
    free(w);
    return 34;
  }
  free(w);
  int rc = child_lock_try(u8);
  free(u8);
  return rc;
}

static void rm_dir_utf8(const char *path) {
  wchar_t *w = wide_of(path);
  if (w != NULL) {
    RemoveDirectoryW(w);
    free(w);
  }
}

static void test_win_lock_roundtrip(const char *db, const char *lockf, const char *label) {
  int64_t lk = sqn_win_lock_open(db, 0);
  CHECK(lk > 0, "%s: win_lock_open failed: %lld\n", label, (long long)lk);
  if (lk > 0) {
    CHECK(sqn_win_is_remote_handle((HANDLE)(uintptr_t)lk) == 0, "%s: local lock handle flagged remote\n", label);
  }
  CHECK(sqn_win_lock_open(db, 0) == 0, "%s: same-process win_lock_open(0) should fail busy\n", label);

  uint64_t t0 = GetTickCount64();
  int child_busy = run_child_lock_try(db);
  uint64_t child_ms = GetTickCount64() - t0;
  CHECK(child_busy == 10, "%s: child while parent holds lock should return 10, got %d\n", label, child_busy);
  CHECK(child_ms < 2000, "%s: child fast-fail took too long: %llu ms\n", label, (unsigned long long)child_ms);

  CHECK(sqn_win_lock_open(db, 40) == 0, "%s: same-process win_lock_open(40) should time out busy\n", label);

  sqn_win_lock_close(lk);
  int child_free = run_child_lock_try(db);
  CHECK(child_free == 20, "%s: child after parent closes lock should return 20, got %d\n", label, child_free);
  CHECK(sqn_unlink_if_exists(lockf) == 0, "%s: unlink lock file failed\n", label);
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--child-lock-try") == 0) {
    return child_lock_try_from_env();
  }
  char tmp[MAX_PATH];
  DWORD tn = GetTempPathA(MAX_PATH, tmp);
  if (tn == 0 || tn >= MAX_PATH) return 1;
  while (tn > 0 && (tmp[tn - 1] == '\\' || tmp[tn - 1] == '/')) {
    tmp[--tn] = '\0';
  }
  char dir[MAX_PATH + 128];
  char sub[MAX_PATH + 160];
  char db[MAX_PATH + 200];
  char lockf[MAX_PATH + 216];
  snprintf(dir, sizeof dir, "%s\\sqn-os-test-%lu-%llu", tmp, (unsigned long)GetCurrentProcessId(),
           (unsigned long long)GetTickCount64());
  snprintf(sub, sizeof sub, "%s\\sub", dir);
  snprintf(db, sizeof db, "%s\\acct.db", sub);
  snprintf(lockf, sizeof lockf, "%s-lock", db);

  // Remote-volume detection: UNC and extended-length UNC must fall back (-1) without touching the network.
  CHECK(sqn_win_is_remote_path("\\\\server\\share\\a.db") == 1, "UNC backslash path must be remote\n");
  CHECK(sqn_win_is_remote_path("//server/share/a.db") == 1, "UNC slash path must be remote\n");
  CHECK(sqn_win_is_remote_path("\\\\?\\UNC\\server\\share\\a.db") == 1, "extended UNC path must be remote\n");
  CHECK(sqn_win_is_remote_path("\\\\?\\unc\\server\\share\\a.db") == 1, "lowercase extended UNC path must be remote\n");
  CHECK(sqn_win_is_remote_path(db) == 0, "local temp path must not be remote: %s\n", db);
  CHECK(sqn_win_lock_open("\\\\server\\share\\a.db", 0) == -1, "UNC win_lock_open must return -1\n");
  CHECK(sqn_win_lock_open("\\\\?\\UNC\\server\\share\\a.db", 0) == -1, "extended UNC win_lock_open must return -1\n");

  CHECK(sqn_mkdir_p(sub) == 0, "mkdir_p create failed\n");
  CHECK(sqn_mkdir_p(sub) == 0, "mkdir_p existing failed\n");
  CHECK(sqn_file_size(db) == -1, "missing file\n");

  HANDLE f = CreateFileA(db, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  CHECK(f != INVALID_HANDLE_VALUE, "create db file failed\n");
  if (f != INVALID_HANDLE_VALUE) {
    CloseHandle(f);
    CHECK(sqn_file_size(db) == 0, "empty file\n");
    f = CreateFileA(db, GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    DWORD wrote = 0;
    CHECK(f != INVALID_HANDLE_VALUE && WriteFile(f, "abc", 3, &wrote, NULL) && wrote == 3, "write db file failed\n");
    if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
    CHECK(sqn_file_size(db) == 3, "written file\n");
  }
  CHECK(sqn_unlink_if_exists(db) == 0 && sqn_file_size(db) == -1, "unlink existing failed\n");
  CHECK(sqn_unlink_if_exists(db) == 0, "unlink missing failed\n");

  SetEnvironmentVariableW(L"INVAR_WINDOW", NULL);
  CHECK(sqn_open_wait_ms() == 5000, "the app's window waits as a statement does: %d\n", (int)sqn_open_wait_ms());
  SetEnvironmentVariableW(L"INVAR_WINDOW", L"{\"page\":\"chat\"}");
  CHECK(sqn_open_wait_ms() == 0, "a window of its own (INVAR_WINDOW) waits none: %d\n", (int)sqn_open_wait_ms());
  SetEnvironmentVariableW(L"INVAR_WINDOW", L"");
  CHECK(sqn_open_wait_ms() == 5000, "an empty INVAR_WINDOW is none: %d\n", (int)sqn_open_wait_ms());
  SetEnvironmentVariableW(L"INVAR_WINDOW", NULL);

  test_win_lock_roundtrip(db, lockf, "ascii");

  // Non-ASCII (Chinese UTF-8) + URI-special `#`, `%` directory path (`?` is illegal on NTFS; escaped as UTF-8 hex for ASCII source).
  char usub[MAX_PATH + 200];
  char udb[MAX_PATH + 240];
  char ulockf[MAX_PATH + 256];
  snprintf(usub, sizeof usub, "%s\\\xE4\xB8\xAD\xE6\x96\x87#a%%20b%%2", dir);
  snprintf(udb, sizeof udb, "%s\\acct.db", usub);
  snprintf(ulockf, sizeof ulockf, "%s-lock", udb);
  CHECK(sqn_mkdir_p(usub) == 0, "mkdir_p unicode+#%% failed\n");
  CHECK(sqn_win_is_remote_path(udb) == 0, "unicode local path must not be remote\n");
  test_win_lock_roundtrip(udb, ulockf, "unicode+#%");
  rm_dir_utf8(usub);

  RemoveDirectoryA(sub);
  RemoveDirectoryA(dir);
  if (failed) return 1;
  puts("sql_native_os_test: ok");
  return 0;
}

#else

int main(void) {
  char path[] = "sqn-test-XXXXXX";
  int fd = mkstemp(path);
  if (fd < 0) return 1;
  CHECK(sqn_file_size(path) == 0, "empty file\n");
  CHECK(write(fd, "abc", 3) == 3 && sqn_file_size(path) == 3, "written file\n");
  close(fd);
  CHECK(unlink(path) == 0 && sqn_file_size(path) == -1, "missing file\n");
  unsetenv("INVAR_WINDOW");
  CHECK(sqn_open_wait_ms() == 5000, "the app's window waits as a statement does: %d\n", (int)sqn_open_wait_ms());
  // what Invar gives the run of a window it starts
  setenv("INVAR_WINDOW", "{\"page\":\"chat\"}", 1);
  CHECK(sqn_open_wait_ms() == 0, "a window of its own (INVAR_WINDOW) waits none: %d\n", (int)sqn_open_wait_ms());
  setenv("INVAR_WINDOW", "", 1);
  CHECK(sqn_open_wait_ms() == 5000, "an empty INVAR_WINDOW is none: %d\n", (int)sqn_open_wait_ms());
  unsetenv("INVAR_WINDOW");
  CHECK(sqn_win_lock_open("/unused/path.db", 0) == 1, "unix win_lock_open is a no-op returning 1\n");
  sqn_win_lock_close(1);
  if (failed) return 1;
  puts("sql_native_os_test: ok");
  return 0;
}

#endif
