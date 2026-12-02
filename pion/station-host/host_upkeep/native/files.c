#include <dirent.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/mount.h>
#endif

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

int upkeep_is_macos(void) {
#ifdef __APPLE__
    return 1;
#else
    return 0;
#endif
}

int upkeep_copy_mode(const char *src, const char *dst) {
    struct stat st;
    if (lstat(src, &st) != 0) return -1;
    return chmod(dst, st.st_mode & 07777);
}

static int64_t upkeep_now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static int64_t upkeep_deadline_ms(int timeout_ms) {
    if (timeout_ms <= 0) return 0;
    int64_t now = upkeep_now_ms();
    return now > 0 ? now + (int64_t)timeout_ms : 0;
}

static int upkeep_cancelled_or_expired(int wake_fd, int64_t deadline_ms) {
    if (deadline_ms > 0 && upkeep_now_ms() >= deadline_ms) {
        errno = ETIMEDOUT;
        return 1;
    }
    if (wake_fd >= 0) {
        struct pollfd pfd;
        pfd.fd = wake_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        if (poll(&pfd, 1, 0) > 0) {
            errno = ECANCELED;
            return 1;
        }
    }
    return 0;
}

// macOS: inspect mounted filesystems via getfsstat(MNT_NOWAIT) with truncation retry.
// Returns 1 if any mount point is at or within path, 0 if clean, -1 on error.
// Linux: returns -2 so callers use /proc/self/mountinfo.
int upkeep_has_mount_within(const char *path) {
#ifdef __APPLE__
    if (!path || path[0] != '/') return -1;
    size_t plen = strlen(path);
    while (plen > 1 && path[plen - 1] == '/') plen--;
    int count = getfsstat(NULL, 0, MNT_NOWAIT);
    if (count < 0) return -1;
    if (count == 0) return 0;
    size_t cap = (size_t)count + 16;
    struct statfs *buf = NULL;
    int n = -1;
    for (int attempt = 0; attempt < 4; ++attempt) {
        free(buf);
        buf = (struct statfs *)malloc(cap * sizeof(struct statfs));
        if (!buf) return -1;
        n = getfsstat(buf, (int)(cap * sizeof(struct statfs)), MNT_NOWAIT);
        if (n < 0) {
            free(buf);
            return -1;
        }
        if ((size_t)n < cap) break;
        cap *= 2;
        if (attempt == 3) {
            free(buf);
            return -1;
        }
    }
    int found = 0;
    for (int i = 0; i < n; ++i) {
        const char *mnt = buf[i].f_mntonname;
        if (plen == 1) {
            if (mnt[0] == '/') {
                found = 1;
                break;
            }
        } else if (strncmp(mnt, path, plen) == 0 && (mnt[plen] == '\0' || mnt[plen] == '/')) {
            found = 1;
            break;
        }
    }
    free(buf);
    return found;
#else
    (void)path;
    return -2;
#endif
}

static int upkeep_rm_dir_fd(int dirfd, dev_t allowed_dev, int depth, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        close(dirfd);
        errno = ELOOP;
        return -1;
    }
    DIR *d = fdopendir(dirfd);
    if (!d) {
        close(dirfd);
        return -1;
    }
    int err = 0;
    struct dirent *ent;
    for (;;) {
        errno = 0;
        ent = readdir(d);
        if (!ent) {
            if (err == 0 && errno != 0) err = -1;
            break;
        }
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { err = -2; break; }
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        struct stat cst;
        if (fstatat(dirfd, name, &cst, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno == ENOENT) continue;
            err = -1;
            continue;
        }
        if (S_ISDIR(cst.st_mode)) {
            if (cst.st_dev != allowed_dev) {
                err = -1;
                continue;
            }
            int sub = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub < 0) {
                if (errno == ENOENT) continue;
                err = -1;
                continue;
            }
            struct stat sst;
            if (fstat(sub, &sst) != 0 || sst.st_dev != allowed_dev || sst.st_ino != cst.st_ino) {
                close(sub);
                err = -1;
                continue;
            }
            int sub_rc = upkeep_rm_dir_fd(sub, allowed_dev, depth + 1, wake_fd, deadline_ms);
            if (sub_rc == -2) {
                err = -2;
                break;
            }
            if (sub_rc != 0) {
                err = -1;
                continue;
            }
            struct stat post;
            if (fstatat(dirfd, name, &post, AT_SYMLINK_NOFOLLOW) == 0) {
                if (post.st_dev != allowed_dev || post.st_ino != cst.st_ino) {
                    err = -1;
                    continue;
                }
            } else if (errno == ENOENT) {
                continue;
            } else {
                err = -1;
                continue;
            }
            if (unlinkat(dirfd, name, AT_REMOVEDIR) != 0 && errno != ENOENT) {
                err = -1;
            }
        } else {
            if (unlinkat(dirfd, name, 0) != 0 && errno != ENOENT) {
                err = -1;
            }
        }
    }
    closedir(d);
    return err;
}

