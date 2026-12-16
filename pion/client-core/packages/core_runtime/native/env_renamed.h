// Variables of the environment the app read under the MoonBit app's names (MBUI_<X>) and reads now as
// STILLFAIL_<X>: what was given under the old name is carried over to the new one as a host starts, where the new one
// is not given at all, so a launcher, desktop file or shell an installed app was set up with before still reaches it
// (a Linux app's launcher script and .desktop file name STILLFAIL_UPDATE_FEED and STILLFAIL_APP_BETA only from the
// installer of this change on). A new name given empty is given: what starts the app said it so (a launcher starting
// the app's own window with INVAR_WINDOW=), and an old one inherited never stands in for it, as Invar's own readers
// fall back only where the new name is unset (invar_env.h). Every reader, the hosts' C and the app's Pion, then reads
// the new name alone. The old names go after 2026-12-23, a week of every channel's releases carrying the new ones.
//
// The switches of Invar's the app's own C reads under Invar's name (INVAR_<X> since its rename: sql_native_os.c's
// INVAR_WINDOW, the Mac's move prompt's switches) are carried alike from MBUI_<X>, by name: Invar's own readers fall
// back to the old name themselves; these go with theirs, after 2026-12-24.
#ifndef PION_ENV_RENAMED_H
#define PION_ENV_RENAMED_H

#include <stdio.h>
#include <stdlib.h>

static const char *const pion_env_renamed[][2] = {
  {"STILLFAIL_APP_BETA", "MBUI_BETA"},
  {"STILLFAIL_CORE_ACCOUNT", "MBUI_CORE_ACCOUNT"},
  {"STILLFAIL_CORE_ACCOUNT_B64", "MBUI_CORE_ACCOUNT_B64"},
  {"STILLFAIL_CORE_DATA", "MBUI_CORE_DATA"},
  {"STILLFAIL_LOCALE", "MBUI_LOCALE"},
  {"STILLFAIL_UPDATE_FEED", "MBUI_UPDATE_FEED"},
};

// Invar's switches the app's own C reads (INVAR_<name>; MBUI_<name> before).
static const char *const pion_env_invar_read[] = {
  "WINDOW", "PROBE", "SCRIPT", "RECORD", "LATENCY", "TEST_FPS", "A11Y_SELFCHECK",
  "CORE_TRACE", "DRIVE", "DRIVE_B64", "SHOT_DIR", "BENCH", "SAFE",
};

static inline void pion_env_carry_one(const char *now_name, const char *old_name) {
  if (getenv(now_name)) return;
  const char *old = getenv(old_name);
  if (!old || !*old) return;
#ifdef _WIN32
  (void)_putenv_s(now_name, old);
#else
  (void)setenv(now_name, old, 1);
#endif
}

// Carries each old name's value to its new name where the new one is not given. Call it as a host starts, before
// anything reads them.
static inline void pion_env_renamed_carry(void) {
  for (size_t i = 0; i < sizeof pion_env_renamed / sizeof pion_env_renamed[0]; i++)
    pion_env_carry_one(pion_env_renamed[i][0], pion_env_renamed[i][1]);
  for (size_t i = 0; i < sizeof pion_env_invar_read / sizeof pion_env_invar_read[0]; i++) {
    char now[64], old[64];
    snprintf(now, sizeof now, "INVAR_%s", pion_env_invar_read[i]);
    snprintf(old, sizeof old, "MBUI_%s", pion_env_invar_read[i]);
    pion_env_carry_one(now, old);
  }
}

#endif
