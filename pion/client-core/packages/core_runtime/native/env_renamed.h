// The two variables of the environment a Linux preview app's launcher written before the rename gives under the
// MoonBit app's names (MBUI_<X>), read now as STILLFAIL_<X>: what was given under the old name is carried over to the
// new one as a host starts, where the new one is not given at all. Only install.sh writes that launcher script and
// .desktop file, and an update rewrites neither, so without this an app installed then would lose its update feed
// (and so every later update) and its test channel. A new name given empty is given: what starts the app said it so,
// and an old one inherited never stands in for it. Every reader, the hosts' C and the app's Pion, then reads the new
// name alone.
//
// The Linux app also rewrites those two files to the new names itself once it started healthy
// (pion_env_renamed_heal_launcher), so nothing gives the old names after its next start. These two, the rewrite and
// this file go 7 days after the release that brought the rewrite has shipped; the rest of the old names went once
// every channel had carried the new ones for a week.
#ifndef PION_ENV_RENAMED_H
#define PION_ENV_RENAMED_H

#include <stdlib.h>
#if !defined(_WIN32)
#include <fcntl.h>
#include <pwd.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

static const char *const pion_env_renamed[][2] = {
  {"STILLFAIL_APP_BETA", "MBUI_BETA"},
  {"STILLFAIL_UPDATE_FEED", "MBUI_UPDATE_FEED"},
};

// Carries each old name's value to its new name where the new one is not given. Call it as a host starts, before
// anything reads them.
static inline void pion_env_renamed_carry(void) {
  for (size_t i = 0; i < sizeof pion_env_renamed / sizeof pion_env_renamed[0]; i++) {
    const char *now_name = pion_env_renamed[i][0];
    if (getenv(now_name)) continue;
    const char *old = getenv(pion_env_renamed[i][1]);
    if (!old || !*old) continue;
#ifdef _WIN32
    (void)_putenv_s(now_name, old);
#else
    (void)setenv(now_name, old, 1);
#endif
  }
}

#if !defined(_WIN32)
// The names install.sh wrote into the launcher script and .desktop file before the rename, and what it writes now.
// Their values (the app's id fail.still.mbui, its feed linux/mbui) kept their names and are left as they are.
static const char *const pion_env_renamed_launcher[][2] = {
  {"INVAR_APP_ID", "MBUI_APP_ID"},
  {"INVAR_APP_NAME", "MBUI_APP_NAME"},
  {"STILLFAIL_UPDATE_FEED", "MBUI_UPDATE_FEED"},
  {"STILLFAIL_APP_BETA", "MBUI_BETA"},
};

static inline int pion_env_renamed_name_char(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
}

// `text` (n bytes) with each old name standing alone (not part of a longer name) written as its new one, into a new
// buffer (*out, *out_n); 0 when there is none to rewrite (nothing allocated), -1 when out of memory.
static inline int pion_env_renamed_rewrite(const char *text, size_t n, char **out, size_t *out_n) {
  size_t cap = n + n / 2 + 64, len = 0;
  int changed = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) return -1;
  for (size_t i = 0; i < n;) {
    const char *now_name = NULL;
    size_t old_len = 0;
    if (text[i] == 'M' && (i == 0 || !pion_env_renamed_name_char(text[i - 1]))) {
      for (size_t k = 0; k < sizeof pion_env_renamed_launcher / sizeof pion_env_renamed_launcher[0]; k++) {
        const char *old = pion_env_renamed_launcher[k][1];
        size_t l = strlen(old);
        if (l <= n - i && !memcmp(text + i, old, l) && (i + l == n || !pion_env_renamed_name_char(text[i + l]))) {
          now_name = pion_env_renamed_launcher[k][0];
          old_len = l;
          break;
        }
      }
    }
    const char *piece = now_name ? now_name : text + i;
    size_t piece_len = now_name ? strlen(now_name) : 1;
    if (len + piece_len > cap) {
      cap = cap * 2 + piece_len;
      char *more = (char *)realloc(buf, cap);
      if (!more) {
        free(buf);
        return -1;
      }
      buf = more;
    }
    memcpy(buf + len, piece, piece_len);
    len += piece_len;
    if (now_name) {
      changed = 1;
      i += old_len;
    } else {
      i++;
    }
  }
  if (!changed) {
    free(buf);
    return 0;
  }
  *out = buf;
  *out_n = len;
  return 1;
}

