// This machine's station on Windows for pure-Pion `stillfail_host`: the app's own native call (`local_station`,
// `local_station_act`), handed to `invar/packages/host` as pure UTF-8 (`station_calls_utf8.h`). A 1:1 port of
// `host/win_station.c` (same states, files, schtasks acts and installer), answering through the
// UTF-8 reply sink instead of MoonBit's UTF-16 strings. Both changed together until the MoonBit app was deleted.
//
// As `stillfail_station_apple.m` has it on the Mac and still.fail's desktop app managed it on Windows (station.ts): its data
// (%USERPROFILE%\.stillfail), whether it runs (run\station.json's pid alive) and by what (the scheduled task the
// installer made, "still.fail station": cloud/src/install-windows.ts; or a process started by hand), its release, whether
// the installer put one there (<data>\app: the desktop app's carried station had none), the workspace its data is in
// (mesh\cloud.json); what is being done to it and what went wrong last. "" where there is neither data nor a task. Its
// acts, on a thread of their own: start, stop, restart (the task's, schtasks; one started by hand only stopped), the
// log or the folder opened, and the station's installer (install.ps1 in PowerShell, as the person would run it: with a
// token a workspace joined, without one the station here brought up to date and run as the task, the desktop app's
// carried one among them).
#include <windows.h>
#include <winioctl.h>
#include <objbase.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <taskschd.h>
#include <tlhelp32.h>
#include <oleauto.h>
#include <wctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <limits.h>
// (Invar's mini_json.h by names of this file's own: the core's file, in the same unit before it, has a jget and a jnum
// of its own)
#define jv_free station_jv_free
#define jws station_jws
#define hex4 station_hex4
#define jstr station_jstr
#define jparse station_jparse
#define jget station_jget
#define jtext station_jtext
#define jnum station_jnum
#include "mini_json.h"
#include "post_api.h"
#include "station_home.h"        // monoid fallback to legacy %USERPROFILE%\.stillfail
#include "station_install.h"     // what the installer is handed
#include "station_uninstall.h"   // what takes it away
#include "station_calls_utf8.h"  // the UTF-8 calls handed to the host
#include "station_snap.h"        // what was last looked at, kept: looked at on a thread of its own

extern int32_t mb_win_launch_url(const wchar_t *url);
// NAME as the process's environment has it, else as the program's own resource INVAR_ENV does (invar's win_life.h; good
// for this thread's next 7 asks), NULL where neither: which product an app is (variants.json's `env`) is in the resource
// alone, where _wgetenv sees nothing.
extern const wchar_t *mb_win_env(const wchar_t *name);

// What it says changed (a step of the installer, an act done): a message posted on the app's channel for it, which
// builds the next frame whole (@ui.on_message's), as a frame asked for did when this was the host's.
static void station_changed(void) { mb_post("local_station", "{}", 2, NULL, 0); }

// UTF-16 to UTF-8, escaped for a JSON string: appended to `out` (cap bytes in all), its new length (win_life.h's)
static size_t json_put(char *out, size_t o, size_t cap, const WCHAR *s, int n) {
  int u = WideCharToMultiByte(CP_UTF8, 0, s, n, NULL, 0, NULL, NULL);
  char *b = (char *)malloc((size_t)u + 1);
  if (!b) return o;
  WideCharToMultiByte(CP_UTF8, 0, s, n, b, u, NULL, NULL);
  for (int i = 0; i < u && o + 8 < cap; i++) {
    unsigned char c = (unsigned char)b[i];
    if (c == '"' || c == '\\') out[o++] = '\\', out[o++] = (char)c;
    else if (c < 0x20) o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c);
    else out[o++] = (char)c;
  }
  free(b);
  return o;
}

#pragma comment(lib, "taskschd.lib")
#pragma comment(lib, "oleaut32.lib")

// (another product's app, its station's own: STILLFAIL_STATION_ID's directory, STILLFAIL_STATION_NAME's task; cloud/src/
// install-windows.ts names them so, monoid's ~\.monoid and 「monoid station」 beside still.fail's; when a monoid app
// has no ~\.monoid station yet but legacy ~\.stillfail is present, fall back to managing ~\.stillfail and its
// still.fail station task.)
static const WCHAR *station_env(const WCHAR *name, const WCHAR *otherwise) {
  const WCHAR *v = mb_win_env(name);
  return v && *v ? v : otherwise;
}

static SRWLOCK local_lock = SRWLOCK_INIT;
static char local_doing[16];     // what is being done ("": nothing), under local_lock
static WCHAR *local_failed;      // what went wrong last (NULL: nothing), under local_lock
static WCHAR *local_said;        // the last the installer said, under local_lock
static int local_percent = -1;   // move copy progress (0..100, -1 unknown), under local_lock

static void local_set(WCHAR **at, const WCHAR *s) {
  free(*at);
  *at = s ? _wcsdup(s) : NULL;
}

static void station_env8(const WCHAR *name, char *out, size_t cap) {
  out[0] = 0;
  const WCHAR *v = mb_win_env(name);
  if (!v || !*v) return;
  int n = WideCharToMultiByte(CP_UTF8, 0, v, -1, out, (int)cap, NULL, NULL);
  if (n <= 0) out[0] = 0;
}

// Whether `haystack` (a scheduled task's WorkingDirectory, Path or Arguments) names `dir` at path boundaries.
static int wstr_mentions_dir(const WCHAR *haystack, const WCHAR *dir) {
  if (!haystack || !dir || !*dir) return 0;
  size_t dn = wcslen(dir);
  while (dn > 0 && (dir[dn - 1] == L'\\' || dir[dn - 1] == L'/')) dn--;
  if (dn == 0) return 0;
  size_t hn = wcslen(haystack);
  if (hn < dn) return 0;
  for (size_t i = 0; i + dn <= hn; i++) {
    if (i > 0) {
      WCHAR prev = haystack[i - 1];
      if (prev != L'"' && prev != L' ' && prev != L'\t' && prev != L'=') continue;
    }
    int eq = 1;
    for (size_t j = 0; j < dn; j++) {
      WCHAR a = haystack[i + j] == L'/' ? L'\\' : towlower(haystack[i + j]);
      WCHAR b = dir[j] == L'/' ? L'\\' : towlower(dir[j]);
      if (a != b) {
        eq = 0;
        break;
      }
    }
    if (!eq) continue;
    WCHAR next = haystack[i + dn];
    if (next == 0 || next == L'"' || next == L'\\' || next == L'/' || next == L' ' || next == L'\t') return 1;
  }
  return 0;
}

// Whether registered task `t` has an Exec action whose WorkingDirectory, Path or Arguments targets `data`.
static int task_targets_data(IRegisteredTask *t, const WCHAR *data) {
  ITaskDefinition *def = NULL;
  if (FAILED(t->lpVtbl->get_Definition(t, &def)) || !def) return 0;
  IActionCollection *actions = NULL;
  int matched = 0;
  if (SUCCEEDED(def->lpVtbl->get_Actions(def, &actions)) && actions) {
    long count = 0;
    if (SUCCEEDED(actions->lpVtbl->get_Count(actions, &count))) {
      for (long i = 1; i <= count && !matched; i++) {
        IAction *act = NULL;
        if (FAILED(actions->lpVtbl->get_Item(actions, i, &act)) || !act) continue;
        IExecAction *exec = NULL;
        if (SUCCEEDED(act->lpVtbl->QueryInterface(act, &IID_IExecAction, (void **)&exec)) && exec) {
          BSTR wd = NULL, path = NULL, args = NULL;
          if (SUCCEEDED(exec->lpVtbl->get_WorkingDirectory(exec, &wd)) && wd && wstr_mentions_dir(wd, data)) matched = 1;
          if (!matched && SUCCEEDED(exec->lpVtbl->get_Path(exec, &path)) && path && wstr_mentions_dir(path, data)) matched = 1;
          if (!matched && SUCCEEDED(exec->lpVtbl->get_Arguments(exec, &args)) && args && wstr_mentions_dir(args, data)) matched = 1;
          if (wd) SysFreeString(wd);
          if (path) SysFreeString(path);
          if (args) SysFreeString(args);
          exec->lpVtbl->Release(exec);
        }
        act->lpVtbl->Release(act);
      }
    }
    actions->lpVtbl->Release(actions);
  }
  def->lpVtbl->Release(def);
  return matched;
}

// whether the installer's task `task_name` is there AND targets `data` (the Task Scheduler's own word: an LRPC call
// to its service, never made on the window's thread). `*svc` is the look's own connection, made at its first ask and
// let go by the look on the thread it was made on (COM's objects are never handed between threads); with no `svc`
// nothing is asked and there is none.
static int local_task_for_data(ITaskService **svc, const WCHAR *task_name, const WCHAR *data) {
  if (!svc || !task_name || !*task_name || !data || !*data) return 0;
  if (!*svc) {
    if (FAILED(CoCreateInstance(&CLSID_TaskScheduler, NULL, CLSCTX_INPROC_SERVER, &IID_ITaskService, (void **)svc)) || !*svc) {
      *svc = NULL;
      return 0;
    }
    VARIANT none;
    VariantInit(&none);
    if (FAILED((*svc)->lpVtbl->Connect(*svc, none, none, none, none))) {
      (*svc)->lpVtbl->Release(*svc);
      *svc = NULL;
      return 0;
    }
  }
  ITaskService *task_service = *svc;
  ITaskFolder *root = NULL;
  IRegisteredTask *t = NULL;
  BSTR at = SysAllocString(L"\\"), name = SysAllocString(task_name);
  int there = 0;
  if (SUCCEEDED(task_service->lpVtbl->GetFolder(task_service, at, &root)) && root &&
      SUCCEEDED(root->lpVtbl->GetTask(root, name, &t)) && t) {
    there = task_targets_data(t, data);
  }
  if (t) t->lpVtbl->Release(t);
  if (root) root->lpVtbl->Release(root);
  SysFreeString(at);
  SysFreeString(name);
  return there;
}

static int safe_task_name(const char *s);
static jv local_json(const WCHAR *path);

static int local_dir_has_station(ITaskService **svc, const WCHAR *data, const WCHAR *default_task) {
  DWORD attrs = GetFileAttributesW(data);
  if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT)) return 1;
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\mesh\\cloud.json", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\app", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\uninstalled", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\bundled", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\windows.json", data);
  jv kept = local_json(path);
  const char *kt = jtext(&kept, "task");
  WCHAR task_buf[128] = L"";
  const WCHAR *check_task = default_task;
  if (safe_task_name(kt)) {
    MultiByteToWideChar(CP_UTF8, 0, kt, -1, task_buf, 128);
    task_buf[127] = 0;
    check_task = task_buf;
  }
  jv_free(&kept);
  return local_task_for_data(svc, check_task, data);
}

