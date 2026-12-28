/* The Linux app's update feed and test channel given under the names they had before the rename (MBUI_<X>), read as
 * the new ones (STILLFAIL_<X>) where the new one is not given at all.
 *
 * Why it stays: a preview installed before the rename (2026-12-16) that updates straight to a build after it runs the
 * new archive's install.sh, which rewrites the launcher script and .desktop file with the new names, and then starts
 * the new build from its own running process (invar's linux_update.h, update_again: `launch-slot` with that process's
 * environment, not through the rewritten launcher). That one run's environment has only MBUI_UPDATE_FEED and
 * MBUI_BETA. Without them the app sets no update source, tells its core it is not on the test channel, and a station
 * installed from it in that run (本机 Station, local_station.pion's local_install_ask) is installed from stable, which
 * nothing takes back. Every later start goes through the rewritten launcher, which gives the new names.
 *
 * A new name given, even empty, is given: what started the app said so, and an old one never stands in for it.
 * Remove this file (and its call in stillfail_host_glue.c, and linux_env_carry_test.c) once no preview from before the
 * rename can still update straight to a current build: due for review on 2027-02-01. */
#ifndef STILLFAIL_LINUX_ENV_CARRY_H
#define STILLFAIL_LINUX_ENV_CARRY_H

#include <stdlib.h>

static const char *const stillfail_linux_env_carried[][2] = {
    {"STILLFAIL_UPDATE_FEED", "MBUI_UPDATE_FEED"},
    {"STILLFAIL_APP_BETA", "MBUI_BETA"},
};

/* Call before anything reads the environment (the host's constructor, before main). */
static inline void stillfail_linux_env_carry(void) {
    for (size_t i = 0; i < sizeof stillfail_linux_env_carried / sizeof stillfail_linux_env_carried[0]; i++) {
        if (getenv(stillfail_linux_env_carried[i][0])) continue;
        const char *old = getenv(stillfail_linux_env_carried[i][1]);
        if (old && *old) (void)setenv(stillfail_linux_env_carried[i][0], old, 1);
    }
}

#endif