// Rewrites the file at `path` to the new names, if it is a regular file of the person's own that still gives an old
// one: written beside it with its mode, synced and renamed over it, so a launch that reads it meanwhile reads the old
// or the new one whole. 1 rewritten, 0 nothing to do, -1 it could not be (left as it was).
static inline int pion_env_renamed_heal_file(const char *path) {
  struct stat st;
  if (lstat(path, &st) != 0) return 0;
  if (!S_ISREG(st.st_mode) || st.st_uid != getuid() || st.st_size <= 0 || st.st_size > 65536) return 0;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  size_t n = (size_t)st.st_size, got = 0;
  char *text = (char *)malloc(n);
  if (!text) {
    close(fd);
    return -1;
  }
  while (got < n) {
    ssize_t r = read(fd, text + got, n - got);
    if (r <= 0) break;
    got += (size_t)r;
  }
  close(fd);
  if (got != n) {
    free(text);
    return -1;
  }
  char *now = NULL;
  size_t now_n = 0;
  int rw = pion_env_renamed_rewrite(text, n, &now, &now_n);
  free(text);
  if (rw <= 0) return rw;
  char tmp[4200];
  int tn = snprintf(tmp, sizeof tmp, "%s.renamed.%ld", path, (long)getpid());
  if (tn < 0 || (size_t)tn >= sizeof tmp) {
    free(now);
    return -1;
  }
  int out = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (out < 0) {
    free(now);
    return -1;
  }
  size_t put = 0;
  while (put < now_n) {
    ssize_t w = write(out, now + put, now_n - put);
    if (w <= 0) break;
    put += (size_t)w;
  }
  free(now);
  int ok = put == now_n && fchmod(out, st.st_mode & 07777) == 0 && fsync(out) == 0;
  if (close(out) != 0) ok = 0;
  if (!ok || rename(tmp, path) != 0) {
    (void)unlink(tmp);
    return -1;
  }
  return 1;
}

// The launcher script ($root/app/stillfail, with install.sh's $root/app/.updater-wrapper beside it) and .desktop file
// ($data/applications/fail.still.mbui.desktop) install.sh wrote under its data directory, `${XDG_DATA_HOME:-$HOME/
// .local/share}` (an XDG_DATA_HOME not absolute ignored, as core_data_dir.h does), rewritten to the new names where
// they still give an old one. Nothing else is touched (the autostart entry install.sh writes runs the launcher script
// and names none). Every failure leaves a file as it was and is never more than that: the old names are still carried
// at the next start, and the next healthy start tries again. Returns how many files were rewritten, or -1 when one
// could not be.
static inline int pion_env_renamed_heal_launcher(void) {
  char data[4096];
  const char *x = getenv("XDG_DATA_HOME");
  if (x && x[0] == '/') {
    if ((size_t)snprintf(data, sizeof data, "%s", x) >= sizeof data) return -1;
  } else {
    const char *home = getenv("HOME");
    if (!home || home[0] != '/') {
      const struct passwd *pw = getpwuid(getuid());
      home = pw ? pw->pw_dir : NULL;
    }
    if (!home || home[0] != '/') return 0;
    if ((size_t)snprintf(data, sizeof data, "%s/.local/share", home) >= sizeof data) return -1;
  }
  char path[4200];
  int done = 0, failed = 0, r;
  struct stat st;
  if ((size_t)snprintf(path, sizeof path, "%s/fail.still.mbui/app/.updater-wrapper", data) < sizeof path &&
      lstat(path, &st) == 0 &&
      (size_t)snprintf(path, sizeof path, "%s/fail.still.mbui/app/stillfail", data) < sizeof path) {
    r = pion_env_renamed_heal_file(path);
    done += r > 0;
    failed |= r < 0;
  }
  if ((size_t)snprintf(path, sizeof path, "%s/applications/fail.still.mbui.desktop", data) < sizeof path) {
    r = pion_env_renamed_heal_file(path);
    done += r > 0;
    failed |= r < 0;
  }
  return failed ? -1 : done;
}
#endif

#endif