static int local_has(const WCHAR *dir, const WCHAR *leaf) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\%ls", dir, leaf);
  path[MAX_PATH * 2 - 1] = 0;
  return GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES;
}

// Whether ~\.stillfail's station is one a monoid app made: monoid's Windows apps took themselves for still.fail's until
// they read their product where it is (mb_win_env). An app ran it (`bundled`, which stays once the app installs it: the
// answer is the same before and after), it was not taken away, and no app of still.fail's keeps its data on this machine.
static int local_legacy_is_ours(const WCHAR *legacy) {
  if (!local_has(legacy, L"bundled") || local_has(legacy, L"uninstalled")) return 0;
  const WCHAR *roaming = _wgetenv(L"APPDATA"), *local = _wgetenv(L"LOCALAPPDATA");
  if (!roaming || !*roaming || !local || !*local) return 0;
  if (local_has(roaming, L"youdid.wtf") || local_has(local, L"fail.still.mbui")) return 0;
  return !local_has(roaming, L"still.fail");  // brand: the other product's data
}

static int safe_task_name(const char *s) {
  if (!s || !*s) return 0;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p < 0x20 || *p == '"' || *p == '&' || *p == '|' || *p == '<' || *p == '>' || *p == '^' || *p == '%' || *p == ';')
      return 0;
  }
  return 1;
}

// Resolves %USERPROFILE%\.<id> and the matching scheduled task name once per call (`svc`: local_task_for_data's).
static void local_resolve_target(ITaskService **svc, WCHAR *data_out, size_t data_cap, WCHAR *task_out, size_t task_cap) {
  const WCHAR *home = _wgetenv(L"USERPROFILE");
  if (!home) home = L"";
  char cid[64], cname[64];
  station_env8(L"STILLFAIL_STATION_ID", cid, sizeof cid);
  station_env8(L"STILLFAIL_STATION_NAME", cname, sizeof cname);
  int own_present = 0, legacy_present = 0;
  if (strcmp(cid, "monoid") == 0) {
    WCHAR own_dir[MAX_PATH], legacy_dir[MAX_PATH], own_task[128];
    _snwprintf(own_dir, MAX_PATH, L"%ls\\.monoid", home);
    own_dir[MAX_PATH - 1] = 0;
    _snwprintf(own_task, 128, L"%ls station", station_env(L"STILLFAIL_STATION_NAME", L"monoid"));
    own_task[127] = 0;
    own_present = local_dir_has_station(svc, own_dir, own_task);
    _snwprintf(legacy_dir, MAX_PATH, L"%ls\\.stillfail", home);
    legacy_dir[MAX_PATH - 1] = 0;
    // (the chats it holds stay in view beside a ~\.monoid the install command made)
    if (own_present && local_legacy_is_ours(legacy_dir)) own_present = 0;
    if (!own_present) legacy_present = local_dir_has_station(svc, legacy_dir, L"still.fail station");
  }
  station_target t = station_home_resolve(cid, cname, NULL, own_present, legacy_present);
  WCHAR wid[64] = L"stillfail", wname[64] = L"still.fail";
  MultiByteToWideChar(CP_UTF8, 0, t.id, -1, wid, 64);
  MultiByteToWideChar(CP_UTF8, 0, t.product_name, -1, wname, 64);
  _snwprintf(data_out, data_cap, L"%ls\\.%ls", home, wid);
  data_out[data_cap - 1] = 0;
  _snwprintf(task_out, task_cap, L"%ls station", wname);
  task_out[task_cap - 1] = 0;
  WCHAR wjson[MAX_PATH * 2];
  _snwprintf(wjson, MAX_PATH * 2, L"%ls\\windows.json", data_out);
  jv kept = local_json(wjson);
  const char *kt = jtext(&kept, "task");
  if (safe_task_name(kt)) {
    MultiByteToWideChar(CP_UTF8, 0, kt, -1, task_out, (int)task_cap);
    task_out[task_cap - 1] = 0;
  }
  jv_free(&kept);
}

// a JSON file of the data's, read: its value (jv_free it), kind 0 where there is none
static jv local_json(const WCHAR *path) {
  jv v;
  memset(&v, 0, sizeof v);
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return v;
  char b[16384];
  DWORD n = 0;
  BOOL ok = ReadFile(f, b, sizeof b - 1, &n, NULL);
  CloseHandle(f);
  if (!ok) return v;
  b[n] = 0;
  const char *p = b;
  // Windows PowerShell 5.1 writes windows.json with a UTF-8 BOM via `Set-Content -Encoding UTF8`.
  if (n >= 3 && (unsigned char)p[0] == 0xEF && (unsigned char)p[1] == 0xBB && (unsigned char)p[2] == 0xBF) p += 3;
  if (!jparse(&p, &v, 0)) {
    jv_free(&v);
    memset(&v, 0, sizeof v);
  }
  return v;
}

static int local_file_exists(const WCHAR *path) {
  if (!path || !*path) return 0;
  DWORD attrs = GetFileAttributesW(path);
  return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

// Reads a Windows directory junction or symlink target (preferring SubstituteName, stripping \??\ or \\?\),
// returning 1 on success and 0 on error or if the resolved path does not fit in `cap`.
static int local_read_junction(const WCHAR *path, WCHAR *target, size_t cap) {
  if (!path || !*path || !target || cap == 0) return 0;
  target[0] = 0;
  DWORD attrs = GetFileAttributesW(path);
  if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_REPARSE_POINT)) return 0;
  HANDLE h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (h == INVALID_HANDLE_VALUE) return 0;
  unsigned char *buf = (unsigned char *)calloc(1, 16384);
  DWORD returned = 0;
  int ok = 0;
  if (buf && DeviceIoControl(h, FSCTL_GET_REPARSE_POINT, NULL, 0, buf, 16384, &returned, NULL) && returned >= 16) {
    DWORD tag = 0;
    memcpy(&tag, buf, 4);
    size_t hdr = 0;
    DWORD sym_flags = 0;
    if (tag == 0xA0000003u /* IO_REPARSE_TAG_MOUNT_POINT */) hdr = 16;
    else if (tag == 0xA000000Cu /* IO_REPARSE_TAG_SYMLINK */ && returned >= 20) {
      hdr = 20;
      memcpy(&sym_flags, buf + 16, 4);
    }
    if (hdr) {
      unsigned short sub_off = 0, sub_len = 0, prt_off = 0, prt_len = 0;
      memcpy(&sub_off, buf + 8, 2);
      memcpy(&sub_len, buf + 10, 2);
      memcpy(&prt_off, buf + 12, 2);
      memcpy(&prt_len, buf + 14, 2);
      size_t off = sub_len > 0 ? sub_off : prt_off;
      size_t len = sub_len > 0 ? sub_len : prt_len;
      if (len >= sizeof(WCHAR) && hdr + off + len <= returned) {
        size_t chars = len / sizeof(WCHAR);
        const WCHAR *src = (const WCHAR *)(buf + hdr + off);
        if (tag == 0xA000000Cu && (sym_flags & 1u) /* SYMLINK_FLAG_RELATIVE */) {
          WCHAR combined[MAX_PATH * 4];
          const WCHAR *slash = wcsrchr(path, L'\\');
          const WCHAR *fslash = wcsrchr(path, L'/');
          if (fslash && (!slash || fslash > slash)) slash = fslash;
          size_t dir_len = slash ? (size_t)(slash - path + 1) : 0;
          if (dir_len + chars < MAX_PATH * 4) {
            if (dir_len) memcpy(combined, path, dir_len * sizeof(WCHAR));
            memcpy(combined + dir_len, src, chars * sizeof(WCHAR));
            combined[dir_len + chars] = 0;
            DWORD full_n = GetFullPathNameW(combined, (DWORD)cap, target, NULL);
            if (full_n > 0 && full_n < cap) ok = 1;
            else target[0] = 0;
          }
        } else if (chars > 4 && (wcsncmp(src, L"\\??\\", 4) == 0 || wcsncmp(src, L"\\\\?\\", 4) == 0)) {
          src += 4;
          chars -= 4;
          if (chars > 4 && _wcsnicmp(src, L"UNC\\", 4) == 0) {
            if (chars - 4 + 3 <= cap) {
              target[0] = L'\\';
              target[1] = L'\\';
              memcpy(target + 2, src + 4, (chars - 4) * sizeof(WCHAR));
              target[2 + chars - 4] = 0;
              ok = 1;
            }
          } else if (chars + 1 <= cap) {
            memcpy(target, src, chars * sizeof(WCHAR));
            target[chars] = 0;
            ok = 1;
          }
        } else if (chars + 1 <= cap) {
          memcpy(target, src, chars * sizeof(WCHAR));
          target[chars] = 0;
          ok = 1;
        }
      }
    }
  }
  free(buf);
  CloseHandle(h);
  return ok;
}

// Whether its release's script can move its data (bin/stillfail.ps1's `function Move-StationData`).
static int local_moves(const WCHAR *data) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\app\\bin\\stillfail.ps1", data);
  path[MAX_PATH * 2 - 1] = 0;
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return 0;
  LARGE_INTEGER sz;
  if (!GetFileSizeEx(f, &sz) || sz.QuadPart <= 0 || sz.QuadPart > 512 * 1024) {
    CloseHandle(f);
    return 0;
  }
  size_t want = (size_t)sz.QuadPart;
  char *buf = (char *)malloc(want + 1);
  if (!buf) {
    CloseHandle(f);
    return 0;
  }
  DWORD got = 0;
  BOOL ok = ReadFile(f, buf, (DWORD)want, &got, NULL);
  CloseHandle(f);
  int moves = 0;
  if (ok) {
    buf[got] = 0;
    moves = strstr(buf, "function Move-StationData") != NULL;
  }
  free(buf);
  return moves;
}

// Parses a "NN%" progress line (0..100), returning -1 for anything else.
static int local_parse_percent(const char *s) {
  if (!s) return -1;
  while (*s == ' ' || *s == '\t') s++;
  size_t n = strlen(s);
  while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t')) n--;
  if (n < 2 || n > 4 || s[n - 1] != '%') return -1;
  int v = 0;
  for (size_t i = 0; i < n - 1; i++) {
    if (s[i] < '0' || s[i] > '9') return -1;
    v = v * 10 + (s[i] - '0');
  }
  return v <= 100 ? v : -1;
}

