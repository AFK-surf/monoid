// Use the Station reader's native event queue and shell ABI on the search
// thread. The host passes the installed shell library path at startup.
#include <dlfcn.h>
#include <pthread.h>
#define sf_shell_start upkeep_sf_start
#define sf_shell_stop upkeep_sf_stop
#define sf_shell_call upkeep_sf_call
#define sf_shell_call_sync upkeep_sf_sync
#define sf_free upkeep_sf_free
#define sth_write_stdout upkeep_reader_stdout
#include "../../../station/packages/host_shim/native/station_host.c"
#undef sth_write_stdout

static pthread_mutex_t search_owner = PTHREAD_MUTEX_INITIALIZER;
static void *library;
static __typeof__(&upkeep_sf_start) provider_start;
static __typeof__(&upkeep_sf_stop) provider_stop;
static __typeof__(&upkeep_sf_call) provider_call;
static __typeof__(&upkeep_sf_sync) provider_sync;
static __typeof__(&upkeep_sf_free) provider_free;
static _Thread_local int notices = -1;

void *upkeep_sf_start(const char *dir, sf_complete complete, void *ctx) {
    return provider_start(dir,complete,ctx);
}
void upkeep_sf_stop(void *shell) { provider_stop(shell); }
void upkeep_sf_call(const void *sh,uint64_t id,const char *op,const uint8_t *json,
                    size_t n,const uint8_t *bytes,size_t len,uint8_t has) {
    provider_call(sh,id,op,json,n,bytes,len,has);
}
uint8_t *upkeep_sf_sync(const void *sh,const char *op,const uint8_t *json,size_t n,size_t *len) {
    return provider_sync(sh,op,json,n,len);
}
void upkeep_sf_free(uint8_t *ptr,size_t n) { provider_free(ptr,n); }

// The legacy line emitter has exactly two index notifications. Translate
// them at the reader boundary while this thread owns an in-process query.
int32_t sth_write_stdout(const uint8_t *data,int64_t len) {
    if (notices < 0) return upkeep_reader_stdout(data,len);
    const char scope[]="{\"scopePending\":true}\n";
    const char sessions[]="{\"sessionListPending\":true}\n";
    if (len == sizeof(scope)-1 && !memcmp(data,scope,len)) notices |= 1;
    else if (len == sizeof(sessions)-1 && !memcmp(data,sessions,len)) notices |= 2;
    else return 0;
    return 1;
}

int upkeep_search_open(const char *path,const char *dir) {
    if (!path || path[0] != '/' || pthread_mutex_trylock(&search_owner)) return 0;
    library = dlopen(path, RTLD_NOW | RTLD_LOCAL | RTLD_NODELETE);
    if (!library) goto fail;
#define LOAD(slot, name) if (!(slot = dlsym(library,name))) goto fail
    LOAD(provider_start,"sf_shell_start");
    LOAD(provider_stop,"sf_shell_stop");
    LOAD(provider_call,"sf_shell_call");
    LOAD(provider_sync,"sf_shell_call_sync");
    LOAD(provider_free,"sf_free");
#undef LOAD
    if (!sth_start(dir,0)) goto fail;
    notices=0;
    return 1;
fail:
    if (library) dlclose(library);
    library=NULL;
    pthread_mutex_unlock(&search_owner);
    return 0;
}

int upkeep_search_signals(void) {
    int flags=notices;
    notices=0;
    return flags;
}
void upkeep_search_close(void) {
    sth_stop();
    notices=-1;
    dlclose(library);
    library=NULL;
    pthread_mutex_unlock(&search_owner);
}
