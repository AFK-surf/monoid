// What a person who stops the station or starts it again ends of it (local_act), and which station home a Windows app looks after (stillfail_station_win.c's local_resolve_target), told its product as an
// installed app is: by the program's own INVAR_ENV resource, never by the process's environment. Run in a profile of its
// own under %TEMP%; the Task Scheduler is never asked.
//   clang -Wall -Wno-unused-function -D_CRT_SECURE_NO_WARNINGS -Ipion/app/native pion/app/packages/stillfail_host/native/stillfail_station_win_test.c \
//     -lole32 -loleaut32 -lshell32 -ladvapi32 -luser32 -o t.exe && t.exe
#include "stillfail_station_win.c"

static int as_monoid;
static HANDLE told;  // the app told that its station changed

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
  (void)json, (void)len, (void)bytes, (void)blen;
  if (told && !strcmp(channel, "local_station")) SetEvent(told);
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

// This program run again as a runner, `exe` a copy of it: it starts an agent, says its pid and waits for it. `agent`: a
// handle of that one and its pid.
static PROCESS_INFORMATION runs(const WCHAR *exe, local_held *agent) {
  WCHAR line[MAX_PATH * 2];
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  HANDLE said, says;
  DWORD n = 0;
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  memset(&pi, 0, sizeof pi);
  memset(agent, 0, sizeof *agent);
  _snwprintf(line, MAX_PATH * 2, L"\"%ls\" --runner", exe);
  CreatePipe(&said, &says, &sa, 0);
  SetHandleInformation(said, HANDLE_FLAG_INHERIT, 0);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdOutput = says;
  if (!CreateProcessW(NULL, line, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) bad = 1, printf("cannot start a runner: %lu\n", (unsigned long)GetLastError());
  CloseHandle(says);
  if (ReadFile(said, &agent->pid, sizeof agent->pid, &n, NULL) && n == sizeof agent->pid) agent->h = OpenProcess(PROCESS_ALL_ACCESS, FALSE, agent->pid);
  if (!agent->h) bad = 1, printf("a runner started no agent\n");
  CloseHandle(said);
  return pi;
}

static int as_runner(const WCHAR *ping) {
  PROCESS_INFORMATION agent = waits(ping);
  DWORD n;
  if (!agent.hProcess || !WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), &agent.dwProcessId, sizeof agent.dwProcessId, &n, NULL)) return 1;
  WaitForSingleObject(agent.hProcess, INFINITE);
  return 0;
}

static void ping_exe(WCHAR *ping) {
  GetSystemDirectoryW(ping, MAX_PATH - 16);
  wcscat(ping, L"\\ping.exe");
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

static void launcher_file(const WCHAR *data, DWORD pid, ULONGLONG at) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\station.json", data);
  FILE *f = _wfopen(path, L"wb");
  fprintf(f, "{\"pid\":%lu,\"startedAt\":%llu,\"version\":\"1\"}\n", (unsigned long)pid, at);
  fclose(f);
}

static void acted(const char *verb, WCHAR *data, WCHAR *command) {
  local_job j;
  memset(&j, 0, sizeof j);
  strcpy(j.verb, verb);
  j.data = data;
  j.command = command;
  j.channel = L"";
  WCHAR *failed = local_act(&j);
  if (!failed) return;
  bad = 1;
  printf("%s failed: %ls\n", verb, failed);
  free(failed);
}

static void over(PROCESS_INFORMATION *p) {
  TerminateProcess(p->hProcess, 1);
  WaitForSingleObject(p->hProcess, INFINITE);
}

