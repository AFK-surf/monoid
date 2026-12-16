// Variables of the environment the app read under the MoonBit app's names (MBUI_<X>) and reads now as
// STILLFAIL_<X>: what was given under the old name is carried over to the new one as a host starts, where the new one
// is unset or empty, so a launcher, desktop file or shell an installed app was set up with before still reaches it
// (a Linux app's launcher script and .desktop file name STILLFAIL_UPDATE_FEED and STILLFAIL_APP_BETA only from the
// installer of this change on). Every reader, the hosts' C and the app's Pion, then reads the new name alone.
// The old names go after 2026-12-23, a week of every channel's releases carrying the new ones.
#ifndef PION_ENV_RENAMED_H
#define PION_ENV_RENAMED_H

#include <stdlib.h>

static const char *const pion_env_renamed[][2] = {
  {"STILLFAIL_APP_BETA", "MBUI_BETA"},
  {"STILLFAIL_CORE_ACCOUNT", "MBUI_CORE_ACCOUNT"},
  {"STILLFAIL_CORE_ACCOUNT_B64", "MBUI_CORE_ACCOUNT_B64"},
  {"STILLFAIL_CORE_DATA", "MBUI_CORE_DATA"},
  {"STILLFAIL_LOCALE", "MBUI_LOCALE"},
  {"STILLFAIL_UPDATE_FEED", "MBUI_UPDATE_FEED"},
};

// Carries each old name's value to its new name where the new one is unset or empty. Call it as a host starts, before
// anything reads them.
static inline void pion_env_renamed_carry(void) {
  for (size_t i = 0; i < sizeof pion_env_renamed / sizeof pion_env_renamed[0]; i++) {
    const char *now = getenv(pion_env_renamed[i][0]);
    const char *old = getenv(pion_env_renamed[i][1]);
    if ((now && *now) || !old || !*old) continue;
#ifdef _WIN32
    (void)_putenv_s(pion_env_renamed[i][0], old);
#else
    (void)setenv(pion_env_renamed[i][0], old, 1);
#endif
  }
}

#endif
