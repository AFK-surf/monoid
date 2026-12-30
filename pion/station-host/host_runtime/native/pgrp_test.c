// Process groups of macOS, which refuses a signal (EPERM) to one whose processes have all ended.
#ifdef __APPLE__
#include <errno.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

int host_pgrp_ended(int pgid, int (*list)(int pgid, int *members, int most), int (*leaves)(int pid));

// (each list ends with 0; -1: it cannot be told)
static const struct looks {
    int first[3], leaves, second[3], ended;
} rows[] = {
    {{0}, 0, {0}, 1},
    {{7, 0}, 1, {7, 0}, 1},
    {{7, 0}, 1, {0}, 1},
    {{7, 0}, 0, {0}, 1},
    // it runs, or it was gone and this is another with its number
    {{7, 0}, 0, {7, 0}, 0},
    // it started 8 before it left
    {{7, 0}, 1, {8, 0}, 0},
    {{7, 0}, 1, {7, 8, 0}, 0},
    {{7, 0}, 1, {-1}, 0},
    {{-1}, 1, {7, 0}, 0},
};
static const struct looks *row;
static int looked;

static int row_list(int pgid, int *members, int most) {
    const int *list = looked++ == 0 ? row->first : row->second;
    int count = 0;
    (void)pgid;
    if (list[0] < 0) return -1;
    while (count < most && list[count] != 0) {
        members[count] = list[count];
        count++;
    }
    return count;
}

static int row_leaves(int pid) {
    (void)pid;
    return row->leaves;
}
#endif

// The first of the rows that is answered wrong, from 1: 0 where none is, and on another system than macOS.
int host_test_pgrp_rows(void) {
#ifdef __APPLE__
    for (int i = 0; i < (int)(sizeof(rows) / sizeof(rows[0])); i++) {
        row = &rows[i];
        looked = 0;
        if (host_pgrp_ended(5, row_list, row_leaves) != row->ended) return i + 1;
    }
#endif
    return 0;
}

void host_test_reap(int pid) {
#ifdef __APPLE__
    while (waitpid((pid_t)pid, NULL, 0) < 0 && errno == EINTR) {
    }
#else
    (void)pid;
#endif
}

// The id of a group whose only process has ended and waits to be reaped: 0 on another system than macOS, where such a
// group takes a signal, and -1 where none could be made.
int host_test_ended_group(void) {
#ifdef __APPLE__
    pid_t pid = fork();
    if (pid == 0) _exit(setpgid(0, 0) == 0 ? 0 : 1);
    if (pid < 0) return -1;
    siginfo_t info;
    memset(&info, 0, sizeof info);
    while (waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT) != 0) {
        if (errno != EINTR) return -1;
    }
    if (info.si_code == CLD_EXITED && info.si_status == 0) return (int)pid;
    host_test_reap((int)pid);
    return -1;
#else
    return 0;
#endif
}