// a station started again by a person: what runs it ends, its agents go on. Stopped: its runners and their agents end too.
// What only has a pid of one's never does.
static void stopped(void) {
  WCHAR data[MAX_PATH], ping[MAX_PATH], runner[MAX_PATH], launcher[MAX_PATH], self[MAX_PATH], later[MAX_PATH * 3];
  local_held a, crashed, late, busy;
  profile();
  dir(L".monoid\\run\\runners");
  _snwprintf(data, MAX_PATH, L"%ls\\.monoid", home);
  ping_exe(ping);
  GetModuleFileNameW(NULL, self, MAX_PATH);
  _snwprintf(runner, MAX_PATH, L"%ls\\stillfail-runner.exe", home);
  _snwprintf(launcher, MAX_PATH, L"%ls\\stillfail-station.exe", home);
  CopyFileW(self, runner, FALSE);
  CopyFileW(ping, launcher, FALSE);
  PROCESS_INFORMATION r = runs(runner, &a), other = runs(runner, &busy), plain = waits(ping);
  PROCESS_INFORMATION gone_runner = runs(runner, &crashed), late_runner = runs(runner, &late);
  PROCESS_INFORMATION before = waits(launcher), after = waits(launcher), another = waits(launcher);
  runner_file(data, L"now", r.dwProcessId, a.pid, local_began(a.h));
  runner_file(data, L"reused", other.dwProcessId, a.pid, local_began(other.hProcess) - 5000);
  runner_file(data, L"no-runner", plain.dwProcessId, a.pid, local_began(plain.hProcess));
  // (its agent ended, and that one's pid is another program's since, which began as late as its agent may have)
  runner_file(data, L"agent-reused", r.dwProcessId, plain.dwProcessId, local_began(plain.hProcess));
  over(&gone_runner);
  runner_file(data, L"crashed", gone_runner.dwProcessId, crashed.pid, local_began(crashed.h));
  // (another runner's agent, by the file of one that is over)
  runner_file(data, L"crashed-reused", gone_runner.dwProcessId, busy.pid, local_began(busy.h));
  // (it said so an hour after it began: the station it runs was taken over since)
  launcher_file(data, before.dwProcessId, local_began(before.hProcess) + 3600000);
  acted("restart", data, NULL);
  ended("the launcher, as the station is started again", before.hProcess, 1);
  ended("a runner, as the station is started again", r.hProcess, 0);
  ended("an agent, as the station is started again", a.h, 0);
  launcher_file(data, another.dwProcessId, local_began(another.hProcess) - 5000);
  acted("restart", data, NULL);
  ended("a launcher that has another's pid", another.hProcess, 0);
  launcher_file(data, plain.dwProcessId, 0);
  acted("restart", data, NULL);
  ended("a program that has a launcher's pid", plain.hProcess, 0);
  // (with no station up, it says no time)
  launcher_file(data, after.dwProcessId, 0);
  // (one the station starts as it is being stopped: its file comes only as the task is ended)
  runner_file(data, L"late", late_runner.dwProcessId, late.pid, local_began(late.h));
  _snwprintf(later, MAX_PATH * 3, L"%ls\\run\\runners\\late.json", data);
  _snwprintf(self, MAX_PATH, L"%ls\\late", data);
  MoveFileW(later, self);
  _snwprintf(later, MAX_PATH * 3, L"cmd.exe /c move /y \"%ls\" \"%ls\\run\\runners\\late.json\" >nul", self, data);
  acted("stop", data, later);
  ended("the agent of a runner that is over", crashed.h, 1);
  ended("a runner started as the station was stopped", late_runner.hProcess, 1);
  ended("its agent started then", late.h, 1);
  ended("another runner's agent", busy.h, 0);
  ended("the launcher", after.hProcess, 1);
  ended("the runner", r.hProcess, 1);
  ended("its agent", a.h, 1);
  ended("a runner that has another's pid", other.hProcess, 0);
  ended("a program that has a runner's pid", plain.hProcess, 0);
  over(&other), over(&plain), over(&another);
  WCHAR *clear_err = local_stopped_clear(data);
  if (clear_err) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: clear after stopped failed: %ls\n", clear_err);
    free(clear_err);
  }
}

static int sentinel_is_empty(const WCHAR *data) {
  WCHAR path[MAX_PATH * 2];
  if (!local_stopped_path(data, path, MAX_PATH * 2)) return 0;
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                         FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  LARGE_INTEGER size;
  BY_HANDLE_FILE_INFORMATION info;
  int ok = h != INVALID_HANDLE_VALUE && GetFileInformationByHandle(h, &info) &&
           !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
           GetFileSizeEx(h, &size) && size.QuadPart == 0;
  if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
  return ok;
}

static void expect_err(const char *what, WCHAR *err) {
  if (err) {
    free(err);
    return;
  }
  bad = 1;
  printf("stillfail_station_win_test: FAIL: expected error: %s\n", what);
}

