/* Physical SQLite write-amplification and cold read meter for `core_gate perf` (`perf_phys.pion`).
 * Opens a real file-backed SQLite connection with the same PRAGMAs as `pion/client-core/packages/sql_native/src/sql_native.pion`
 * and exposes `SQLITE_DBSTATUS_CACHE_WRITE` (`dirty_pages`), `sqlite3_commit_hook` (`commits`) and, through a VFS of its
 * own (`phys_meter_vfs`), what the main database file is asked to read (`read_ops`, `read_bytes`).
 *
 * The VFS counts what `SQLITE_DBSTATUS_CACHE_MISS` cannot: a SQLite built with `SQLITE_DIRECT_OVERFLOW_READ` (the
 * default, the system's too) reads overflow pages kept in the database file straight off it, past the pager, so a scan
 * of every 24 KB record misses the cache no more than a read of its keys. It is never the default VFS, delegates every
 * call to the one beneath (the WAL's shared memory with it), and offers no `xFetch`, so a memory map never reads past
 * it either. */

#include <pthread.h>
#include <sqlite3.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define PHYS_OPEN_RW_CREATE_NOMUTEX (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX)
#define PHYS_DBSTATUS_CACHE_MISS SQLITE_DBSTATUS_CACHE_MISS
#define PHYS_DBSTATUS_CACHE_WRITE SQLITE_DBSTATUS_CACHE_WRITE
#define PHYS_SQLITE_TRANSIENT SQLITE_TRANSIENT
#define PHYS_VFS_NAME "phys_meter_vfs"

/* A file opened through `phys_meter_vfs`: the file beneath follows it in the same allocation (`real`). */
typedef struct {
  sqlite3_file base;
  sqlite3_file *real;
  int main_db;
  int64_t read_ops;
  int64_t read_bytes;
} phys_file_t;

static sqlite3_vfs *phys_below(sqlite3_vfs *vfs) { return (sqlite3_vfs *)vfs->pAppData; }
static sqlite3_file *phys_real(sqlite3_file *f) { return ((phys_file_t *)f)->real; }

static int phys_io_close(sqlite3_file *f) {
  sqlite3_file *r = phys_real(f);
  return r->pMethods != NULL ? r->pMethods->xClose(r) : SQLITE_OK;
}
static int phys_io_read(sqlite3_file *f, void *buf, int amt, sqlite3_int64 off) {
  phys_file_t *p = (phys_file_t *)f;
  if (p->main_db) {
    p->read_ops += 1;
    p->read_bytes += amt;
  }
  return p->real->pMethods->xRead(p->real, buf, amt, off);
}
static int phys_io_write(sqlite3_file *f, const void *buf, int amt, sqlite3_int64 off) {
  return phys_real(f)->pMethods->xWrite(phys_real(f), buf, amt, off);
}
static int phys_io_truncate(sqlite3_file *f, sqlite3_int64 size) { return phys_real(f)->pMethods->xTruncate(phys_real(f), size); }
static int phys_io_sync(sqlite3_file *f, int flags) { return phys_real(f)->pMethods->xSync(phys_real(f), flags); }
static int phys_io_size(sqlite3_file *f, sqlite3_int64 *size) { return phys_real(f)->pMethods->xFileSize(phys_real(f), size); }
static int phys_io_lock(sqlite3_file *f, int lock) { return phys_real(f)->pMethods->xLock(phys_real(f), lock); }
static int phys_io_unlock(sqlite3_file *f, int lock) { return phys_real(f)->pMethods->xUnlock(phys_real(f), lock); }
static int phys_io_reserved(sqlite3_file *f, int *out) { return phys_real(f)->pMethods->xCheckReservedLock(phys_real(f), out); }
static int phys_io_control(sqlite3_file *f, int op, void *arg) { return phys_real(f)->pMethods->xFileControl(phys_real(f), op, arg); }
static int phys_io_sector(sqlite3_file *f) { return phys_real(f)->pMethods->xSectorSize(phys_real(f)); }
static int phys_io_device(sqlite3_file *f) { return phys_real(f)->pMethods->xDeviceCharacteristics(phys_real(f)); }
static int phys_io_shm_map(sqlite3_file *f, int pg, int pgsz, int extend, void volatile **out) {
  return phys_real(f)->pMethods->xShmMap(phys_real(f), pg, pgsz, extend, out);
}
static int phys_io_shm_lock(sqlite3_file *f, int offset, int n, int flags) {
  return phys_real(f)->pMethods->xShmLock(phys_real(f), offset, n, flags);
}
static void phys_io_shm_barrier(sqlite3_file *f) { phys_real(f)->pMethods->xShmBarrier(phys_real(f)); }
static int phys_io_shm_unmap(sqlite3_file *f, int del) { return phys_real(f)->pMethods->xShmUnmap(phys_real(f), del); }