// Whether Git Bash (sh.exe) is installed on this Windows machine, matching station/src/platform/windows.ts and
// cloud/src/install-windows.ts Test-GitBash.
static int local_has_git_bash(void) {
  const WCHAR *env_bash = _wgetenv(L"CLAUDE_CODE_GIT_BASH_PATH");
  if (local_file_exists(env_bash)) return 1;
  WCHAR git_path[MAX_PATH * 2];
  DWORD n = SearchPathW(NULL, L"git.exe", NULL, MAX_PATH * 2, git_path, NULL);
  if (n > 0 && n < MAX_PATH * 2) {
    WCHAR *p = wcsrchr(git_path, L'\\');
    if (p) {
      *p = 0;
      p = wcsrchr(git_path, L'\\');
      if (p) {
        *p = 0;
        WCHAR sh_path[MAX_PATH * 2];
        _snwprintf(sh_path, MAX_PATH * 2, L"%ls\\bin\\sh.exe", git_path);
        sh_path[MAX_PATH * 2 - 1] = 0;
        if (local_file_exists(sh_path)) return 1;
      }
    }
  }
  static const WCHAR *const roots[2] = {L"ProgramFiles", L"ProgramFiles(x86)"};
  WCHAR sh_path[MAX_PATH * 2];
  for (int i = 0; i < 2; i++) {
    const WCHAR *root = _wgetenv(roots[i]);
    if (!root || !*root) continue;
    _snwprintf(sh_path, MAX_PATH * 2, L"%ls\\Git\\bin\\sh.exe", root);
    sh_path[MAX_PATH * 2 - 1] = 0;
    if (local_file_exists(sh_path)) return 1;
  }
  const WCHAR *local_app = _wgetenv(L"LOCALAPPDATA");
  if (local_app && *local_app) {
    _snwprintf(sh_path, MAX_PATH * 2, L"%ls\\Programs\\Git\\bin\\sh.exe", local_app);
    sh_path[MAX_PATH * 2 - 1] = 0;
    if (local_file_exists(sh_path)) return 1;
  }
  return 0;
}

static int local_alive(double pid) {
  if (pid <= 0) return 0;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
  if (!h) return GetLastError() == ERROR_ACCESS_DENIED;
  DWORD code = 0;
  int alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
  CloseHandle(h);
  return alive;
}

// a number of a JSON object's ("pid"), -1 none
static double jnumber(const jv *o, const char *key) {
  const jv *v = jget(o, key);
  return v && v->kind == 'n' && v->s ? atof(v->s) : -1;
}

// (UTF-8 to JSON's string, put: json_put takes UTF-16)
static size_t json_put8(char *out, size_t o, size_t cap, const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  WCHAR *w = (WCHAR *)calloc((size_t)n + 1, sizeof(WCHAR));
  if (!w) return o;
  MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  o = json_put(out, o, cap, w, (int)wcslen(w));
  free(w);
  return o;
}

// what `fmt` says, written at `*o` in `b` (`cap` bytes), `*o` left inside it: a snprintf cut at the end counts what it
// would have written, and an `*o` past `cap` would turn the next `cap - *o` into a huge unsigned size
static void said_put(char *b, size_t *o, size_t cap, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(b + *o, cap - *o, fmt, ap);
  va_end(ap);
  if (n > 0) *o += (size_t)n;
  if (*o >= cap) *o = cap - 1;
}

// <data>\\run\\app.json's text put in `out` ("" where the station says no door): {"port", "token", "station"}, in the
// person's own profile, which no other account may read.
static void own_door(const WCHAR *data, char *out, size_t cap) {
  WCHAR path[MAX_PATH * 2];
  out[0] = 0;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\app.json", data);
  path[MAX_PATH * 2 - 1] = 0;
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return;
  DWORD n = 0;
  if (!ReadFile(f, out, (DWORD)cap - 1, &n, NULL) || n >= cap - 1) n = 0;
  CloseHandle(f);
  out[n] = 0;
}

// Whether the app is told another door than before (station_own.h's station_own_door_mark)
static unsigned own_door_mark(const char *door) {
  unsigned h = 2166136261u;
  for (const unsigned char *p = (const unsigned char *)door; *p; p++) h = (h ^ *p) * 16777619u;
  return h;
}

static long own_build_in(const WCHAR *dir, const WCHAR *leaf) {
  WCHAR path[MAX_PATH * 2];
  char num[16] = "";
  DWORD n = 0;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\%ls", dir, leaf);
  path[MAX_PATH * 2 - 1] = 0;
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return -1;
  if (!ReadFile(f, num, sizeof num - 1, &n, NULL)) n = 0;
  CloseHandle(f);
  num[n] = 0;
  return num[0] >= '1' && num[0] <= '9' ? atol(num) : -1;
}

static long own_build(const WCHAR *release) { return own_build_in(release, L"BUILD"); }

// Where the station's release the app carries is: beside its program (station.zip and station.build: win.sh). 0 where
// that is not known.
static int own_carried(WCHAR *out, size_t cap) {
  const WCHAR *given = _wgetenv(L"STILLFAIL_CARRIED_STATION");
  if (given && *given) {
    lstrcpynW(out, given, (int)cap);
    return 1;
  }
  DWORD n = GetModuleFileNameW(NULL, out, (DWORD)cap);
  WCHAR *leaf = n > 0 && n < cap ? wcsrchr(out, L'\\') : NULL;
  if (!leaf) return 0;
  *leaf = 0;
  return 1;
}

// Whether a station can be made to run here with nothing downloaded: a release of the installer's or the one carried.
static long own_newest(const WCHAR *data);
static int own_can(const WCHAR *data) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\app", data);
  path[MAX_PATH * 2 - 1] = 0;
  return own_build(path) > 0 || (own_carried(path, MAX_PATH * 2) && own_build_in(path, L"station.build") > 0) || own_newest(data) > 0;
}

// What a look keeps beside what it says: the station's data and task (the acts' own, never resolved again on the
// window's thread).
typedef struct {
  WCHAR data[MAX_PATH];
  WCHAR task_name[128];
  char door[1024];  // its local door as it says it (own_door), "" none: `local_door`'s alone
} local_kept;

static void own_watch(const WCHAR *data);
// One look at this machine's station (station_snap.h: on a thread of its own, or an act's as it ends): its data, its
// task (the Task Scheduler asked over COM, brought up on this thread and let go on it), its run\station.json, release,
// workspace and Git Bash; what is being done to it is the host's own, said as it is asked (sf_station_said_utf8).
static void local_probe(station_probe *out) {
  HRESULT co = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  ITaskService *svc = NULL;
  local_kept *k = (local_kept *)calloc(1, sizeof *k);
  size_t cap = 8192, o = 0;
  char *b = (char *)malloc(cap);
  if (!k || !b) {
    free(k);
    free(b);
    if (SUCCEEDED(co)) CoUninitialize();
    return;
  }
  WCHAR path[MAX_PATH * 2];
  WCHAR moved[MAX_PATH * 2] = L"";
  const WCHAR *data = k->data;
  local_resolve_target(&svc, k->data, MAX_PATH, k->task_name, 128);
  int is_moved = local_read_junction(data, moved, MAX_PATH * 2);
  DWORD tattr = is_moved ? GetFileAttributesW(moved) : INVALID_FILE_ATTRIBUTES;
  int away = is_moved && (tattr == INVALID_FILE_ATTRIBUTES || !(tattr & FILE_ATTRIBUTE_DIRECTORY));
  int there = GetFileAttributesW(data) != INVALID_FILE_ATTRIBUTES || is_moved;
  int task = local_task_for_data(&svc, k->task_name, data);
  if (svc) svc->lpVtbl->Release(svc);
  if (SUCCEEDED(co)) CoUninitialize();
  said_put(b, &o, cap, "{");
  if (there || task) {
    said_put(b, &o, cap, "\"data\":\"");
    o = json_put(b, o, cap - 8, data, (int)wcslen(data));
    said_put(b, &o, cap, "\",");
  }
  _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\station.json", data);
  jv run = local_json(path);
  double pid = jnumber(&run, "pid");
  int alive = local_alive(pid);
  said_put(b, &o, cap, "\"runner\":\"%s\"", !alive ? "none" : task ? "service" : "other");
  if (is_moved) {
    said_put(b, &o, cap, ",\"at\":\"");
    o = json_put(b, o, cap - 8, moved, (int)wcslen(moved));
    said_put(b, &o, cap, "\"");
    if (away) said_put(b, &o, cap, ",\"away\":true");
  }
  if (!away && local_moves(data)) said_put(b, &o, cap, ",\"moves\":true");
  const char *version = alive ? jtext(&run, "version") : "";
  char build[32] = "";
  if (!*version && task) {
    _snwprintf(path, MAX_PATH * 2, L"%ls\\app\\BUILD", data);
    HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    DWORD n = 0;
    char num[16] = "";
    if (f != INVALID_HANDLE_VALUE) ReadFile(f, num, sizeof num - 1, &n, NULL), CloseHandle(f);
    num[n] = 0;
    for (DWORD i = 0; i < n; i++)
      if (num[i] < '0' || num[i] > '9') num[i] = 0;
    if (num[0]) snprintf(build, sizeof build, "0.1.%s", num), version = build;
  }
  if (*version) {
    said_put(b, &o, cap, ",\"version\":\"");
    o = json_put8(b, o, cap - 8, version);
    said_put(b, &o, cap, "\"");
  }
  jv_free(&run);
  // a release of its own (<data>\app: the installer's); a station still.fail's desktop app ran from its own has none
  _snwprintf(path, MAX_PATH * 2, L"%ls\\app", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) said_put(b, &o, cap, ",\"installed\":true");
  if (task) {
    said_put(b, &o, cap, ",\"service\":{\"kind\":\"task\",\"name\":\"");
    o = json_put(b, o, cap - 8, k->task_name, (int)wcslen(k->task_name));
    said_put(b, &o, cap, "\"}");
  }
  // run by the app itself, its own release (own_open): no task is made of it unasked
  _snwprintf(path, MAX_PATH * 2, L"%ls\\bundled", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) said_put(b, &o, cap, ",\"bundled\":true");
  // its local door: told anew by this as it changes, handed to the core by `local_door` alone
  // (watched from before it is read, station_own.h's station_own_door_watched; ended before that, a door it left is
  // nobody's)
  if (alive) own_watch(data);
  if (alive && local_alive(pid)) own_door(data, k->door, sizeof k->door);
  if (k->door[0]) said_put(b, &o, cap, ",\"door\":\"%08x\"", own_door_mark(k->door));
  else if (alive || task || own_can(data)) lstrcpynA(k->door, "{\"can\":true}", sizeof k->door);
  // taken away here (stillfail uninstall, or 卸载本机 Station), its data kept: never brought back unasked
  _snwprintf(path, MAX_PATH * 2, L"%ls\\uninstalled", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) said_put(b, &o, cap, ",\"uninstalled\":true");
  said_put(b, &o, cap, ",\"gitBash\":%s", local_has_git_bash() ? "true" : "false");
  _snwprintf(path, MAX_PATH * 2, L"%ls\\mesh\\cloud.json", data);
  jv cloud = local_json(path);
  const char *ws = jtext(&cloud, "workspace");
  if (*ws) {
    said_put(b, &o, cap, ",\"workspace\":{\"id\":\"");
    o = json_put8(b, o, cap - 8, ws);
    said_put(b, &o, cap, "\"");
    static const char *const keys[][2] = {{"workspace_name", "name"}, {"station", "station"}, {"name", "stationName"}};
    for (int i = 0; i < 3; i++) {
      const char *v = jtext(&cloud, keys[i][0]);
      if (!*v) continue;
      said_put(b, &o, cap, ",\"%s\":\"", keys[i][1]);
      o = json_put8(b, o, cap - 8, v);
      said_put(b, &o, cap, "\"");
    }
    const jv *removed = jget(&cloud, "removed_at");
    said_put(b, &o, cap, ",\"removed\":%s", removed && removed->kind != 'z' ? "true" : "false");
    // a machine that only runs tasks (enroll --rig): in that one workspace, never enrolled as a station beside it
    const jv *rig = jget(&cloud, "rig");
    said_put(b, &o, cap, "%s", rig && rig->kind == 'o' ? ",\"rig\":true}" : "}");
  }
  jv_free(&cloud);
  out->body = b;
  out->len = o < cap ? o : cap - 1;
  out->present = there || task;
  out->extra = k;
  out->extra_len = sizeof *k;
}