// Trusted-root step-by-step O_NOFOLLOW + (st_dev, st_ino) identity-pinned deletion.
// Returns 0 on success (including ENOENT), -2 on cancel/timeout, -1 on error.
int upkeep_rm_rf_one_fs_checked(const char *trusted_root, const char *path, int64_t require_dev, int wake_fd, int timeout_ms) {
    if (!trusted_root || trusted_root[0] != '/' || !path || path[0] != '/' || path[1] == '\0') { errno = EINVAL; return -1; }
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) return -2;

    size_t rlen = strlen(trusted_root), plen = strlen(path);
    while (rlen > 1 && trusted_root[rlen - 1] == '/') rlen--;
    while (plen > 1 && path[plen - 1] == '/') plen--;
    if (plen <= rlen) { errno = EINVAL; return -1; }
    size_t rel_off;
    if (rlen == 1) {
        rel_off = 1;
    } else {
        if (strncmp(path, trusted_root, rlen) != 0 || path[rlen] != '/') { errno = EINVAL; return -1; }
        rel_off = rlen + 1;
    }
    char *root_copy = (char *)malloc(rlen + 1);
    if (!root_copy) return -1;
    memcpy(root_copy, trusted_root, rlen);
    root_copy[rlen] = '\0';
    int cur_fd = open(root_copy, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    free(root_copy);
    if (cur_fd < 0) return errno == ENOENT ? 0 : -1;
    struct stat pst;
    if (fstat(cur_fd, &pst) != 0) { close(cur_fd); return -1; }
    dev_t allowed_dev = pst.st_dev;
    if (require_dev >= 0 && (int64_t)allowed_dev != require_dev) { close(cur_fd); errno = EXDEV; return -1; }

    // Walk every intermediate segment inside trusted_root with O_NOFOLLOW + st_dev/st_ino pin.
    size_t pos = rel_off;
    char *leaf = NULL;
    while (pos < plen) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline)) { close(cur_fd); return -2; }
        size_t end = pos;
        while (end < plen && path[end] != '/') end++;
        size_t clen = end - pos;
        if (clen == 0 || (clen == 1 && path[pos] == '.') || (clen == 2 && path[pos] == '.' && path[pos + 1] == '.')) {
            close(cur_fd); errno = EINVAL; return -1;
        }
        char *comp = (char *)malloc(clen + 1);
        if (!comp) { close(cur_fd); return -1; }
        memcpy(comp, path + pos, clen);
        comp[clen] = '\0';
        if (end == plen) { leaf = comp; break; }
        struct stat cst;
        if (fstatat(cur_fd, comp, &cst, AT_SYMLINK_NOFOLLOW) != 0) {
            int e = errno; free(comp); close(cur_fd); return e == ENOENT ? 0 : -1;
        }
        if (!S_ISDIR(cst.st_mode) || cst.st_dev != allowed_dev) {
            free(comp); close(cur_fd); errno = EXDEV; return -1;
        }
        int next_fd = openat(cur_fd, comp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        free(comp);
        if (next_fd < 0) { int e = errno; close(cur_fd); return e == ENOENT ? 0 : -1; }
        struct stat nst;
        if (fstat(next_fd, &nst) != 0 || nst.st_dev != allowed_dev || nst.st_ino != cst.st_ino) {
            close(next_fd); close(cur_fd); errno = EXDEV; return -1;
        }
        close(cur_fd);
        cur_fd = next_fd;
        pos = end + 1;
    }
    if (!leaf) { close(cur_fd); errno = EINVAL; return -1; }

    struct stat tst;
    if (fstatat(cur_fd, leaf, &tst, AT_SYMLINK_NOFOLLOW) != 0) {
        int e = errno; close(cur_fd); free(leaf); return e == ENOENT ? 0 : -1;
    }
    if (!S_ISDIR(tst.st_mode)) {
        int rc = (unlinkat(cur_fd, leaf, 0) == 0 || errno == ENOENT) ? 0 : -1;
        close(cur_fd); free(leaf); return rc;
    }
    if (tst.st_dev != allowed_dev) { close(cur_fd); free(leaf); errno = EXDEV; return -1; }
    int fd = openat(cur_fd, leaf, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) { int e = errno; close(cur_fd); free(leaf); return e == ENOENT ? 0 : -1; }
    struct stat fst;
    if (fstat(fd, &fst) != 0 || fst.st_dev != allowed_dev || fst.st_ino != tst.st_ino) {
        close(fd); close(cur_fd); free(leaf); errno = EXDEV; return -1;
    }
    int rm_rc = upkeep_rm_dir_fd(fd, allowed_dev, 0, wake_fd, deadline);
    if (rm_rc != 0) { close(cur_fd); free(leaf); return rm_rc; }
    struct stat post;
    if (fstatat(cur_fd, leaf, &post, AT_SYMLINK_NOFOLLOW) == 0) {
        if (post.st_dev != allowed_dev || post.st_ino != tst.st_ino) {
            close(cur_fd); free(leaf); errno = EXDEV; return -1;
        }
    } else if (errno == ENOENT) {
        close(cur_fd); free(leaf); return 0;
    } else {
        close(cur_fd); free(leaf); return -1;
    }
    int rc = (unlinkat(cur_fd, leaf, AT_REMOVEDIR) == 0 || errno == ENOENT) ? 0 : -1;
    close(cur_fd);
    free(leaf);
    return rc;
}

