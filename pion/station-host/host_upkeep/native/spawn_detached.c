/* Cross-platform detached process spawner redirecting stdout and stderr to a log file.
   Exposed via host_upkeep/src/process.pion `spawn_detached_to_log` so station self-update
   can launch `stillfail-apply` detached across handover and restart without inheriting sockets,
   locks, or controlling terminals. */
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static int sd_buf_append(char **buf, size_t *len, size_t *cap, const char *s, size_t n) {
    if (*len + n + 1 > *cap) {
        size_t next = *cap ? *cap * 2 : 256;
        while (next < *len + n + 1) next *= 2;
        char *grown = (char *)realloc(*buf, next);
        if (!grown) return 0;
        *buf = grown;
        *cap = next;
    }
    if (n > 0) memcpy(*buf + *len, s, n);
    *len += n;
    (*buf)[*len] = '\0';
    return 1;
}

/* Windows CommandLineToArgvW quoting for CreateProcessW. */
static int sd_append_arg(char **buf, size_t *len, size_t *cap, const char *arg) {
    size_t alen = strlen(arg);
    int need_quote = (alen == 0);
    for (size_t i = 0; i < alen && !need_quote; ++i) {
        if (arg[i] == ' ' || arg[i] == '\t' || arg[i] == '\n' || arg[i] == '\v' || arg[i] == '"') {
            need_quote = 1;
        }
    }
    if (!need_quote) return sd_buf_append(buf, len, cap, arg, alen);
    if (!sd_buf_append(buf, len, cap, "\"", 1)) return 0;
    size_t backslashes = 0;
    for (size_t i = 0; i < alen; ++i) {
        if (arg[i] == '\\') {
            backslashes++;
        } else if (arg[i] == '"') {
            for (size_t b = 0; b < backslashes * 2 + 1; ++b) {
                if (!sd_buf_append(buf, len, cap, "\\", 1)) return 0;
            }
            if (!sd_buf_append(buf, len, cap, "\"", 1)) return 0;
            backslashes = 0;
        } else {
            for (size_t b = 0; b < backslashes; ++b) {
                if (!sd_buf_append(buf, len, cap, "\\", 1)) return 0;
            }
            backslashes = 0;
            if (!sd_buf_append(buf, len, cap, &arg[i], 1)) return 0;
        }
    }
    for (size_t b = 0; b < backslashes * 2; ++b) {
        if (!sd_buf_append(buf, len, cap, "\\", 1)) return 0;
    }
    return sd_buf_append(buf, len, cap, "\"", 1);
}

static wchar_t *sd_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    wchar_t *w = n > 0 ? (wchar_t *)malloc((size_t)n * sizeof(wchar_t)) : NULL;
    if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) {
        free(w);
        w = NULL;
    }
    return w;
}

static int sd_parse_nul(const char *nul_list, const char ***out_items, size_t *out_count) {
    *out_items = NULL;
    *out_count = 0;
    if (!nul_list || !nul_list[0]) return 1;
    size_t cap = 16, count = 0;
    const char **items = (const char **)malloc(cap * sizeof(*items));
    if (!items) return 0;
    for (const char *p = nul_list; *p; p += strlen(p) + 1) {
        if (count == cap) {
            cap *= 2;
            const char **grown = (const char **)realloc(items, cap * sizeof(*items));
            if (!grown) {
                free(items);
                return 0;
            }
            items = grown;
        }
        items[count++] = p;
    }
    *out_items = items;
    *out_count = count;
    return 1;
}

typedef struct {
    wchar_t *entry;
    size_t key_len;
    int special;
} sd_env_item_t;

static int sd_key_eq_ci(const wchar_t *a, size_t alen, const wchar_t *b, size_t blen) {
    if (alen != blen) return 0;
    return CompareStringOrdinal(a, (int)alen, b, (int)blen, TRUE) == CSTR_EQUAL;
}

static int sd_env_cmp(const void *pa, const void *pb) {
    const sd_env_item_t *a = (const sd_env_item_t *)pa;
    const sd_env_item_t *b = (const sd_env_item_t *)pb;
    int c = CompareStringOrdinal(a->entry, (int)a->key_len, b->entry, (int)b->key_len, TRUE);
    if (c == CSTR_LESS_THAN) return -1;
    if (c == CSTR_GREATER_THAN) return 1;
    return wcscmp(a->entry, b->entry);
}

