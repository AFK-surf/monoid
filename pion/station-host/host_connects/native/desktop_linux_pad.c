#if defined(__linux__)
#include <unistd.h>
#endif

int hc_has_linux_uinput(void) {
#if defined(__linux__)
    return access("/dev/uinput", W_OK) == 0;
#else
    return 0;
#endif
}
