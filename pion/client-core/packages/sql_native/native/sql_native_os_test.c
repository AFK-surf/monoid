// sql_native_os.c's filesystem helpers, wait for an account's database as it opens (Invar starts a window of its own
// with INVAR_WINDOW: linux_life.h, mac_app.m, win_life.h), and Windows' exclusive `<path>-lock` cross-process lock.
// Run by pion-ui.yml on Linux (beside core_secure_posix_test.c) and on Windows (pion-app-host-windows-arm64):
//   cc -Wall -Wextra -Werror pion/client-core/packages/sql_native/native/sql_native_os_test.c -o t && ./t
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
  char exe[MAX_PATH];
  DWORD n = GetModuleFileNameA(NULL, exe, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) return -1;
  char cmd[MAX_PATH + 1024];
  int len = snprintf(cmd, sizeof cmd, "\"%s\" --child-lock-try \"%s\"", exe, path);
  if (len < 0 || (size_t)len >= sizeof cmd) return -1;
  STARTUPINFOA si;
  PROCESS_INFORMATION pi;
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  memset(&pi, 0, sizeof pi);
  if (!CreateProcessA(exe, cmd, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) {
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

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--child-lock-try") == 0) {
    return child_lock_try(argv[2]);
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

  int64_t lk = sqn_win_lock_open(db, 0);
  CHECK(lk > 0, "win_lock_open failed: %lld\n", (long long)lk);
  CHECK(sqn_win_lock_open(db, 0) == 0, "same-process win_lock_open(0) should fail busy\n");

  uint64_t t0 = GetTickCount64();
  int child_busy = run_child_lock_try(db);
  uint64_t child_ms = GetTickCount64() - t0;
  CHECK(child_busy == 10, "child while parent holds lock should return 10, got %d\n", child_busy);
  CHECK(child_ms < 2000, "child fast-fail took too long: %llu ms\n", (unsigned long long)child_ms);

  CHECK(sqn_win_lock_open(db, 40) == 0, "same-process win_lock_open(40) should time out busy\n");

  sqn_win_lock_close(lk);
  int child_free = run_child_lock_try(db);
  CHECK(child_free == 20, "child after parent closes lock should return 20, got %d\n", child_free);

  CHECK(sqn_unlink_if_exists(lockf) == 0, "unlink lock file failed\n");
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