static int sd_env_push(sd_env_item_t **list, size_t *len, size_t *cap, wchar_t *entry, size_t key_len, int special) {
    if (!special) {
        for (size_t i = 0; i < *len; ++i) {
            if (!(*list)[i].special && sd_key_eq_ci((*list)[i].entry, (*list)[i].key_len, entry, key_len)) {
                free((*list)[i].entry);
                (*list)[i].entry = entry;
                (*list)[i].key_len = key_len;
                return 1;
            }
        }
    }
    if (*len == *cap) {
        size_t next = *cap ? *cap * 2 : 32;
        sd_env_item_t *grown = (sd_env_item_t *)realloc(*list, next * sizeof(*grown));
        if (!grown) return 0;
        *list = grown;
        *cap = next;
    }
    (*list)[(*len)].entry = entry;
    (*list)[(*len)].key_len = key_len;
    (*list)[(*len)].special = special;
    (*len)++;
    return 1;
}

static wchar_t *sd_build_env_block(const char *env_set_nul, const char *env_unset_nul) {
    const char **set_items = NULL, **unset_items = NULL;
    size_t set_n = 0, unset_n = 0;
    wchar_t **wunset = NULL;
    sd_env_item_t *items = NULL;
    size_t len = 0, cap = 0;
    wchar_t *mine = NULL;
    wchar_t *block = NULL;

    if (!sd_parse_nul(env_set_nul, &set_items, &set_n) || !sd_parse_nul(env_unset_nul, &unset_items, &unset_n)) {
        goto fail;
    }
    if (unset_n > 0) {
        wunset = (wchar_t **)calloc(unset_n, sizeof(*wunset));
        if (!wunset) goto fail;
        for (size_t i = 0; i < unset_n; ++i) {
            if (!unset_items[i][0] || strchr(unset_items[i], '=')) goto fail;
            wunset[i] = sd_wide(unset_items[i]);
            if (!wunset[i]) goto fail;
        }
    }

    mine = GetEnvironmentStringsW();
    for (wchar_t *e = mine; e && *e; e += wcslen(e) + 1) {
        int special = (e[0] == L'=');
        const wchar_t *eq = wcschr(special ? e + 1 : e, L'=');
        size_t key_len = eq ? (size_t)(eq - e) : wcslen(e);
        if (!special) {
            int drop = 0;
            for (size_t i = 0; i < unset_n && !drop; ++i) {
                drop = sd_key_eq_ci(e, key_len, wunset[i], wcslen(wunset[i]));
            }
            if (drop) continue;
        }
        wchar_t *dup = _wcsdup(e);
        if (!dup) goto fail;
        if (!sd_env_push(&items, &len, &cap, dup, key_len, special)) {
            free(dup);
            goto fail;
        }
    }
    if (mine) { FreeEnvironmentStringsW(mine); mine = NULL; }

    for (size_t i = 0; i < set_n; ++i) {
        const char *eq8 = strchr(set_items[i], '=');
        if (!eq8 || eq8 == set_items[i]) goto fail;
        wchar_t *w = sd_wide(set_items[i]);
        if (!w) goto fail;
        const wchar_t *eq = wcschr(w, L'=');
        if (!eq || eq == w) { free(w); goto fail; }
        size_t key_len = (size_t)(eq - w);
        if (!sd_env_push(&items, &len, &cap, w, key_len, 0)) {
            free(w);
            goto fail;
        }
    }

    if (len > 1) qsort(items, len, sizeof(*items), sd_env_cmp);

    size_t total = 1;
    for (size_t i = 0; i < len; ++i) total += wcslen(items[i].entry) + 1;
    if (len == 0) total = 2;
    block = (wchar_t *)malloc(total * sizeof(wchar_t));
    if (!block) goto fail;
    size_t pos = 0;
    for (size_t i = 0; i < len; ++i) {
        size_t n = wcslen(items[i].entry) + 1;
        memcpy(block + pos, items[i].entry, n * sizeof(wchar_t));
        pos += n;
    }
    block[pos++] = L'\0';
    if (len == 0) block[pos++] = L'\0';

fail:
    if (mine) FreeEnvironmentStringsW(mine);
    for (size_t i = 0; i < len; ++i) free(items[i].entry);
    free(items);
    if (wunset) {
        for (size_t i = 0; i < unset_n; ++i) free(wunset[i]);
        free(wunset);
    }
    free(set_items);
    free(unset_items);
    return block;
}

