// Variables of the environment the app read under the MoonBit app's names (MBUI_<X>) and reads now as
// STILLFAIL_<X>: what was given under the old name is carried over to the new one as a host starts, where the new one
// is unset or empty, so a launcher, desktop file or shell an installed app was set up with before still reaches it
// (a Linux app's launcher script and .desktop file name STILLFAIL_UPDATE_FEED and STILLFAIL_APP_BETA only from the
// installer of this change on). Every reader, the hosts' C and the app's Pion, then reads the new name alone.
// The old names go after 2026-12-23, a week of every channel's releases carrying the new ones.
//
// Every other MBUI_<X> is a switch of Invar's, INVAR_<X> since its rename (invar's invar_env.h): carried as well, so
// what the app's own C reads under Invar's name (sql_native_os.c's INVAR_WINDOW, the Mac's move prompt's switches)
// says what an older launcher gave. Invar's own readers fall back to the old name themselves; this goes with theirs,
// after 2026-12-24.
#ifndef PION_ENV_RENAMED_H
#define PION_ENV_RENAMED_H

#include <stdlib.h>
#include <string.h>
#if defined(__APPLE__)
#include <crt_externs.h>
#define PION_ENVIRON (*_NSGetEnviron())
#elif defined(_WIN32)
#define PION_ENVIRON _environ
#else
extern char **environ;
#define PION_ENVIRON environ
#endif

static const char *const pion_env_renamed[][2] = {
  {"STILLFAIL_APP_BETA", "MBUI_BETA"},
  {"STILLFAIL_CORE_ACCOUNT", "MBUI_CORE_ACCOUNT"},
  {"STILLFAIL_CORE_ACCOUNT_B64", "MBUI_CORE_ACCOUNT_B64"},
  {"STILLFAIL_CORE_DATA", "MBUI_CORE_DATA"},
  {"STILLFAIL_LOCALE", "MBUI_LOCALE"},
  {"STILLFAIL_UPDATE_FEED", "MBUI_UPDATE_FEED"},
};

static inline void pion_env_carry_one(const char *now_name, const char *old_name) {
  const char *now = getenv(now_name);
  const char *old = getenv(old_name);
  if ((now && *now) || !old || !*old) return;
#ifdef _WIN32
  (void)_putenv_s(now_name, old);
#else
  (void)setenv(now_name, old, 1);
#endif
}

// Carries each old name's value to its new name where the new one is unset or empty. Call it as a host starts, before
// anything reads them.
static inline void pion_env_renamed_carry(void) {
  size_t renamed = sizeof pion_env_renamed / sizeof pion_env_renamed[0];
  for (size_t i = 0; i < renamed; i++) pion_env_carry_one(pion_env_renamed[i][0], pion_env_renamed[i][1]);
  // (Invar's: the names read first, as setting one may move the environment)
  enum { MAX_CARRIED = 64, NAME_ROOM = 128 };
  char olds[MAX_CARRIED][NAME_ROOM];
  size_t n = 0;
  for (char **e = PION_ENVIRON; e && *e && n < MAX_CARRIED; e++) {
    const char *eq = strchr(*e, '=');
    size_t len = eq ? (size_t)(eq - *e) : 0;
    if (len <= 5 || len + 2 > NAME_ROOM || strncmp(*e, "MBUI_", 5) != 0) continue;
    memcpy(olds[n], *e, len);
    olds[n][len] = '\0';
    n++;
  }
  for (size_t i = 0; i < n; i++) {
    int app_own = 0;
    for (size_t j = 0; j < renamed && !app_own; j++) app_own = !strcmp(olds[i], pion_env_renamed[j][1]);
    if (app_own) continue;
    char now[NAME_ROOM + 1];
    memcpy(now, "INVAR_", 6);
    memcpy(now + 6, olds[i] + 5, strlen(olds[i] + 5) + 1);
    pion_env_carry_one(now, olds[i]);
  }
}

#endif
