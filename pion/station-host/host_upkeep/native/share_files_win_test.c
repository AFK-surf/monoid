/* share_files.c's upkeep_write_private on Windows, over a file another program has open: the write waits for it, and
   says it failed only where the file stays open. Its waits are this test's own: no clock.
   Built and run on Windows (scripts/windows-checks.ts), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o share_files_win_test.exe share_files_win_test.c -lws2_32 */
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <winsock2.h>
#include <windows.h>
static void waited(DWORD ms);
#define Sleep waited
#include "share_files.c"
#undef Sleep

int hn_random(void *out, size_t n) { (void)out; (void)n; return 0; }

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

/* One write with the file open elsewhere until the `at`th wait (0: throughout). */
static int write_over(const wchar_t *wide, const char *path, const char *text, int at) {
  held = CreateFileW(wide, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  expect(held != INVALID_HANDLE_VALUE, "another program has the file open");
  waits = 0;
  slept = 0;
  let_go_at = at;
  int ok = upkeep_write_private(path, text, (int)strlen(text));
  if (held != INVALID_HANDLE_VALUE) CloseHandle(held);
  return ok;
}

int main(void) {
  wchar_t tmp[MAX_PATH], dir[MAX_PATH], wide[MAX_PATH];
  char path[MAX_PATH * 3];
  GetTempPathW(MAX_PATH, tmp);
  _snwprintf(dir, MAX_PATH, L"%lsshare-\u914d\u7f6e-%lu", tmp, (unsigned long)GetCurrentProcessId());
  _snwprintf(wide, MAX_PATH, L"%ls\\config.json", dir);
  WideCharToMultiByte(CP_UTF8, 0, wide, -1, path, sizeof path, NULL, NULL);
  expect(CreateDirectoryW(dir, NULL), "a directory of its own");

  expect(upkeep_write_private(path, "one", 3) == 1 && holds(wide, "one") && waits == 0, "a new file is written at once");
  expect(upkeep_write_private(path, "two", 3) == 1 && holds(wide, "two") && waits == 0, "one nobody has open is replaced at once");
  expect(write_over(wide, path, "three", 1) == 1 && holds(wide, "three") && waits == 1, "one let go of is replaced at the next try");
  expect(write_over(wide, path, "four", 4) == 1 && holds(wide, "four") && waits == 4 && slept == 300, "it is waited for four times, 300 ms");
  int kept = write_over(wide, path, "five", 0);
  printf("an open file is refused with %d\n", -kept);
  expect((kept == -ERROR_ACCESS_DENIED || kept == -ERROR_SHARING_VIOLATION) && holds(wide, "four") && waits == 4, "one kept open is said to have failed and why, as it was");
  expect(files_in(dir) == 1, "nothing is left beside it");

  waits = 0;
  expect(sf_replace_file(L"no such file", wide) == ERROR_FILE_NOT_FOUND && waits == 0 && holds(wide, "four"), "an error that is no lock is not waited for");
  strcat(path, "\\inside");
  expect(upkeep_write_private(path, "six", 3) == -ERROR_PATH_NOT_FOUND && waits == 0, "nor is a file that cannot be made");

  DeleteFileW(wide);
  RemoveDirectoryW(dir);
  return failed;
}
