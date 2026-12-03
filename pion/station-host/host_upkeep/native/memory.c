// procfs files report zero length. Read them as streams.
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <fcntl.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#ifdef __APPLE__
#include <ifaddrs.h>
#include <mach/mach.h>
#include <net/if.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#endif

static FILE *open_ro_cloexec(const char *path) {
    if (!path || !path[0]) return NULL;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return NULL;
    FILE *f = fdopen(fd, "r");
    if (!f) close(fd);
    return f;
}

void upkeep_read_memory(const char *meminfo, const char *psi, int64_t *avail,
                        int64_t *total, double *full, double *some, double *anon_share) {
    char line[512];
    *avail = *total = -1;
    *full = *some = *anon_share = -1;
    int64_t anon = -1, shmem = 0, swap = -1;
    FILE *f = open_ro_cloexec(meminfo);
    if (f) {
        while (fgets(line, sizeof line, f)) {
            long long n;
            if (sscanf(line, "MemAvailable: %lld kB", &n) == 1) *avail = n;
            if (sscanf(line, "AnonPages: %lld kB", &n) == 1) anon = n;
            if (sscanf(line, "Shmem: %lld kB", &n) == 1) shmem = n;
            if (sscanf(line, "SwapTotal: %lld kB", &n) == 1) swap = n;
            if (sscanf(line, "MemTotal: %lld kB", &n) == 1) *total = n;
        }
        fclose(f);
    }
#ifdef __APPLE__
    else if (meminfo && strcmp(meminfo, "/proc/meminfo") == 0) {
        uint64_t hw_total = 0;
        size_t sz = sizeof(hw_total);
        vm_statistics64_data_t vm;
        mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
        if (sysctlbyname("hw.memsize", &hw_total, &sz, NULL, 0) == 0 && hw_total > 0) {
            mach_port_t host = mach_host_self();
            kern_return_t kr = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count);
            mach_port_deallocate(mach_task_self(), host);
            if (kr == KERN_SUCCESS) {
                int64_t used_pages = (int64_t)vm.internal_page_count - (int64_t)vm.purgeable_count
                                   + (int64_t)vm.wire_count + (int64_t)vm.compressor_page_count;
                if (used_pages < 0) used_pages = 0;
                uint64_t used_b = (uint64_t)used_pages * (uint64_t)vm_page_size;
                if (used_b > hw_total) used_b = hw_total;
                *total = (int64_t)(hw_total / 1024ULL);
                *avail = (int64_t)((hw_total - used_b) / 1024ULL);
            }
        }
    }
#endif
    if (swap == 0 && *total > 0 && anon >= 0)
        *anon_share = ((double)anon + (shmem > 0 ? shmem : 0)) / *total;
    f = open_ro_cloexec(psi);
    if (f) {
        while (fgets(line, sizeof line, f)) {
            if (sscanf(line, "full avg10=%lf", full) == 1) continue;
            (void)sscanf(line, "some avg10=%lf", some);
        }
        fclose(f);
    }
}

// The bytes this machine took in and sent out on its networks so far, every interface but its loopback summed (the
// resources' looks, process_watch.pion): macOS's link-level `if_data`, Linux's /proc/net/dev. 0 where read, -1 not.
int upkeep_net_bytes(double *in, double *out) {
    double rx = 0, tx = 0;
#ifdef __APPLE__
    struct ifaddrs *list = NULL;
    if (getifaddrs(&list) != 0) return -1;
    for (struct ifaddrs *a = list; a != NULL; a = a->ifa_next) {
        if (a->ifa_addr == NULL || a->ifa_addr->sa_family != AF_LINK || a->ifa_data == NULL) continue;
        if ((a->ifa_flags & IFF_LOOPBACK) != 0) continue;
        const struct if_data *d = (const struct if_data *)a->ifa_data;
        rx += (double)d->ifi_ibytes;
        tx += (double)d->ifi_obytes;
    }
    freeifaddrs(list);
#else
    FILE *f = open_ro_cloexec("/proc/net/dev");
    if (!f) return -1;
    char line[512];
    int n = 0;
    while (fgets(line, sizeof line, f)) {
        // (two lines of heads, then `name: rx_bytes packets errs drop fifo frame compressed multicast tx_bytes ...`)
        if (++n <= 2) continue;
        char *colon = strchr(line, ':');
        if (!colon) continue;
        *colon = '\0';
        char *name = line;
        while (*name == ' ') name++;
        if (strcmp(name, "lo") == 0) continue;
        unsigned long long r = 0, t = 0, skip = 0;
        if (sscanf(colon + 1, "%llu %llu %llu %llu %llu %llu %llu %llu %llu", &r, &skip, &skip, &skip, &skip, &skip, &skip, &skip, &t) == 9) {
            rx += (double)r;
            tx += (double)t;
        }
    }
    fclose(f);
#endif
    *in = rx;
    *out = tx;
    return 0;
}
