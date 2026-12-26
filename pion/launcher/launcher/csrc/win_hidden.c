// Scheduled task entry point. The GUI subsystem avoids creating a console.
// Task Scheduler does not start a task again as its program ends, so this program keeps the launcher up. Whether a
// launcher that ended is wanted is the task's to say (`task_of`), never this program's being there: the task it was
// started by may have been registered again under another name, which leaves this program out of its reach.
#define COBJMACROS
#define INITGUID
#include "win_spawn.h"
#include <shellapi.h>
#include <taskschd.h>
static wchar_t station[32768], data[32768], standard[32768], path[32768];
enum { AGAIN_MS = 2000, AGAIN_MOST_MS = 60000 };
// The first number behind `key` in <data>\\run\\<name> ("": the file is one)
static DWORD number(const wchar_t *name, const char *key) {
    char text[4096];
    if (swprintf(path, 32768, L"%ls\\run\\%ls", data, name) < 0)
        return 0;
    FILE *f = _wfopen(path, L"rb");
    if (!f)
        return 0;
    text[fread(text, 1, sizeof text - 1, f)] = 0;
    fclose(f);
    const char *at = strstr(text, key);
    return at ? strtoul(at + strlen(key), NULL, 10) : 0;
}
// `pid` where it is a launcher; `*denied`: it is one this user may not wait for
static HANDLE launcher(DWORD pid, int *denied) {
    *denied = 0;
    if (pid <= 1 || pid == GetCurrentProcessId())
        return NULL;
    HANDLE p = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!p) {
        *denied = GetLastError() == ERROR_ACCESS_DENIED;
        return NULL;
    }
    wchar_t image[32768];
    DWORD n = 32768;
    const wchar_t *leaf = QueryFullProcessImageNameW(p, 0, image, &n) ? wcsrchr(image, L'\\') : NULL;
    if (leaf && !_wcsicmp(leaf + 1, L"stillfail-station.exe"))
        return p;
    CloseHandle(p);
    return NULL;
}
static void say(HANDLE log, const char *what, unsigned long a, unsigned long b) {
    char line[256];
    DWORD wrote;
    int n = snprintf(line, sizeof line, what, a, b);
    if (log != INVALID_HANDLE_VALUE && n > 0)
        WriteFile(log, line, (DWORD)n, &wrote, NULL);
}
// The data directory that arguments name (the default one: NULL)
static const wchar_t *data_in(wchar_t **args, int n) {
    for (int i = 1; i + 1 < n; i++)
        if (!wcscmp(args[i], L"--data"))
            return args[i + 1];
    return NULL;
}
// One directory, however either is written: its case, its slashes, one at the end
static BOOL same_dir(const wchar_t *a, const wchar_t *b) {
    static wchar_t full[2][32768];
    const wchar_t *given[] = {a, b};
    for (int i = 0; i < 2; i++) {
        DWORD n = GetFullPathNameW(given[i], 32768, full[i], NULL);
        if (!n || n >= 32768)
            return FALSE;
        while (n > 1 && full[i][n - 1] == L'\\')
            full[i][--n] = 0;
    }
    return CompareStringOrdinal(full[0], -1, full[1], -1, TRUE) == CSTR_EQUAL;
}
// Whether `t` runs this program for this data directory. What else is registered for a station (its update, its
// elevation) runs a program of another name.
static BOOL ours(IRegisteredTask *t) {
    ITaskDefinition *def = NULL;
    IActionCollection *actions = NULL;
    IAction *action = NULL;
    IExecAction *exec = NULL;
    BSTR program = NULL, given = NULL;
    BOOL yes = FALSE;
    if (SUCCEEDED(IRegisteredTask_get_Definition(t, &def)) && SUCCEEDED(ITaskDefinition_get_Actions(def, &actions)) &&
        SUCCEEDED(IActionCollection_get_Item(actions, 1, &action)) &&
        SUCCEEDED(IAction_QueryInterface(action, &IID_IExecAction, (void **)&exec)) &&
        SUCCEEDED(IExecAction_get_Path(exec, &program)) && SUCCEEDED(IExecAction_get_Arguments(exec, &given)) &&
        program && given && *given) {
        // (quoted or not, as Task Scheduler takes both)
        const wchar_t *leaf = wcsrchr(program, L'\\');
        size_t end = leaf ? wcslen(++leaf) : 0;
        static wchar_t line[32768];
        int n = 0;
        wchar_t **args = NULL;
        if (end && leaf[end - 1] == L'"')
            end--;
        if (end == wcslen(L"stillfail-station-w.exe") && !_wcsnicmp(leaf, L"stillfail-station-w.exe", end) &&
            swprintf(line, 32768, L"w %ls", given) > 0)
            args = CommandLineToArgvW(line, &n);
        const wchar_t *its = args ? data_in(args, n) : NULL;
        yes = args && same_dir(its ? its : standard, data);
        LocalFree(args);
    }
    SysFreeString(program);
    SysFreeString(given);
    if (exec)
        IExecAction_Release(exec);
    if (action)
        IAction_Release(action);
    if (actions)
        IActionCollection_Release(actions);
    if (def)
        ITaskDefinition_Release(def);
    return yes;
}
// What the station's task says of a launcher that ended, found by what it runs as it is registered now: its name may have
// changed since. NO_TASK: taken away, or never there. OFF: turned off, as the app stops a station. RUNS: under way, by
// this program as far as it can tell. READY: not, so this program is not its (`run`: run now; REFUSED: Windows does not let
// this user, as with a task that has administrator rights). UNKNOWN: Task Scheduler does not say; asked again later.
enum { UNKNOWN, NO_TASK, OFF, RUNS, READY, REFUSED };
static int task_of(BOOL run) {
    ITaskService *service = NULL;
    ITaskFolder *root = NULL;
    IRegisteredTaskCollection *tasks = NULL;
    IRegisteredTask *idle = NULL;
    BSTR at = SysAllocString(L"\\");
    VARIANT none;
    LONG n = 0;
    int said = UNKNOWN, unread = 0;
    VariantInit(&none);
    if (SUCCEEDED(CoCreateInstance(&CLSID_TaskScheduler, NULL, CLSCTX_INPROC_SERVER, &IID_ITaskService,
                                   (void **)&service)) &&
        SUCCEEDED(ITaskService_Connect(service, none, none, none, none)) &&
        SUCCEEDED(ITaskService_GetFolder(service, at, &root)) &&
        SUCCEEDED(ITaskFolder_GetTasks(root, TASK_ENUM_HIDDEN, &tasks)) &&
        SUCCEEDED(IRegisteredTaskCollection_get_Count(tasks, &n))) {
        said = NO_TASK;
        // (two, where a rename was cut off: turned off, either, is off)
        for (LONG i = 1; i <= n && said != OFF; i++) {
            IRegisteredTask *t = NULL;
            VARIANT index;
            VARIANT_BOOL on = VARIANT_FALSE;
            TASK_STATE state = TASK_STATE_UNKNOWN;
            V_VT(&index) = VT_I4;
            V_I4(&index) = i;
            if (FAILED(IRegisteredTaskCollection_get_Item(tasks, index, &t))) {
                unread = 1;
                continue;
            }
            if (ours(t)) {
                // (a task turned off while its program runs still says it runs)
                if (FAILED(IRegisteredTask_get_Enabled(t, &on)) || FAILED(IRegisteredTask_get_State(t, &state)))
                    unread = 1;
                else if (!on)
                    said = OFF;
                else if (state == TASK_STATE_RUNNING || state == TASK_STATE_QUEUED)
                    said = RUNS;
                else if (!idle) {
                    idle = t;
                    continue;
                }
            }
            IRegisteredTask_Release(t);
        }
        if (said == NO_TASK && idle) {
            IRunningTask *began = NULL;
            HRESULT hr = run ? IRegisteredTask_Run(idle, none, &began) : S_OK;
            said = SUCCEEDED(hr) ? READY : hr == E_ACCESSDENIED ? REFUSED : UNKNOWN;
            if (began)
                IRunningTask_Release(began);
        } else if (said == NO_TASK && unread)
            said = UNKNOWN;
    }
    if (idle)
        IRegisteredTask_Release(idle);
    if (tasks)
        IRegisteredTaskCollection_Release(tasks);
    if (root)
        ITaskFolder_Release(root);
    if (service)
        ITaskService_Release(service);
    SysFreeString(at);
    return said;
}
// A launcher started again could be left behind by whoever stops the station just then: the task was looked at before
// they turned it off, and they end the launcher that station.json names, which is the one before. So until station.json
// names the new one and the task is still on after that, it ends with this program, which ending the task ends (`tied`:
// the job this program is in, and what it starts). Runners leave the job by themselves.
static BOOL tie(HANDLE job, BOOL on) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_BREAKAWAY_OK | (on ? JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE : 0);
    return job && SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);
}
static HANDLE job_of_its_own(void) {
    HANDLE job = CreateJobObjectW(NULL, NULL);
    // (its limits first: in a job without them no runner could leave)
    if (job && !(tie(job, FALSE) && AssignProcessToJobObject(job, GetCurrentProcess()))) {
        CloseHandle(job);
        job = NULL;
    }
    return job;
}
static void settle(HANDLE began, HANDLE tied, HANDLE log) {
    DWORD pid = GetProcessId(began), wait = 100;
    while (WaitForSingleObject(began, wait) == WAIT_TIMEOUT) {
        if (number(L"station.json", "\"pid\":") != pid)
            continue;
        int task = task_of(FALSE);
        if (task == UNKNOWN) {
            wait = wait * 2 < AGAIN_MOST_MS ? wait * 2 : AGAIN_MOST_MS;
            continue;
        }
        if (task == OFF || task == NO_TASK) {
            TerminateProcess(began, 1);
            tie(tied, FALSE);
            return;
        }
        // (let go before saying so: whoever reads the line may end this program at once)
        tie(tied, FALSE);
        say(log, "stillfail-station-w: keeps the launcher it started again (pid %lu)\n", pid, 0);
        return;
    }
    // (ended before settling: what runs on from here is ended by nobody's leaving)
    tie(tied, FALSE);
}
// Ends as the launcher does, and those that take its place (exit 75: renewed-to). One that holds the data directory
// already (exit 3), left by a task that was ended, is followed as if started here.
static int keep(wchar_t **args, HANDLE log, HANDLE tied, int *denied) {
    HANDLE began = launch_w(args, CREATE_NO_WINDOW, NULL, log, log, NULL);
    if (tied && began)
        settle(began, tied, log);
    else if (tied)
        tie(tied, FALSE);
    int code = await_exit(began);
    HANDLE p = code == 3 ? launcher(number(L"station.json", "\"pid\":"), denied) : NULL;
    if (p) {
        say(log, "stillfail-station-w: goes on with the launcher that runs already (pid %lu)\n", GetProcessId(p), 0);
        code = await_exit(p);
    }
    while (code == 75)
        code = await_exit(launcher(number(L"renewed-to", ""), denied));
    return code;
}
int WINAPI WinMain(HINSTANCE self, HINSTANCE previous, LPSTR command, int show) {
    (void)self;
    (void)previous;
    (void)command;
    (void)show;
    int n;
    wchar_t **args = CommandLineToArgvW(GetCommandLineW(), &n);
    if (!args)
        return 1;
    if (n > 2 && !wcscmp(args[1], L"--run"))
        return await_exit(launch_w(args + 2, CREATE_NO_WINDOW, NULL, NULL, NULL, NULL));
    DWORD len = GetModuleFileNameW(NULL, station, 32768);
    if (!len || len >= 32768)
        return 1;
    wchar_t *leaf = wcsrchr(station, L'\\');
    if (!leaf || wcscpy_s(leaf + 1, 32768 - (leaf + 1 - station), L"stillfail-station.exe"))
        return 1;
    args[0] = station;
    DWORD size = GetEnvironmentVariableW(L"USERPROFILE", standard, 32768);
    if (!size || size >= 32768 || wcscat_s(standard, 32768, L"\\.stillfail"))
        standard[0] = 0;
    const wchar_t *root = data_in(args, n);
    if (!root)
        root = standard;
    if (!*root || wcscpy_s(data, 32768, root))
        return 1;
    for (wchar_t *p = data + 1; *p; p++)
        if ((*p == L'/' || *p == L'\\') && p[-1] != L':') {
            wchar_t c = *p;
            *p = 0;
            CreateDirectoryW(data, NULL);
            *p = c;
        }
    CreateDirectoryW(data, NULL);
    if (swprintf(path, 32768, L"%ls\\stillfail.log", data) < 0)
        return 1;
    HANDLE log = CreateFileW(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                             OPEN_ALWAYS, 0, NULL);
    if (!SetEnvironmentVariableW(L"STILLFAIL_LAUNCHER_FOLLOWED", L"1"))
        return 1;
    CoInitializeEx(NULL, COINIT_MULTITHREADED);
    HANDLE job = job_of_its_own();
    BOOL again = FALSE;
    for (DWORD wait = AGAIN_MS;; wait = wait * 2 < AGAIN_MOST_MS ? wait * 2 : AGAIN_MOST_MS) {
        ULONGLONG began = GetTickCount64();
        int denied = 0, code = keep(args, log, again ? job : NULL, &denied), task;
        // stopped (0), asleep (42), or another user's to keep
        if (!code || code == 42 || denied)
            return code;
        if (GetTickCount64() - began >= AGAIN_MOST_MS)
            wait = AGAIN_MS;
        say(log, "stillfail-station-w: the launcher ended with 0x%lx; looked at again in %lu ms\n", (unsigned long)code,
            wait);
        // Whoever stops the station turns the task off, ends it or takes it away meanwhile
        while (Sleep(wait), (task = task_of(TRUE)) == UNKNOWN)
            wait = wait * 2 < AGAIN_MOST_MS ? wait * 2 : AGAIN_MOST_MS;
        if (task == REFUSED)
            say(log, "stillfail-station-w: Windows does not let this user run the station's task; not started again\n", 0, 0);
        if (task != RUNS)
            return code;
        again = tie(job, TRUE);
    }
}
