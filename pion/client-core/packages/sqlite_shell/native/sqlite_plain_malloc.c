// Tests only: SQLite keeps no count of the memory it holds. The count is one for the whole process, under one lock taken
// at each allocation, and nothing the client core's tests run reads it (the station turns it off as it starts too:
// `sqlite_ffi::disable_memstatus`). Set before the process's first open, after which SQLite refuses it.
#include <sqlite3.h>
#include <stdlib.h>

__attribute__((constructor)) static void sqlite_plain_malloc(void) {
    if (sqlite3_config(SQLITE_CONFIG_MEMSTATUS, 0) != SQLITE_OK) abort();
}