int upkeep_rm_rf_one_fs(const char *trusted_root, const char *path, int wake_fd, int timeout_ms) {
    return upkeep_rm_rf_one_fs_checked(trusted_root, path, -1, wake_fd, timeout_ms);
}

#define UPKEEP_MANIFEST_MAX_BYTES (8 * 1024 * 1024)

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} upkeep_buf;

static int upkeep_buf_append(upkeep_buf *b, const char *s, size_t n) {
    if (n > UPKEEP_MANIFEST_MAX_BYTES || b->len > UPKEEP_MANIFEST_MAX_BYTES - n) {
        return -3;
    }
    if (b->len + n > b->cap) {
        size_t next = b->cap ? b->cap * 2 : 4096;
        while (next < b->len + n) next *= 2;
        if (next > UPKEEP_MANIFEST_MAX_BYTES) next = UPKEEP_MANIFEST_MAX_BYTES;
        char *p = (char *)realloc(b->data, next);
        if (!p) return -2;
        b->data = p;
        b->cap = next;
    }
    memcpy(b->data + b->len, s, n);
    b->len += n;
    return 0;
}

static int upkeep_cmp_str(const void *a, const void *b) {
    const char *sa = *(const char *const *)a;
    const char *sb = *(const char *const *)b;
    return strcmp(sa, sb);
}