static void expect_ok(const char *what, WCHAR *err) {
  if (!err) return;
  bad = 1;
  printf("stillfail_station_win_test: FAIL: %s: %ls\n", what, err);
  free(err);
}

// Stopping writes an empty <data>\stopped sentinel before running the stop command (or ending the launcher), only when
// <data> exists as a directory; clearing deletes it non-recursively and tolerates a missing file.
static void stopped_sentinel(void) {
  WCHAR data[MAX_PATH], missing[MAX_PATH], file_path[MAX_PATH], cmd[MAX_PATH * 3], stopped_dir[MAX_PATH * 2],
      keep_path[MAX_PATH * 2], ran_path[MAX_PATH * 2];
  int n;
  profile();
  n = _snwprintf(missing, MAX_PATH, L"%ls\\.missing", home);
  if (n < 0 || n >= MAX_PATH) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: missing path truncated\n");
    return;
  }
  expect_ok("write missing dir is no-op", local_stopped_write(missing));
  if (GetFileAttributesW(missing) != INVALID_FILE_ATTRIBUTES) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: stopped sentinel created missing data dir\n");
  }
  expect_ok("clear missing dir is no-op", local_stopped_clear(missing));

  n = _snwprintf(file_path, MAX_PATH, L"%ls\\.file", home);
  if (n < 0 || n >= MAX_PATH) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: file_path truncated\n");
    return;
  }
  HANDLE f = CreateFileW(file_path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f == INVALID_HANDLE_VALUE) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: could not create regular file data path\n");
    return;
  }
  DWORD wrote = 0;
  WriteFile(f, "x", 1, &wrote, NULL);
  CloseHandle(f);
  expect_ok("write regular file data path is no-op", local_stopped_write(file_path));
  f = CreateFileW(file_path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  char ch = 0;
  DWORD got = 0;
  int same = f != INVALID_HANDLE_VALUE && ReadFile(f, &ch, 1, &got, NULL) && got == 1 && ch == 'x';
  if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
  if (!same) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: regular file data path changed\n");
  }
  expect_ok("clear regular file data path is no-op", local_stopped_clear(file_path));
  DeleteFileW(file_path);

  dir(L".monoid\\run");
  n = _snwprintf(data, MAX_PATH, L"%ls\\.monoid", home);
  if (n < 0 || n >= MAX_PATH) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: data path truncated\n");
    return;
  }
  // Prove the sentinel exists on disk before the stop command runs.
  n = _snwprintf(cmd, MAX_PATH * 3, L"cmd.exe /c if not exist \"%ls\\stopped\" exit 9", data);
  if (n < 0 || n >= MAX_PATH * 3) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: cmd path truncated\n");
    return;
  }
  acted("stop", data, cmd);
  if (!sentinel_is_empty(data)) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: stop did not write empty stopped sentinel\n");
  }
  // Stale non-empty sentinel is truncated to empty on stop.
  wrote = 0;
  f = local_stopped_path(data, stopped_dir, MAX_PATH * 2)
          ? CreateFileW(stopped_dir, GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL)
          : INVALID_HANDLE_VALUE;
  if (f == INVALID_HANDLE_VALUE || !WriteFile(f, "stale", 5, &wrote, NULL) || wrote != 5) {
    if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
    bad = 1;
    printf("stillfail_station_win_test: FAIL: could not write stale stopped sentinel\n");
    return;
  }
  CloseHandle(f);
  acted("stop", data, cmd);
  if (!sentinel_is_empty(data)) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: stop did not truncate existing stopped sentinel\n");
  }
  expect_ok("clear existing stopped sentinel", local_stopped_clear(data));
  if (local_has(data, L"stopped")) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: local_stopped_clear did not remove stopped sentinel\n");
  }
  expect_ok("clear absent stopped sentinel", local_stopped_clear(data));

  // If <data>\stopped is a directory, both write and clear fail without deleting it, and stop does not run command.
  if (!local_stopped_path(data, stopped_dir, MAX_PATH * 2) || !CreateDirectoryW(stopped_dir, NULL)) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: could not create stopped dir\n");
    return;
  }
  n = _snwprintf(keep_path, MAX_PATH * 2, L"%ls\\keep", stopped_dir);
  if (n < 0 || n >= MAX_PATH * 2) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: keep_path truncated\n");
    return;
  }
  f = CreateFileW(keep_path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
  expect_err("write refuses directory sentinel", local_stopped_write(data));
  expect_err("clear refuses directory sentinel", local_stopped_clear(data));
  if (GetFileAttributesW(keep_path) == INVALID_FILE_ATTRIBUTES) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: clear deleted directory sentinel contents\n");
  }
  n = _snwprintf(ran_path, MAX_PATH * 2, L"%ls\\ran", data);
  if (n < 0 || n >= MAX_PATH * 2) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: ran_path truncated\n");
    return;
  }
  n = _snwprintf(cmd, MAX_PATH * 3, L"cmd.exe /c echo bad > \"%ls\"", ran_path);
  if (n < 0 || n >= MAX_PATH * 3) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: ran cmd truncated\n");
    return;
  }
  local_job j;
  memset(&j, 0, sizeof j);
  strcpy(j.verb, "stop");
  j.data = data;
  j.command = cmd;
  j.channel = L"";
  expect_err("local_act stop fails when sentinel is directory", local_act(&j));
  if (GetFileAttributesW(ran_path) != INVALID_FILE_ATTRIBUTES) {
    bad = 1;
    printf("stillfail_station_win_test: FAIL: stop ran command despite sentinel write failure\n");
    DeleteFileW(ran_path);
  }
  DeleteFileW(keep_path);
  RemoveDirectoryW(stopped_dir);
}

