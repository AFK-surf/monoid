/* What a test driver's run allocated from a moment on (`prof.reset`, `core_gate pc-scale`): the profiling
 * runtime's own counters set back to none (`pion_prof_reset`, linked where `core_gate` is built `--profile`), and
 * nothing in a build without it. */
__attribute__((weak)) void pion_prof_reset(void) {}

#include <spawn.h>
#include <sys/wait.h>
#include <errno.h>

extern char **environ;

/* A compiler or a single measurement, with its own environment, never a shell command. */
static int gate_child(char **args) {
    pid_t pid;
    int status, rc = posix_spawn(&pid, "/usr/bin/env", NULL, NULL, args, environ);
    if (rc) return -rc;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -errno;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

int gate_compile(char *compiler, char *bin, char *package) {
    char *args[] = {"env", "-u", "PION_RT_LIB", compiler, "build", "--release",
                    "--profile=alloc", "-o", bin, package, NULL};
    return gate_child(args);
}

int gate_profile(char *bin, char *spec, char *out) {
    char *args[] = {"env", "-u", "PION_PROF_INHERIT", out, "PION_PROF_MODES=6",
                    "PION_PROF_SAMPLE_RATE=1000000", bin, "pc-scale-alloc", spec, NULL};
    return gate_child(args);
}
