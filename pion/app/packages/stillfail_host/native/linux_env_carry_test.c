// linux_env_carry.h's own test (pure C, POSIX setenv), run from the repository's root. The two ways a Linux preview
// installed before the rename starts once it has updated straight to a build after it:
//   - the restart right after the update (invar's update_again: the new build started from the old process, with the
//     environment the launcher from before gave it, pion/app/linux/install.sh's Exec line as it was before 2026-12-16);
//   - every start after it, through the .desktop file the new archive's install.sh wrote (its Exec line as it is now,
//     read from install.sh itself).
// Both end with the feed and the test channel under the new names; a new name given (even empty) is kept; nothing
// but the two is carried.
// cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined linux_env_carry_test.c
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "linux_env_carry.h"

static int bad;
#define CHECK(c, ...)                 \
    do {                              \
        if (!(c)) {                   \
            printf("FAIL: " __VA_ARGS__); \
            printf("\n");             \
            bad = 1;                  \
        }                             \
    } while (0)

static const char *const names[] = {
    "MBUI_APP_ID", "MBUI_APP_NAME", "MBUI_UPDATE_FEED", "MBUI_BETA", "MBUI_CORE_DATA",
    "INVAR_APP_ID", "INVAR_APP_NAME", "STILLFAIL_UPDATE_FEED", "STILLFAIL_APP_BETA", "STILLFAIL_CORE_DATA",
};

static void clear(void) {
    for (size_t i = 0; i < sizeof names / sizeof names[0]; i++) unsetenv(names[i]);
}

static int is(const char *name, const char *want) {
    const char *v = getenv(name);
    return v && !strcmp(v, want);
}

// The NAME=VALUE words of a .desktop `Exec=env ...` line put in the environment (as env(1) does), install.sh's
// variables given as an x64 install has them ($id, $feed); the words before the program alone.
static int apply_exec(const char *line) {
    const char *p = strstr(line, "Exec=env ");
    if (!p) return 0;
    p += strlen("Exec=env ");
    int n = 0;
    while (*p) {
        char word[512];
        size_t w = 0;
        while (*p == ' ') p++;
        int quoted = *p == '"';
        if (quoted) p++;
        while (*p && (quoted ? *p != '"' : *p != ' ') && w + 1 < sizeof word) word[w++] = *p++;
        if (quoted && *p == '"') p++;
        word[w] = '\0';
        char *eq = strchr(word, '=');
        if (!eq || word[0] == '$') break;
        *eq = '\0';
        const char *v = eq + 1;
        if (!strcmp(v, "$id")) v = "fail.still.mbui";
        if (!strcmp(v, "$feed")) v = "linux/mbui";
        setenv(word, v, 1);
        n++;
    }
    return n;
}

// install.sh's Exec line as it is now (the one its .desktop file is written with).
static int install_sh_exec(char *out, size_t room) {
    FILE *f = fopen("pion/app/linux/install.sh", "r");
    if (!f) return 0;
    char line[2048];
    int found = 0;
    while (fgets(line, sizeof line, f)) {
        if (!strncmp(line, "Exec=env ", 9)) {
            snprintf(out, room, "%s", line);
            found = 1;
            break;
        }
    }
    fclose(f);
    return found;
}

int main(void) {
    // the restart right after the update: the launcher from before gave the old names alone
    clear();
    const char *before = "Exec=env MBUI_APP_ID=$id \"MBUI_APP_NAME=still.fail preview\" MBUI_UPDATE_FEED=$feed MBUI_BETA=1 "
                         "\"$root/stillfail-updater\" launch-slot --root \"$root\" --state-dir \"$state_dir\" --exe stillfail --";
    CHECK(apply_exec(before) == 4, "the launcher from before read");
    stillfail_linux_env_carry();
    CHECK(is("STILLFAIL_UPDATE_FEED", "linux/mbui"), "the restart: its feed");
    CHECK(is("STILLFAIL_APP_BETA", "1"), "the restart: its test channel");

    // every start after it: the .desktop file install.sh writes now gives the new names, and they stand as given
    clear();
    char now[2048];
    CHECK(install_sh_exec(now, sizeof now), "install.sh's Exec line found (run from the repository's root)");
    CHECK(strstr(now, "MBUI_") == NULL, "install.sh writes no old name: %s", now);
    CHECK(apply_exec(now) == 4, "install.sh's Exec line read: %s", now);
    stillfail_linux_env_carry();
    CHECK(is("STILLFAIL_UPDATE_FEED", "linux/mbui") && is("STILLFAIL_APP_BETA", "1"), "a later start: feed and channel");

    // a new name given wins, an empty one too; an old one inherited beside it never stands in
    clear();
    setenv("MBUI_UPDATE_FEED", "linux/mbui", 1);
    setenv("MBUI_BETA", "1", 1);
    setenv("STILLFAIL_UPDATE_FEED", "linux", 1);
    setenv("STILLFAIL_APP_BETA", "", 1);
    stillfail_linux_env_carry();
    CHECK(is("STILLFAIL_UPDATE_FEED", "linux") && is("STILLFAIL_APP_BETA", ""), "new names given kept, an empty one too");

    // an old one given empty carries nothing; nothing else is carried
    clear();
    setenv("MBUI_BETA", "", 1);
    setenv("MBUI_CORE_DATA", "/srv/old", 1);
    stillfail_linux_env_carry();
    CHECK(getenv("STILLFAIL_APP_BETA") == NULL, "an empty old name carries nothing");
    CHECK(getenv("STILLFAIL_CORE_DATA") == NULL, "nothing but the two carried");
    clear();

    printf("linux_env_carry_test: %s\n", bad ? "FAILED" : "ok");
    return bad;
}
