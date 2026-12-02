// What profile sharing and config.json writes need of the system (host_upkeep share*.pion, config.pion).
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#ifndef __APPLE__
#include <openssl/rand.h>
#endif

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
static pthread_mutex_t upkeep_config_mutex = PTHREAD_MUTEX_INITIALIZER;
void upkeep_config_lock(void) { pthread_mutex_lock(&upkeep_config_mutex); }
void upkeep_config_unlock(void) { pthread_mutex_unlock(&upkeep_config_mutex); }
