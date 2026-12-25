// What a person who stops the station ends of it (local_end_held), and which station home a Windows app looks after (stillfail_station_win.c's local_resolve_target), told its product as an
// installed app is: by the program's own INVAR_ENV resource, never by the process's environment. Run in a profile of its
// own under %TEMP%; the Task Scheduler is never asked.
//   clang -Wall -Wno-unused-function -D_CRT_SECURE_NO_WARNINGS -Ipion/app/native pion/app/packages/stillfail_host/native/stillfail_station_win_test.c \
//     -lole32 -loleaut32 -lshell32 -ladvapi32 -luser32 -o t.exe && t.exe
#include "stillfail_station_win.c"

static int as_monoid;

// invar's host, made up: the process's environment first, then the program's resource (win_life.h's app_env)
const wchar_t *mb_win_env(const wchar_t *name) {
  const wchar_t *v = _wgetenv(name);
  if (v) return v;
  if (!as_monoid) return NULL;
  if (!wcscmp(name, L"STILLFAIL_STATION_ID") || !wcscmp(name, L"STILLFAIL_STATION_NAME")) return L"monoid";
  return NULL;
}
int32_t mb_win_launch_url(const wchar_t *url) {
  (void)url;
  return 0;
}
void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)channel, (void)json, (void)len, (void)bytes, (void)blen;
}
void invar_host_app_calls_utf8(invar_app_said_utf8_fn said, invar_app_tell_utf8_fn tell) { (void)said, (void)tell; }
int sf_speech_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  (void)name, (void)name_len, (void)reply, (void)reply_ctx;
  return 0;
}
int sf_speech_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  (void)name, (void)name_len, (void)arg, (void)arg_len;
  return 0;
}

int sf_handover_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  (void)name, (void)name_len, (void)reply, (void)reply_ctx;
  return 0;
}
int sf_handover_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  (void)name, (void)name_len, (void)arg, (void)arg_len;
  return 0;
}

static WCHAR root[MAX_PATH], home[MAX_PATH];
static int bad, profiles;

// a new person's profile, with nothing in it
static void profile(void) {
  WCHAR v[MAX_PATH * 2];
  _snwprintf(home, MAX_PATH, L"%ls\\%d", root, ++profiles);
  CreateDirectoryW(home, NULL);
  _wputenv_s(L"USERPROFILE", home);
  _snwprintf(v, MAX_PATH * 2, L"%ls\\Roaming", home);
  CreateDirectoryW(v, NULL);
  _wputenv_s(L"APPDATA", v);
  _snwprintf(v, MAX_PATH * 2, L"%ls\\Local", home);
  CreateDirectoryW(v, NULL);
  _wputenv_s(L"LOCALAPPDATA", v);
}

// a directory of the profile's, with those above it
static void dir(const WCHAR *at) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\%ls", home, at);
  for (WCHAR *p = path + wcslen(home) + 1; *p; p++)
    if (*p == L'\\') *p = 0, CreateDirectoryW(path, NULL), *p = L'\\';
  CreateDirectoryW(path, NULL);
}

static void is(const char *what, const WCHAR *leaf, const WCHAR *task) {
  WCHAR data[MAX_PATH], named[128], want[MAX_PATH * 2];
  local_resolve_target(NULL, data, MAX_PATH, named, 128);
  _snwprintf(want, MAX_PATH * 2, L"%ls\\%ls", home, leaf);
  if (!wcscmp(data, want) && !wcscmp(named, task)) return;
  printf("stillfail_station_win_test: FAIL: %s\n  got : %ls (%ls)\n  want: %ls (%ls)\n", what, data, named, want, task);
  bad = 1;
}

// the directories made here taken away (there is no file in them)
static void gone(const WCHAR *at) {
  WCHAR path[MAX_PATH * 2];
  WIN32_FIND_DATAW e;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\*", at);
  HANDLE h = FindFirstFileW(path, &e);
  if (h != INVALID_HANDLE_VALUE) {
    do {
      if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
      _snwprintf(path, MAX_PATH * 2, L"%ls\\%ls", at, e.cFileName);
      gone(path);
    } while (FindNextFileW(h, &e));
    FindClose(h);
  }
  RemoveDirectoryW(at);
}

// a program that waits until it is ended, `exe` its file
static PROCESS_INFORMATION waits(const WCHAR *exe) {
  WCHAR line[MAX_PATH * 3];
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  memset(&pi, 0, sizeof pi);
  _snwprintf(line, MAX_PATH * 3, L"\"%ls\" -n 600 127.0.0.1", exe);
  if (!CreateProcessW(NULL, line, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
    bad = 1;
    printf("cannot start a program: %lu\n", (unsigned long)GetLastError());
  }
  return pi;
}

static void runner_file(const WCHAR *data, const WCHAR *name, DWORD runner, DWORD agent, ULONGLONG at) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\runners\\%ls.json", data, name);
  FILE *f = _wfopen(path, L"wb");
  // (longer than what is read of it, as one with an agent's long arguments)
  fprintf(f, "{\"id\":\"a\",\"runner\":%lu,\"pid\":%lu,\"pgid\":%lu,\"startedAt\":%llu,\"program\":\"x\",\"args\":[\"%05000d\"]}\n",
          (unsigned long)runner, (unsigned long)agent, (unsigned long)agent, at, 0);
  fclose(f);
}

