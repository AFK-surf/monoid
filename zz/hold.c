// Keeps a view of a file mapped until its stdin ends, as the memory of a process that was ended does until Windows lets it go.
#include <windows.h>
#include <stdio.h>
int wmain(int argc, wchar_t **argv) {
  HANDLE f = CreateFileW(argv[1], GENERIC_READ | GENERIC_WRITE, 7, 0, OPEN_EXISTING, 0, 0);
  HANDLE m = CreateFileMappingW(f, 0, PAGE_READWRITE, 0, 0, 0);
  void *v = m ? MapViewOfFile(m, FILE_MAP_WRITE, 0, 0, 0) : 0;
  if (!v) { printf("failed %lu\n", GetLastError()); return 1; }
  CloseHandle(m); CloseHandle(f); // (the view alone stays, as in a process being taken down)
  printf("held\n"); fflush(stdout);
  char c; while (fread(&c, 1, 1, stdin) == 1) {}
  return 0;
}
