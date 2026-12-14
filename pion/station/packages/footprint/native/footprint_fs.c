// Cross-platform C11 filesystem shim for Pion `footprint` worker (POSIX + _WIN32).
// Mirrors station/mb/src/footprint/footprint.c semantics exactly:
// - lstat without following symlinks (dev, ino, nlink, 512-byte blocks; on Windows, fails explicitly
//   if FileAttributeTagInfo reparse-tag query fails instead of silently misclassifying)
// - readdir excluding "."/"..", sorted by strcmp on POSIX (matching libuv scandir)
// - readdir_stat: one call listing a directory with each entry's lstat (fstatat by name; macOS
//   getattrlistbulk where its answer equals lstat's), packed in the same strcmp order
// - exists / is_dir following symlinks (on Windows, sfp_is_dir opens the target handle with
//   FILE_FLAG_BACKUP_SEMANTICS so broken directory symlinks reliably return 0)
// - head: non-blocking regular-file-only read (O_NONBLOCK + fstat S_ISREG on POSIX;
//   FILE_TYPE_DISK + !DIRECTORY on Windows), never blocking on FIFOs or devices
// - monotonic millisecond clock for maxDurationMs budget

#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif

#include "footprint_fs.h"

#include <stddef.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} sfp_names_t;

static int sfp_names_add(sfp_names_t *n, const char *s, size_t len) {
    if (n->len + len + 1 > n->cap) {
        size_t cap = n->cap == 0 ? 4096 : n->cap;
        while (n->len + len + 1 > cap) {
            if (cap > ((size_t)-1) / 2) {
                return -1;
            }
            cap *= 2;
        }
        char *grown = (char *)realloc(n->data, cap);
        if (grown == NULL) {
            return -1;
        }
        n->data = grown;
        n->cap = cap;
    }
    if (len > 0) {
        memcpy(n->data + n->len, s, len);
    }
    n->data[n->len + len] = '\0';
    n->len += len + 1;
    return 0;
}

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>

static wchar_t *sfp_wide(const char *s, const wchar_t *suffix) {
    if (s == NULL) {
        return NULL;
    }
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) {
        return NULL;
    }
    size_t extra = suffix == NULL ? 0 : wcslen(suffix);
    if ((size_t)n > ((size_t)-1) / sizeof(wchar_t) - extra) {
        return NULL;
    }
    wchar_t *w = (wchar_t *)malloc(sizeof(wchar_t) * ((size_t)n + extra));
    if (w == NULL) {
        return NULL;
    }
    int written = MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    if (written <= 0 || written > n) {
        free(w);
        return NULL;
    }
    if (suffix != NULL) {
        memcpy(w + (size_t)written - 1, suffix, (extra + 1) * sizeof(wchar_t));
    }
    return w;
}

static int32_t sfp_failed(DWORD e) {
    switch (e) {
        case ERROR_FILE_NOT_FOUND:
        case ERROR_PATH_NOT_FOUND:
        case ERROR_INVALID_NAME:
        case ERROR_BAD_NETPATH:
        case ERROR_BAD_PATHNAME:
        case ERROR_INVALID_DRIVE:
        case ERROR_MOD_NOT_FOUND:
            return SFP_ENOENT;
        case ERROR_ACCESS_DENIED:
        case ERROR_PRIVILEGE_NOT_HELD:
            return SFP_EPERM;
        case ERROR_NOACCESS:
        case ERROR_CANT_ACCESS_FILE:
            return SFP_EACCES;
        case ERROR_DIRECTORY:
            return SFP_ENOTDIR;
        case ERROR_CANT_RESOLVE_FILENAME:
            return SFP_ELOOP;
        case ERROR_FILENAME_EXCED_RANGE:
            return SFP_ENAMETOOLONG;
        default:
            return SFP_EIO;
    }
}

