// The app's icon on Windows (`way: window`): the native half of sfbase's app_icon_choice.pion (app_icon_calls_utf8.h),
// offered only where the program carries monoid's icons (win.sh puts them in monoid's alone: ICON 101 on, RCDATA
// APPICONS naming them in order). Windows lets a running program change only its windows' icons: each of this
// process's top-level windows, and its window class (so a window opened later takes it too), given the icon chosen at
// the sizes the window's DPI asks (WM_SETICON big and small), which its title bar, Alt+Tab and its taskbar button show;
// the program file and the shortcuts (Start, a pinned taskbar's) keep the app's own, and nothing outside the process is
// written but the choice, kept in the user's registry (HKCU\Software\<app id>, `AppIcon`). A window shown later (the
// first, as the app starts; a chat's own) is given it as it shows (a WinEvent hook on this process's windows).
//
// What it made of a change is posted on the `app_icon` channel: `{current}`, with `error` where it was refused.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "app_icon_calls_utf8.h"

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);
const wchar_t *mb_win_app_id(void);

#define SF_ICON_MAX 32
#define SF_ICON_FIRST 101

static SRWLOCK g_icon_lock = SRWLOCK_INIT;
static int g_icon_read;
static int g_icon_n;
static char g_icon_ids[SF_ICON_MAX][9];
static char g_icon_now[9];
static HWINEVENTHOOK g_icon_hook;

// the ids APPICONS lists, an id a line, read once (none: still.fail's programs)
static void sf_icon_read_ids(void) {
  if (g_icon_read) return;
  g_icon_read = 1;
  HRSRC r = FindResourceW(NULL, L"APPICONS", MAKEINTRESOURCEW(10) /* RT_RCDATA */);
  HGLOBAL g = r ? LoadResource(NULL, r) : NULL;
  const char *p = g ? (const char *)LockResource(g) : NULL;
  DWORD n = r ? SizeofResource(NULL, r) : 0;
  size_t at = 0;
  while (p && at < n && g_icon_n < SF_ICON_MAX) {
    size_t e = at;
    while (e < n && p[e] != '\n' && p[e] != '\r') e++;
    if (e > at && e - at <= 8 && sf_icon_id_ok(p + at, e - at)) {
      memcpy(g_icon_ids[g_icon_n], p + at, e - at);
      g_icon_ids[g_icon_n][e - at] = 0;
      g_icon_n++;
    }
    at = e + 1;
  }
}

static int sf_icon_index(const char *id) {
  for (int i = 0; i < g_icon_n; i++) {
    if (strcmp(g_icon_ids[i], id) == 0) return i;
  }
  return -1;
}

static void sf_icon_key(wchar_t *out, size_t cap) {
  const wchar_t *id = mb_win_app_id();
  _snwprintf(out, cap, L"Software\\%ls", id && *id ? id : L"monoid");
  out[cap - 1] = 0;
}

// the one kept ("" the default, or one this program does not carry)
static void sf_icon_kept(char *out) {
  out[0] = 0;
  wchar_t key[256];
  sf_icon_key(key, 256);
  char v[16] = {0};
  DWORD size = sizeof v - 1;
  HKEY k;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, key, 0, KEY_READ, &k) != ERROR_SUCCESS) return;
  DWORD type = 0;
  if (RegQueryValueExA(k, "AppIcon", NULL, &type, (BYTE *)v, &size) == ERROR_SUCCESS && type == REG_SZ) {
    v[sizeof v - 1] = 0;
    if (sf_icon_index(v) >= 0) strcpy(out, v);
  }
  RegCloseKey(k);
}

static int sf_icon_keep(const char *id) {
  wchar_t key[256];
  sf_icon_key(key, 256);
  HKEY k;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, key, 0, NULL, 0, KEY_SET_VALUE, NULL, &k, NULL) != ERROR_SUCCESS) return 0;
  LONG r = id[0] ? RegSetValueExA(k, "AppIcon", 0, REG_SZ, (const BYTE *)id, (DWORD)strlen(id) + 1)
                 : RegDeleteValueA(k, "AppIcon");
  RegCloseKey(k);
  return r == ERROR_SUCCESS || (!id[0] && r == ERROR_FILE_NOT_FOUND);
}

// the icon of `id` ("" the program's own, ICON 1) at `px`
static HICON sf_icon_load(const char *id, int px) {
  int i = id[0] ? sf_icon_index(id) : -1;
  WORD res = (WORD)(i >= 0 ? SF_ICON_FIRST + i : 1);
  return (HICON)LoadImageW(GetModuleHandleW(NULL), MAKEINTRESOURCEW(res), IMAGE_ICON, px, px, LR_DEFAULTCOLOR | LR_SHARED);
}

static int sf_icon_px(HWND w, int big) {
  UINT dpi = GetDpiForWindow(w);
  if (dpi == 0) dpi = 96;
  return GetSystemMetricsForDpi(big ? SM_CXICON : SM_CXSMICON, dpi);
}

// `id`'s icon given window `w` and its class; whether it could be
static int sf_icon_give(HWND w, const char *id) {
  HICON big = sf_icon_load(id, sf_icon_px(w, 1));
  HICON small = sf_icon_load(id, sf_icon_px(w, 0));
  if (!big || !small) return 0;
  SetClassLongPtrW(w, GCLP_HICON, (LONG_PTR)big);
  SetClassLongPtrW(w, GCLP_HICONSM, (LONG_PTR)small);
  SendMessageW(w, WM_SETICON, ICON_BIG, (LPARAM)big);
  SendMessageW(w, WM_SETICON, ICON_SMALL, (LPARAM)small);
  return 1;
}