// The station's data and task as last looked at; where no look ended in time, its data from its files alone (the Task
// Scheduler never asked on this thread).
static void local_target_kept(local_kept *k) {
  char *body = NULL;
  size_t len = 0;
  int present = 0;
  station_snap_read(&body, &len, &present, k, sizeof *k);
  free(body);
  if (!k->data[0]) local_resolve_target(NULL, k->data, MAX_PATH, k->task_name, 128);
}

// `local_station`, on the window's thread: what the last look found (station_snap.h: never looked at here, at most a
// look begun on its own thread) and what is being done to it now.
static void sf_station_said_utf8(invar_utf8_sink_fn reply, void *reply_ctx) {
  if (_wgetenv(L"STILLFAIL_ISOLATED_STATION")) return;
  char *body = NULL;
  size_t len = 0;
  int present = 0;
  int kept = station_snap_read(&body, &len, &present, NULL, 0);
  // (what is being done read under one hold of the lock: its words measured and written as they are)
  AcquireSRWLockShared(&local_lock);
  int doing = local_doing[0] != 0, failed = local_failed != NULL;
  // none here, and nothing being done or gone wrong about it: ""; one being installed is said before it is there
  if (!present && !doing && !failed) {
    ReleaseSRWLockShared(&local_lock);
    free(body);
    return;
  }
  // (no look ended yet: what is being done said alone)
  const char *head = kept ? body : "{\"runner\":\"none\"";
  size_t head_n = kept ? len : strlen(head);
  size_t said_n = doing && local_said ? wcslen(local_said) : 0, failed_n = failed ? wcslen(local_failed) : 0;
  // (a UTF-16 unit is at most 3 bytes of UTF-8, each at most 6 escaped)
  size_t cap = head_n + 128 + 18 * (said_n + failed_n), o = 0;
  char *b = (char *)malloc(cap);
  if (!b) {
    ReleaseSRWLockShared(&local_lock);
    free(body);
    return;
  }
  memcpy(b, head, head_n);
  o = head_n;
  free(body);
  if (doing) {
    said_put(b, &o, cap, ",\"doing\":\"%s\"", local_doing);
    if (local_percent >= 0) said_put(b, &o, cap, ",\"percent\":%d", local_percent);
    if (local_said) {
      said_put(b, &o, cap, ",\"said\":\"");
      o = json_put(b, o, cap - 8, local_said, (int)said_n);
      said_put(b, &o, cap, "\"");
    }
  }
  if (failed) {
    said_put(b, &o, cap, ",\"failed\":\"");
    o = json_put(b, o, cap - 8, local_failed, (int)failed_n);
    said_put(b, &o, cap, "\"");
  }
  ReleaseSRWLockShared(&local_lock);
  said_put(b, &o, cap, "}");
  // (never past what was written: a snprintf cut at `cap` counts what it would have written)
  if (reply) reply(reply_ctx, b, o < cap ? o : cap - 1);
  free(b);
}

// `local_door`, on the window's thread, as the last look found it.
static void sf_station_door_utf8(invar_utf8_sink_fn reply, void *reply_ctx) {
  if (_wgetenv(L"STILLFAIL_ISOLATED_STATION")) return;
  local_kept k;
  char *body = NULL;
  size_t len = 0;
  int present = 0;
  station_snap_read(&body, &len, &present, &k, sizeof k);
  free(body);
  k.door[sizeof k.door - 1] = 0;
  if (reply && k.door[0]) reply(reply_ctx, k.door, strlen(k.door));
}

// `command` run with no window, what it says read as it comes (the installer's steps: its last line, local_said; for
// `move`, "NN%" lines update local_percent without overwriting local_said); NULL when it ended well, else what it said
// last or "move.<code>" for move exits 2..8 (malloc'd).
static WCHAR *local_run(WCHAR *command, const WCHAR *channel, const WCHAR *data, int move) {
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  HANDLE r = NULL, w = NULL;
  if (!CreatePipe(&r, &w, &sa, 0)) return _wcsdup(move ? L"move:pipe" : L"pipe");
  SetHandleInformation(r, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOW si = {sizeof si};
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdOutput = w;
  si.hStdError = w;
  si.hStdInput = NULL;
  PROCESS_INFORMATION pi;
  // (the beta's channel for the installer: STILLFAIL_CHANNEL, in what it is started with)
  if (channel) SetEnvironmentVariableW(L"STILLFAIL_CHANNEL", channel);
  // (and this app's resolved station's data, named: never one a STILLFAIL_DATA the app was started with names, nor
  // still.fail's where this is another product's app; this process's own put back as it was once it started)
  WCHAR *before = NULL;
  DWORD had = GetEnvironmentVariableW(L"STILLFAIL_DATA", NULL, 0);
  if (had && (before = (WCHAR *)calloc(had, sizeof(WCHAR)))) GetEnvironmentVariableW(L"STILLFAIL_DATA", before, had);
  int named = data && *data && (!had || before);
  if (named) SetEnvironmentVariableW(L"STILLFAIL_DATA", data);
  BOOL started = CreateProcessW(NULL, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
  if (named) SetEnvironmentVariableW(L"STILLFAIL_DATA", before);
  free(before);
  if (channel) SetEnvironmentVariableW(L"STILLFAIL_CHANNEL", NULL);
  CloseHandle(w);
  if (!started) {
    CloseHandle(r);
    return _wcsdup(move ? L"move:not started" : L"not started");
  }
  char buf[4096], line[1024];
  size_t ln = 0;
  WCHAR last[1024] = L"";
  DWORD n = 0;
  while (ReadFile(r, buf, sizeof buf, &n, NULL) && n > 0) {
    for (DWORD i = 0; i < n; i++) {
      char c = buf[i];
      if (c != '\r' && c != '\n' && ln + 1 < sizeof line) {
        line[ln++] = c;
        continue;
      }
      if (ln == 0) continue;
      line[ln] = 0;
      ln = 0;
      WCHAR said[1024];
      if (MultiByteToWideChar(CP_UTF8, 0, line, -1, said, 1024) <= 1) continue;
      lstrcpynW(last, said, 1024);
      if (move) {
        int pct = local_parse_percent(line);
        if (pct >= 0) {
          AcquireSRWLockExclusive(&local_lock);
          local_percent = pct;
          ReleaseSRWLockExclusive(&local_lock);
          station_changed();
        }
      } else {
        AcquireSRWLockExclusive(&local_lock);
        local_set(&local_said, said);
        ReleaseSRWLockExclusive(&local_lock);
        station_changed();
      }
    }
  }
  CloseHandle(r);
  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  // (what was run is never said: a join's command holds its token)
  fprintf(stdout, "win: station command exited %lu\n", (unsigned long)code);
  fflush(stdout);
  if (code == 0) return NULL;
  if (move) {
    if (code >= 2 && code <= 8) {
      WCHAR why[16];
      _snwprintf(why, 16, L"move.%lu", (unsigned long)code);
      return _wcsdup(why);
    }
    size_t l = wcslen(last);
    WCHAR *why = (WCHAR *)calloc(l + 32, sizeof(WCHAR));
    if (!why) return _wcsdup(L"move:");
    if (l > 0) _snwprintf(why, l + 31, L"move:%ls", last);
    else _snwprintf(why, l + 31, L"move:%lu", (unsigned long)code);
    return why;
  }
  if (last[0]) return _wcsdup(last);
  WCHAR why[32];
  _snwprintf(why, 32, L"exit %lu", (unsigned long)code);
  return _wcsdup(why);
}

typedef struct {
  char verb[16];
  WCHAR *command;  // what is run (NULL: the act needs none here, or local_decide/local_join says)
  WCHAR *channel;
  WCHAR *data;
  char *join;      // `join {…}` JSON payload, resolved and unpacked on local_thread
  int decide;      // open, start, stop, restart: what is run found on the act's thread (local_decide)
  int move;        // move: parse "NN%" into local_percent and map exit 2..8 to "move.<code>"
} local_job;

// What a station's runners hold as a person stops the station: each runner and its agent, by handles that keep their pids
// from being given out again.
typedef struct {
  HANDLE h;
  DWORD pid;
} local_held;
enum { LOCAL_HELD_MOST = 512 };

static ULONGLONG local_began(HANDLE h) {
  FILETIME c, e, k, u;
  if (!GetProcessTimes(h, &c, &e, &k, &u)) return 0;
  return (((ULONGLONG)c.dwHighDateTime << 32) | c.dwLowDateTime) / 10000 - 11644473600000ULL;
}

// The process `pid` where it began between `from` and `to` (ms, the wall's) and is still there, as a runner's file says
// of it; by its program's name too where `program` gives how that begins. NULL: another's, or none.
static HANDLE local_hold(double pid, ULONGLONG from, ULONGLONG to, const WCHAR *program) {
  if (pid < 8 || pid > 4294967295.0) return NULL;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)pid);
  if (!h) return NULL;
  ULONGLONG at = local_began(h);
  WCHAR image[MAX_PATH * 2];
  DWORD n = MAX_PATH * 2;
  int its = at >= from && at <= to && WaitForSingleObject(h, 0) == WAIT_TIMEOUT;
  if (its && program) {
    its = QueryFullProcessImageNameW(h, 0, image, &n) != 0;
    const WCHAR *name = its ? wcsrchr(image, L'\\') : NULL;
    its = name && !_wcsnicmp(name + 1, program, wcslen(program));
  }
  if (its) return h;
  CloseHandle(h);
  return NULL;
}