/* (version 2: the shared memory a WAL needs, never `xFetch`/`xUnfetch`) */
static const sqlite3_io_methods phys_io_v1 = {
    1, phys_io_close, phys_io_read, phys_io_write, phys_io_truncate, phys_io_sync, phys_io_size, phys_io_lock,
    phys_io_unlock, phys_io_reserved, phys_io_control, phys_io_sector, phys_io_device,
    NULL, NULL, NULL, NULL, NULL, NULL};
static const sqlite3_io_methods phys_io_v2 = {
    2, phys_io_close, phys_io_read, phys_io_write, phys_io_truncate, phys_io_sync, phys_io_size, phys_io_lock,
    phys_io_unlock, phys_io_reserved, phys_io_control, phys_io_sector, phys_io_device,
    phys_io_shm_map, phys_io_shm_lock, phys_io_shm_barrier, phys_io_shm_unmap, NULL, NULL};

static int phys_vfs_open(sqlite3_vfs *vfs, const char *name, sqlite3_file *f, int flags, int *out_flags) {
  phys_file_t *p = (phys_file_t *)f;
  memset(p, 0, sizeof(phys_file_t));
  p->real = (sqlite3_file *)(p + 1);
  p->main_db = (flags & SQLITE_OPEN_MAIN_DB) != 0;
  int rc = phys_below(vfs)->xOpen(phys_below(vfs), name, p->real, flags, out_flags);
  if (p->real->pMethods == NULL) {
    /* (nothing opened beneath: SQLite calls no `xClose` on a file whose methods are none) */
    p->base.pMethods = NULL;
    return rc != SQLITE_OK ? rc : SQLITE_CANTOPEN;
  }
  /* (the shared memory a WAL asks only where the file beneath has it) */
  const sqlite3_io_methods *m = p->real->pMethods;
  p->base.pMethods = m->iVersion >= 2 && m->xShmMap != NULL && m->xShmLock != NULL && m->xShmBarrier != NULL && m->xShmUnmap != NULL
                         ? &phys_io_v2
                         : &phys_io_v1;
  return rc;
}
static int phys_vfs_delete(sqlite3_vfs *vfs, const char *name, int sync) { return phys_below(vfs)->xDelete(phys_below(vfs), name, sync); }
static int phys_vfs_access(sqlite3_vfs *vfs, const char *name, int flags, int *out) {
  return phys_below(vfs)->xAccess(phys_below(vfs), name, flags, out);
}
static int phys_vfs_full(sqlite3_vfs *vfs, const char *name, int n, char *out) {
  return phys_below(vfs)->xFullPathname(phys_below(vfs), name, n, out);
}
static void *phys_vfs_dlopen(sqlite3_vfs *vfs, const char *name) { return phys_below(vfs)->xDlOpen(phys_below(vfs), name); }
static void phys_vfs_dlerror(sqlite3_vfs *vfs, int n, char *out) { phys_below(vfs)->xDlError(phys_below(vfs), n, out); }
static void (*phys_vfs_dlsym(sqlite3_vfs *vfs, void *h, const char *sym))(void) { return phys_below(vfs)->xDlSym(phys_below(vfs), h, sym); }
static void phys_vfs_dlclose(sqlite3_vfs *vfs, void *h) { phys_below(vfs)->xDlClose(phys_below(vfs), h); }
static int phys_vfs_random(sqlite3_vfs *vfs, int n, char *out) { return phys_below(vfs)->xRandomness(phys_below(vfs), n, out); }
static int phys_vfs_sleep(sqlite3_vfs *vfs, int us) { return phys_below(vfs)->xSleep(phys_below(vfs), us); }
static int phys_vfs_time(sqlite3_vfs *vfs, double *out) { return phys_below(vfs)->xCurrentTime(phys_below(vfs), out); }
static int phys_vfs_last_error(sqlite3_vfs *vfs, int n, char *out) {
  return phys_below(vfs)->xGetLastError != NULL ? phys_below(vfs)->xGetLastError(phys_below(vfs), n, out) : 0;
}
static int phys_vfs_time64(sqlite3_vfs *vfs, sqlite3_int64 *out) {
  sqlite3_vfs *b = phys_below(vfs);
  if (b->iVersion >= 2 && b->xCurrentTimeInt64 != NULL) return b->xCurrentTimeInt64(b, out);
  double now = 0.0;
  int rc = b->xCurrentTime(b, &now);
  *out = (sqlite3_int64)(now * 86400000.0);
  return rc;
}

