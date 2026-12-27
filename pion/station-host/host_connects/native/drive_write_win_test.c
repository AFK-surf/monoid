/* connects_drive_fs.c's hc_path_write_atomic on Windows, over a file another program has open: the write waits for it,
   while hc_path_rename, which moves people's files, says so at once. Its waits are this test's own: no clock.
   Built and run on Windows (scripts/windows-checks.ts), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o drive_write_win_test.exe drive_write_win_test.c -ladvapi32 -lbcrypt -lntdll */
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
static void waited(DWORD ms);
#define Sleep waited
#include "connects_drive_fs.c"
#undef Sleep

static HANDLE held = INVALID_HANDLE_VALUE;
static int waits, let_go_at;
static DWORD slept;
static void waited(DWORD ms) {
  slept += ms;
  if (++waits == let_go_at) { CloseHandle(held); held = INVALID_HANDLE_VALUE; }
}

static int failed = 0;
static void expect(int ok, const char *what) {
  printf("%s %s\n", ok ? "ok" : "FAIL", what);
  if (!ok) failed = 1;
}

static int holds(const wchar_t *path, const char *want) {
  char got[64] = { 0 };
  DWORD n = 0;
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (h == INVALID_HANDLE_VALUE) return 0;
  ReadFile(h, got, sizeof got - 1, &n, NULL);
  CloseHandle(h);
  return strcmp(got, want) == 0;
}

static int files_in(const wchar_t *dir) {
  wchar_t all[MAX_PATH + 8];
  _snwprintf(all, MAX_PATH + 8, L"%ls\\*", dir);
  WIN32_FIND_DATAW f;
  HANDLE h = FindFirstFileW(all, &f);
  int n = 0;
  if (h == INVALID_HANDLE_VALUE) return -1;
  do if (f.cFileName[0] != L'.') ++n; while (FindNextFileW(h, &f));
  FindClose(h);
  return n;
}

static void hold(const wchar_t *wide, int at) {
  held = CreateFileW(wide, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  expect(held != INVALID_HANDLE_VALUE, "another program has the file open");
  waits = 0;
  slept = 0;
  let_go_at = at;
}

static void let_go(void) {
  if (held != INVALID_HANDLE_VALUE) CloseHandle(held);
  held = INVALID_HANDLE_VALUE;
}

/* One write with the file open elsewhere until the `at`th wait (0: throughout). */
static int write_over(const wchar_t *wide, const char *path, const char *text, int at) {
  hold(wide, at);
  int rc = hc_path_write_atomic(path, text, (int32_t)strlen(text));
  let_go();
  return rc;
}

int main(void) {
  wchar_t tmp[MAX_PATH], dir[MAX_PATH], wide[MAX_PATH], other[MAX_PATH];
  char path[MAX_PATH * 3], moved[MAX_PATH * 3];
  GetTempPathW(MAX_PATH, tmp);
  _snwprintf(dir, MAX_PATH, L"%lsdrive-\u914d\u7f6e-%lu", tmp, (unsigned long)GetCurrentProcessId());
  _snwprintf(wide, MAX_PATH, L"%ls\\threads.json", dir);
  _snwprintf(other, MAX_PATH, L"%ls\\other.json", dir);
  WideCharToMultiByte(CP_UTF8, 0, wide, -1, path, sizeof path, NULL, NULL);
  WideCharToMultiByte(CP_UTF8, 0, other, -1, moved, sizeof moved, NULL, NULL);
  expect(CreateDirectoryW(dir, NULL), "a directory of its own");

  expect(hc_path_write_atomic(path, "one", 3) == 0 && holds(wide, "one") && waits == 0, "a new file is written at once");
  expect(hc_path_write_atomic(path, "two", 3) == 0 && holds(wide, "two") && waits == 0, "one nobody has open is replaced at once");
  expect(write_over(wide, path, "three", 1) == 0 && holds(wide, "three") && waits == 1, "one let go of is replaced at the next try");
  expect(write_over(wide, path, "four", 4) == 0 && holds(wide, "four") && waits == 4 && slept == 300, "it is waited for four times, 300 ms");
  expect(write_over(wide, path, "five", 0) == -EACCES && holds(wide, "four") && waits == 4, "one kept open is said to have failed, as it was");
  expect(files_in(dir) == 1, "nothing is left beside it");

  expect(hc_path_write_atomic(moved, "mine", 4) == 0, "a file to move");
  hold(wide, 0);
  int rc = hc_path_rename(moved, path);
  let_go();
  expect(rc == -EACCES && waits == 0 && holds(wide, "four") && holds(other, "mine"), "a person's file is not waited for");

  DeleteFileW(other);
  DeleteFileW(wide);
  RemoveDirectoryW(dir);
  return failed;
}
