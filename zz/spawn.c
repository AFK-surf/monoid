// A process that starts threads is ended by another: what does _beginthreadex say in its last moments?
#include <windows.h>
#include <process.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
static volatile LONG made;
static unsigned __stdcall nothing(void *a) { (void)a; return 0; }
static unsigned __stdcall busy(void *a) {
  for (;;) {
    uintptr_t h = _beginthreadex(0, 8u << 20, nothing, 0, STACK_SIZE_PARAM_IS_A_RESERVATION, 0);
    if (!h) { DWORD e = GetLastError(); int n = errno; fprintf(stderr, "spawn failed errno=%d last=%lu\n", n, e); fflush(stderr); abort(); }
    WaitForSingleObject((HANDLE)h, INFINITE); CloseHandle((HANDLE)h); InterlockedIncrement(&made);
    if (a) Sleep(1);
  }
}
int main(int argc, char **argv) {
  if (argc > 1) {
    _set_abort_behavior(0, _WRITE_ABORT_MSG | _CALL_REPORTFAULT);
    for (int i = 0; i < 8; i++) _beginthreadex(0, 0, busy, (void *)(intptr_t)(i & 1), 0, 0);
    Sleep(atoi(argv[1])); printf("not ended by anyone: %ld threads made\n", made); fflush(stdout); _exit(0);
  }
  char me[MAX_PATH], cmd[MAX_PATH + 16]; GetModuleFileNameA(0, me, MAX_PATH);
  snprintf(cmd, sizeof cmd, "\"%s\" 15000", me); printf("left alone: "); fflush(stdout); int left = system(cmd); printf("  exit %d\n", left);
  snprintf(cmd, sizeof cmd, "\"%s\" 60000", me);
  int rounds = 0, said = 0, mine = 0; char first[200] = "";
  for (DWORD until = GetTickCount() + 45000; GetTickCount() < until; rounds++) {
    SECURITY_ATTRIBUTES sa = {sizeof sa, 0, TRUE}; HANDLE r, w; CreatePipe(&r, &w, &sa, 0); SetHandleInformation(r, HANDLE_FLAG_INHERIT, 0);
    STARTUPINFOA si = {sizeof si}; si.dwFlags = STARTF_USESTDHANDLES; si.hStdError = w; si.hStdOutput = w; PROCESS_INFORMATION pi;
    if (!CreateProcessA(0, cmd, 0, 0, TRUE, 0, 0, 0, &si, &pi)) return 2;
    CloseHandle(w); Sleep(60 + rounds % 40);
    DWORD before = WaitForSingleObject(pi.hProcess, 0), code = 0; char b[4096]; DWORD n = 0, t = 0;
    TerminateProcess(pi.hProcess, 77); WaitForSingleObject(pi.hProcess, INFINITE); GetExitCodeProcess(pi.hProcess, &code);
    while (t < sizeof b - 1 && ReadFile(r, b + t, sizeof b - 1 - t, &n, 0) && n) t += n; b[t] = 0;
    if (strstr(b, "spawn failed")) { said++; if (before == WAIT_TIMEOUT && code == 77) mine++; if (!first[0]) snprintf(first, sizeof first, "%.150s", b); }
    CloseHandle(r); CloseHandle(pi.hProcess); CloseHandle(pi.hThread);
  }
  printf("ended from outside: %d rounds, %d said the spawn failed, %d of those were alive when ended and have the ender's exit code\n  first: %s\n", rounds, said, mine, first);
  return 0;
}