static sqlite3_vfs phys_vfs;
static pthread_once_t phys_vfs_once = PTHREAD_ONCE_INIT;
static int phys_vfs_ready = 0;

/* (once a process, whatever opens at once: `phys_vfs_name`) */
static void phys_vfs_register(void) {
  sqlite3_vfs *below = sqlite3_vfs_find(NULL);
  if (below == NULL) return;
  memset(&phys_vfs, 0, sizeof(phys_vfs));
  phys_vfs.iVersion = 2;
  phys_vfs.szOsFile = (int)sizeof(phys_file_t) + below->szOsFile;
  phys_vfs.mxPathname = below->mxPathname;
  phys_vfs.zName = PHYS_VFS_NAME;
  phys_vfs.pAppData = below;
  phys_vfs.xOpen = phys_vfs_open;
  phys_vfs.xDelete = phys_vfs_delete;
  phys_vfs.xAccess = phys_vfs_access;
  phys_vfs.xFullPathname = phys_vfs_full;
  /* (extensions loaded only where the VFS beneath loads them) */
  if (below->xDlOpen != NULL && below->xDlError != NULL && below->xDlSym != NULL && below->xDlClose != NULL) {
    phys_vfs.xDlOpen = phys_vfs_dlopen;
    phys_vfs.xDlError = phys_vfs_dlerror;
    phys_vfs.xDlSym = phys_vfs_dlsym;
    phys_vfs.xDlClose = phys_vfs_dlclose;
  }
  phys_vfs.xRandomness = phys_vfs_random;
  phys_vfs.xSleep = phys_vfs_sleep;
  phys_vfs.xCurrentTime = phys_vfs_time;
  phys_vfs.xGetLastError = phys_vfs_last_error;
  phys_vfs.xCurrentTimeInt64 = phys_vfs_time64;
  phys_vfs_ready = sqlite3_vfs_register(&phys_vfs, 0) == SQLITE_OK;
}

/* `phys_meter_vfs` registered once beside the default VFS (never made the default), or NULL where it could not be. */
static const char *phys_vfs_name(void) {
  if (pthread_once(&phys_vfs_once, phys_vfs_register) != 0) return NULL;
  return phys_vfs_ready ? PHYS_VFS_NAME : NULL;
}

/* The text the first row of `sql` says in its first column is `want` (case aside). */
static int phys_says(sqlite3 *db, const char *sql, const char *want) {
  sqlite3_stmt *st = NULL;
  int ok = 0;
  if (sqlite3_prepare_v2(db, sql, -1, &st, NULL) == SQLITE_OK && sqlite3_step(st) == SQLITE_ROW) {
    const unsigned char *got = sqlite3_column_text(st, 0);
    ok = got != NULL && sqlite3_stricmp((const char *)got, want) == 0;
  }
  sqlite3_finalize(st);
  return ok;
}

typedef struct {
  sqlite3 *db;
  int64_t commits;
  int64_t base_cache_write;
  int64_t base_cache_miss;
  phys_file_t *main_file;
  int64_t base_read_ops;
  int64_t base_read_bytes;
} phys_db_t;

static int phys_on_commit(void *ctx) {
  int64_t *commits = (int64_t *)ctx;
  if (commits != NULL) {
    *commits += 1;
  }
  return 0;
}

static int64_t phys_db_status_cur(sqlite3 *db, int op) {
  int cur = 0;
  int hi = 0;
  if (db == NULL) {
    return 0;
  }
  sqlite3_db_status(db, op, &cur, &hi, 0);
  return (int64_t)cur;
}