// The process that started `pid`, as the system names it, there or not any more. 0: not known. (Asked with a handle of
// `pid` held, so it is that process's.)
static DWORD local_parent(DWORD pid) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  PROCESSENTRY32W e = {.dwSize = sizeof e};
  DWORD parent = 0;
  if (snap == INVALID_HANDLE_VALUE) return 0;
  for (BOOL more = Process32FirstW(snap, &e); more && !parent; more = Process32NextW(snap, &e))
    if (e.th32ProcessID == pid) parent = e.th32ParentProcessID;
  CloseHandle(snap);
  return parent;
}

// The agent `pid` that the runner `runner` said, at `at`, it was starting, whether that runner still runs or not (one of a
// release from before ended with its station, its agent did not). NULL: another's, or none.
static HANDLE local_agent(double pid, double runner, ULONGLONG at, int runner_runs) {
  HANDLE agent = local_hold(pid, at - 1000, at + 60000, NULL);
  if (!agent) return NULL;
  int its = runner >= 8 && local_parent((DWORD)pid) == (DWORD)runner;
  if (its && !runner_runs) {
    // (what has that pid now and began before this agent is what started it: that runner only where it is over too)
    HANDLE now = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)runner);
    ULONGLONG began = now ? local_began(now) : 0;
    its = !began || began > local_began(agent) ||
          (began + 60000 >= at && began <= at + 1000 && WaitForSingleObject(now, 0) == WAIT_OBJECT_0);
    if (now) CloseHandle(now);
  }
  if (its) return agent;
  CloseHandle(agent);
  return NULL;
}

// The number after `key` in the head of a runner's file, which is written with it before the agent's arguments
// (pion/runner main.pion): these may be longer than what is read here.
static double local_runner_number(const char *head, const char *key) {
  const char *at = strstr(head, key);
  return at ? strtod(at + strlen(key), NULL) : 0;
}

// The runners of the station of `data` and their agents that run now, put in `out`; how many.
static int local_runners(const WCHAR *data, local_held *out) {
  static const WCHAR *const dirs[] = {L"runners", L"terminals", L"model-runners"};
  int n = 0;
  for (int i = 0; i < 3; i++) {
    WCHAR path[MAX_PATH * 2];
    WIN32_FIND_DATAW e;
    _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\%ls\\*.json", data, dirs[i]);
    HANDLE f = FindFirstFileW(path, &e);
    if (f == INVALID_HANDLE_VALUE) continue;
    do {
      char head[1024];
      DWORD got = 0;
      _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\%ls\\%ls", data, dirs[i], e.cFileName);
      HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
      if (h == INVALID_HANDLE_VALUE) continue;
      BOOL ok = ReadFile(h, head, sizeof head - 1, &got, NULL);
      CloseHandle(h);
      if (!ok || n + 2 > LOCAL_HELD_MOST) continue;
      head[got] = 0;
      double said = local_runner_number(head, "\"startedAt\":"), pid = local_runner_number(head, "\"runner\":");
      if (said < 60000) continue;
      ULONGLONG at = (ULONGLONG)said;
      // (it says the time as it begins, and starts its agent right after)
      HANDLE runner = local_hold(pid, at - 60000, at + 1000, L"stillfail-runner");
      double agent_pid = local_runner_number(head, "\"pid\":");
      HANDLE agent = local_agent(agent_pid, pid, at, runner != NULL);
      if (runner) out[n++] = (local_held){runner, (DWORD)pid};
      if (agent) out[n++] = (local_held){agent, (DWORD)agent_pid};
    } while (FindNextFileW(f, &e));
    FindClose(f);
  }
  return n;
}

// The launcher that runs the station of `data`, as run\\station.json says of it: it began before it said so (`startedAt` 0:
// it has no station up, and says no time). `h` NULL: none runs.
static local_held local_launcher(const WCHAR *data) {
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\station.json", data);
  jv said = local_json(path);
  double pid = jnumber(&said, "pid"), at = jnumber(&said, "startedAt");
  jv_free(&said);
  HANDLE h = local_hold(pid, 0, at > 0 ? (ULONGLONG)at + 1000 : ~0ull, L"stillfail-station");
  return (local_held){h, h ? (DWORD)pid : 0};
}