typedef struct {
  const char *id;
  int ok;
} SfIconWalk;

static BOOL CALLBACK sf_icon_each(HWND w, LPARAM l) {
  DWORD pid = 0;
  GetWindowThreadProcessId(w, &pid);
  if (pid == GetCurrentProcessId() && GetAncestor(w, GA_ROOT) == w && GetWindow(w, GW_OWNER) == NULL) {
    SfIconWalk *walk = (SfIconWalk *)l;
    if (!sf_icon_give(w, walk->id)) walk->ok = 0;
  }
  return TRUE;
}

// a window of this process shown: given the icon kept
static void CALLBACK sf_icon_shown(HWINEVENTHOOK h, DWORD ev, HWND w, LONG obj, LONG child, DWORD thread, DWORD at) {
  (void)h;
  (void)ev;
  (void)thread;
  (void)at;
  if (obj != OBJID_WINDOW || child != CHILDID_SELF || !w || GetAncestor(w, GA_ROOT) != w || GetWindow(w, GW_OWNER)) return;
  char now[9];
  AcquireSRWLockShared(&g_icon_lock);
  memcpy(now, g_icon_now, sizeof now);
  ReleaseSRWLockShared(&g_icon_lock);
  if (now[0]) sf_icon_give(w, now);
}

static void sf_icon_post(const char *current, const char *error) {
  char json[96];
  int n = error ? snprintf(json, sizeof json, "{\"current\":\"%s\",\"error\":\"%s\"}", current, error)
                : snprintf(json, sizeof json, "{\"current\":\"%s\"}", current);
  if (n > 0 && (size_t)n < sizeof json) mb_post("app_icon", json, (size_t)n, NULL, 0);
}

// As the host attaches (its UI thread, before its first window): what is kept read, and the hook set that gives it to
// each window as it shows, where the program carries icons.
void stillfail_host_app_icon_win_init(void) {
  AcquireSRWLockExclusive(&g_icon_lock);
  sf_icon_read_ids();
  if (g_icon_n > 0) sf_icon_kept(g_icon_now);
  ReleaseSRWLockExclusive(&g_icon_lock);
  if (g_icon_n > 0 && !g_icon_hook) {
    g_icon_hook = SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_SHOW, NULL, sf_icon_shown, GetCurrentProcessId(), 0,
                                  WINEVENT_OUTOFCONTEXT);
  }
}

int sf_icon_said_utf8(const char *name, size_t name_len, sf_icon_sink_fn reply, void *reply_ctx) {
  if (!sf_icon_name_is(name, name_len, "appIcon.state")) return 0;
  char json[64 + SF_ICON_MAX * 12];
  AcquireSRWLockExclusive(&g_icon_lock);
  sf_icon_read_ids();
  int n = g_icon_n;
  size_t at = 0;
  if (n > 0) {
    at += (size_t)snprintf(json + at, sizeof json - at, "{\"icons\":[");
    for (int i = 0; i < n; i++) at += (size_t)snprintf(json + at, sizeof json - at, "%s\"%s\"", i ? "," : "", g_icon_ids[i]);
    // (every channel's program carries the one default icon, win.sh's AppIcon-<hash>.ico: the stable face)
    at += (size_t)snprintf(json + at, sizeof json - at, "],\"current\":\"%s\",\"way\":\"window\",\"face\":\"stable\"}", g_icon_now);
  }
  ReleaseSRWLockExclusive(&g_icon_lock);
  if (n > 0 && at < sizeof json && reply) reply(reply_ctx, json, at);
  return 1;
}

int sf_icon_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_icon_name_is(name, name_len, "appIcon.set")) return 0;
  char before[9], id[9] = {0};
  AcquireSRWLockExclusive(&g_icon_lock);
  sf_icon_read_ids();
  memcpy(before, g_icon_now, sizeof before);
  int ok = sf_icon_id_ok(arg, arg_len) && arg_len <= 8;
  if (ok) memcpy(id, arg, arg_len);
  if (ok && id[0] && sf_icon_index(id) < 0) ok = 0;
  ReleaseSRWLockExclusive(&g_icon_lock);
  if (!ok || g_icon_n == 0) {
    sf_icon_post(before, "unknown");
    return 1;
  }
  SfIconWalk walk = {id, 1};
  EnumWindows(sf_icon_each, (LPARAM)&walk);
  if (!walk.ok) {
    SfIconWalk back = {before, 1};
    EnumWindows(sf_icon_each, (LPARAM)&back);
    sf_icon_post(before, "unreadable");
    return 1;
  }
  if (!sf_icon_keep(id)) {
    SfIconWalk back = {before, 1};
    EnumWindows(sf_icon_each, (LPARAM)&back);
    sf_icon_post(before, "registry");
    return 1;
  }
  AcquireSRWLockExclusive(&g_icon_lock);
  memcpy(g_icon_now, id, sizeof g_icon_now);
  ReleaseSRWLockExclusive(&g_icon_lock);
  sf_icon_post(id, NULL);
  return 1;
}