void *phys_sql_open(const char *path) {
  phys_db_t *p = (phys_db_t *)calloc(1, sizeof(phys_db_t));
  if (p == NULL) {
    return NULL;
  }
  const char *vfs = phys_vfs_name();
  int qpsg = 0; /* (the planner stability guarantee, as every app's connection has it) */
  if (vfs == NULL || sqlite3_open_v2(path, &p->db, PHYS_OPEN_RW_CREATE_NOMUTEX, vfs) != 0 ||
      sqlite3_db_config(p->db, SQLITE_DBCONFIG_ENABLE_QPSG, 1, &qpsg) != SQLITE_OK || qpsg != 1) {
    if (p->db != NULL) {
      sqlite3_close_v2(p->db);
    }
    free(p);
    return NULL;
  }
  sqlite3_busy_timeout(p->db, 5000);
  /* Match pion/client-core/packages/sql_native/src/sql_native.pion safety PRAGMAs, on 4 KiB pages whatever a platform's
   * SQLite makes by default (what is read and written is counted in them), the database in WAL or not opened at all. */
  int rc = sqlite3_exec(
      p->db,
      "PRAGMA page_size = 4096;"
      "PRAGMA journal_mode = WAL;"
      "PRAGMA synchronous = NORMAL;"
      "PRAGMA cache_size = -16384;"
      "PRAGMA wal_autocheckpoint = 4000;"
      "PRAGMA journal_size_limit = 33554432;"
      "PRAGMA temp_store = MEMORY;",
      NULL, NULL, NULL);
  if (rc != SQLITE_OK || !phys_says(p->db, "PRAGMA journal_mode", "wal") || !phys_says(p->db, "PRAGMA page_size", "4096")) {
    sqlite3_close_v2(p->db);
    free(p);
    return NULL;
  }
  sqlite3_commit_hook(p->db, phys_on_commit, &p->commits);
  p->commits = 0;
  p->base_cache_write = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_WRITE);
  p->base_cache_miss = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_MISS);
  /* (this connection's own main file, as SQLite hands it back: what it reads is counted apart from any other's) */
  sqlite3_file *f = NULL;
  if (sqlite3_file_control(p->db, "main", SQLITE_FCNTL_FILE_POINTER, &f) == SQLITE_OK && f != NULL &&
      (f->pMethods == &phys_io_v1 || f->pMethods == &phys_io_v2)) {
    p->main_file = (phys_file_t *)f;
  }
  p->base_read_ops = p->main_file != NULL ? p->main_file->read_ops : 0;
  p->base_read_bytes = p->main_file != NULL ? p->main_file->read_bytes : 0;
  return p;
}

void phys_sql_close(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL) {
    return;
  }
  if (p->db != NULL) {
    sqlite3_commit_hook(p->db, NULL, NULL);
    sqlite3_close_v2(p->db);
    p->db = NULL;
  }
  free(p);
}

void phys_sql_meter_reset(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return;
  }
  p->commits = 0;
  p->base_cache_write = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_WRITE);
  p->base_cache_miss = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_MISS);
  p->base_read_ops = p->main_file != NULL ? p->main_file->read_ops : 0;
  p->base_read_bytes = p->main_file != NULL ? p->main_file->read_bytes : 0;
}

/* Every frame of the WAL put in the database file and the WAL emptied (`SQLITE_CHECKPOINT_TRUNCATE`): 0, else SQLite's
 * error, or 1 where a frame is left (a reader held it). */
int phys_sql_checkpoint_truncate(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) return SQLITE_MISUSE;
  int log = -1;
  int done = -1;
  int rc = sqlite3_wal_checkpoint_v2(p->db, "main", SQLITE_CHECKPOINT_TRUNCATE, &log, &done);
  if (rc != SQLITE_OK) return rc;
  return log == 0 && done == 0 ? 0 : 1;
}

/* What the main database file was asked to read since the meter was reset: `xRead` calls, or -1 where this connection's
 * file is not `phys_meter_vfs`'s (a reader takes that as unmeasured, never as none). */
int64_t phys_sql_read_ops(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->main_file == NULL) return -1;
  return p->main_file->read_ops - p->base_read_ops;
}

/* The bytes of those reads. */
int64_t phys_sql_read_bytes(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->main_file == NULL) return -1;
  return p->main_file->read_bytes - p->base_read_bytes;
}

int64_t phys_sql_dirty_pages(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 0;
  }
  int64_t cur = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_WRITE);
  return cur >= p->base_cache_write ? (cur - p->base_cache_write) : 0;
}

int64_t phys_sql_cache_misses(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 0;
  }
  int64_t cur = phys_db_status_cur(p->db, PHYS_DBSTATUS_CACHE_MISS);
  return cur >= p->base_cache_miss ? (cur - p->base_cache_miss) : 0;
}

int64_t phys_sql_commits(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL) {
    return 0;
  }
  return p->commits;
}

int phys_sql_exec(void *handle, const char *sql) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 21;
  }
  return sqlite3_exec(p->db, sql, NULL, NULL, NULL);
}

int phys_sql_changes(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 0;
  }
  return sqlite3_changes(p->db);
}

int phys_sql_autocommit(void *handle) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    return 1;
  }
  return sqlite3_get_autocommit(p->db);
}

void *phys_sql_errmsg(void *handle, int64_t *out_len) {
  phys_db_t *p = (phys_db_t *)handle;
  const char *msg = (p != NULL && p->db != NULL) ? sqlite3_errmsg(p->db) : "closed";
  if (msg == NULL) {
    msg = "";
  }
  size_t n = strlen(msg);
  char *copy = (char *)malloc(n + 1);
  if (copy == NULL) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  memcpy(copy, msg, n + 1);
  if (out_len != NULL) {
    *out_len = (int64_t)n;
  }
  return copy;
}