// Ends those of `held` that still run, each with all it started, and lets go of them: a station's runners outlive it, for
// the next one, so whoever stops it for good ends them too.
static void local_end_held(local_held *held, int n) {
  for (int i = 0; i < n; i++) {
    if (WaitForSingleObject(held[i].h, 0) == WAIT_TIMEOUT) {
      WCHAR line[64];
      STARTUPINFOW si = {sizeof si};
      PROCESS_INFORMATION pi;
      _snwprintf(line, 64, L"taskkill.exe /PID %lu /T /F", (unsigned long)held[i].pid);
      if (CreateProcessW(NULL, line, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
        WaitForSingleObject(pi.hProcess, 10000);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
      }
      if (WaitForSingleObject(held[i].h, 5000) != WAIT_OBJECT_0) {
        fprintf(stdout, "win: process %lu of the station stopped has not ended\n", (unsigned long)held[i].pid);
        fflush(stdout);
      }
    }
    CloseHandle(held[i].h);
  }
}

// The station the app runs itself where this machine has none (station_own.h is the Mac's and Linux's twin, its head
// comment both's): the release carried beside the app's program (station.zip and station.build) unpacked once into
// <data>\\bundled\\<build>, or the installer's own (<data>\\app) where that is as new; run as the app's child
// (--with-parent), its end told and its next start put off by a backoff where it ended within a minute.
static HANDLE own_process;     // while it runs, under local_lock
static ULONGLONG own_started;  // under local_lock
static int own_failures;       // how many in a row ended within a minute, under local_lock

// The newest release unpacked here before that can still run, 0 none (station_own.h's station_own_newest).
static long own_newest(const WCHAR *data) {
  WCHAR path[MAX_PATH * 2];
  WIN32_FIND_DATAW e;
  long newest = 0;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\bundled\\*", data);
  path[MAX_PATH * 2 - 1] = 0;
  HANDLE h = FindFirstFileW(path, &e);
  if (h == INVALID_HANDLE_VALUE) return 0;
  do {
    WCHAR *end = NULL;
    long n = e.cFileName[0] >= L'1' && e.cFileName[0] <= L'9' ? wcstol(e.cFileName, &end, 10) : 0;
    if (n <= newest || *end) continue;
    _snwprintf(path, MAX_PATH * 2, L"%ls\\bundled\\%ld\\stillfail\\mesh\\target\\release\\stillfail-station.exe", data, n);
    path[MAX_PATH * 2 - 1] = 0;
    if (local_file_exists(path)) newest = n;
  } while (FindNextFileW(h, &e));
  FindClose(h);
  return newest;
}

// The release to run put in `out`: NULL when there is one, else why not (malloc'd).
static WCHAR *own_release(const WCHAR *data, WCHAR *out, size_t cap) {
  WCHAR carried[MAX_PATH * 2], bin[MAX_PATH * 2], app[MAX_PATH * 2];
  if (!own_carried(carried, MAX_PATH * 2)) return _wcsdup(L"noStation");
  _snwprintf(app, MAX_PATH * 2, L"%ls\\app", data);
  long own = own_build(app), has = own_build_in(carried, L"station.build");
  long ran = own_newest(data);
  if (own > 0 && own >= has && own >= ran) {
    lstrcpynW(out, app, (int)cap);
    return NULL;
  }
  if (ran > has) has = ran;
  if (has <= 0) return _wcsdup(L"noStation");
  _snwprintf(out, cap, L"%ls\\bundled\\%ld\\stillfail", data, has);
  out[cap - 1] = 0;
  _snwprintf(bin, MAX_PATH * 2, L"%ls\\mesh\\target\\release\\stillfail-station.exe", out);
  if (local_file_exists(bin)) return NULL;
  // (Windows' own bsdtar reads a zip; whole or not at all: beside its place, then renamed; the ones before it removed.
  // Its paths are the environment's, never in PowerShell's words)
  SetEnvironmentVariableW(L"STILLFAIL_OWN_DATA", data);
  SetEnvironmentVariableW(L"STILLFAIL_OWN_CARRIED", carried);
  WCHAR command[1536];
  _snwprintf(command, 1536,
             L"powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"$ErrorActionPreference = 'Stop'; "
             L"$dir = Join-Path $env:STILLFAIL_OWN_DATA 'bundled'; $to = Join-Path $dir '%ld'; $part = Join-Path $dir ('.part.' + $PID); "
             L"New-Item -ItemType Directory -Force $part | Out-Null; "
             L"try { & (Join-Path $env:SystemRoot 'System32\\tar.exe') -xf (Join-Path $env:STILLFAIL_OWN_CARRIED 'station.zip') -C $part; "
             L"if ($LASTEXITCODE -ne 0) { exit 1 }; "
             L"if (Test-Path -LiteralPath $to) { Remove-Item -LiteralPath $to -Recurse -Force }; Move-Item -LiteralPath $part $to } "
             L"finally { if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force } }; "
             L"Get-ChildItem -LiteralPath $dir -Force | Where-Object { $_.FullName -ne $to -and -not ($_.Name -match '^\\.part\\.(\\d+)$' -and (Get-Process -Id $Matches[1] -ErrorAction SilentlyContinue)) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue\"",
             has);
  command[1535] = 0;
  // (one app at a time: another's, unpacking now, is waited for, then found there)
  HANDLE one = CreateMutexW(NULL, FALSE, L"Local\\stillfail-station-unpack");
  DWORD got = one ? WaitForSingleObject(one, 120000) : WAIT_FAILED;
  if (got != WAIT_OBJECT_0 && got != WAIT_ABANDONED) {
    if (one) CloseHandle(one);
    return _wcsdup(L"unpack");
  }
  // (and may have put a newer one there: that one is run, and never taken away for this)
  long now = own_newest(data);
  if (now > has) {
    _snwprintf(out, cap, L"%ls\\bundled\\%ld\\stillfail", data, now);
    out[cap - 1] = 0;
    _snwprintf(bin, MAX_PATH * 2, L"%ls\\mesh\\target\\release\\stillfail-station.exe", out);
  }
  WCHAR *failed = local_file_exists(bin) ? NULL : local_run(command, NULL, data, 0);
  ReleaseMutex(one);
  CloseHandle(one);
  if (!failed && local_file_exists(bin)) return NULL;
  free(failed);
  return _wcsdup(L"unpack");
}

static DWORD WINAPI own_wait(void *arg) {
  HANDLE p = (HANDLE)arg;
  DWORD code = 1;
  WaitForSingleObject(p, INFINITE);
  GetExitCodeProcess(p, &code);
  AcquireSRWLockExclusive(&local_lock);
  // (3: another station runs this data already)
  own_failures = code == 3 || GetTickCount64() - own_started >= 60000 ? 0 : own_failures + 1;
  own_process = NULL;
  ReleaseSRWLockExclusive(&local_lock);
  CloseHandle(p);
  station_snap_refresh();
  station_changed();
  return 0;
}

// Once a station is seen up here or the app has one run, its door is watched for as long as the app runs (station_own.h's
// station_own_watch): one stat a second and a look at the pid it was last said by. `begun` is told once it was first
// looked at: what changes after own_watch returned is told.
typedef struct {
  WCHAR *data;
  HANDLE begun;
} own_watched;
static DWORD WINAPI own_watch_loop(void *arg) {
  own_watched w = *(own_watched *)arg;
  WCHAR *data = w.data, door[MAX_PATH * 2], run[MAX_PATH * 2], cloud[MAX_PATH * 2];
  _snwprintf(door, MAX_PATH * 2, L"%ls\\run\\app.json", data);
  _snwprintf(run, MAX_PATH * 2, L"%ls\\run\\station.json", data);
  // (what it is in: a workspace joined, or left)
  _snwprintf(cloud, MAX_PATH * 2, L"%ls\\mesh\\cloud.json", data);
  door[MAX_PATH * 2 - 1] = run[MAX_PATH * 2 - 1] = cloud[MAX_PATH * 2 - 1] = 0;
  FILETIME was = {0, 0}, in = {0, 0};
  double pid = -1;
  int up = 0, first = 1;
  for (;;) {
    WIN32_FILE_ATTRIBUTE_DATA st, at;
    if (!GetFileAttributesExW(door, GetFileExInfoStandard, &st)) memset(&st, 0, sizeof st);
    if (!GetFileAttributesExW(cloud, GetFileExInfoStandard, &at)) memset(&at, 0, sizeof at);
    int same = CompareFileTime(&st.ftLastWriteTime, &was) == 0;
    // (at first whatever there is: one still closing may have no door any more, and its end is told)
    if (first || !same) {
      jv v = local_json(run);
      pid = jnumber(&v, "pid");
      jv_free(&v);
    }
    int now = local_alive(pid);
    if (!first && (!same || now != up || CompareFileTime(&at.ftLastWriteTime, &in) != 0)) {
      station_snap_refresh();
      station_changed();
    }
    was = st.ftLastWriteTime, in = at.ftLastWriteTime, up = now;
    // (`arg` is own_watch's no longer once it is told)
    if (first) SetEvent(w.begun);
    first = 0;
    // timer: a sample of this machine (another program's file and its end)
    Sleep(1000);
  }
}
static void own_watch(const WCHAR *data) {
  static LONG watching;
  if (InterlockedExchange(&watching, 1)) return;
  own_watched w = {_wcsdup(data), CreateEventW(NULL, TRUE, FALSE, NULL)};
  HANDLE t = w.data && w.begun ? CreateThread(NULL, 0, own_watch_loop, &w, 0, NULL) : NULL;
  if (t) {
    WaitForSingleObject(w.begun, INFINITE);
    CloseHandle(t);
  } else {
    free(w.data);
    InterlockedExchange(&watching, 0);
  }
  if (w.begun) CloseHandle(w.begun);
}

static int own_running(void) {
  AcquireSRWLockShared(&local_lock);
  int up = own_process != NULL;
  ReleaseSRWLockShared(&local_lock);
  return up;
}

// waits for the door of the station (looked at every 50 ms: another program's file coming), or its end where it is ours
static int own_door_wait(const WCHAR *data, ULONGLONG most_ms, int ours) {
  ULONGLONG until = GetTickCount64() + most_ms;
  char door[1024];
  for (;;) {
    own_door(data, door, sizeof door);
    if (door[0]) return 1;
    if ((ours && !own_running()) || GetTickCount64() >= until) return 0;
    Sleep(50);
  }
}

static WCHAR *own_open(const WCHAR *data) {
  WCHAR release[MAX_PATH * 2], command[MAX_PATH * 6], path[MAX_PATH * 2];
  WCHAR *why = own_release(data, release, MAX_PATH * 2);
  if (why) return why;
  if (!own_running()) {
    AcquireSRWLockShared(&local_lock);
    int failures = own_failures;
    ReleaseSRWLockShared(&local_lock);
    if (failures > 0) Sleep(failures >= 6 ? 30000 : 1000u << (failures - 1));
    CreateDirectoryW(data, NULL);
    _snwprintf(path, MAX_PATH * 2, L"%ls\\stillfail.log", data);
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    HANDLE log = CreateFileW(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &sa, OPEN_ALWAYS, 0, NULL);
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    _snwprintf(command, MAX_PATH * 6, L"\"%ls\\mesh\\target\\release\\stillfail-station.exe\" run --app \"%ls\" --data \"%ls\" --with-parent",
               release, release, data);
    command[MAX_PATH * 6 - 1] = 0;
    // (Claude Code's own installer puts it in ~\.local\bin, which an app opened from the Start menu may not have;
    // only these two handles inherited, never whatever else this process has open)
    const WCHAR *home = _wgetenv(L"USERPROFILE"), *had = _wgetenv(L"PATH");
    size_t n = wcslen(home ? home : L"") + wcslen(had ? had : L"") + 32;
    WCHAR *with = (WCHAR *)calloc(n, sizeof(WCHAR)), *before = had ? _wcsdup(had) : NULL;
    WCHAR *before_data = NULL;
    DWORD had_data = GetEnvironmentVariableW(L"STILLFAIL_DATA", NULL, 0);
    if (had_data && (before_data = (WCHAR *)calloc(had_data, sizeof(WCHAR)))) GetEnvironmentVariableW(L"STILLFAIL_DATA", before_data, had_data);
    int named_data = data && *data && (!had_data || before_data);
    STARTUPINFOEXW si;
    memset(&si, 0, sizeof si);
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = nul;
    si.StartupInfo.hStdOutput = log;
    si.StartupInfo.hStdError = log;
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    si.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(size);
    HANDLE only[2] = {nul, log};
    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof pi);
    BOOL started = FALSE;
    if (with && si.lpAttributeList && log != INVALID_HANDLE_VALUE && nul != INVALID_HANDLE_VALUE &&
        InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &size)) {
      _snwprintf(with, n, L"%ls\\.local\\bin;%ls", home ? home : L"", had ? had : L"");
      SetEnvironmentVariableW(L"PATH", with);
      if (named_data) SetEnvironmentVariableW(L"STILLFAIL_DATA", data);
      if (UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, only, sizeof only, NULL, NULL))
        started = CreateProcessW(NULL, command, NULL, NULL, TRUE, CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, NULL, NULL, &si.StartupInfo, &pi);
      if (named_data) SetEnvironmentVariableW(L"STILLFAIL_DATA", before_data);
      SetEnvironmentVariableW(L"PATH", before);
      DeleteProcThreadAttributeList(si.lpAttributeList);
    }
    free(si.lpAttributeList);
    free(with);
    free(before);
    free(before_data);
    if (log != INVALID_HANDLE_VALUE) CloseHandle(log);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
    if (!started) return _wcsdup(L"start");
    CloseHandle(pi.hThread);
    AcquireSRWLockExclusive(&local_lock);
    own_process = pi.hProcess;
    own_started = GetTickCount64();
    ReleaseSRWLockExclusive(&local_lock);
    HANDLE t = CreateThread(NULL, 0, own_wait, pi.hProcess, 0, NULL);
    if (t) CloseHandle(t);
  }
  if (own_door_wait(data, 60000, 1)) return NULL;
  return _wcsdup(own_running() ? L"slow" : L"ended");
}

// Remember a person's stop (<data>\stopped) so background auto-update self-heal leaves the station stopped until
// they start, restart, or open it again. Follows a moved <data> symlink/junction, never follows a reparse point named
// `stopped`, and never recursively removes a directory named `stopped`. Returns NULL on success (or absent/non-dir).
static int local_stopped_path(const WCHAR *data, WCHAR *out, size_t cap) {
  if (!data || !*data || !cap) return 0;
  int n = _snwprintf(out, cap, L"%ls\\stopped", data);
  if (n < 0 || (size_t)n >= cap) {
    out[cap - 1] = 0;
    return 0;
  }
  return 1;
}

static WCHAR *local_stopped_err(DWORD code) {
  WCHAR buf[64];
  _snwprintf(buf, 64, L"stopped: %lu", (unsigned long)code);
  buf[63] = 0;
  return _wcsdup(buf);
}

