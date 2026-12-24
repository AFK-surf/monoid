// The two variables of the environment a Linux preview app's launcher written before the rename gives under the
// MoonBit app's names (MBUI_<X>), read now as STILLFAIL_<X>: what was given under the old name is carried over to the
// new one as a host starts, where the new one is not given at all. Only install.sh writes that launcher script and
// .desktop file, and an update rewrites neither, so without this an app installed then would lose its update feed
// (and so every later update) and its test channel. A new name given empty is given: what starts the app said it so,
// and an old one inherited never stands in for it. Every reader, the hosts' C and the app's Pion, then reads the new
// name alone.
//
// These two go 7 days after the release whose Linux app rewrites its own old launcher and .desktop file to the new
// names has shipped (nothing then still gives the old ones); the rest of the old names went once every channel had
// carried the new ones for a week.
#ifndef PION_ENV_RENAMED_H
#define PION_ENV_RENAMED_H

#include <stdlib.h>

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

#endif
