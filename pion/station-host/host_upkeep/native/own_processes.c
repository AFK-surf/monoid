/* This user's processes and the directory each runs in (archive_strays.pion). */
#ifdef _WIN32
#include <stdint.h>

/* Not asked on Windows, where a job object ends what a session's agent left. */
int upkeep_own_pids(int32_t *out, int cap) {
    (void)out;
    (void)cap;
    return 0;
}

int upkeep_pid_cwd(int pid, char *out, int cap) {
    (void)pid;
    (void)out;
    (void)cap;
    return -1;
}

#else
#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#else
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#endif

/* This user's processes, init and this one left out: how many of them stand in `out`. */
int upkeep_own_pids(int32_t *out, int cap) {
    if (cap <= 0) return 0;
    int n = 0;
    pid_t self = getpid();
#ifdef __APPLE__
    pid_t *all = malloc((size_t)cap * sizeof(pid_t));
    if (all == NULL) return 0;
    int bytes = proc_listpids(PROC_RUID_ONLY, (uint32_t)getuid(), all, (int)((size_t)cap * sizeof(pid_t)));
    int count = bytes > 0 ? bytes / (int)sizeof(pid_t) : 0;
    for (int i = 0; i < count; i++) {
        if (all[i] > 1 && all[i] != self) out[n++] = (int32_t)all[i];
    }
    free(all);
#else
    DIR *proc = opendir("/proc");
    if (proc == NULL) return 0;
    uid_t uid = getuid();
    struct dirent *entry;
    while (n < cap && (entry = readdir(proc)) != NULL) {
        char *end = NULL;
        long pid = strtol(entry->d_name, &end, 10);
        if (end == entry->d_name || *end != '\0' || pid <= 1 || pid > INT32_MAX || pid == (long)self) continue;
        struct stat st;
        if (fstatat(dirfd(proc), entry->d_name, &st, 0) != 0 || st.st_uid != uid) continue;
        out[n++] = (int32_t)pid;
    }
    closedir(proc);
#endif
    return n;
}

/* The directory process `pid` runs in, into `out`, one removed since by the name it had: its length, -1 where it
   cannot be read. */
int upkeep_pid_cwd(int pid, char *out, int cap) {
    if (pid <= 1 || cap <= 0) return -1;
#ifdef __APPLE__
    struct proc_vnodepathinfo info;
    if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &info, sizeof(info)) != (int)sizeof(info)) return -1;
    size_t len = strnlen(info.pvi_cdir.vip_path, sizeof(info.pvi_cdir.vip_path));
    if (len == 0 || len >= (size_t)cap) return -1;
    memcpy(out, info.pvi_cdir.vip_path, len);
    return (int)len;
#else
    char link[64];
    snprintf(link, sizeof(link), "/proc/%d/cwd", pid);
    ssize_t len = readlink(link, out, (size_t)cap);
    if (len <= 0 || len >= (ssize_t)cap) return -1;
    static const char gone[] = " (deleted)";
    ssize_t tail = (ssize_t)sizeof(gone) - 1;
    if (len > tail && memcmp(out + len - tail, gone, (size_t)tail) == 0) len -= tail;
    return (int)len;
#endif
}
#endif