int32_t sfp_lstat(const char *path, int64_t *out5) {
    if (path == NULL || out5 == NULL) {
        return SFP_EIO;
    }
    wchar_t *w = sfp_wide(path, NULL);
    if (w == NULL) {
        return SFP_ENOENT;
    }
    HANDLE h = CreateFileW(
        w,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    free(w);
    if (h == INVALID_HANDLE_VALUE) {
        return sfp_failed(GetLastError());
    }
    BY_HANDLE_FILE_INFORMATION info;
    FILE_STANDARD_INFO standard;
    if (!GetFileInformationByHandle(h, &info) ||
        !GetFileInformationByHandleEx(h, FileStandardInfo, &standard, sizeof(standard))) {
        DWORD e = GetLastError();
        CloseHandle(h);
        return sfp_failed(e);
    }
    int32_t kind = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? SFP_DIR : SFP_FILE;
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
        FILE_ATTRIBUTE_TAG_INFO tag;
        if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, sizeof(tag))) {
            DWORD e = GetLastError();
            CloseHandle(h);
            return sfp_failed(e);
        }
        if (tag.ReparseTag == IO_REPARSE_TAG_SYMLINK || tag.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT) {
            kind = SFP_LINK;
        }
    }
    CloseHandle(h);
    out5[0] = (int64_t)kind;
    out5[1] = (int64_t)info.dwVolumeSerialNumber;
    out5[2] = (int64_t)(((uint64_t)info.nFileIndexHigh << 32) | (uint64_t)info.nFileIndexLow);
    out5[3] = (int64_t)info.nNumberOfLinks;
    out5[4] = (int64_t)(standard.AllocationSize.QuadPart >> 9);
    return SFP_OK;
}

void *sfp_readdir(const char *path, int64_t *out_len, int32_t *out_err) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (out_err != NULL) {
        *out_err = SFP_OK;
    }
    if (path == NULL) {
        if (out_err != NULL) {
            *out_err = SFP_ENOENT;
        }
        return NULL;
    }
    sfp_names_t n = { NULL, 0, 0 };
    wchar_t *w = sfp_wide(path, L"\\*");
    if (w == NULL) {
        if (out_err != NULL) {
            *out_err = SFP_ENOENT;
        }
        return NULL;
    }
    WIN32_FIND_DATAW found;
    HANDLE h = FindFirstFileExW(w, FindExInfoBasic, &found, FindExSearchNameMatch, NULL, FIND_FIRST_EX_LARGE_FETCH);
    free(w);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD e = GetLastError();
        if (out_err != NULL) {
            *out_err = (e == ERROR_FILE_NOT_FOUND) ? SFP_ENOENT : sfp_failed(e);
        }
        return NULL;
    }
    int32_t err = SFP_OK;
    for (;;) {
        const wchar_t *name = found.cFileName;
        if (wcscmp(name, L".") != 0 && wcscmp(name, L"..") != 0) {
            int len = WideCharToMultiByte(CP_UTF8, 0, name, -1, NULL, 0, NULL, NULL);
            if (len <= 0) {
                err = SFP_EIO;
                break;
            }
            if (len > 1) {
                char *u = (char *)malloc((size_t)len);
                if (u == NULL) {
                    err = SFP_EIO;
                    break;
                }
                int written = WideCharToMultiByte(CP_UTF8, 0, name, -1, u, len, NULL, NULL);
                if (written <= 0 || written > len) {
                    free(u);
                    err = SFP_EIO;
                    break;
                }
                if (written > 1 && sfp_names_add(&n, u, (size_t)written - 1) != 0) {
                    free(u);
                    err = SFP_EIO;
                    break;
                }
                free(u);
            }
        }
        if (!FindNextFileW(h, &found)) {
            DWORD last_err = GetLastError();
            if (last_err != ERROR_NO_MORE_FILES) {
                err = sfp_failed(last_err);
            }
            break;
        }
    }
    FindClose(h);
    if (err != SFP_OK) {
        free(n.data);
        if (out_err != NULL) {
            *out_err = err;
        }
        return NULL;
    }
    if (out_len != NULL) {
        *out_len = (int64_t)n.len;
    }
    return n.data;
}

