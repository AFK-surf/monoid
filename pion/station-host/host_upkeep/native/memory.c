// procfs files report zero length. Read them as streams.
#include <stdio.h>
#include <stdint.h>
#include <string.h>

void upkeep_read_memory(const char *meminfo, const char *psi, int64_t *avail,
                        int64_t *total, double *full, double *some, double *anon_share) {
    char line[512];
    *avail = *total = -1;
    *full = *some = *anon_share = -1;
    int64_t anon = -1, shmem = 0, swap = -1;
    FILE *f = fopen(meminfo, "re");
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
    if (swap == 0 && *total > 0 && anon >= 0)
        *anon_share = ((double)anon + (shmem > 0 ? shmem : 0)) / *total;
    f = fopen(psi, "re");
    if (f) {
        while (fgets(line, sizeof line, f)) {
            if (sscanf(line, "full avg10=%lf", full) == 1) continue;
            (void)sscanf(line, "some avg10=%lf", some);
        }
        fclose(f);
    }
}