static void ended(const char *what, HANDLE h, int want) {
  if ((WaitForSingleObject(h, 0) == WAIT_OBJECT_0) == want) return;
  bad = 1;
  printf("%s: %s\n", what, want ? "still runs" : "was ended");
}

// a station stopped by a person: its runners and their agents end, what only has a pid of one's does not
static void stopped(void) {
  WCHAR data[MAX_PATH], ping[MAX_PATH], runner[MAX_PATH];
  profile();
  dir(L".monoid\\run\\runners");
  _snwprintf(data, MAX_PATH, L"%ls\\.monoid", home);
  GetSystemDirectoryW(ping, MAX_PATH - 16);
  wcscat(ping, L"\\ping.exe");
  _snwprintf(runner, MAX_PATH, L"%ls\\stillfail-runner.exe", home);
  CopyFileW(ping, runner, FALSE);
  PROCESS_INFORMATION r = waits(runner), a = waits(ping), other = waits(runner), plain = waits(ping);
  runner_file(data, L"now", r.dwProcessId, a.dwProcessId, local_began(a.hProcess));
  runner_file(data, L"reused", other.dwProcessId, a.dwProcessId, local_began(other.hProcess) - 5000);
  runner_file(data, L"no-runner", plain.dwProcessId, a.dwProcessId, local_began(plain.hProcess));
  local_held held[LOCAL_HELD_MOST];
  int n = local_runners(data, held);
  if (n != 2) {
    bad = 1;
    printf("a station's runners: %d processes, not 2\n", n);
  }
  local_end_held(held, n);
  ended("the runner", r.hProcess, 1);
  ended("its agent", a.hProcess, 1);
  ended("a runner that has another's pid", other.hProcess, 0);
  ended("a program that has a runner's pid", plain.hProcess, 0);
  TerminateProcess(other.hProcess, 1);
  TerminateProcess(plain.hProcess, 1);
  WaitForSingleObject(other.hProcess, INFINITE);
  WaitForSingleObject(plain.hProcess, INFINITE);
}

int main(void) {
  WCHAR tmp[MAX_PATH];
  GetTempPathW(MAX_PATH, tmp);
  // (one no run before left behind)
  int n = 0;
  do _snwprintf(root, MAX_PATH, L"%lsstation-home-%lu-%d", tmp, (unsigned long)GetCurrentProcessId(), n++);
  while (!CreateDirectoryW(root, NULL) && GetLastError() == ERROR_ALREADY_EXISTS);
  _wputenv_s(L"STILLFAIL_STATION_ID", L"");
  _wputenv_s(L"STILLFAIL_STATION_NAME", L"");

  profile();
  is("still.fail's app on a new computer", L".stillfail", L"still.fail station");

  as_monoid = 1;
  profile();
  is("monoid's app on a new computer", L".monoid", L"monoid station");
  dir(L".monoid\\bundled\\1");
  is("monoid's app, its own station made", L".monoid", L"monoid station");

  profile();
  dir(L".stillfail\\bundled\\1");
  is("a station a monoid app made in .stillfail before", L".stillfail", L"still.fail station");
  dir(L".monoid\\app");
  is("the same beside a .monoid the install command made", L".stillfail", L"still.fail station");
  dir(L".stillfail\\app");
  is("the same once the app installed it", L".stillfail", L"still.fail station");
  dir(L"Roaming\\still.fail");
  is("a .stillfail that is still.fail's app's, beside .monoid", L".monoid", L"monoid station");

  static const WCHAR *const others[] = {L"Roaming\\youdid.wtf", L"Local\\fail.still.mbui"};
  for (int i = 0; i < 2; i++) {
    profile();
    dir(L".stillfail\\bundled\\1");
    dir(L".monoid\\app");
    dir(others[i]);
    is(i ? "the preview's .stillfail, beside .monoid" : "the beta's .stillfail, beside .monoid", L".monoid", L"monoid station");
  }

  profile();
  dir(L".stillfail\\bundled\\1");
  dir(L".stillfail\\uninstalled");
  dir(L".monoid\\app");
  is("a .stillfail taken away, beside .monoid", L".monoid", L"monoid station");

  profile();
  dir(L".stillfail\\app");
  is("a still.fail station installed before monoid came", L".stillfail", L"still.fail station");
  dir(L".monoid\\app");
  is("both installed", L".monoid", L"monoid station");

  stopped();

  gone(root);
  if (!bad) printf("stillfail_station_win_test: which home each app looks after, and what a stopped station leaves\n");
  return bad;
}