void *sfp_readdir_stat(const char *path, int64_t *out_len, int32_t *out_err) {
    (void)path;
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (out_err != NULL) {
        *out_err = -1;
    }
    return NULL;
}

int32_t sfp_exists(const char *path) {
    wchar_t *w = sfp_wide(path, NULL);
    if (w == NULL) {
        return 0;
    }
    HANDLE h = CreateFileW(
        w,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL);
    free(w);
    if (h == INVALID_HANDLE_VALUE) {
        return 0;
    }
    CloseHandle(h);
    return 1;
}

int32_t sfp_is_dir(const char *path) {
    wchar_t *w = sfp_wide(path, NULL);
    if (w == NULL) {
        return 0;
    }
    HANDLE h = CreateFileW(
        w,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL);
    free(w);
    if (h == INVALID_HANDLE_VALUE) {
        return 0;
    }
    BY_HANDLE_FILE_INFORMATION info;
    int32_t is_dir = (GetFileInformationByHandle(h, &info) &&
        (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) ? 1 : 0;
    CloseHandle(h);
    return is_dir;
}

static long sfp_head_read(const char *path, char *buf, size_t most) {
    wchar_t *w = sfp_wide(path, NULL);
    if (w == NULL) {
        return -1;
    }
    HANDLE h = CreateFileW(
        w,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    free(w);
    if (h == INVALID_HANDLE_VALUE) {
        return -1;
    }
    BY_HANDLE_FILE_INFORMATION info;
    if (GetFileType(h) != FILE_TYPE_DISK ||
        !GetFileInformationByHandle(h, &info) ||
        (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        CloseHandle(h);
        return -1;
    }
    size_t got = 0;
    while (got < most) {
        DWORD n = 0;
        if (!ReadFile(h, buf + got, (DWORD)(most - got), &n, NULL)) {
            CloseHandle(h);
            return -1;
        }
        if (n == 0) {
            break;
        }
        got += (size_t)n;
    }
    CloseHandle(h);
    return (long)got;
}

int64_t sfp_now_ms(void) {
    return (int64_t)GetTickCount64();
}

int32_t sfp_is_windows(void) {
    return 1;
}

#else

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int32_t sfp_failed(int e) {
    switch (e) {
        case ENOENT: return SFP_ENOENT;
        case EACCES: return SFP_EACCES;
        case EPERM: return SFP_EPERM;
        case ENOTDIR: return SFP_ENOTDIR;
        case ELOOP: return SFP_ELOOP;
        case ENAMETOOLONG: return SFP_ENAMETOOLONG;
        default: return SFP_EIO;
    }
}

int32_t sfp_lstat(const char *path, int64_t *out5) {
    if (path == NULL || out5 == NULL) {
        return SFP_EIO;
    }
    struct stat st;
    if (lstat(path, &st) != 0) {
        return sfp_failed(errno);
    }
    out5[0] = S_ISLNK(st.st_mode) ? SFP_LINK
            : S_ISDIR(st.st_mode) ? SFP_DIR
            : S_ISREG(st.st_mode) ? SFP_FILE
            : SFP_OTHER;
    out5[1] = (int64_t)st.st_dev;
    out5[2] = (int64_t)st.st_ino;
    out5[3] = (int64_t)st.st_nlink;
    out5[4] = (int64_t)st.st_blocks;
    return SFP_OK;
}

static int sfp_by_name(const void *a, const void *b) {
    const char *sa = *(const char *const *)a;
    const char *sb = *(const char *const *)b;
    return strcmp(sa, sb);
}

static char *sfp_strdup(const char *s) {
    size_t len = strlen(s);
    char *copy = (char *)malloc(len + 1);
    if (copy == NULL) {
        return NULL;
    }
    memcpy(copy, s, len + 1);
    return copy;
}

void *sfp_readdir(const char *path, int64_t *out_len, int32_t *out_err) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (out_err != NULL) {
        *out_err = SFP_OK;
    }
    if (path == NULL) {
        if (out_err != NULL) {
            *out_err = SFP_ENOENT;
        }
        return NULL;
    }
    DIR *d = opendir(path);
    if (d == NULL) {
        if (out_err != NULL) {
            *out_err = sfp_failed(errno);
        }
        return NULL;
    }
    char **all = NULL;
    size_t count = 0;
    size_t cap = 0;
    int32_t err = SFP_OK;
    struct dirent *e = NULL;
    for (;;) {
        errno = 0;
        e = readdir(d);
        if (e == NULL) {
            if (errno != 0) {
                err = sfp_failed(errno);
            }
            break;
        }
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) {
            continue;
        }
        if (count == cap) {
            size_t next_cap = cap == 0 ? 64 : cap * 2;
            char **grown = (char **)realloc(all, sizeof(char *) * next_cap);
            if (grown == NULL) {
                err = SFP_EIO;
                break;
            }
            all = grown;
            cap = next_cap;
        }
        char *dup = sfp_strdup(e->d_name);
        if (dup == NULL) {
            err = SFP_EIO;
            break;
        }
        all[count++] = dup;
    }
    closedir(d);

    if (err == SFP_OK && count > 1) {
        qsort(all, count, sizeof(char *), sfp_by_name);
    }
    sfp_names_t n = { NULL, 0, 0 };
    for (size_t i = 0; i < count; i++) {
        if (err == SFP_OK) {
            if (sfp_names_add(&n, all[i], strlen(all[i])) != 0) {
                err = SFP_EIO;
            }
        }
        free(all[i]);
    }
    free(all);
    if (err != SFP_OK) {
        free(n.data);
        if (out_err != NULL) {
            *out_err = err;
        }
        return NULL;
    }
    if (out_len != NULL) {
        *out_len = (int64_t)n.len;
    }
    return n.data;
}

// One entry of sfp_readdir_stat: its NUL-terminated name and what sfp_lstat would answer for it.
typedef struct {
    char *name;
    size_t len;
    int32_t code;
    int64_t f[5];
} sfp_ent_t;

typedef struct {
    sfp_ent_t *at;
    size_t count;
    size_t cap;
} sfp_ents_t;

static void sfp_ents_free(sfp_ents_t *l) {
    for (size_t i = 0; i < l->count; i++) {
        free(l->at[i].name);
    }
    free(l->at);
    l->at = NULL;
    l->count = 0;
    l->cap = 0;
}

// Appends an entry named by `len` bytes at `name` (no NUL among them); NULL when out of memory.
static sfp_ent_t *sfp_ents_add(sfp_ents_t *l, const char *name, size_t len) {
    if (l->count == l->cap) {
        size_t next_cap = l->cap == 0 ? 64 : l->cap * 2;
        if (next_cap > ((size_t)-1) / sizeof(sfp_ent_t)) {
            return NULL;
        }
        sfp_ent_t *grown = (sfp_ent_t *)realloc(l->at, sizeof(sfp_ent_t) * next_cap);
        if (grown == NULL) {
            return NULL;
        }
        l->at = grown;
        l->cap = next_cap;
    }
    char *copy = (char *)malloc(len + 1);
    if (copy == NULL) {
        return NULL;
    }
    memcpy(copy, name, len);
    copy[len] = '\0';
    sfp_ent_t *e = &l->at[l->count++];
    e->name = copy;
    e->len = len;
    e->code = SFP_OK;
    memset(e->f, 0, sizeof(e->f));
    return e;
}

static int sfp_ent_by_name(const void *a, const void *b) {
    return strcmp(((const sfp_ent_t *)a)->name, ((const sfp_ent_t *)b)->name);
}

// fstatat relative to the listed directory, answering exactly as sfp_lstat on the joined path.
static void sfp_ent_fstatat(int dfd, sfp_ent_t *e) {
    struct stat st;
    if (fstatat(dfd, e->name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
        e->code = sfp_failed(errno);
        memset(e->f, 0, sizeof(e->f));
        return;
    }
    e->code = SFP_OK;
    e->f[0] = S_ISLNK(st.st_mode) ? SFP_LINK
            : S_ISDIR(st.st_mode) ? SFP_DIR
            : S_ISREG(st.st_mode) ? SFP_FILE
            : SFP_OTHER;
    e->f[1] = (int64_t)st.st_dev;
    e->f[2] = (int64_t)st.st_ino;
    e->f[3] = (int64_t)st.st_nlink;
    e->f[4] = (int64_t)st.st_blocks;
}

// Lists `fd` (taking it over) with readdir, stat'ing each entry with fstatat. Returns SFP_OK or 1..7.
static int32_t sfp_list_fstatat(int fd, sfp_ents_t *l) {
    DIR *d = fdopendir(fd);
    if (d == NULL) {
        int e = errno;
        close(fd);
        return sfp_failed(e);
    }
    int32_t err = SFP_OK;
    for (;;) {
        errno = 0;
        struct dirent *e = readdir(d);
        if (e == NULL) {
            if (errno != 0) {
                err = sfp_failed(errno);
            }
            break;
        }
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) {
            continue;
        }
        if (sfp_ents_add(l, e->d_name, strlen(e->d_name)) == NULL) {
            err = SFP_EIO;
            break;
        }
    }
    if (err == SFP_OK) {
        int dfd = dirfd(d);
        for (size_t i = 0; i < l->count; i++) {
            sfp_ent_fstatat(dfd, &l->at[i]);
        }
    }
    closedir(d);
    return err;
}

#ifdef __APPLE__
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/vnode.h>

#define SFP_BULK_BUF 65536

static uint32_t sfp_u32_at(const unsigned char *p) {
    uint32_t v;
    memcpy(&v, p, sizeof(v));
    return v;
}

// Lists `fd` with getattrlistbulk, keeping bulk answers only where they equal lstat's:
// uncompressed regular files, and on APFS directories that are no mount points nor triggers (whose st_blocks
// is 0 and whose nlink never names a hard link). Everything else is fstatat'ed by name.
// Returns SFP_OK, 1..7, or -1 when getattrlistbulk will not list it the way readdir + lstat would:
// a filesystem without it (ENOTSUP, EOPNOTSUPP, EINVAL), or a directory readable but not searchable
// (EACCES, EPERM: readdir lists it, only each entry's lstat fails), at any batch.
static int32_t sfp_list_bulk(int fd, int is_apfs, sfp_ents_t *l) {
    struct attrlist al;
    memset(&al, 0, sizeof(al));
    al.bitmapcount = ATTR_BIT_MAP_COUNT;
    al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE |
                    ATTR_CMN_FLAGS | ATTR_CMN_FILEID;
    al.dirattr = ATTR_DIR_MOUNTSTATUS;
    al.fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE;
    const attrgroup_t cmn_need = ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FILEID;
    const attrgroup_t file_need = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE;
    unsigned char *buf = (unsigned char *)malloc(SFP_BULK_BUF);
    if (buf == NULL) {
        return SFP_EIO;
    }
    int32_t err = SFP_OK;
    for (;;) {
        int n = getattrlistbulk(fd, &al, buf, SFP_BULK_BUF, 0);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (errno == ENOTSUP || errno == EOPNOTSUPP || errno == EINVAL || errno == EACCES || errno == EPERM) {
                err = -1;
            } else {
                err = sfp_failed(errno);
            }
            break;
        }
        if (n == 0) {
            break;
        }
        size_t off = 0;
        for (int k = 0; k < n && err == SFP_OK; k++) {
            if (off + sizeof(uint32_t) > SFP_BULK_BUF) {
                err = SFP_EIO;
                break;
            }
            const unsigned char *rec = buf + off;
            size_t rec_len = sfp_u32_at(rec);
            if (rec_len < sizeof(uint32_t) + sizeof(attribute_set_t) || rec_len > SFP_BULK_BUF - off) {
                err = SFP_EIO;
                break;
            }
            off += rec_len;
            const unsigned char *end = rec + rec_len;
            const unsigned char *p = rec + sizeof(uint32_t);
            attribute_set_t got;
            memcpy(&got, p, sizeof(got));
            p += sizeof(got);
            if ((got.commonattr & ATTR_CMN_NAME) == 0 || (size_t)(end - p) < sizeof(attrreference_t)) {
                err = SFP_EIO;
                break;
            }
            attrreference_t ref;
            memcpy(&ref, p, sizeof(ref));
            size_t avail = (size_t)(end - p);
            if (ref.attr_dataoffset < 0 || ref.attr_length == 0 || (size_t)ref.attr_dataoffset > avail ||
                ref.attr_length > avail - (size_t)ref.attr_dataoffset) {
                err = SFP_EIO;
                break;
            }
            const unsigned char *name_at = p + ref.attr_dataoffset;
            size_t name_len = strnlen((const char *)name_at, ref.attr_length);
            p += sizeof(ref);
            if (name_len == 0 || (name_len == 1 && name_at[0] == '.') ||
                (name_len == 2 && name_at[0] == '.' && name_at[1] == '.')) {
                continue;
            }
            sfp_ent_t *e = sfp_ents_add(l, (const char *)name_at, name_len);
            if (e == NULL) {
                err = SFP_EIO;
                break;
            }
            // Fixed-size attributes follow in attribute bit order; read only what was returned.
            int ok = 1;
            dev_t dev = 0;
            fsobj_type_t otype = VNON;
            uint32_t flags = 0;
            uint64_t fileid = 0;
            uint32_t mountstatus = 0;
            uint32_t linkcount = 0;
            off_t alloc = 0;
            if (got.commonattr & ATTR_CMN_DEVID) {
                if ((size_t)(end - p) < sizeof(dev)) { ok = 0; } else { memcpy(&dev, p, sizeof(dev)); p += sizeof(dev); }
            }
            if (ok && (got.commonattr & ATTR_CMN_OBJTYPE)) {
                if ((size_t)(end - p) < sizeof(otype)) { ok = 0; } else { memcpy(&otype, p, sizeof(otype)); p += sizeof(otype); }
            }
            if (ok && (got.commonattr & ATTR_CMN_FLAGS)) {
                if ((size_t)(end - p) < sizeof(flags)) { ok = 0; } else { memcpy(&flags, p, sizeof(flags)); p += sizeof(flags); }
            }
            if (ok && (got.commonattr & ATTR_CMN_FILEID)) {
                if ((size_t)(end - p) < sizeof(fileid)) { ok = 0; } else { memcpy(&fileid, p, sizeof(fileid)); p += sizeof(fileid); }
            }
            if (ok && (got.dirattr & ATTR_DIR_MOUNTSTATUS)) {
                if ((size_t)(end - p) < sizeof(mountstatus)) { ok = 0; } else { memcpy(&mountstatus, p, sizeof(mountstatus)); p += sizeof(mountstatus); }
            }
            if (ok && (got.fileattr & ATTR_FILE_LINKCOUNT)) {
                if ((size_t)(end - p) < sizeof(linkcount)) { ok = 0; } else { memcpy(&linkcount, p, sizeof(linkcount)); p += sizeof(linkcount); }
            }
            if (ok && (got.fileattr & ATTR_FILE_ALLOCSIZE)) {
                if ((size_t)(end - p) < sizeof(alloc)) { ok = 0; } else { memcpy(&alloc, p, sizeof(alloc)); p += sizeof(alloc); }
            }
            int have_cmn = ok && (got.commonattr & cmn_need) == cmn_need;
            if (have_cmn && otype == VREG && (got.fileattr & file_need) == file_need &&
                (got.commonattr & ATTR_CMN_FLAGS) != 0 && (flags & UF_COMPRESSED) == 0 && alloc >= 0) {
                e->f[0] = SFP_FILE;
                e->f[1] = (int64_t)dev;
                e->f[2] = (int64_t)fileid;
                e->f[3] = (int64_t)linkcount;
                e->f[4] = (int64_t)(alloc / 512);
            } else if (have_cmn && otype == VDIR && is_apfs && (got.dirattr & ATTR_DIR_MOUNTSTATUS) != 0 &&
                       mountstatus == 0) {
                e->f[0] = SFP_DIR;
                e->f[1] = (int64_t)dev;
                e->f[2] = (int64_t)fileid;
                e->f[3] = 1;
                e->f[4] = 0;
            } else {
                sfp_ent_fstatat(fd, e);
            }
        }
        if (err != SFP_OK) {
            break;
        }
    }
    free(buf);
    return err;
}
#endif

