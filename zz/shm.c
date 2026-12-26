// The -shm file of a process that just died is still mapped by someone: does SQLite open the database?
#include <windows.h>
#include <stdio.h>
#include "sqlite3.h"
static int say(const char *what, sqlite3 *db, int rc) {
  printf("%s sqlite %s rc=%d ext=%d sys=%d %s\n", what, sqlite3_libversion(), rc, sqlite3_extended_errcode(db), sqlite3_system_errno(db), rc ? sqlite3_errmsg(db) : "");
  return rc;
}
int main(int argc, char **argv) {
  sqlite3 *db = 0;
  if (argc > 1) { // the station that is killed
    sqlite3_open("t.db", &db);
    int rc = sqlite3_exec(db, "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS t(x); INSERT INTO t VALUES(1)", 0, 0, 0);
    TerminateProcess(GetCurrentProcess(), rc ? 9 : 7); return 0;
  }
  char me[MAX_PATH], cmd[MAX_PATH + 16]; GetModuleFileNameA(0, me, MAX_PATH); snprintf(cmd, sizeof cmd, "\"%s\" child", me);
  int bad = 0;
  for (int held = 0; held < 2; held++) {
    DeleteFileA("t.db"); DeleteFileA("t.db-wal"); DeleteFileA("t.db-shm");
    STARTUPINFOA si = {sizeof si}; PROCESS_INFORMATION pi; DWORD code = 0;
    if (!CreateProcessA(0, cmd, 0, 0, 0, 0, 0, 0, &si, &pi)) return 2;
    WaitForSingleObject(pi.hProcess, INFINITE); GetExitCodeProcess(pi.hProcess, &code);
    if (code != 7) { printf("child ended %lu\n", code); return 3; }
    void *view = 0; HANDLE f = 0, m = 0;
    if (held) {
      f = CreateFileA("t.db-shm", GENERIC_READ | GENERIC_WRITE, 7, 0, OPEN_EXISTING, 0, 0); m = CreateFileMappingA(f, 0, PAGE_READWRITE, 0, 0, 0);
      view = MapViewOfFile(m, FILE_MAP_WRITE, 0, 0, 0); if (!view) { printf("no view %lu\n", GetLastError()); return 4; }
    }
    sqlite3_open("t.db", &db);
    int rc = say(held ? "mapped    " : "not mapped", db, sqlite3_exec(db, "PRAGMA synchronous = NORMAL; INSERT INTO t VALUES(2)", 0, 0, 0));
    if (!rc) { sqlite3_stmt *s; sqlite3_prepare_v2(db, "SELECT count(*) FROM t", -1, &s, 0); sqlite3_step(s); printf("  rows %d (2 is right)\n", sqlite3_column_int(s, 0)); sqlite3_finalize(s); }
    bad |= rc; sqlite3_close(db);
    if (view) { UnmapViewOfFile(view); CloseHandle(m); CloseHandle(f); }
  }
  return 0;
}