static int upkeep_manifest_record(upkeep_buf *out, const struct stat *st, char kind, const char *path) {
#ifdef __APPLE__
    long long sec = (long long)st->st_mtimespec.tv_sec;
    long nsec = (long)st->st_mtimespec.tv_nsec;
#else
    long long sec = (long long)st->st_mtim.tv_sec;
    long nsec = (long)st->st_mtim.tv_nsec;
#endif
    char head[160];
    int hn = snprintf(
        head,
        sizeof head,
        "%lld:%llu:%lld:%lld.%09ld:%o:%c:",
        (long long)st->st_dev,
        (unsigned long long)st->st_ino,
        (long long)st->st_size,
        sec,
        nsec,
        (unsigned)(st->st_mode & 07777),
        kind);
    if (hn < 0 || (size_t)hn >= sizeof head) return -2;
    int rc = upkeep_buf_append(out, head, (size_t)hn);
    if (rc != 0) return rc;
    return upkeep_buf_append(out, path, strlen(path) + 1);
}

static int upkeep_read_sorted_names(int dirfd, char ***names_out, size_t *count_out, int wake_fd, int64_t deadline_ms) {
    DIR *d = fdopendir(dirfd);
    if (!d) { close(dirfd); return -2; }
    char **names = NULL;
    size_t count = 0, cap = 0, total_bytes = 0;
    int rc = 0;
    for (;;) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) { rc = -4; break; }
        errno = 0;
        struct dirent *ent = readdir(d);
        if (!ent) {
            if (errno != 0) rc = -2;
            break;
        }
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        size_t nlen = strlen(name) + 1;
        if (nlen > UPKEEP_MANIFEST_MAX_BYTES || total_bytes > UPKEEP_MANIFEST_MAX_BYTES - nlen) { rc = -3; break; }
        total_bytes += nlen;
        if (count == cap) {
            size_t next = cap ? cap * 2 : 32;
            char **p = (char **)realloc(names, next * sizeof(char *));
            if (!p) { rc = -2; break; }
            names = p;
            cap = next;
        }
        names[count] = strdup(name);
        if (!names[count]) { rc = -2; break; }
        count++;
    }
    closedir(d);
    if (rc != 0) {
        for (size_t i = 0; i < count; ++i) free(names[i]);
        free(names);
        return rc;
    }
    if (count > 1) qsort(names, count, sizeof(char *), upkeep_cmp_str);
    *names_out = names;
    *count_out = count;
    return 0;
}

static int upkeep_manifest_walk(int dirfd, dev_t root_dev, const char *prefix, int depth, upkeep_buf *out, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        close(dirfd);
        return -2;
    }
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
        close(dirfd);
        return -4;
    }
    int list_fd = dup(dirfd);
    if (list_fd < 0) {
        close(dirfd);
        return -2;
    }
    char **names = NULL;
    size_t count = 0;
    int rc = upkeep_read_sorted_names(list_fd, &names, &count, wake_fd, deadline_ms);
    size_t plen = strlen(prefix);
    for (size_t i = 0; rc == 0 && i < count; ++i) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
            rc = -4;
            break;
        }
        const char *name = names[i];
        struct stat st;
        if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            rc = -2;
            break;
        }
        if (st.st_dev != root_dev) {
            rc = -1;
            break;
        }
        char kind = 0;
        if (S_ISDIR(st.st_mode)) kind = 'd';
        else if (S_ISREG(st.st_mode)) kind = 'f';
        else if (S_ISLNK(st.st_mode)) kind = 'l';
        else {
            rc = -1;
            break;
        }
        size_t nlen = strlen(name);
        char *child = (char *)malloc(plen + 1 + nlen + 1);
        if (!child) {
            rc = -2;
            break;
        }
        memcpy(child, prefix, plen);
        child[plen] = '/';
        memcpy(child + plen + 1, name, nlen + 1);
        rc = upkeep_manifest_record(out, &st, kind, child);
        if (rc == 0 && kind == 'd') {
            int sub = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub < 0) {
                rc = -2;
            } else {
                struct stat sst;
                if (fstat(sub, &sst) != 0 || sst.st_dev != root_dev || sst.st_ino != st.st_ino) {
                    close(sub);
                    rc = -1;
                } else {
                    rc = upkeep_manifest_walk(sub, root_dev, child, depth + 1, out, wake_fd, deadline_ms);
                }
            }
        }
        free(child);
    }
    for (size_t i = 0; i < count; ++i) free(names[i]);
    free(names);
    close(dirfd);
    return rc;
}