// Whether `len` bytes at `s` are well-formed UTF-8 (no overlong forms, surrogates or code points
// above U+10FFFF), so that lossy decoding gives back the same bytes.
static int sfp_valid_utf8(const unsigned char *s, size_t len) {
    size_t i = 0;
    while (i < len) {
        unsigned char c = s[i];
        if (c < 0x80) {
            i++;
            continue;
        }
        size_t need;
        unsigned char lo = 0x80;
        unsigned char hi = 0xBF;
        if (c >= 0xC2 && c <= 0xDF) {
            need = 1;
        } else if (c >= 0xE0 && c <= 0xEF) {
            need = 2;
            if (c == 0xE0) {
                lo = 0xA0;
            } else if (c == 0xED) {
                hi = 0x9F;
            }
        } else if (c >= 0xF0 && c <= 0xF4) {
            need = 3;
            if (c == 0xF0) {
                lo = 0x90;
            } else if (c == 0xF4) {
                hi = 0x8F;
            }
        } else {
            return 0;
        }
        if (len - i <= need) {
            return 0;
        }
        if (s[i + 1] < lo || s[i + 1] > hi) {
            return 0;
        }
        for (size_t k = 2; k <= need; k++) {
            if (s[i + k] < 0x80 || s[i + k] > 0xBF) {
                return 0;
            }
        }
        i += need + 1;
    }
    return 1;
}

