// Native Windows registry and process environment reader for `host_runtime/src/shell.pion`
// (`windows_saved_path`): reads raw unexpanded `REG_SZ` / `REG_EXPAND_SZ` values from
// HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment (`which == 0`) or
// HKCU\Environment (`which == 1`) without spawning PowerShell. Returns a malloc'd
// length-prefixed UTF-8 buffer: `[u32_le count][for each: u32_le name_len, name, u32_le val_len, val]`.
// Non-Windows platforms return NULL with `*out_len = 0`.
#include <stddef.h>
#include <stdint.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <stdlib.h>
#include <string.h>

#define WIN_ENV_MAX_BYTES (1024u * 1024u)
#define WIN_ENV_MAX_ENTRIES 4096u

typedef struct {
  unsigned char *data;
  size_t len;
  size_t cap;
} env_buf_t;

static int env_buf_reserve(env_buf_t *b, size_t need) {
  if (need > WIN_ENV_MAX_BYTES || b->len > WIN_ENV_MAX_BYTES - need) return 0;
  size_t total = b->len + need;
  if (total <= b->cap) return 1;
  size_t next = b->cap ? b->cap : 1024u;
  while (next < total) {
    if (next > WIN_ENV_MAX_BYTES / 2u) { next = WIN_ENV_MAX_BYTES; break; }
    next *= 2u;
  }
  if (next < total) return 0;
  unsigned char *p = (unsigned char *)realloc(b->data, next);
  if (!p) return 0;
  b->data = p;
  b->cap = next;
  return 1;
}

static int env_buf_put_u32(env_buf_t *b, uint32_t v) {
  if (!env_buf_reserve(b, 4u)) return 0;
  b->data[b->len + 0] = (unsigned char)(v & 0xFFu);
  b->data[b->len + 1] = (unsigned char)((v >> 8) & 0xFFu);
  b->data[b->len + 2] = (unsigned char)((v >> 16) & 0xFFu);
  b->data[b->len + 3] = (unsigned char)((v >> 24) & 0xFFu);
  b->len += 4u;
  return 1;
}

static void env_buf_patch_u32(env_buf_t *b, size_t off, uint32_t v) {
  b->data[off + 0] = (unsigned char)(v & 0xFFu);
  b->data[off + 1] = (unsigned char)((v >> 8) & 0xFFu);
  b->data[off + 2] = (unsigned char)((v >> 16) & 0xFFu);
  b->data[off + 3] = (unsigned char)((v >> 24) & 0xFFu);
}

static int env_buf_put_wide(env_buf_t *b, const wchar_t *ws, int wlen) {
  if (wlen <= 0) return env_buf_put_u32(b, 0u);
  int need = WideCharToMultiByte(CP_UTF8, 0, ws, wlen, NULL, 0, NULL, NULL);
  if (need <= 0) return 0;
  if (!env_buf_put_u32(b, (uint32_t)need)) return 0;
  if (!env_buf_reserve(b, (size_t)need)) return 0;
  int wrote = WideCharToMultiByte(CP_UTF8, 0, ws, wlen, (char *)(b->data + b->len), need, NULL, NULL);
  if (wrote != need) return 0;
  b->len += (size_t)wrote;
  return 1;
}

static int env_buf_put_pair(env_buf_t *b, const wchar_t *name, int nlen, const wchar_t *val, int vlen) {
  return env_buf_put_wide(b, name, nlen) && env_buf_put_wide(b, val, vlen);
}

