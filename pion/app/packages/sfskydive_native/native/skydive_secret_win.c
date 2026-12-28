// Desktop-only Windows secret storage (exact core_secure_win.c DPAPI format),
// helper binary discovery, private temp auth import file, URL open, and worker spawn.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>
#include <shellapi.h>
#include <shlobj.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern void pion_enter_mt(void);
extern void pion_skydive_worker_entry(void);

typedef void (*pion_skydive_post_fn)(
    const char *channel,
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen);

static CRITICAL_SECTION g_cs;
static INIT_ONCE g_cs_once = INIT_ONCE_STATIC_INIT;
static char *g_data_dir = NULL;
static pion_skydive_post_fn g_post_fn = NULL;

static BOOL CALLBACK sd_cs_init(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once; (void)param; (void)ctx;
  InitializeCriticalSection(&g_cs);
  return TRUE;
}

static void sd_lock(void) {
  InitOnceExecuteOnce(&g_cs_once, sd_cs_init, NULL, NULL);
  EnterCriticalSection(&g_cs);
}

static void sd_unlock(void) {
  LeaveCriticalSection(&g_cs);
}

void pion_skydive_set_data_dir(const char *dir) {
  sd_lock();
  free(g_data_dir);
  g_data_dir = (dir && *dir) ? _strdup(dir) : NULL;
  sd_unlock();
}

void pion_skydive_set_post_fn(pion_skydive_post_fn fn) {
  sd_lock();
  g_post_fn = fn;
  sd_unlock();
}

void pion_skydive_post_ev(const char *json, int64_t len) {
  if (!json || len <= 0) return;
  sd_lock();
  pion_skydive_post_fn fn = g_post_fn;
  sd_unlock();
  if (fn) {
    fn("skydive.ev", json, (size_t)len, NULL, 0);
  }
}

void pion_skydive_free(void *p) {
  free(p);
}

void pion_skydive_wipe_free(void *p, int64_t len) {
  if (!p) return;
  if (len > 0) SecureZeroMemory(p, (size_t)len);
  free(p);
}

static WCHAR *sd_wide(const char *s, int64_t len) {
  if (!s || len <= 0) return NULL;
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, (int)len, NULL, 0);
  if (n <= 0) return NULL;
  WCHAR *w = (WCHAR *)malloc(((size_t)n + 1) * sizeof(WCHAR));
  if (!w) return NULL;
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, (int)len, w, n);
  w[n] = 0;
  return w;
}

static char *sd_utf8(const WCHAR *w, int64_t *out_len) {
  if (!w || !*w) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  if (n <= 1) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  char *s = (char *)malloc((size_t)n);
  if (!s) return NULL;
  WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
  if (out_len) *out_len = (int64_t)(n - 1);
  return s;
}

static WCHAR *sd_data_dir_w(void) {
  sd_lock();
  char *cfg = g_data_dir ? _strdup(g_data_dir) : NULL;
  sd_unlock();
  if (cfg) {
    WCHAR *w = sd_wide(cfg, (int64_t)strlen(cfg));
    free(cfg);
    if (w) return w;
  }
  const WCHAR *env = _wgetenv(L"STILLFAIL_CORE_DATA");
  if (env && *env) {
    return _wcsdup(env);
  }
  static const KNOWNFOLDERID local_id = {0xf1b32785, 0x6fba, 0x4fcf, {0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91}};
  PWSTR local = NULL;
  if (SHGetKnownFolderPath(&local_id, 0, NULL, &local) == S_OK && local) {
    size_t cap = wcslen(local) + 64;
    WCHAR *out = (WCHAR *)malloc(cap * sizeof(WCHAR));
    if (out) {
      swprintf(out, cap, L"%ls\\fail.still.mbui\\core", local);
    }
    CoTaskMemFree(local);
    return out;
  }
  return NULL;
}

static WCHAR *sd_secure_dir_w(void) {
  WCHAR *d = sd_data_dir_w();
  if (!d) return NULL;
  size_t n = wcslen(d);
  while (n > 3 && (d[n - 1] == L'\\' || d[n - 1] == L'/')) d[--n] = 0;
  WCHAR *sdir = (WCHAR *)malloc((n + 8) * sizeof(WCHAR));
  if (sdir) swprintf(sdir, n + 8, L"%ls\\secure", d);
  free(d);
  return sdir;
}

static int sd_bad_key(const char *k, int64_t len) {
  if (!k || len <= 0) return 1;
  for (int64_t i = 0; i < len; i++) {
    if (k[i] == 0 || k[i] == '\n' || k[i] == '\r') return 1;
  }
  return 0;
}

static WCHAR *sd_secure_path_w(const WCHAR *sdir, const char *key, int64_t klen, const WCHAR *suffix) {
  size_t n = wcslen(sdir), sn = wcslen(suffix);
  WCHAR *p = (WCHAR *)malloc((n + 4 + 2 * (size_t)klen + sn) * sizeof(WCHAR));
  if (!p) return NULL;
  memcpy(p, sdir, n * sizeof(WCHAR));
  p[n] = L'\\';
  for (int64_t i = 0; i < klen; i++) {
    swprintf(p + n + 1 + 2 * (size_t)i, 3, L"%02x", (unsigned char)key[i]);
  }
  wcscpy(p + n + 1 + 2 * (size_t)klen, suffix);
  return p;
}