void *phys_sql_prepare(void *handle, const char *sql, int sql_len, int64_t *out_rc) {
  phys_db_t *p = (phys_db_t *)handle;
  if (p == NULL || p->db == NULL) {
    if (out_rc != NULL) {
      *out_rc = 21;
    }
    return NULL;
  }
  sqlite3_stmt *stmt = NULL;
  int rc = sqlite3_prepare_v2(p->db, sql, sql_len, &stmt, NULL);
  if (out_rc != NULL) {
    *out_rc = (int64_t)rc;
  }
  return stmt;
}

int phys_sql_finalize(void *stmt) {
  return stmt != NULL ? sqlite3_finalize((sqlite3_stmt *)stmt) : 0;
}

int phys_sql_reset(void *stmt) {
  return stmt != NULL ? sqlite3_reset((sqlite3_stmt *)stmt) : 0;
}

int64_t phys_sql_take_steps(void *stmt) {
  return stmt != NULL ? (int64_t)sqlite3_stmt_status((sqlite3_stmt *)stmt, SQLITE_STMTSTATUS_VM_STEP, 1) : 0;
}

int phys_sql_clear_bindings(void *stmt) {
  return stmt != NULL ? sqlite3_clear_bindings((sqlite3_stmt *)stmt) : 0;
}

int phys_sql_step(void *stmt) {
  return stmt != NULL ? sqlite3_step((sqlite3_stmt *)stmt) : 21;
}

int phys_sql_bind_null(void *stmt, int idx) {
  return sqlite3_bind_null((sqlite3_stmt *)stmt, idx);
}

int phys_sql_bind_int64(void *stmt, int idx, int64_t val) {
  return sqlite3_bind_int64((sqlite3_stmt *)stmt, idx, val);
}

int phys_sql_bind_double(void *stmt, int idx, double val) {
  return sqlite3_bind_double((sqlite3_stmt *)stmt, idx, val);
}

int phys_sql_bind_text(void *stmt, int idx, const char *data, int len) {
  /* (an empty string's bytes may come as no pointer at all: SQLite binds a NULL pointer as SQL NULL, never '') */
  return sqlite3_bind_text((sqlite3_stmt *)stmt, idx, data != NULL ? data : "", len, PHYS_SQLITE_TRANSIENT);
}

int phys_sql_bind_blob(void *stmt, int idx, const void *data, int len) {
  /* (an empty blob as no pointer is bound as SQL NULL too: a zero-length blob is meant) */
  return sqlite3_bind_blob((sqlite3_stmt *)stmt, idx, data != NULL ? data : (const void *)"", len, PHYS_SQLITE_TRANSIENT);
}

int phys_sql_column_count(void *stmt) {
  return sqlite3_column_count((sqlite3_stmt *)stmt);
}

int phys_sql_column_type(void *stmt, int idx) {
  return sqlite3_column_type((sqlite3_stmt *)stmt, idx);
}

int64_t phys_sql_column_int64(void *stmt, int idx) {
  return sqlite3_column_int64((sqlite3_stmt *)stmt, idx);
}

double phys_sql_column_double(void *stmt, int idx) {
  return sqlite3_column_double((sqlite3_stmt *)stmt, idx);
}

void *phys_sql_column_text(void *stmt, int idx, int64_t *out_len) {
  const unsigned char *txt = sqlite3_column_text((sqlite3_stmt *)stmt, idx);
  int n = sqlite3_column_bytes((sqlite3_stmt *)stmt, idx);
  if (txt == NULL || n <= 0) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  void *copy = malloc((size_t)n);
  if (copy == NULL) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  memcpy(copy, txt, (size_t)n);
  if (out_len != NULL) {
    *out_len = (int64_t)n;
  }
  return copy;
}

void *phys_sql_column_blob(void *stmt, int idx, int64_t *out_len) {
  const void *blob = sqlite3_column_blob((sqlite3_stmt *)stmt, idx);
  int n = sqlite3_column_bytes((sqlite3_stmt *)stmt, idx);
  if (blob == NULL || n <= 0) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  void *copy = malloc((size_t)n);
  if (copy == NULL) {
    if (out_len != NULL) {
      *out_len = 0;
    }
    return NULL;
  }
  memcpy(copy, blob, (size_t)n);
  if (out_len != NULL) {
    *out_len = (int64_t)n;
  }
  return copy;
}

void phys_sql_free(void *ptr) {
  free(ptr);
}
