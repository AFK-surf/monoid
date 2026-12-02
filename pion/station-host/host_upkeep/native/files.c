#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int upkeep_stat(const char *p, int64_t *dev, int64_t *mtime) {
    struct stat s;
    if (lstat(p,&s)) return (errno == ENOENT || errno == ENOTDIR) ? 0 : -1;
    *dev = s.st_dev;
#ifdef __APPLE__
    *mtime = (int64_t)s.st_mtimespec.tv_sec * 1000LL + (int64_t)(s.st_mtimespec.tv_nsec / 1000000L);
#else
    *mtime = s.st_mtim.tv_sec * (int64_t)1000 + s.st_mtim.tv_nsec/1000000;
#endif
    if (S_ISDIR(s.st_mode)) return 1;
    if (S_ISREG(s.st_mode)) return 2;
    return 3;
}
int64_t upkeep_file_size(const char *p) {
    struct stat s;
    if (lstat(p, &s) != 0 || !S_ISREG(s.st_mode)) return -1;
    return (int64_t)s.st_size;
}
char *upkeep_real(const char *path, int *length) {
    char *s = realpath(path,NULL);
    if (s) *length = (int)strlen(s);
    return s;
}

// Publish a completed file without overwriting another completed archive.
#include <fcntl.h>
int upkeep_sync(const char *path) {
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return -1;
    int result = fsync(fd);
    close(fd);
    return result;
}
int upkeep_lock_marker(const char *path, const char *marker) {
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) return errno == EEXIST ? 0 : -1;
    size_t n = strlen(marker);
    int ok = write(fd, marker, n) == (ssize_t)n && fsync(fd) == 0;
    close(fd);
    if (!ok) unlink(path);
    return ok ? 1 : -1;
}

#ifndef __APPLE__
#include <openssl/rand.h>
#endif
#include <stdio.h>
int upkeep_login_home(const char *parent, char id[15]) {
    int dir = open(parent, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dir < 0) return 0;
    int ok = 0;
    for (int attempt = 0; attempt < 8; ++attempt) {
        unsigned char bytes[4];
#ifdef __APPLE__
        arc4random_buf(bytes, sizeof bytes);
#else
        if (RAND_bytes(bytes, sizeof bytes) != 1) break;
#endif
        snprintf(id,15,"login-%02x%02x%02x%02x",bytes[0],bytes[1],bytes[2],bytes[3]);
        if (mkdirat(dir,id,0700) == 0) { ok = 1; break; }
        if (errno != EEXIST) break;
    }
    close(dir);
    return ok;
}

// The Node task runner uses this same mkdir lock. Its reaper recognizes a
// dead holder from pid. Only release a lock that this call acquired.
int upkeep_pool_lock(const char *path) {
    if (mkdir(path,0700) != 0) return errno == EEXIST ? 0 : -1;
    int dir = open(path,O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    int fd = dir < 0 ? -1 : openat(dir,"pid",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    char buf[32];
    int n = snprintf(buf,sizeof buf,"%ld",(long)getpid());
    int ok = fd >= 0 && write(fd,buf,n) == n;
    if (fd >= 0) close(fd);
    if (!ok && dir >= 0) unlinkat(dir,"pid",0);
    if (dir >= 0) close(dir);
    if (!ok) rmdir(path);
    return ok ? 1 : -1;
}

#include <signal.h>
#include <sys/statvfs.h>
int upkeep_pid_gone(int pid) {
    return pid > 0 && kill(pid,0) < 0 && errno == ESRCH;
}

int upkeep_disk_space(const char *path, int64_t *free_out, int64_t *total_out) {
    struct statvfs st;
    if (statvfs(path, &st) != 0) return -1;
    uint64_t unit = st.f_frsize ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    *free_out = (int64_t)((uint64_t)st.f_bavail * unit);
    *total_out = (int64_t)((uint64_t)st.f_blocks * unit);
    return 0;
}

// A credential or config written whole for this user alone: a fresh 0600 file beside it, synced, then renamed over.
int upkeep_write_private(const char *path, const char *bytes, int length) {
    if (!path || !bytes || length < 0) return 0;
    size_t n = strlen(path);
    char *tmp = malloc(n + 32);
    if (!tmp) return 0;
    for (int tries = 0; tries < 16; ++tries) {
        snprintf(tmp, n + 32, "%s.%d.%d.tmp", path, (int)getpid(), tries);
        int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
        if (fd < 0) { if (errno == EEXIST) continue; break; }
        int ok = 1;
        for (int off = 0; ok && off < length;) {
            ssize_t w = write(fd, bytes + off, (size_t)(length - off));
            if (w < 0 && errno == EINTR) continue;
            if (w <= 0) ok = 0; else off += (int)w;
        }
        if (ok && fsync(fd) != 0) ok = 0;
        if (close(fd) != 0) ok = 0;
        if (ok && rename(tmp, path) == 0) { free(tmp); return 1; }
        unlink(tmp);
        break;
    }
    free(tmp);
    return 0;
}

// `n` random bytes (at most 32) as lowercase hex into `out` (2n+1 bytes); 1 when done.
int upkeep_random_hex(int n, char *out) {
    unsigned char bytes[32];
    if (n < 1 || n > 32) return 0;
#ifdef __APPLE__
    arc4random_buf(bytes, (size_t)n);
#else
    if (RAND_bytes(bytes, n) != 1) return 0;
#endif
    for (int i = 0; i < n; ++i) snprintf(out + 2 * i, 3, "%02x", bytes[i]);
    return 1;
}

// A file removed, or not there: 1; else 0.
int upkeep_remove_file(const char *path) {
    if (!path) return 0;
    return unlink(path) == 0 || errno == ENOENT ? 1 : 0;
}

// config.json's writers in this process take turns (read, change, write whole): two at once lost one's change.
#include <pthread.h>
static pthread_mutex_t upkeep_config_mutex = PTHREAD_MUTEX_INITIALIZER;
void upkeep_config_lock(void) { pthread_mutex_lock(&upkeep_config_mutex); }
void upkeep_config_unlock(void) { pthread_mutex_unlock(&upkeep_config_mutex); }