// one with no door any more as it is first watched (it was closing as the app opened): its end is told
static void closing(void) {
  WCHAR data[MAX_PATH], ping[MAX_PATH];
  profile();
  dir(L".monoid\\run");
  _snwprintf(data, MAX_PATH, L"%ls\\.monoid", home);
  ping_exe(ping);
  PROCESS_INFORMATION p = waits(ping);
  launcher_file(data, p.dwProcessId, local_began(p.hProcess));
  told = CreateEventW(NULL, TRUE, FALSE, NULL);
  own_watch(data);
  over(&p);
  if (WaitForSingleObject(told, 10000) != WAIT_OBJECT_0) bad = 1, printf("a station that ended with no door was not told\n");
}

static void make_junction(const WCHAR *link, const WCHAR *target) {
  WCHAR cmd[MAX_PATH * 4];
  _snwprintf(cmd, MAX_PATH * 4, L"cmd.exe /c mklink /J \"%ls\" \"%ls\" >nul 2>&1", link, target);
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  memset(&pi, 0, sizeof pi);
  if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
    WaitForSingleObject(pi.hProcess, 10000);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
  }
}

static void moved_and_progress(void) {
  WCHAR link[MAX_PATH], target[MAX_PATH], ps1[MAX_PATH * 2], read_target[MAX_PATH * 2];
  as_monoid = 0;
  profile();
  _snwprintf(link, MAX_PATH, L"%ls\\.stillfail", home);
  _snwprintf(target, MAX_PATH, L"%ls\\moved-data", home);
  CreateDirectoryW(target, NULL);
  make_junction(link, target);

  // Valid junction -> local_read_junction + local_probe emits "at" and not "away"
  if (!local_read_junction(link, read_target, MAX_PATH * 2) || _wcsicmp(read_target, target) != 0) {
    bad = 1;
    printf("local_read_junction failed: got '%ls' want '%ls'\n", read_target, target);
  }
  WCHAR tiny[8];
  if (local_read_junction(link, tiny, 8)) {
    bad = 1;
    printf("local_read_junction should return 0 when buffer is too small (got '%ls')\n", tiny);
  }
  if (local_moves(link)) {
    bad = 1;
    printf("local_moves should be 0 when app\\bin\\stillfail.ps1 is missing\n");
  }
  WCHAR app_bin[MAX_PATH * 2];
  _snwprintf(app_bin, MAX_PATH * 2, L"%ls\\app", target);
  CreateDirectoryW(app_bin, NULL);
  _snwprintf(app_bin, MAX_PATH * 2, L"%ls\\app\\bin", target);
  CreateDirectoryW(app_bin, NULL);
  _snwprintf(ps1, MAX_PATH * 2, L"%ls\\app\\bin\\stillfail.ps1", target);
  FILE *f = _wfopen(ps1, L"wb");
  if (f) {
    fprintf(f, "# old script\nfunction Uninstall([bool] $purge) {}\n");
    fclose(f);
  }
  if (local_moves(link)) {
    bad = 1;
    printf("local_moves should be 0 without function Move\n");
  }
  f = _wfopen(ps1, L"wb");
  if (f) {
    fprintf(f, "# new script\nfunction Move-StationData([string] $pick) {}\n");
    fclose(f);
  }
  if (!local_moves(link)) {
    bad = 1;
    printf("local_moves should be 1 with function Move-StationData\n");
  }

  station_probe p;
  memset(&p, 0, sizeof p);
  local_probe(&p);
  if (!p.body || !strstr(p.body, "\"at\":\"") || strstr(p.body, "\"away\":true") || !strstr(p.body, "\"moves\":true")) {
    bad = 1;
    printf("local_probe valid junction unexpected: %s\n", p.body ? p.body : "(null)");
  }
  free(p.body);
  free(p.extra);

  // Dangling junction -> local_probe emits "at" and "away":true
  DeleteFileW(ps1);
  RemoveDirectoryW(app_bin);
  _snwprintf(app_bin, MAX_PATH * 2, L"%ls\\app", target);
  RemoveDirectoryW(app_bin);
  RemoveDirectoryW(target);
  memset(&p, 0, sizeof p);
  local_probe(&p);
  if (!p.body || !strstr(p.body, "\"at\":\"") || !strstr(p.body, "\"away\":true") || strstr(p.body, "\"moves\":true")) {
    bad = 1;
    printf("local_probe dangling junction unexpected: %s\n", p.body ? p.body : "(null)");
  }
  free(p.body);
  free(p.extra);
  RemoveDirectoryW(link);

  // Percent parser
  if (local_parse_percent("0%") != 0 || local_parse_percent("42%") != 42 || local_parse_percent("100%") != 100 ||
      local_parse_percent(" 75% ") != 75 || local_parse_percent("101%") != -1 || local_parse_percent("abc%") != -1 ||
      local_parse_percent("50") != -1 || local_parse_percent("%") != -1) {
    bad = 1;
    printf("local_parse_percent mismatch\n");
  }

  // local_run(..., move=1): parses NN% into local_percent without clobbering local_said, maps exit 2..8 to move.<n>
  AcquireSRWLockExclusive(&local_lock);
  local_set(&local_said, L"kept");
  local_percent = -1;
  ReleaseSRWLockExclusive(&local_lock);
  WCHAR cmd[256];
  _snwprintf(cmd, 256, L"cmd.exe /c \"echo 15%%& echo 88%%& exit /b 4\"");
  WCHAR *why = local_run(cmd, NULL, NULL, 1);
  if (!why || wcscmp(why, L"move.4") != 0) {
    bad = 1;
    printf("local_run move exit 4 got '%ls'\n", why ? why : L"(null)");
  }
  free(why);
  AcquireSRWLockShared(&local_lock);
  int pct = local_percent;
  int said_ok = local_said && wcscmp(local_said, L"kept") == 0;
  ReleaseSRWLockShared(&local_lock);
  if (pct != 88 || !said_ok) {
    bad = 1;
    printf("local_run move state mismatch: pct=%d said_ok=%d\n", pct, said_ok);
  }
  _snwprintf(cmd, 256, L"cmd.exe /c \"echo disk error& exit /b 9\"");
  why = local_run(cmd, NULL, NULL, 1);
  if (!why || wcscmp(why, L"move:disk error") != 0) {
    bad = 1;
    printf("local_run move exit 9 got '%ls'\n", why ? why : L"(null)");
  }
  free(why);
}

int main(int argc, char **argv) {
  WCHAR ping[MAX_PATH];
  ping_exe(ping);
  if (argc > 1 && !strcmp(argv[1], "--runner")) return as_runner(ping);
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
  stopped_sentinel();
  closing();
  moved_and_progress();

  gone(root);
  if (!bad) printf("stillfail_station_win_test: which home each app looks after, what a stopped station leaves, and that its end is told\n");
  return bad;
}
