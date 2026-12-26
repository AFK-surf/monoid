// The file at `from`, written whole beside `to`, renamed over it on Windows. One that is open elsewhere (a reader, a
// virus scanner) cannot be replaced for that moment: it is waited out as station_sys::write_file_atomic does, 300 ms at
// most. 0 when done, else Windows' error; `from` is left to the caller then.
#ifndef SF_REPLACE_FILE_WIN_H
#define SF_REPLACE_FILE_WIN_H
#include <windows.h>
static DWORD sf_replace_file(const wchar_t *from, const wchar_t *to) {
  for (DWORD ms = 20;; ms *= 2) {
    if (MoveFileExW(from, to, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return 0;
    DWORD err = GetLastError();
    // (one open elsewhere is refused as either of the first two, by how it was opened)
    if (ms > 160 || (err != ERROR_ACCESS_DENIED && err != ERROR_SHARING_VIOLATION && err != ERROR_LOCK_VIOLATION)) return err ? err : ERROR_GEN_FAILURE;
    Sleep(ms);
  }
}
#endif