static DATA_BLOB sd_entropy(void) {
  static char e[] = "fail.still.mbui.core";
  DATA_BLOB b = {(DWORD)strlen(e), (BYTE *)e};
  return b;
}

static int sd_write_whole(const WCHAR *path, const uint8_t *bytes, size_t blen) {
  size_t n = wcslen(path);
  WCHAR *tmp = (WCHAR *)malloc((n + 5) * sizeof(WCHAR));
  if (!tmp) return 0;
  swprintf(tmp, n + 5, L"%ls.new", path);
  HANDLE f = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD put = 0;
  BOOL ok = f != INVALID_HANDLE_VALUE && (blen == 0 || (WriteFile(f, bytes, (DWORD)blen, &put, NULL) && put == blen));
  if (f != INVALID_HANDLE_VALUE) {
    if (ok && !FlushFileBuffers(f)) ok = FALSE;
    CloseHandle(f);
  }
  if (ok && !MoveFileExW(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) ok = FALSE;
  if (!ok) DeleteFileW(tmp);
  free(tmp);
  return ok ? 1 : 0;
}

void *pion_skydive_secret_get(const char *key_p, int64_t key_len, int64_t *out_len, int32_t *out_status) {
  if (out_len) *out_len = 0;
  if (out_status) *out_status = -1;
  if (sd_bad_key(key_p, key_len)) return NULL;
  WCHAR *sdir = sd_secure_dir_w();
  if (!sdir) return NULL;
  WCHAR *path = sd_secure_path_w(sdir, key_p, key_len, L"");
  free(sdir);
  if (!path) return NULL;
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  free(path);
  if (f == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) {
      if (out_status) *out_status = 0;
    }
    return NULL;
  }
  LARGE_INTEGER size;
  if (!GetFileSizeEx(f, &size) || size.QuadPart > (16 << 20)) {
    CloseHandle(f);
    return NULL;
  }
  BYTE *sealed = (BYTE *)malloc((size_t)size.QuadPart + 1);
  if (!sealed) {
    CloseHandle(f);
    return NULL;
  }
  DWORD got = 0;
  BOOL ok = ReadFile(f, sealed, (DWORD)size.QuadPart, &got, NULL) && got == (DWORD)size.QuadPart;
  CloseHandle(f);
  DATA_BLOB in = {got, sealed}, plain = {0, NULL}, e = sd_entropy();
  if (!ok || !CryptUnprotectData(&in, NULL, &e, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
    free(sealed);
    return NULL;
  }
  free(sealed);
  void *out = malloc(plain.cbData ? plain.cbData : 1);
  if (!out) {
    SecureZeroMemory(plain.pbData, plain.cbData);
    LocalFree(plain.pbData);
    return NULL;
  }
  if (plain.cbData) memcpy(out, plain.pbData, plain.cbData);
  if (out_len) *out_len = (int64_t)plain.cbData;
  if (out_status) *out_status = 1;
  SecureZeroMemory(plain.pbData, plain.cbData);
  LocalFree(plain.pbData);
  return out;
}

int32_t pion_skydive_secret_set(const char *key_p, int64_t key_len, const uint8_t *val_p, int64_t val_len) {
  if (sd_bad_key(key_p, key_len) || val_len < 0) return 0;
  WCHAR *sdir = sd_secure_dir_w();
  if (!sdir) return 0;
  SHCreateDirectoryExW(NULL, sdir, NULL);
  DATA_BLOB in = {(DWORD)val_len, (BYTE *)val_p}, sealed = {0, NULL}, e = sd_entropy();
  if (!CryptProtectData(&in, L"still.fail mbui core", &e, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &sealed)) {
    free(sdir);
    return 0;
  }
  WCHAR *path = sd_secure_path_w(sdir, key_p, key_len, L"");
  int ok = path ? sd_write_whole(path, sealed.pbData, sealed.cbData) : 0;
  free(path);
  LocalFree(sealed.pbData);
  if (ok) {
    WCHAR *mark = sd_secure_path_w(sdir, key_p, key_len, L".deleted");
    if (mark) {
      DeleteFileW(mark);
      free(mark);
    }
  }
  free(sdir);
  return ok ? 1 : 0;
}

int32_t pion_skydive_secret_delete(const char *key_p, int64_t key_len) {
  if (sd_bad_key(key_p, key_len)) return 0;
  WCHAR *sdir = sd_secure_dir_w();
  if (!sdir) return 0;
  SHCreateDirectoryExW(NULL, sdir, NULL);
  WCHAR *mark = sd_secure_path_w(sdir, key_p, key_len, L".deleted");
  int ok = mark ? sd_write_whole(mark, NULL, 0) : 0;
  free(mark);
  if (!ok) {
    free(sdir);
    return 0;
  }
  WCHAR *path = sd_secure_path_w(sdir, key_p, key_len, L"");
  free(sdir);
  if (!path) return 0;
  if (!DeleteFileW(path)) {
    DWORD e = GetLastError();
    if (e != ERROR_FILE_NOT_FOUND && e != ERROR_PATH_NOT_FOUND) {
      free(path);
      return 0;
    }
  }
  free(path);
  return 1;
}

void *pion_skydive_helper_path(int64_t *out_len) {
  const WCHAR *env = _wgetenv(L"MONOID_SKYDIVE_BIN");
  if (env && *env && GetFileAttributesW(env) != INVALID_FILE_ATTRIBUTES) {
    return sd_utf8(env, out_len);
  }
  WCHAR mod[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(NULL, mod, (DWORD)(sizeof(mod) / sizeof(mod[0])));
  if (n > 0 && n < (DWORD)(sizeof(mod) / sizeof(mod[0]))) {
    WCHAR *slash = NULL;
    for (DWORD i = 0; i < n; i++) {
      if (mod[i] == L'\\' || mod[i] == L'/') slash = &mod[i];
    }
    if (slash) {
      *(slash + 1) = 0;
      size_t cap = wcslen(mod) + 32;
      WCHAR *cand = (WCHAR *)malloc(cap * sizeof(WCHAR));
      if (cand) {
        swprintf(cand, cap, L"%lsSkydiveHost.exe", mod);
        if (GetFileAttributesW(cand) != INVALID_FILE_ATTRIBUTES) {
          char *u = sd_utf8(cand, out_len);
          free(cand);
          return u;
        }
        free(cand);
      }
    }
  }
  if (out_len) *out_len = 0;
  return NULL;
}

void *pion_skydive_log_dir(int64_t *out_len) {
  WCHAR *d = sd_data_dir_w();
  if (!d) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  size_t cap = wcslen(d) + 32;
  WCHAR *ld = (WCHAR *)malloc(cap * sizeof(WCHAR));
  if (!ld) {
    free(d);
    if (out_len) *out_len = 0;
    return NULL;
  }
  swprintf(ld, cap, L"%ls\\skydive-logs", d);
  free(d);
  SHCreateDirectoryExW(NULL, ld, NULL);
  char *u = sd_utf8(ld, out_len);
  free(ld);
  return u;
}

void *pion_skydive_write_temp_auth(const uint8_t *data, int64_t len, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!data || len <= 0) return NULL;
  WCHAR tmp_dir[MAX_PATH * 2];
  DWORD dn = GetTempPathW((DWORD)(sizeof(tmp_dir) / sizeof(tmp_dir[0])), tmp_dir);
  if (dn == 0 || dn >= (DWORD)(sizeof(tmp_dir) / sizeof(tmp_dir[0]))) return NULL;
  WCHAR name[MAX_PATH * 2];
  if (!GetTempFileNameW(tmp_dir, L"sda", 0, name)) return NULL;
  if (!sd_write_whole(name, data, (size_t)len)) {
    DeleteFileW(name);
    return NULL;
  }
  return sd_utf8(name, out_len);
}

void pion_skydive_remove_file(const char *path, int64_t len) {
  WCHAR *w = sd_wide(path, len);
  if (!w) return;
  DeleteFileW(w);
  free(w);
}

int32_t pion_skydive_open_url(const char *url_p, int64_t len) {
  if (!url_p || len <= 0) return 0;
  int ok_scheme = (len > 8 && memcmp(url_p, "https://", 8) == 0) ||
                  (len > 7 && memcmp(url_p, "http://", 7) == 0);
  if (!ok_scheme) return 0;
  WCHAR *w = sd_wide(url_p, len);
  if (!w) return 0;
  HINSTANCE h = ShellExecuteW(NULL, L"open", w, NULL, NULL, SW_SHOWNORMAL);
  free(w);
  return ((INT_PTR)h > 32) ? 1 : 0;
}

// QCC is this app's own child here: still.fail Helper is a Mac's (helper_client_apple.m).
int32_t pion_qcc_by_helper(void) { return 0; }
void pion_qcc_want(int32_t on) { (void)on; }
int32_t pion_qcc_standing(int32_t seen, int32_t ms) { (void)seen; (void)ms; return -2; }
int32_t pion_qcc_presses(int32_t seen, int32_t ms) { (void)seen; (void)ms; return 0; }
int32_t pion_qcc_open(int32_t out[4]) { (void)out; return 0; }
int32_t pion_qcc_write(int32_t fd, const uint8_t *bytes, int64_t len) { (void)fd; (void)bytes; (void)len; return 0; }
int32_t pion_qcc_read(int32_t fd, uint8_t *out, int32_t cap, int32_t ms) { (void)fd; (void)out; (void)cap; (void)ms; return 0; }
void pion_qcc_close(int32_t fd) { (void)fd; }

static DWORD WINAPI sd_worker_trampoline(LPVOID arg) {
  (void)arg;
  pion_skydive_worker_entry();
  return 0;
}

int32_t pion_skydive_spawn_worker(void) {
  pion_enter_mt();
  HANDLE th = CreateThread(NULL, 8u * 1024u * 1024u, sd_worker_trampoline, NULL, 0, NULL);
  if (!th) return 0;
  CloseHandle(th);
  return 1;
}
