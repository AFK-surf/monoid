#include <dirent.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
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

// macOS: inspect mounted filesystems via getfsstat(MNT_NOWAIT).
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
    struct statfs *buf = (struct statfs *)malloc(cap * sizeof(struct statfs));
    if (!buf) return -1;
    int n = getfsstat(buf, (int)(cap * sizeof(struct statfs)), MNT_NOWAIT);
    if (n < 0) {
        free(buf);
        return -1;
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

static int upkeep_rm_dir_fd(int dirfd, dev_t root_dev, int depth) {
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
    while ((ent = readdir(d)) != NULL) {
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        struct stat cst;
        if (fstatat(dirfd, name, &cst, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno == ENOENT) continue;
            err = -1;
            continue;
        }
        if (S_ISDIR(cst.st_mode)) {
            if (cst.st_dev != root_dev) {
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
            if (fstat(sub, &sst) != 0 || sst.st_dev != root_dev) {
                close(sub);
                err = -1;
                continue;
            }
            if (upkeep_rm_dir_fd(sub, root_dev, depth + 1) != 0) {
                err = -1;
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

int upkeep_rm_rf_one_fs(const char *path) {
    if (!path || path[0] != '/' || path[1] == '\0') {
        errno = EINVAL;
        return -1;
    }
    struct stat st;
    if (lstat(path, &st) != 0) {
        return errno == ENOENT ? 0 : -1;
    }
    if (!S_ISDIR(st.st_mode)) {
        return (unlink(path) == 0 || errno == ENOENT) ? 0 : -1;
    }
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        return errno == ENOENT ? 0 : -1;
    }
    struct stat fst;
    if (fstat(fd, &fst) != 0 || fst.st_dev != st.st_dev) {
        close(fd);
        return -1;
    }
    if (upkeep_rm_dir_fd(fd, st.st_dev, 0) != 0) {
        return -1;
    }
    return (rmdir(path) == 0 || errno == ENOENT) ? 0 : -1;
}

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} upkeep_buf;

static int upkeep_buf_append(upkeep_buf *b, const char *s, size_t n) {
    if (b->len + n > b->cap) {
        size_t next = b->cap ? b->cap * 2 : 4096;
        while (next < b->len + n) next *= 2;
        char *p = (char *)realloc(b->data, next);
        if (!p) return -1;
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
    if (upkeep_buf_append(out, head, (size_t)hn) != 0) return -2;
    if (upkeep_buf_append(out, path, strlen(path) + 1) != 0) return -2;
    return 0;
}

static int upkeep_manifest_walk(int dirfd, dev_t root_dev, const char *prefix, int depth, upkeep_buf *out) {
    if (depth > 256) {
        close(dirfd);
        return -2;
    }
    DIR *d = fdopendir(dirfd);
    if (!d) {
        close(dirfd);
        return -2;
    }
    char **names = NULL;
    size_t count = 0;
    size_t cap = 0;
    int rc = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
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
    if (rc == 0 && count > 1) {
        qsort(names, count, sizeof(char *), upkeep_cmp_str);
    }
    size_t plen = strlen(prefix);
    for (size_t i = 0; rc == 0 && i < count; ++i) {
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
                if (fstat(sub, &sst) != 0 || sst.st_dev != root_dev) {
                    close(sub);
                    rc = -1;
                } else {
                    rc = upkeep_manifest_walk(sub, root_dev, child, depth + 1, out);
                }
            }
        }
        free(child);
    }
    for (size_t i = 0; i < count; ++i) free(names[i]);
    free(names);
    closedir(d);
    return rc;
}

char *upkeep_workspace_manifest(const char *root, int *length) {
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
    if (fstat(fd, &fst) != 0 || fst.st_dev != st.st_dev) {
        close(fd);
        *length = -1;
        return NULL;
    }
    upkeep_buf out = { NULL, 0, 0 };
    int rc = upkeep_manifest_record(&out, &fst, 'd', root);
    if (rc == 0) {
        rc = upkeep_manifest_walk(fd, fst.st_dev, root, 0, &out);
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