static void sfp_put_le(unsigned char *p, uint64_t v, int bytes) {
    for (int i = 0; i < bytes; i++) {
        p[i] = (unsigned char)((v >> (8 * i)) & 0xFFu);
    }
}

void *sfp_readdir_stat(const char *path, int64_t *out_len, int32_t *out_err) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (out_err != NULL) {
        *out_err = SFP_OK;
    }
    if (path == NULL) {
        if (out_err != NULL) {
            *out_err = SFP_ENOENT;
        }
        return NULL;
    }
    int fd;
    do {
        fd = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0) {
        if (out_err != NULL) {
            *out_err = sfp_failed(errno);
        }
        return NULL;
    }
    sfp_ents_t l = { NULL, 0, 0 };
    int32_t err;
#ifdef __APPLE__
    struct statfs sfs;
    int is_apfs = fstatfs(fd, &sfs) == 0 && strcmp(sfs.f_fstypename, "apfs") == 0;
    err = sfp_list_bulk(fd, is_apfs, &l);
    if (err == -1) {
        sfp_ents_free(&l);
        if (lseek(fd, 0, SEEK_SET) != 0) {
            close(fd);
        } else {
            err = sfp_list_fstatat(fd, &l);
        }
    } else {
        close(fd);
    }
#else
    err = sfp_list_fstatat(fd, &l);