static WCHAR *local_stopped_write(const WCHAR *data) {
  if (!data || !*data) return NULL;
  HANDLE dh = CreateFileW(data, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                          FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (dh == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return NULL;
    return local_stopped_err(err);
  }
  BY_HANDLE_FILE_INFORMATION dinfo;
  DWORD derr = GetFileInformationByHandle(dh, &dinfo) ? 0 : GetLastError();
  CloseHandle(dh);
  if (derr) return local_stopped_err(derr);
  if (!(dinfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return NULL;
  WCHAR path[MAX_PATH * 2];
  if (!local_stopped_path(data, path, MAX_PATH * 2)) return _wcsdup(L"stopped: path too long");
  DWORD attrs = GetFileAttributesW(path);
  if (attrs != INVALID_FILE_ATTRIBUTES) {
    if (attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) return local_stopped_err(ERROR_ACCESS_DENIED);
  } else {
    DWORD err = GetLastError();
    if (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND) return local_stopped_err(err);
  }
  HANDLE h = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, CREATE_NEW,
                         FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    if (err != ERROR_FILE_EXISTS && err != ERROR_ALREADY_EXISTS) return local_stopped_err(err);
    h = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (h == INVALID_HANDLE_VALUE) return local_stopped_err(GetLastError());
  }
  BY_HANDLE_FILE_INFORMATION info;
  WCHAR *failed = NULL;
  if (!GetFileInformationByHandle(h, &info)) failed = local_stopped_err(GetLastError());
  else if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) failed = local_stopped_err(ERROR_ACCESS_DENIED);
  else if (!SetEndOfFile(h)) failed = local_stopped_err(GetLastError());
  CloseHandle(h);
  return failed;
}

static WCHAR *local_stopped_clear(const WCHAR *data) {
  if (!data || !*data) return NULL;
  WCHAR path[MAX_PATH * 2];
  if (!local_stopped_path(data, path, MAX_PATH * 2)) return _wcsdup(L"stopped: path too long");
  if (!DeleteFileW(path)) {
    DWORD err = GetLastError();
    if (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND) return local_stopped_err(err);
  }
  return NULL;
}

// start, stop or restart: by the installer's task where it has one (the Task Scheduler asked here, on the act's own
// thread, never the window's), else a station started by hand only stopped; its command put in `j`, NULL, or why not.
static WCHAR *local_decide(local_job *j) {
  int open = !strcmp(j->verb, "open"), start = open || !strcmp(j->verb, "start"), stop = !strcmp(j->verb, "stop");
  WCHAR data[MAX_PATH], task_name[128], path[MAX_PATH * 2];
  HRESULT co = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  ITaskService *svc = NULL;
  local_resolve_target(&svc, data, MAX_PATH, task_name, 128);
  int task = local_task_for_data(&svc, task_name, data);
  if (svc) svc->lpVtbl->Release(svc);
  if (SUCCEEDED(co)) CoUninitialize();
  free(j->data);
  j->data = _wcsdup(data);
  if (open) {
    own_watch(data);
    WCHAR *stopped_err = local_stopped_clear(data);
    if (stopped_err) return stopped_err;
    // whichever there is made to run: up, let be; stopped, its task run; none, the app's own (own_open)
    _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\station.json", data);
    jv up = local_json(path);
    double pid = jnumber(&up, "pid");
    jv_free(&up);
    // (one still closing after the app was quit has no door and ends: another is started then)
    ULONGLONG until = GetTickCount64() + 5000;
    while (local_alive(pid)) {
      if (own_door_wait(data, 0, 0) || GetTickCount64() >= until) return NULL;
      Sleep(50);
    }
    if (!task) return own_open(data);
  }
  if (task) {
    // for good: stopped, the task is disabled (not run at the next sign-in) and ended, one not running stopped already;
    // started or restarted, it is enabled again and the station no longer said taken away or stopped (schtasks's own,
    // cmd only to put them in a row)
    if (!stop) {
      _snwprintf(path, MAX_PATH * 2, L"%ls\\uninstalled", data);
      DeleteFileW(path);
      WCHAR *stopped_err = local_stopped_clear(data);
      if (stopped_err) return stopped_err;
    }
    j->command = (WCHAR *)calloc(512, sizeof(WCHAR));
    const WCHAR *t = task_name;
    if (j->command) {
      if (stop)
        _snwprintf(j->command, 512,
                   L"cmd.exe /c schtasks.exe /Change /TN \"%ls\" /Disable && (schtasks.exe /End /TN \"%ls\" >nul 2>&1 & exit 0)", t, t);
      else if (start)
        _snwprintf(j->command, 512, L"cmd.exe /c schtasks.exe /Change /TN \"%ls\" /Enable >nul & schtasks.exe /Run /TN \"%ls\"", t, t);
      else
        _snwprintf(j->command, 512,
                   L"cmd.exe /c schtasks.exe /Change /TN \"%ls\" /Enable >nul & schtasks.exe /End /TN \"%ls\" >nul 2>&1 & schtasks.exe /Run /TN \"%ls\"",
                   t, t, t);
    }
    return NULL;
  }
  // started by hand: only stopped from here (local_act), it has nothing to start it again
  local_held launcher = local_launcher(data);
  if (!launcher.h) return _wcsdup(L"noService");
  CloseHandle(launcher.h);
  return stop ? NULL : _wcsdup(L"byHand");
}

// `join {…}`: resolve and unpack the release on the worker thread, then hand `enroll --stay` to local_run.
static WCHAR *local_join(local_job *j) {
  station_ask ask;
  if (!j->data || !j->join || !station_ask_read(j->join, &ask)) return _wcsdup(L"origin");
  WCHAR release[MAX_PATH * 2];
  WCHAR *why = own_release(j->data, release, MAX_PATH * 2);
  if (why) {
    station_ask_free(&ask);
    return why;
  }
  WCHAR *command = (WCHAR *)calloc(4096, sizeof(WCHAR));
  if (!command) {
    station_ask_free(&ask);
    return _wcsdup(L"join");
  }
  _snwprintf(command, 4095, L"\"%ls\\mesh\\target\\release\\stillfail-station.exe\" enroll %hs %hs --stay --data \"%ls\"%hs%hs", release,
             ask.origin, ask.token, j->data, ask.lock[0] ? " --lock " : "", ask.lock);
  station_ask_free(&ask);
  j->command = command;
  return NULL;
}

// Does what `j` was decided to: NULL, or why it did not. The task's own end leaves the station running (the task's
// program only waits for the launcher), so whoever stops the station or starts it again ends the launcher too, and a
// person who stops it all that works for it. Started again, its agents go on: their runners are no children of it.
static WCHAR *local_act(local_job *j) {
  int stop = !strcmp(j->verb, "stop");
  if (stop) {
    WCHAR *stopped_err = local_stopped_write(j->data);
    if (stopped_err) return stopped_err;
  }
  if (!strcmp(j->verb, "restart")) {
    local_held launcher = local_launcher(j->data);
    if (launcher.h) local_end_held(&launcher, 1);
  }
  // (noted before: a runner of a release from before ends with its station, its agent does not)
  local_held *held = stop ? (local_held *)calloc(LOCAL_HELD_MOST, sizeof *held) : NULL;
  int n = held ? local_runners(j->data, held) : 0;
  WCHAR *failed = j->command ? local_run(j->command, j->channel, j->data, j->move) : NULL;
  if (failed) {
    for (int i = 0; i < n; i++) CloseHandle(held[i].h);
  } else if (stop) {
    local_held launcher = local_launcher(j->data);
    if (launcher.h) local_end_held(&launcher, 1);
    local_end_held(held, n);
    // (and those it started since they were noted)
    if (held) local_end_held(held, local_runners(j->data, held));
  }
  free(held);
  return failed;
}

static DWORD WINAPI local_thread(void *arg) {
  local_job *j = (local_job *)arg;
  WCHAR *failed = j->join ? local_join(j) : j->decide ? local_decide(j) : NULL;
  int stop = !strcmp(j->verb, "stop");
  if (!failed && (j->command || stop)) {
    failed = local_act(j);
    if (!failed && !strcmp(j->verb, "open")) own_door_wait(j->data, 60000, 0);
  }
  // what it did looked at at once, on this thread, before it is said done (station_snap.h)
  station_snap_refresh();
  AcquireSRWLockExclusive(&local_lock);
  local_doing[0] = 0;
  local_set(&local_failed, failed);
  local_set(&local_said, NULL);
  local_percent = -1;
  ReleaseSRWLockExclusive(&local_lock);
  free(failed);
  free(j->command);
  free(j->channel);
  free(j->data);
  free(j->join);
  free(j);
  station_changed();
  return 0;
}

static void local_fail(const WCHAR *why) {
  AcquireSRWLockExclusive(&local_lock);
  local_set(&local_failed, why);
  ReleaseSRWLockExclusive(&local_lock);
  station_changed();
}

// `verb` begun with `command` (or one local_decide / local_join finds) on a thread of its own, unless something is
// being done already ("busy")
static void local_begin_job(const char *verb, WCHAR *command, const WCHAR *channel, const WCHAR *data, int decide, const char *join, int move) {
  AcquireSRWLockExclusive(&local_lock);
  if (local_doing[0]) {
    local_set(&local_failed, L"busy");
    ReleaseSRWLockExclusive(&local_lock);
    free(command);
    station_changed();
    return;
  }
  lstrcpynA(local_doing, verb, sizeof local_doing);
  local_set(&local_failed, NULL);
  local_set(&local_said, NULL);
  local_percent = -1;
  ReleaseSRWLockExclusive(&local_lock);
  local_job *j = (local_job *)calloc(1, sizeof *j);
  if (!j || (join && !(j->join = _strdup(join)))) {
    if (j) {
      free(j->join);
      free(j);
    }
    free(command);
    AcquireSRWLockExclusive(&local_lock);
    local_doing[0] = 0;
    if (join) local_set(&local_failed, L"join");
    ReleaseSRWLockExclusive(&local_lock);
    station_changed();
    return;
  }
  lstrcpynA(j->verb, verb, sizeof j->verb);
  j->command = command;
  j->channel = channel ? _wcsdup(channel) : NULL;
  j->data = data ? _wcsdup(data) : NULL;
  j->decide = decide;
  j->move = move;
  HANDLE t = CreateThread(NULL, 0, local_thread, j, 0, NULL);
  if (t) CloseHandle(t);
  else local_thread(j);
  station_changed();
}

static void local_begin(const char *verb, WCHAR *command, const WCHAR *channel, const WCHAR *data) {
  local_begin_job(verb, command, channel, data, 0, NULL, 0);
}

// Appends `s` quoted for CommandLineToArgvW into `out` (at `*pos`, capacity `cap`).
static void win_append_quoted(WCHAR *out, size_t *pos, size_t cap, const WCHAR *s) {
  if (*pos + 2 >= cap) return;
  out[(*pos)++] = L'"';
  size_t bs = 0;
  for (const WCHAR *p = s; *p && *pos + 2 < cap; p++) {
    if (*p == L'\\') {
      bs++;
    } else if (*p == L'"') {
      for (size_t i = 0; i < bs * 2 + 1 && *pos + 2 < cap; i++) out[(*pos)++] = L'\\';
      out[(*pos)++] = L'"';
      bs = 0;
    } else {
      for (size_t i = 0; i < bs && *pos + 2 < cap; i++) out[(*pos)++] = L'\\';
      bs = 0;
      out[(*pos)++] = *p;
    }
  }
  for (size_t i = 0; i < bs * 2 && *pos + 2 < cap; i++) out[(*pos)++] = L'\\';
  if (*pos + 1 < cap) out[(*pos)++] = L'"';
  out[*pos] = 0;
}

static LONG local_pick_move_open;

// `move`: picks the target folder via IFileOpenDialog on its own STA thread, then runs `<data>\app\bin\stillfail.ps1 move <folder>`.
static DWORD WINAPI local_pick_move(void *arg) {
  WCHAR *data = (WCHAR *)arg;
  if (!data) {
    InterlockedExchange(&local_pick_move_open, 0);
    return 0;
  }
  if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) {
    free(data);
    InterlockedExchange(&local_pick_move_open, 0);
    return 0;
  }
  IFileOpenDialog *d = NULL;
  IShellItem *item = NULL;
  WCHAR *folder = NULL;
  DWORD how = 0;
  if (SUCCEEDED(CoCreateInstance(&CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER, &IID_IFileOpenDialog, (void **)&d)) && d) {
    if (SUCCEEDED(d->lpVtbl->GetOptions(d, &how))) d->lpVtbl->SetOptions(d, how | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
    if (SUCCEEDED(d->lpVtbl->Show(d, NULL)) && SUCCEEDED(d->lpVtbl->GetResult(d, &item)) && item &&
        SUCCEEDED(item->lpVtbl->GetDisplayName(item, SIGDN_FILESYSPATH, &folder)) && folder && *folder) {
      WCHAR sysdir[MAX_PATH], ps_exe[MAX_PATH * 2], ps1[MAX_PATH * 2];
      UINT sn = GetSystemDirectoryW(sysdir, MAX_PATH);
      if (sn > 0 && sn < MAX_PATH) {
        _snwprintf(ps_exe, MAX_PATH * 2, L"%ls\\WindowsPowerShell\\v1.0\\powershell.exe", sysdir);
        ps_exe[MAX_PATH * 2 - 1] = 0;
        _snwprintf(ps1, MAX_PATH * 2, L"%ls\\app\\bin\\stillfail.ps1", data);
        ps1[MAX_PATH * 2 - 1] = 0;
        size_t cap = wcslen(ps_exe) * 2 + wcslen(ps1) * 2 + wcslen(folder) * 2 + 256;
        WCHAR *cmd = (WCHAR *)calloc(cap, sizeof(WCHAR));
        if (cmd) {
          size_t pos = 0;
          win_append_quoted(cmd, &pos, cap, ps_exe);
          const WCHAR *flags = L" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ";
          size_t flags_n = wcslen(flags);
          if (pos + flags_n < cap) {
            memcpy(cmd + pos, flags, flags_n * sizeof(WCHAR));
            pos += flags_n;
            cmd[pos] = 0;
          }
          win_append_quoted(cmd, &pos, cap, ps1);
          const WCHAR *mid = L" move ";
          size_t mid_n = wcslen(mid);
          if (pos + mid_n < cap) {
            memcpy(cmd + pos, mid, mid_n * sizeof(WCHAR));
            pos += mid_n;
            cmd[pos] = 0;
          }
          win_append_quoted(cmd, &pos, cap, folder);
          local_begin_job("move", cmd, NULL, data, 0, NULL, 1);
        }
      }
      CoTaskMemFree(folder);
    }
    if (item) item->lpVtbl->Release(item);
    d->lpVtbl->Release(d);
  }
  CoUninitialize();
  free(data);
  InterlockedExchange(&local_pick_move_open, 0);
  return 0;
}

// `pick_folder`: the system's folder dialog, on a thread of its own (it runs its own messages; the app goes on drawing)
static DWORD WINAPI local_pick_folder(void *arg) {
  (void)arg;
  if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 0;
  IFileOpenDialog *d = NULL;
  IShellItem *item = NULL;
  WCHAR *path = NULL;
  DWORD how = 0;
  if (SUCCEEDED(CoCreateInstance(&CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER, &IID_IFileOpenDialog, (void **)&d)) && d) {
    if (SUCCEEDED(d->lpVtbl->GetOptions(d, &how))) d->lpVtbl->SetOptions(d, how | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
    if (SUCCEEDED(d->lpVtbl->Show(d, NULL)) && SUCCEEDED(d->lpVtbl->GetResult(d, &item)) && item &&
        SUCCEEDED(item->lpVtbl->GetDisplayName(item, SIGDN_FILESYSPATH, &path)) && path) {
      int n = WideCharToMultiByte(CP_UTF8, 0, path, -1, NULL, 0, NULL, NULL);
      char *u = n > 1 ? (char *)malloc((size_t)n) : NULL;
      if (u) {
        WideCharToMultiByte(CP_UTF8, 0, path, -1, u, n, NULL, NULL);
        mb_post("local_folder", u, (size_t)n - 1, NULL, 0);
        free(u);
      }
      CoTaskMemFree(path);
    }
    if (item) item->lpVtbl->Release(item);
    d->lpVtbl->Release(d);
  }
  CoUninitialize();
  return 0;
}

static void sf_station_act_utf8(const char *arg, size_t arg_len) {
  if (_wgetenv(L"STILLFAIL_ISOLATED_STATION")) return;
  // (borrowed and not NUL-terminated: converted by its length into wide words of this file's own)
  if (arg_len > (size_t)INT_MAX) return;
  int n = arg && arg_len ? MultiByteToWideChar(CP_UTF8, 0, arg, (int)arg_len, NULL, 0) : 0;
  WCHAR *a = (WCHAR *)calloc((size_t)n + 1, sizeof(WCHAR));
  if (!a) return;
  if (n > 0) MultiByteToWideChar(CP_UTF8, 0, arg, (int)arg_len, a, n);
  // (its data as last looked at: the Task Scheduler is never asked on the window's thread)
  local_kept k;
  local_target_kept(&k);
  const WCHAR *data = k.data;
  WCHAR path[MAX_PATH * 2];
  // `install {…}`, `update {…}`: the station's installer, install.ps1 of the cloud (`origin`), a token or none (with it
  // the workspace lock's hash, if any), the channel the app is on
  if (!wcsncmp(a, L"install ", 8) || !wcsncmp(a, L"update ", 7)) {
    int install = a[0] == L'i';
    const WCHAR *json = a + (install ? 8 : 7);
    int u = WideCharToMultiByte(CP_UTF8, 0, json, -1, NULL, 0, NULL, NULL);
    char *j8 = (char *)malloc((size_t)u + 1);
    if (j8) WideCharToMultiByte(CP_UTF8, 0, json, -1, j8, u, NULL, NULL);
    // (what it is handed: station_install.h, held by its test)
    station_ask ask;
    int ok = j8 && station_ask_read(j8, &ask);
    free(j8);
    char *c8 = ok ? station_ps_command(&ask) : NULL;
    WCHAR *command = NULL;
    if (c8) {
      int w = MultiByteToWideChar(CP_UTF8, 0, c8, -1, NULL, 0);
      command = (WCHAR *)calloc((size_t)w + 1, sizeof(WCHAR));
      if (command) MultiByteToWideChar(CP_UTF8, 0, c8, -1, command, w);
      free(c8);
    }
    if (command) {
      local_begin(install ? "install" : "update", command, ask.beta ? L"beta" : NULL, data);
    } else {
      local_fail(L"origin");
    }
    if (ok) station_ask_free(&ask);
    free(a);
    return;
  }
  if (!wcsncmp(a, L"join ", 5)) {
    // the station here joined to a workspace beside those it is in, as it is run now (its release's own `enroll --stay`)
    int u = WideCharToMultiByte(CP_UTF8, 0, a + 5, -1, NULL, 0, NULL, NULL);
    char *j8 = u > 0 ? (char *)malloc((size_t)u + 1) : NULL;
    if (j8) WideCharToMultiByte(CP_UTF8, 0, a + 5, -1, j8, u, NULL, NULL);
    if (j8 && j8[0]) {
      local_begin_job("join", NULL, NULL, data, 0, j8, 0);
    } else {
      local_fail(L"origin");
    }
    free(j8);
    free(a);
    return;
  }
  if (!wcscmp(a, L"move")) {
    if (!InterlockedExchange(&local_pick_move_open, 1)) {
      WCHAR *d = _wcsdup(data);
      HANDLE t = d ? CreateThread(NULL, 0, local_pick_move, d, 0, NULL) : NULL;
      if (t) CloseHandle(t);
      else {
        free(d);
        InterlockedExchange(&local_pick_move_open, 0);
      }
    }
    free(a);
    return;
  }
  if (!wcscmp(a, L"pick_folder")) {
    HANDLE t = CreateThread(NULL, 0, local_pick_folder, NULL, 0, NULL);
    if (t) CloseHandle(t);
    free(a);
    return;
  }
  if (!wcscmp(a, L"log") || !wcscmp(a, L"folder")) {
    if (!wcscmp(a, L"log")) _snwprintf(path, MAX_PATH * 2, L"%ls\\stillfail.log", data);
    else lstrcpynW(path, data, MAX_PATH * 2);
    // Internal trusted local path entry: uses the background STA launch worker without widening mb_host_open_url.
    mb_win_launch_url(path);
    free(a);
    return;
  }
  if (!wcscmp(a, L"uninstall")) {
    // bin/stillfail.ps1's uninstall, carried by the app (station_uninstall.h): a release from before has none, and one
    // removed by hand none at all; done with no release there too
    int u = WideCharToMultiByte(CP_UTF8, 0, data, -1, NULL, 0, NULL, NULL);
    char *d8 = (char *)malloc((size_t)u + 1);
    if (d8) WideCharToMultiByte(CP_UTF8, 0, data, -1, d8, u, NULL, NULL);
    char *c8 = d8 ? station_uninstall_command(d8) : NULL;
    free(d8);
    WCHAR *command = NULL;
    if (c8) {
      int w = MultiByteToWideChar(CP_UTF8, 0, c8, -1, NULL, 0);
      command = (WCHAR *)calloc((size_t)w + 1, sizeof(WCHAR));
      if (command) MultiByteToWideChar(CP_UTF8, 0, c8, -1, command, w);
      free(c8);
    }
    if (command) local_begin("uninstall", command, NULL, data);
    free(a);
    return;
  }
  if (wcscmp(a, L"open") && wcscmp(a, L"start") && wcscmp(a, L"stop") && wcscmp(a, L"restart")) {
    free(a);
    return;
  }
  char verb[16];
  WideCharToMultiByte(CP_UTF8, 0, a, -1, verb, sizeof verb, NULL, NULL);
  local_begin_job(verb, NULL, NULL, data, 1, NULL, 0);
  free(a);
}

void stillfail_host_station_win_init(void) {
  sf_app_calls_use();
  // (looked at once on a thread of its own as the app starts: kept before its first frame asks)
  station_snap_use(local_probe, station_changed);
  if (!_wgetenv(L"STILLFAIL_ISOLATED_STATION")) station_snap_kick();
}