static int sd_parse_nul_n(const char *nul_list, size_t count, const char ***out_items) {
    *out_items = NULL;
    if (count == 0) return 1;
    if (!nul_list) return 0;
    const char **items = (const char **)malloc(count * sizeof(*items));
    if (!items) return 0;
    const char *p = nul_list;
    for (size_t i = 0; i < count; ++i) {
        items[i] = p;
        p += strlen(p) + 1;
    }
    *out_items = items;
    return 1;
}

static wchar_t *sd_build_cmdline(const char *program, const char *argv_nul, int argc) {
    if (argc < 0) return NULL;
    const char **args = NULL;
    if (!sd_parse_nul_n(argv_nul, (size_t)argc, &args)) return NULL;
    char *line = NULL;
    size_t len = 0, cap = 0;
    wchar_t *wline = NULL;
    if (!sd_append_arg(&line, &len, &cap, program)) goto done;
    for (int i = 0; i < argc; ++i) {
        if (!sd_buf_append(&line, &len, &cap, " ", 1) || !sd_append_arg(&line, &len, &cap, args[i])) goto done;
    }
    wline = sd_wide(line);
done:
    free(line);
    free(args);
    return wline;
}

int upkeep_spawn_detached_to_log(const char *program,
                                 const char *argv_nul,
                                 int argc,
                                 const char *env_set_nul,
                                 const char *env_unset_nul,
                                 const char *log_path) {
    if (!program || !program[0] || !log_path || !log_path[0] || argc < 0) return -1;
    wchar_t *wprog = sd_wide(program);
    wchar_t *wlog = sd_wide(log_path);
    wchar_t *wline = sd_build_cmdline(program, argv_nul, argc);
    wchar_t *wenv = sd_build_env_block(env_set_nul, env_unset_nul);
    if (!wprog || !wlog || !wline || !wenv) {
        free(wprog);
        free(wlog);
        free(wline);
        free(wenv);
        return -1;
    }

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = (DWORD)sizeof(sa);
    sa.bInheritHandle = TRUE;

    /* Truncate/create with GENERIC_WRITE first (CREATE_ALWAYS requires FILE_WRITE_DATA on existing files),
     * then reopen with FILE_APPEND_DATA | SYNCHRONIZE + OPEN_ALWAYS so child stdout/stderr atomically append. */
    HANDLE trunc_h = CreateFileW(
        wlog,
        GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    if (trunc_h == INVALID_HANDLE_VALUE) {
        free(wprog);
        free(wlog);
        free(wline);
        free(wenv);
        return -1;
    }
    CloseHandle(trunc_h);

    HANDLE log_h = CreateFileW(
        wlog,
        FILE_APPEND_DATA | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        &sa,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    HANDLE nul_h = CreateFileW(
        L"NUL",
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        &sa,
        OPEN_EXISTING,
        0,
        NULL);
    if (log_h == INVALID_HANDLE_VALUE || nul_h == INVALID_HANDLE_VALUE) {
        if (log_h != INVALID_HANDLE_VALUE) CloseHandle(log_h);
        if (nul_h != INVALID_HANDLE_VALUE) CloseHandle(nul_h);
        free(wprog);
        free(wlog);
        free(wline);
        free(wenv);
        return -1;
    }

    SIZE_T attr_size = 0;
    (void)InitializeProcThreadAttributeList(NULL, 1, 0, &attr_size);
    LPPROC_THREAD_ATTRIBUTE_LIST attr_list = attr_size ? (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(attr_size) : NULL;
    HANDLE inherit_handles[2] = { nul_h, log_h };
    int attr_init = 0;
    if (attr_list && InitializeProcThreadAttributeList(attr_list, 1, 0, &attr_size)) {
        attr_init = 1;
        if (!UpdateProcThreadAttribute(
                attr_list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherit_handles,
                sizeof(inherit_handles),
                NULL,
                NULL)) {
            DeleteProcThreadAttributeList(attr_list);
            attr_init = 0;
        }
    }
    /* Fail closed: never leak station sockets or locks if handle allowlisting cannot be set up. */
    if (!attr_init) {
        free(attr_list);
        CloseHandle(log_h);
        CloseHandle(nul_h);
        free(wprog);
        free(wlog);
        free(wline);
        free(wenv);
        return -1;
    }

    STARTUPINFOEXW si;
    memset(&si, 0, sizeof(si));
    si.StartupInfo.cb = (DWORD)sizeof(STARTUPINFOEXW);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = nul_h;
    si.StartupInfo.hStdOutput = log_h;
    si.StartupInfo.hStdError = log_h;
    si.lpAttributeList = attr_list;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    DWORD flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB |
                  CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
    BOOL created = CreateProcessW(wprog, wline, NULL, NULL, TRUE, flags, wenv, NULL, &si.StartupInfo, &pi);
    if (!created && GetLastError() == ERROR_ACCESS_DENIED) {
        flags &= ~(DWORD)CREATE_BREAKAWAY_FROM_JOB;
        created = CreateProcessW(wprog, wline, NULL, NULL, TRUE, flags, wenv, NULL, &si.StartupInfo, &pi);
    }

    DeleteProcThreadAttributeList(attr_list);
    free(attr_list);
    CloseHandle(log_h);
    CloseHandle(nul_h);
    free(wprog);
    free(wlog);
    free(wline);
    free(wenv);

    if (!created) return -1;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
}

#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void *sd_reap_child(void *arg) {
    pid_t pid = (pid_t)(intptr_t)arg;
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    return NULL;
}

static int sd_parse_nul(const char *nul_list, const char ***out_items, size_t *out_count) {
    *out_items = NULL;
    *out_count = 0;
    if (!nul_list || !nul_list[0]) return 1;
    size_t cap = 16, count = 0;
    const char **items = (const char **)malloc(cap * sizeof(*items));
    if (!items) return 0;
    for (const char *p = nul_list; *p; p += strlen(p) + 1) {
        if (count == cap) {
            cap *= 2;
            const char **grown = (const char **)realloc(items, cap * sizeof(*items));
            if (!grown) {
                free(items);
                return 0;
            }
            items = grown;
        }
        items[count++] = p;
    }
    *out_items = items;
    *out_count = count;
    return 1;
}

static int sd_parse_nul_n(const char *nul_list, size_t count, const char ***out_items) {
    *out_items = NULL;
    if (count == 0) return 1;
    if (!nul_list) return 0;
    const char **items = (const char **)malloc(count * sizeof(*items));
    if (!items) return 0;
    const char *p = nul_list;
    for (size_t i = 0; i < count; ++i) {
        items[i] = p;
        p += strlen(p) + 1;
    }
    *out_items = items;
    return 1;
}

static int sd_entry_matches_key(const char *entry, const char *key, size_t key_len) {
    return strncmp(entry, key, key_len) == 0 && entry[key_len] == '=';
}

static int sd_env_list_push(char ***envp, size_t *len, size_t *cap, const char *entry, size_t key_len) {
    for (size_t i = 0; i < *len; ++i) {
        if (sd_entry_matches_key((*envp)[i], entry, key_len)) {
            (*envp)[i] = (char *)entry;
            return 1;
        }
    }
    if (*len + 1 >= *cap) {
        size_t next = *cap ? *cap * 2 : 32;
        char **grown = (char **)realloc(*envp, next * sizeof(*grown));
        if (!grown) return 0;
        *envp = grown;
        *cap = next;
    }
    (*envp)[(*len)++] = (char *)entry;
    (*envp)[*len] = NULL;
    return 1;
}

int upkeep_spawn_detached_to_log(const char *program,
                                 const char *argv_nul,
                                 int argc_in,
                                 const char *env_set_nul,
                                 const char *env_unset_nul,
                                 const char *log_path) {
    if (!program || !program[0] || !log_path || !log_path[0] || argc_in < 0) return -1;

    const char **args = NULL, **set_items = NULL, **unset_items = NULL;
    size_t argc = (size_t)argc_in, set_n = 0, unset_n = 0;
    char **argv = NULL;
    char **envp = NULL;
    size_t env_len = 0, env_cap = 0;
    int log_fd = -1;
    int rc = -1;
    int fa_init = 0, attr_init = 0;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;

    if (!sd_parse_nul_n(argv_nul, argc, &args) ||
        !sd_parse_nul(env_set_nul, &set_items, &set_n) ||
        !sd_parse_nul(env_unset_nul, &unset_items, &unset_n)) {
        goto done;
    }
    for (size_t i = 0; i < unset_n; ++i) {
        if (!unset_items[i][0] || strchr(unset_items[i], '=')) goto done;
    }
    for (size_t i = 0; i < set_n; ++i) {
        const char *eq = strchr(set_items[i], '=');
        if (!eq || eq == set_items[i]) goto done;
    }

    argv = (char **)calloc(argc + 2, sizeof(*argv));
    if (!argv) goto done;
    argv[0] = (char *)program;
    for (size_t i = 0; i < argc; ++i) argv[i + 1] = (char *)args[i];
    argv[argc + 1] = NULL;

    for (char **e = environ; e && *e; ++e) {
        const char *eq = strchr(*e, '=');
        size_t klen = eq ? (size_t)(eq - *e) : strlen(*e);
        int drop = 0;
        for (size_t i = 0; i < unset_n && !drop; ++i) {
            if (strlen(unset_items[i]) == klen && strncmp(*e, unset_items[i], klen) == 0) drop = 1;
        }
        if (drop) continue;
        if (!sd_env_list_push(&envp, &env_len, &env_cap, *e, klen)) goto done;
    }
    for (size_t i = 0; i < set_n; ++i) {
        const char *eq = strchr(set_items[i], '=');
        size_t klen = (size_t)(eq - set_items[i]);
        if (!sd_env_list_push(&envp, &env_len, &env_cap, set_items[i], klen)) goto done;
    }
    if (!envp) {
        envp = (char **)calloc(1, sizeof(*envp));
        if (!envp) goto done;
    }

    log_fd = open(log_path, O_WRONLY | O_CREAT | O_TRUNC | O_APPEND | O_CLOEXEC, 0644);
    if (log_fd < 0) goto done;
    /* Keep log_fd >= 3 so addopen(0, "/dev/null") and adddup2(log_fd, 1/2) never clobber it. */
    if (log_fd < 3) {
        int moved = fcntl(log_fd, F_DUPFD_CLOEXEC, 3);
        int saved = errno;
        close(log_fd);
        errno = saved;
        if (moved < 0) {
            log_fd = -1;
            goto done;
        }
        log_fd = moved;
    }

    if (posix_spawn_file_actions_init(&fa) != 0) goto done;
    fa_init = 1;
    if (posix_spawnattr_init(&attr) != 0) goto done;
    attr_init = 1;

#ifdef POSIX_SPAWN_SETSID
    short spawn_flags = POSIX_SPAWN_SETSID;
#else
    short spawn_flags = POSIX_SPAWN_SETPGROUP;
#endif
#ifdef __APPLE__
    spawn_flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif

    if (posix_spawn_file_actions_addopen(&fa, STDIN_FILENO, "/dev/null", O_RDONLY, 0) != 0 ||
        posix_spawn_file_actions_adddup2(&fa, log_fd, STDOUT_FILENO) != 0 ||
        posix_spawn_file_actions_adddup2(&fa, log_fd, STDERR_FILENO) != 0 ||
        posix_spawnattr_setflags(&attr, spawn_flags) != 0
#ifndef POSIX_SPAWN_SETSID
        || posix_spawnattr_setpgroup(&attr, 0) != 0
#endif
    ) {
        goto done;
    }

    pid_t pid = 0;
    if (posix_spawnp(&pid, program, &fa, &attr, argv, envp) == 0) {
        rc = 0;
        /* Reap in a detached thread so a still-running station leaves no zombie;
           if the station exits first, init adopts and reaps the detached child. */
        pthread_t reaper;
        pthread_attr_t r_attr;
        if (pthread_attr_init(&r_attr) == 0) {
            if (pthread_attr_setdetachstate(&r_attr, PTHREAD_CREATE_DETACHED) == 0) {
                (void)pthread_create(&reaper, &r_attr, sd_reap_child, (void *)(intptr_t)pid);
            }
            (void)pthread_attr_destroy(&r_attr);
        }
    }

done:
    if (attr_init) posix_spawnattr_destroy(&attr);
    if (fa_init) posix_spawn_file_actions_destroy(&fa);
    if (log_fd >= 0) close(log_fd);
    free(envp);
    free(argv);
    free(args);
    free(set_items);
    free(unset_items);
    return rc;
}
#endif