#endif
    size_t total = 0;
    if (err == SFP_OK) {
        if (l.count > 1) {
            qsort(l.at, l.count, sizeof(sfp_ent_t), sfp_ent_by_name);
        }
        for (size_t i = 0; i < l.count; i++) {
            // A name the caller would decode lossily is lstat'ed by that decoded path there, not by
            // its bytes; a listing past INT32_MAX bytes is more than the caller takes in one piece.
            if (!sfp_valid_utf8((const unsigned char *)l.at[i].name, l.at[i].len) ||
                l.at[i].len > (size_t)INT32_MAX - SFP_RECORD_HEAD ||
                total > (size_t)INT32_MAX - SFP_RECORD_HEAD - l.at[i].len) {
                err = -1;
                break;
            }
            total += SFP_RECORD_HEAD + l.at[i].len;
        }
    }
    unsigned char *out = NULL;
    if (err == SFP_OK && total > 0) {
        out = (unsigned char *)malloc(total);
        if (out == NULL) {
            err = SFP_EIO;
        } else {
            unsigned char *p = out;
            for (size_t i = 0; i < l.count; i++) {
                const sfp_ent_t *e = &l.at[i];
                sfp_put_le(p, (uint64_t)e->len, 4);
                sfp_put_le(p + 4, (uint64_t)(uint32_t)e->code, 4);
                for (int j = 0; j < 5; j++) {
                    sfp_put_le(p + 8 + 8 * j, (uint64_t)e->f[j], 8);
                }
                memcpy(p + SFP_RECORD_HEAD, e->name, e->len);
                p += SFP_RECORD_HEAD + e->len;
            }
        }
    }
    sfp_ents_free(&l);
    if (err != SFP_OK) {
        free(out);
        if (out_err != NULL) {
            *out_err = err;
        }
        return NULL;
    }
    if (out_len != NULL) {
        *out_len = (int64_t)total;
    }
    return out;
}