char *upkeep_workspace_manifest(const char *root, int *length, int wake_fd, int timeout_ms) {
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) {
        *length = -4;
        return NULL;
    }
    struct stat st;
    if (!root || lstat(root, &st) != 0 || !S_ISDIR(st.st_mode)) {
        *length = -2;
        return NULL;
    }
    int fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        *length = -2;
        return NULL;
    }
    struct stat fst;
    if (fstat(fd, &fst) != 0 || fst.st_dev != st.st_dev || fst.st_ino != st.st_ino) {
        close(fd);
        *length = -1;
        return NULL;
    }
    upkeep_buf out = { NULL, 0, 0 };
    int rc = upkeep_manifest_record(&out, &fst, 'd', root);
    if (rc == 0) {
        rc = upkeep_manifest_walk(fd, fst.st_dev, root, 0, &out, wake_fd, deadline);
    } else {
        close(fd);
    }
    if (rc != 0) {
        free(out.data);
        *length = rc;
        return NULL;
    }
    *length = (int)out.len;
    return out.data;
}

static int upkeep_compare_files(int fd1, int fd2, int wake_fd, int64_t deadline_ms) {
    unsigned char b1[65536];
    unsigned char b2[65536];
    for (;;) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) return -2;
        ssize_t n1 = read(fd1, b1, sizeof b1);
        if (n1 < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        size_t want = (size_t)n1;
        size_t got = 0;
        while (got < want) {
            ssize_t n2 = read(fd2, b2 + got, want - got);
            if (n2 < 0) {
                if (errno == EINTR) continue;
                return -1;
            }
            if (n2 == 0) return -1;
            got += (size_t)n2;
        }
        if (want == 0) {
            unsigned char extra;
            ssize_t n2 = read(fd2, &extra, 1);
            return n2 == 0 ? 0 : -1;
        }
        if (memcmp(b1, b2, want) != 0) return -1;
    }
}

static int upkeep_compare_links(int dir1, int dir2, const char *name) {
    char t1[4096];
    char t2[4096];
    ssize_t n1 = readlinkat(dir1, name, t1, sizeof t1);
    ssize_t n2 = readlinkat(dir2, name, t2, sizeof t2);
    if (n1 < 0 || n2 < 0 || (size_t)n1 >= sizeof t1 || (size_t)n2 >= sizeof t2) return -1;
    if (n1 != n2) return -1;
    return memcmp(t1, t2, (size_t)n1) == 0 ? 0 : -1;
}

