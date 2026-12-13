package dev.mbui;

/**
 * How a process of the app ended, as Android's {@code ApplicationExitInfo} says, in the three kinds the core switch
 * (pion/app/native/core_mode_switch.h's {@code core_mode_prev_exit}) tells apart: 0 unknown (counted toward its
 * fallback, three in a row), 1 clean (swiped away, force-stopped, ended itself, killed behind: never a crash), 2 a
 * crash (falls back at once). Pure Java on no Android class, so it runs on a plain JVM
 * (pion/app/android/test/ExitReasonsTest.java, run by pion/app/scripts/check-android-java.py); its numbers are the
 * platform's own constants, fixed API (the ones after minSdk 30 too, named by the level that added them).
 */
final class ExitReasons {
    private ExitReasons() {}

    static final int UNKNOWN = 0;
    static final int CLEAN = 1;
    static final int CRASH = 2;

    // ApplicationExitInfo.REASON_*
    static final int REASON_UNKNOWN = 0;
    static final int REASON_EXIT_SELF = 1;
    static final int REASON_SIGNALED = 2;
    static final int REASON_LOW_MEMORY = 3;
    static final int REASON_CRASH = 4;
    static final int REASON_CRASH_NATIVE = 5;
    static final int REASON_ANR = 6;
    static final int REASON_INITIALIZATION_FAILURE = 7;
    static final int REASON_PERMISSION_CHANGE = 8;
    static final int REASON_EXCESSIVE_RESOURCE_USAGE = 9;
    static final int REASON_USER_REQUESTED = 10;
    static final int REASON_USER_STOPPED = 11;
    static final int REASON_DEPENDENCY_DIED = 12;
    static final int REASON_OTHER = 13;
    static final int REASON_FREEZER = 14; // API 33
    static final int REASON_PACKAGE_STATE_CHANGE = 15; // API 34
    static final int REASON_PACKAGE_UPDATED = 16; // API 34

    // ActivityManager.RunningAppProcessInfo.IMPORTANCE_*
    static final int IMPORTANCE_FOREGROUND = 100;
    static final int IMPORTANCE_VISIBLE = 200;

    /**
     * {@code reason}, {@code status} (the signal, for {@code REASON_SIGNALED}) and {@code importance} (the process's as
     * it ended) as one of the three kinds.
     */
    static int classifyExitInfo(int reason, int status, int importance) {
        switch (reason) {
            case REASON_CRASH:
            case REASON_CRASH_NATIVE:
            case REASON_ANR:
            case REASON_INITIALIZATION_FAILURE:
                return CRASH;
            case REASON_SIGNALED:
                switch (status) {
                    case 4: // SIGILL
                    case 5: // SIGTRAP
                    case 6: // SIGABRT
                    case 7: // SIGBUS
                    case 8: // SIGFPE
                    case 11: // SIGSEGV
                    case 31: // SIGSYS
                        return CRASH;
                    case 1: // SIGHUP
                    case 2: // SIGINT
                    case 9: // SIGKILL
                    case 15: // SIGTERM
                        return CLEAN;
                    default:
                        return UNKNOWN;
                }
            case REASON_EXIT_SELF:
            case REASON_PERMISSION_CHANGE:
            case REASON_USER_REQUESTED:
            case REASON_USER_STOPPED:
            case REASON_DEPENDENCY_DIED:
            case REASON_OTHER:
            case REASON_FREEZER:
            case REASON_PACKAGE_STATE_CHANGE:
            case REASON_PACKAGE_UPDATED:
                return CLEAN;
            case REASON_LOW_MEMORY:
            case REASON_EXCESSIVE_RESOURCE_USAGE:
                // (in sight: perhaps the core's own runaway memory, counted; behind: the system's to reclaim)
                return importance == IMPORTANCE_FOREGROUND || importance == IMPORTANCE_VISIBLE ? UNKNOWN : CLEAN;
            default:
                return UNKNOWN;
        }
    }
}