int32_t sfp_exists(const char *path) {
    if (path == NULL) {
        return 0;
    }
    struct stat st;
    return stat(path, &st) == 0 ? 1 : 0;
}

int32_t sfp_is_dir(const char *path) {
    if (path == NULL) {
        return 0;
    }
    struct stat st;
    return (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) ? 1 : 0;
}

#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif
#ifndef O_NOCTTY
#define O_NOCTTY 0
#endif

static long sfp_head_read(const char *path, char *buf, size_t most) {
    if (path == NULL) {
        return -1;
    }
    int fd;
    do {
        fd = open(path, O_RDONLY | O_NONBLOCK | O_NOCTTY | O_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0) {
        return -1;
    }
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
        close(fd);
        return -1;
    }
    size_t got = 0;
    while (got < most) {
        ssize_t n = read(fd, buf + got, most - got);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            close(fd);
            return -1;
        }
        if (n == 0) {
            break;
        }
        got += (size_t)n;
    }
    close(fd);
    return (long)got;
}

int64_t sfp_now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000L);
}

int32_t sfp_is_windows(void) {
    return 0;
}

#endif

void *sfp_head(const char *path, int32_t most, int64_t *out_len, int32_t *out_err) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (out_err != NULL) {
        *out_err = 0;
    }
    char buf[4096];
    if (most > (int32_t)sizeof(buf)) {
        most = (int32_t)sizeof(buf);
    }
    if (most < 0) {
        most = 0;
    }
    long got = sfp_head_read(path, buf, (size_t)most);
    if (got < 0) {
        if (out_err != NULL) {
            *out_err = 1;
        }
        return NULL;
    }
    if (got == 0) {
        return NULL;
    }
    void *out = malloc((size_t)got);
    if (out == NULL) {
        if (out_err != NULL) {
            *out_err = 1;
        }
        return NULL;
    }
    memcpy(out, buf, (size_t)got);
    if (out_len != NULL) {
        *out_len = (int64_t)got;
    }
    return out;
}

void sfp_free(void *ptr) {
    free(ptr);
}