unsigned char *host_win_reg_env_read(int which, int *out_len) {
  if (out_len) *out_len = 0;
  if (which != 0 && which != 1) return NULL;
  HKEY root = which == 0 ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
  const wchar_t *subkey = which == 0
    ? L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"
    : L"Environment";
  HKEY key = NULL;
  LONG rc = RegOpenKeyExW(root, subkey, 0, KEY_READ, &key);
  if (rc != ERROR_SUCCESS || !key) {
    // Missing HKCU\Environment or subkey is treated as an empty map, matching PowerShell's SilentlyContinue.
    if (rc == ERROR_FILE_NOT_FOUND) {
      env_buf_t empty = {0};
      if (!env_buf_put_u32(&empty, 0u)) { free(empty.data); return NULL; }
      if (out_len) *out_len = (int)empty.len;
      return empty.data;
    }
    return NULL;
  }

  env_buf_t out = {0};
  if (!env_buf_put_u32(&out, 0u)) {
    RegCloseKey(key);
    free(out.data);
    return NULL;
  }

  DWORD max_name_len = 0u;
  DWORD max_data_len = 0u;
  (void)RegQueryInfoKeyW(key, NULL, NULL, NULL, NULL, NULL, NULL, NULL, &max_name_len, &max_data_len, NULL, NULL);
  DWORD name_cap = 256u;
  if (max_name_len >= 32767u) {
    name_cap = 32768u;
  } else if (max_name_len + 1u > name_cap) {
    name_cap = max_name_len + 1u;
  }
  DWORD data_cap = 4096u;
  if (max_data_len > WIN_ENV_MAX_BYTES - sizeof(wchar_t)) {
    data_cap = WIN_ENV_MAX_BYTES;
  } else if (max_data_len + (DWORD)sizeof(wchar_t) > data_cap) {
    data_cap = max_data_len + (DWORD)sizeof(wchar_t);
  }
  wchar_t *name = (wchar_t *)malloc((size_t)name_cap * sizeof(wchar_t));
  unsigned char *data = (unsigned char *)malloc((size_t)data_cap);
  if (!name || !data) {
    free(name);
    free(data);
    free(out.data);
    RegCloseKey(key);
    return NULL;
  }

  uint32_t count = 0u;
  int ok = 1;
  for (DWORD idx = 0u; idx < WIN_ENV_MAX_ENTRIES; idx++) {
    int skip = 0;
    DWORD name_len = 0u;
    DWORD data_len = 0u;
    DWORD type = 0u;
    for (;;) {
      name_len = name_cap;
      data_len = data_cap;
      rc = RegEnumValueW(key, idx, name, &name_len, NULL, &type, data, &data_len);
      if (rc != ERROR_MORE_DATA) break;
      if (data_len > WIN_ENV_MAX_BYTES) {
        skip = 1;
        break;
      }
      int grew = 0;
      if (data_len > data_cap) {
        DWORD next = (data_len > WIN_ENV_MAX_BYTES - sizeof(wchar_t))
          ? WIN_ENV_MAX_BYTES
          : (data_len + (DWORD)sizeof(wchar_t));
        unsigned char *dp = (unsigned char *)realloc(data, (size_t)next);
        if (!dp) { ok = 0; break; }
        data = dp;
        data_cap = next;
        grew = 1;
      }
      // RegEnumValueW does not report the required name length on ERROR_MORE_DATA, so double name_cap when data already fits.
      if (!grew && name_cap < 32768u) {
        DWORD next = (name_cap > 16384u) ? 32768u : (name_cap * 2u);
        wchar_t *np = (wchar_t *)realloc(name, (size_t)next * sizeof(wchar_t));
        if (!np) { ok = 0; break; }
        name = np;
        name_cap = next;
        grew = 1;
      }
      if (!grew) {
        skip = 1;
        break;
      }
    }
    if (!ok) break;
    if (skip) continue;
    if (rc == ERROR_NO_MORE_ITEMS) break;
    if (rc != ERROR_SUCCESS) {
      ok = 0;
      break;
    }
    if (type != REG_SZ && type != REG_EXPAND_SZ) continue;
    int vlen = (int)(data_len / sizeof(wchar_t));
    const wchar_t *ws = (const wchar_t *)data;
    while (vlen > 0 && ws[vlen - 1] == L'\0') vlen--;
    if (!env_buf_put_pair(&out, name, (int)name_len, ws, vlen)) { ok = 0; break; }
    count++;
  }

  free(name);
  free(data);
  RegCloseKey(key);
  if (!ok) {
    free(out.data);
    return NULL;
  }
  env_buf_patch_u32(&out, 0u, count);
  if (out_len) *out_len = (int)out.len;
  return out.data;
}

unsigned char *host_win_proc_env_read(int *out_len) {
  if (out_len) *out_len = 0;
  LPWCH block = GetEnvironmentStringsW();
  if (!block) return NULL;
  env_buf_t out = {0};
  if (!env_buf_put_u32(&out, 0u)) {
    FreeEnvironmentStringsW(block);
    free(out.data);
    return NULL;
  }
  uint32_t count = 0u;
  int ok = 1;
  for (const wchar_t *p = block; *p != L'\0' && count < WIN_ENV_MAX_ENTRIES; ) {
    size_t entry_len = wcslen(p);
    const wchar_t *eq = wcschr(p, L'=');
    if (eq && eq > p) {
      int nlen = (int)(eq - p);
      const wchar_t *val = eq + 1;
      int vlen = (int)(entry_len - (size_t)(val - p));
      if (!env_buf_put_pair(&out, p, nlen, val, vlen)) { ok = 0; break; }
      count++;
    }
    p += entry_len + 1u;
  }
  FreeEnvironmentStringsW(block);
  if (!ok) {
    free(out.data);
    return NULL;
  }
  env_buf_patch_u32(&out, 0u, count);
  if (out_len) *out_len = (int)out.len;
  return out.data;
}
#else
unsigned char *host_win_reg_env_read(int which, int *out_len) {
  (void)which;
  if (out_len) *out_len = 0;
  return NULL;
}

unsigned char *host_win_proc_env_read(int *out_len) {
  if (out_len) *out_len = 0;
  return NULL;
}
#endif