static int upkeep_compare_dir_fd(int fd1, dev_t dev1, int fd2, dev_t dev2, int depth, int wake_fd, int64_t deadline_ms) {
    if (depth > 256) {
        close(fd1);
        close(fd2);
        return -1;
    }
    if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
        close(fd1);
        close(fd2);
        return -2;
    }
    int l1 = dup(fd1);
    int l2 = dup(fd2);
    if (l1 < 0 || l2 < 0) {
        if (l1 >= 0) close(l1);
        if (l2 >= 0) close(l2);
        close(fd1);
        close(fd2);
        return -1;
    }
    char **n1 = NULL;
    char **n2 = NULL;
    size_t c1 = 0;
    size_t c2 = 0;
    int rc = upkeep_read_sorted_names(l1, &n1, &c1, wake_fd, deadline_ms);
    int rc2 = upkeep_read_sorted_names(l2, &n2, &c2, wake_fd, deadline_ms);
    if (rc == -4 || rc2 == -4) rc = -2;
    else if (rc == 0 && rc2 != 0) rc = -1;
    else if (rc != 0) rc = -1;
    if (rc == 0 && c1 != c2) rc = -1;
    for (size_t i = 0; rc == 0 && i < c1; ++i) {
        if (upkeep_cancelled_or_expired(wake_fd, deadline_ms)) {
            rc = -2;
            break;
        }
        if (strcmp(n1[i], n2[i]) != 0) {
            rc = -1;
            break;
        }
        const char *name = n1[i];
        struct stat s1;
        struct stat s2;
        if (fstatat(fd1, name, &s1, AT_SYMLINK_NOFOLLOW) != 0 ||
            fstatat(fd2, name, &s2, AT_SYMLINK_NOFOLLOW) != 0) {
            rc = -1;
            break;
        }
        if (s1.st_dev != dev1 || s2.st_dev != dev2) {
            rc = -1;
            break;
        }
        if (S_ISDIR(s1.st_mode) && S_ISDIR(s2.st_mode)) {
            int sub1 = openat(fd1, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            int sub2 = openat(fd2, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub1 < 0 || sub2 < 0) {
                if (sub1 >= 0) close(sub1);
                if (sub2 >= 0) close(sub2);
                rc = -1;
                break;
            }
            struct stat fs1;
            struct stat fs2;
            if (fstat(sub1, &fs1) != 0 || fs1.st_dev != dev1 || fs1.st_ino != s1.st_ino ||
                fstat(sub2, &fs2) != 0 || fs2.st_dev != dev2 || fs2.st_ino != s2.st_ino) {
                close(sub1);
                close(sub2);
                rc = -1;
                break;
            }
            rc = upkeep_compare_dir_fd(sub1, dev1, sub2, dev2, depth + 1, wake_fd, deadline_ms);
        } else if (S_ISREG(s1.st_mode) && S_ISREG(s2.st_mode)) {
            if (s1.st_size != s2.st_size) {
                rc = -1;
                break;
            }
            int f1 = openat(fd1, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
            int f2 = openat(fd2, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
            if (f1 < 0 || f2 < 0) {
                if (f1 >= 0) close(f1);
                if (f2 >= 0) close(f2);
                rc = -1;
                break;
            }
            struct stat ff1, ff2;
            if (fstat(f1, &ff1) != 0 || !S_ISREG(ff1.st_mode) || ff1.st_dev != dev1 || ff1.st_ino != s1.st_ino || ff1.st_size != s1.st_size ||
                fstat(f2, &ff2) != 0 || !S_ISREG(ff2.st_mode) || ff2.st_dev != dev2 || ff2.st_ino != s2.st_ino || ff2.st_size != s2.st_size) {
                close(f1);
                close(f2);
                rc = -1;
                break;
            }
            rc = upkeep_compare_files(f1, f2, wake_fd, deadline_ms);
            close(f1);
            close(f2);
        } else if (S_ISLNK(s1.st_mode) && S_ISLNK(s2.st_mode)) {
            rc = upkeep_compare_links(fd1, fd2, name);
        } else {
            rc = -1;
        }
    }
    for (size_t i = 0; i < c1; ++i) free(n1[i]);
    for (size_t i = 0; i < c2; ++i) free(n2[i]);
    free(n1);
    free(n2);
    close(fd1);
    close(fd2);
    return rc;
}

int upkeep_compare_trees(const char *src_root, const char *dst_root, int wake_fd, int timeout_ms) {
    int64_t deadline = upkeep_deadline_ms(timeout_ms);
    if (upkeep_cancelled_or_expired(wake_fd, deadline)) return -2;
    struct stat s1;
    struct stat s2;
    if (!src_root || !dst_root || lstat(src_root, &s1) != 0 || lstat(dst_root, &s2) != 0) return -1;
    if (!S_ISDIR(s1.st_mode) || !S_ISDIR(s2.st_mode)) return -1;
    int fd1 = open(src_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int fd2 = open(dst_root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd1 < 0 || fd2 < 0) {
        if (fd1 >= 0) close(fd1);
        if (fd2 >= 0) close(fd2);
        return -1;
    }
    struct stat fs1;
    struct stat fs2;
    if (fstat(fd1, &fs1) != 0 || fs1.st_dev != s1.st_dev || fs1.st_ino != s1.st_ino ||
        fstat(fd2, &fs2) != 0 || fs2.st_dev != s2.st_dev || fs2.st_ino != s2.st_ino) {
        close(fd1);
        close(fd2);
        return -1;
    }
    return upkeep_compare_dir_fd(fd1, fs1.st_dev, fd2, fs2.st_dev, 0, wake_fd, deadline);
}
