// Going on in monoid with the account still.fail has, on Windows: the host's half of sfbase's handover.pion (its head
// comment says each call and event). still.fail listens on a named pipe while its app keeps something for monoid
// (`handover.give`), and monoid asks there, a line each way (handover_local.h).
//
// The pipe is its person's alone: made for their SID and nobody else's, refused to the network, its first instance made
// only where nobody has the name; monoid looks at whose it is, by its owner, before it says a word. Which of the
// person's programs is at the other end Windows does not say in a way another of theirs could not make up: what stands
// between such a program and an account is Windows Hello alone, which still.fail's core asks for each request.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// (static in the station's own object too: other names here)
#define jv_free handover_jv_free
#define jws handover_jws
#define hex4 handover_hex4
#define jstr handover_jstr
#define jparse handover_jparse
#define jget handover_jget
#define jtext handover_jtext
#define jnum handover_jnum
#include "mini_json.h"
#include "handover_calls_utf8.h"
#include "handover_local.h"

extern const wchar_t *mb_win_app_id(void);
extern int32_t mb_win_launch_url(const wchar_t *url);
extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

#define HO_INSTANCES 8
// (how long still.fail waits for a window of its own to be in front before its person is asked)
#define HO_FRONT_MS 2000

// MARK: - Who

static const char *ho_me(void) {
  static char me[128];
  if (!me[0]) {
    const wchar_t *id = mb_win_app_id();
    if (!id || WideCharToMultiByte(CP_UTF8, 0, id, -1, me, sizeof me, NULL, NULL) <= 0) me[0] = 0;
  }
  return me;
}

// The person this app runs as: their SID, LocalFree'd by whoever asked; NULL where it cannot be read.
static PSID ho_person(void) {
  HANDLE token = NULL;
  BYTE buf[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  DWORD n = 0;
  PSID out = NULL;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
  if (GetTokenInformation(token, TokenUser, buf, sizeof buf, &n)) {
    PSID sid = ((TOKEN_USER *)(void *)buf)->User.Sid;
    DWORD len = GetLengthSid(sid);
    out = (PSID)LocalAlloc(LMEM_FIXED, len);
    if (out && !CopySid(len, out, sid)) {
      LocalFree(out);
      out = NULL;
    }
  }
  CloseHandle(token);
  return out;
}

// still.fail's pipe of this channel, the person's own: 0 where it cannot be named. `sddl`: who may open it, NULL not asked.
static int ho_pipe_name(wchar_t *out, size_t cap, wchar_t *sddl, size_t sddl_cap) {
  const char *legacy = sf_handover_gives(ho_me()) ? ho_me() : sf_handover_beside(ho_me());
  PSID person = legacy ? ho_person() : NULL;
  LPWSTR sid = NULL;
  int ok = 0;
  if (person && ConvertSidToStringSidW(person, &sid)) {
    int n = _snwprintf(out, cap, L"\\\\.\\pipe\\%hs.handover.%ls", legacy, sid);
    ok = n > 0 && (size_t)n < cap;
    if (ok && sddl) {
      // (theirs, theirs alone, nobody who came over the network)
      n = _snwprintf(sddl, sddl_cap, L"O:%lsD:P(D;;GA;;;NU)(A;;GA;;;%ls)", sid, sid);
      ok = n > 0 && (size_t)n < sddl_cap;
    }
  }
  if (sid) LocalFree(sid);
  if (person) LocalFree(person);
  return ok;
}

// Whether `pipe` is the person's own: anyone may take a name nobody has yet.
static int ho_pipe_ours(HANDLE pipe) {
  PSID owner = NULL, person = ho_person();
  PSECURITY_DESCRIPTOR sd = NULL;
  int ours = 0;
  if (person && GetSecurityInfo(pipe, SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION, &owner, NULL, NULL, NULL, &sd) == ERROR_SUCCESS)
    ours = owner && EqualSid(owner, person);
  if (sd) LocalFree(sd);
  if (person) LocalFree(person);
  return ours;
}

// MARK: - The line

// One read or write of the pipe ended within `ms`: how many bytes, -1 where it did not.
static int ho_io(HANDLE pipe, void *buf, DWORD n, int write, DWORD ms) {
  OVERLAPPED o;
  DWORD did = 0;
  ZeroMemory(&o, sizeof o);
  o.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!o.hEvent) return -1;
  BOOL now = write ? WriteFile(pipe, buf, n, NULL, &o) : ReadFile(pipe, buf, n, NULL, &o);
  BOOL ok = now || GetLastError() == ERROR_IO_PENDING;
  if (ok) {
    if (WaitForSingleObject(o.hEvent, ms) != WAIT_OBJECT_0) CancelIoEx(pipe, &o);
    // (waited for whatever came of it: the system writes to `buf` till then)
    ok = GetOverlappedResult(pipe, &o, &did, TRUE);
  }
  CloseHandle(o.hEvent);
  return ok ? (int)did : -1;
}

static int ho_write(HANDLE pipe, const char *const *kv) {
  char *line = (char *)malloc(SF_HANDOVER_MOST);
  size_t n = line ? sf_handover_object(line, SF_HANDOVER_MOST - 1, kv) : 0, at = 0;
  if (n) line[n++] = '\n';
  while (at < n) {
    int did = ho_io(pipe, line + at, (DWORD)(n - at), 1, SF_HANDOVER_SOON_MS);
    if (did <= 0) break;
    at += (size_t)did;
  }
  free(line);
  return n > 0 && at == n;
}

// The other's line read whole into `v` (jv_free'd by whoever asked, whatever came): 0 where it ended, said something
// else, too much, or nothing for `ms`.
static int ho_read(HANDLE pipe, jv *v, DWORD ms) {
  ZeroMemory(v, sizeof *v);
  char *line = (char *)malloc(SF_HANDOVER_MOST);
  size_t n = 0;
  int ok = 0;
  ULONGLONG until = GetTickCount64() + ms;
  while (line && n + 1 < SF_HANDOVER_MOST) {
    ULONGLONG now = GetTickCount64();
    if (now >= until) break;
    int did = ho_io(pipe, line + n, (DWORD)(SF_HANDOVER_MOST - 1 - n), 0, (DWORD)(until - now));
    if (did <= 0) break;
    char *end = (char *)memchr(line + n, '\n', (size_t)did);
    n += (size_t)did;
    if (!end) continue;
    *end = 0;
    const char *p = line;
    ok = jparse(&p, v, 0) && v->kind == 'o';
    break;
  }
  free(line);
  return ok;
}

static void ho_say(const char *const *kv) {
  char *json = (char *)malloc(SF_HANDOVER_MOST);
  size_t n = json ? sf_handover_object(json, SF_HANDOVER_MOST, kv) : 0;
  if (n) mb_post("handover", json, n, NULL, 0);
  free(json);
}

// The app of `id` brought forward, opened where it does not run: by its own scheme, as a link is.
static void ho_front(const char *id) {
  int beta = strstr(id, ".beta") != NULL;
  if (sf_handover_gives(id)) (void)mb_win_launch_url(beta ? L"stillfail-beta://back" : L"stillfail://back");
  else (void)mb_win_launch_url(beta ? L"monoid-beta://back" : L"monoid://back");
}

// This app's window its person sees or put away; NULL none.
static BOOL CALLBACK ho_window_of(HWND w, LPARAM out) {
  DWORD pid = 0;
  (void)GetWindowThreadProcessId(w, &pid);
  if (pid != GetCurrentProcessId() || !IsWindowVisible(w) || GetWindow(w, GW_OWNER)) return TRUE;
  *(HWND *)out = w;
  return FALSE;
}

// A window of this app in front, waited for a while: Hello is asked over it, and says `not_in_front` with none shown.
// Its own link brings it there (ho_front); here it is only helped, once there is one. Not come, it is asked all the same.
static void ho_come_front(void) {
  ULONGLONG until = GetTickCount64() + HO_FRONT_MS;
  int helped = 0;
  for (;;) {
    HWND front = GetForegroundWindow(), mine = NULL;
    DWORD pid = 0;
    if (front) (void)GetWindowThreadProcessId(front, &pid);
    if (pid == GetCurrentProcessId() || GetTickCount64() >= until) return;
    if (!helped) {
      (void)EnumWindows(ho_window_of, (LPARAM)&mine);
      if (mine) {
        if (IsIconic(mine)) (void)ShowWindowAsync(mine, SW_RESTORE);
        (void)SetForegroundWindow(mine);
        helped = 1;
      }
    }
    Sleep(100);
  }
}

static void ho_begin(LPTHREAD_START_ROUTINE run, void *arg) {
  HANDLE t = CreateThread(NULL, 0, run, arg, 0, NULL);
  if (t) CloseHandle(t);
  else free(arg);
}

// MARK: - still.fail

typedef struct ho_asked {
  struct ho_asked *next;
  long key;
  HANDLE said;  // set as `answer` is there
  char *answer; // the app's own ({key, answer} or {key, error})
} ho_asked;

static SRWLOCK ho_lock = SRWLOCK_INIT;
static char *ho_kept;        // what the app gave ("" or NULL nothing)
static int ho_listening;     // whether the thread that listens stands
static ho_asked *ho_waiting; // the requests whose answers are waited for
static long ho_last;
static int ho_live_pipes;    // the instances of the pipe open here, the one that listens and those met

static char *ho_copy(const char *s, size_t n) {
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  if (n) memcpy(out, s, n);
  out[n] = 0;
  return out;
}

// (a stop of the listener is an event of its own: made once, kept)
static HANDLE ho_changed(void) {
  static HANDLE e;
  HANDLE have = (HANDLE)InterlockedCompareExchangePointer((PVOID volatile *)&e, NULL, NULL);
  if (have) return have;
  HANDLE made = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (made && InterlockedCompareExchangePointer((PVOID volatile *)&e, made, NULL) != NULL) CloseHandle(made);
  return (HANDLE)InterlockedCompareExchangePointer((PVOID volatile *)&e, NULL, NULL);
}

static void ho_answered(HANDLE pipe, const char *request) {
  ho_asked a = {NULL, 0, CreateEventW(NULL, TRUE, FALSE, NULL), NULL};
  if (!a.said) return;
  ho_come_front();
  char key[16];
  AcquireSRWLockExclusive(&ho_lock);
  a.key = ++ho_last;
  a.next = ho_waiting;
  ho_waiting = &a;
  ReleaseSRWLockExclusive(&ho_lock);
  (void)snprintf(key, sizeof key, "%ld", a.key);
  const char *event[] = {"event", "request", "key", key, "request", request, NULL};
  ho_say(event);
  (void)WaitForSingleObject(a.said, SF_HANDOVER_ANSWER_MS);
  AcquireSRWLockExclusive(&ho_lock);
  for (ho_asked **p = &ho_waiting; *p; p = &(*p)->next) {
    if (*p != &a) continue;
    *p = a.next;
    break;
  }
  ReleaseSRWLockExclusive(&ho_lock);
  CloseHandle(a.said);
  if (!a.answer) return;
  jv v;
  ZeroMemory(&v, sizeof v);
  const char *p = a.answer;
  if (jparse(&p, &v, 0) && v.kind == 'o') {
    const char *what = jget(&v, "answer") ? "answer" : "error";
    const char *say[] = {what, jtext(&v, what), NULL};
    if (ho_write(pipe, say)) ho_front(sf_handover_beside(ho_me()));
  }
  jv_free(&v);
  free(a.answer);
}

// An instance let go of, counted with it.
static void ho_close(HANDLE pipe) {
  AcquireSRWLockExclusive(&ho_lock);
  CloseHandle(pipe);
  ho_live_pipes--;
  ReleaseSRWLockExclusive(&ho_lock);
}

static DWORD WINAPI ho_met(LPVOID arg) {
  HANDLE pipe = *(HANDLE *)arg;
  free(arg);
  jv v;
  if (ho_read(pipe, &v, SF_HANDOVER_SOON_MS)) {
    const char *op = jtext(&v, "op");
    if (!strcmp(op, "intent")) {
      AcquireSRWLockShared(&ho_lock);
      char *kept = ho_copy(ho_kept ? ho_kept : "", ho_kept ? strlen(ho_kept) : 0);
      ReleaseSRWLockShared(&ho_lock);
      const char *say[] = {"give", kept ? kept : "", NULL};
      (void)ho_write(pipe, say);
      free(kept);
    } else if (!strcmp(op, "ask") && *jtext(&v, "request")) {
      ho_answered(pipe, jtext(&v, "request"));
    } else if (!strcmp(op, "done") && *jtext(&v, "id")) {
      const char *event[] = {"event", "done", "id", jtext(&v, "id"), NULL};
      const char *none[] = {NULL};
      ho_say(event);
      (void)ho_write(pipe, none);
    }
    // (what was written is the other's to read before the pipe goes: it closes once it has)
    char end;
    (void)ho_io(pipe, &end, 1, 0, SF_HANDOVER_SOON_MS);
  }
  jv_free(&v);
  DisconnectNamedPipe(pipe);
  ho_close(pipe);
  return 0;
}

// An instance of the pipe. With none open here the name is to be nobody's, and is refused where it is somebody's; with
// one still being answered, as the app gives again, it is ours already.
static HANDLE ho_instance(void) {
  wchar_t name[320], sddl[512];
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, FALSE};
  if (!ho_pipe_name(name, 320, sddl, 512)) return INVALID_HANDLE_VALUE;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sa.lpSecurityDescriptor, NULL)) return INVALID_HANDLE_VALUE;
  AcquireSRWLockExclusive(&ho_lock);
  HANDLE pipe = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (ho_live_pipes == 0 ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                                 PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, HO_INSTANCES, 65536, 65536, 0, &sa);
  if (pipe != INVALID_HANDLE_VALUE) ho_live_pipes++;
  ReleaseSRWLockExclusive(&ho_lock);
  LocalFree(sa.lpSecurityDescriptor);
  return pipe;
}

static int ho_keeps(void) {
  AcquireSRWLockExclusive(&ho_lock);
  int keeps = ho_kept && *ho_kept;
  if (!keeps) ho_listening = 0;
  ReleaseSRWLockExclusive(&ho_lock);
  return keeps;
}

static DWORD WINAPI ho_listen(LPVOID arg) {
  (void)arg;
  while (ho_keeps()) {
    HANDLE pipe = ho_instance();
    if (pipe == INVALID_HANDLE_VALUE) {
      // (all of them taken, or the name somebody's: tried again as long as something is kept)
      Sleep(1000);
      continue;
    }
    OVERLAPPED o;
    ZeroMemory(&o, sizeof o);
    o.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    int met = 0;
    if (o.hEvent) {
      met = ConnectNamedPipe(pipe, &o) != 0;
      DWORD why = met ? 0 : GetLastError();
      if (why == ERROR_PIPE_CONNECTED) met = 1;
      while (!met && why == ERROR_IO_PENDING) {
        HANDLE on[2] = {o.hEvent, ho_changed()};
        DWORD which = WaitForMultipleObjects(2, on, FALSE, INFINITE);
        if (which == WAIT_OBJECT_0) {
          DWORD n = 0;
          met = GetOverlappedResult(pipe, &o, &n, FALSE) != 0;
          break;
        }
        ResetEvent(ho_changed());
        AcquireSRWLockShared(&ho_lock);
        int keeps = ho_kept && *ho_kept;
        ReleaseSRWLockShared(&ho_lock);
        if (which != WAIT_OBJECT_0 + 1 || !keeps) {
          DWORD n = 0;
          CancelIoEx(pipe, &o);
          (void)GetOverlappedResult(pipe, &o, &n, TRUE);
          break;
        }
      }
      CloseHandle(o.hEvent);
    }
    HANDLE *of = met ? (HANDLE *)malloc(sizeof *of) : NULL;
    if (of) {
      *of = pipe;
      HANDLE t = CreateThread(NULL, 0, ho_met, of, 0, NULL);
      if (t) {
        CloseHandle(t);
        continue;
      }
      free(of);
    }
    ho_close(pipe);
  }
  return 0;
}

static void ho_give(const char *text, size_t len) {
  char *kept = ho_copy(text, len);
  AcquireSRWLockExclusive(&ho_lock);
  free(ho_kept);
  ho_kept = kept;
  int begin = kept && *kept && !ho_listening;
  if (begin) ho_listening = 1;
  ReleaseSRWLockExclusive(&ho_lock);
  SetEvent(ho_changed());
  if (begin) {
    HANDLE t = CreateThread(NULL, 0, ho_listen, NULL, 0, NULL);
    if (t) {
      CloseHandle(t);
    } else {
      AcquireSRWLockExclusive(&ho_lock);
      ho_listening = 0;
      ReleaseSRWLockExclusive(&ho_lock);
    }
  }
}

static void ho_answer(const char *text, size_t len) {
  char *answer = ho_copy(text, len);
  jv v;
  ZeroMemory(&v, sizeof v);
  const char *p = answer;
  if (answer && jparse(&p, &v, 0) && v.kind == 'o') {
    long key = strtol(jtext(&v, "key"), NULL, 10);
    AcquireSRWLockExclusive(&ho_lock);
    for (ho_asked *a = ho_waiting; a; a = a->next) {
      if (a->key != key || a->answer) continue;
      a->answer = answer;
      answer = NULL;
      SetEvent(a->said);
      break;
    }
    ReleaseSRWLockExclusive(&ho_lock);
  }
  jv_free(&v);
  free(answer);
}

// MARK: - monoid

static HANDLE ho_connect(void) {
  wchar_t name[320];
  if (!ho_pipe_name(name, 320, NULL, 0)) return INVALID_HANDLE_VALUE;
  // (the one that listens may know who asks, never act as them)
  HANDLE pipe = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
  if (pipe != INVALID_HANDLE_VALUE && !ho_pipe_ours(pipe)) {
    CloseHandle(pipe);
    return INVALID_HANDLE_VALUE;
  }
  return pipe;
}

// `say` said to still.fail and its answer into `v` (jv_free'd by whoever asked): 0 where it is not there. `front`:
// brought forward, its person is to be asked.
static int ho_exchange(const char *const *say, int front, jv *v) {
  ZeroMemory(v, sizeof *v);
  if (front) ho_front(sf_handover_beside(ho_me()));
  HANDLE pipe = ho_connect();
  ULONGLONG until = GetTickCount64() + SF_HANDOVER_OPEN_MS;
  while (front && pipe == INVALID_HANDLE_VALUE && GetTickCount64() < until) {
    Sleep(100);
    pipe = ho_connect();
  }
  if (pipe == INVALID_HANDLE_VALUE) return 0;
  // (monoid is in front as its person pressed: it lets still.fail come there)
  ULONG pid = 0;
  if (front && GetNamedPipeServerProcessId(pipe, &pid)) (void)AllowSetForegroundWindow(pid);
  int ok = ho_write(pipe, say) && ho_read(pipe, v, front ? SF_HANDOVER_ANSWER_MS : SF_HANDOVER_SOON_MS);
  CloseHandle(pipe);
  return ok;
}

static DWORD WINAPI ho_take(LPVOID arg) {
  (void)arg;
  jv v, give;
  ZeroMemory(&give, sizeof give);
  const char *say[] = {"op", "intent", NULL};
  if (ho_exchange(say, 0, &v)) {
    const char *p = jtext(&v, "give");
    if (jparse(&p, &give, 0) && *jtext(&give, "intent")) {
      const char *event[] = {"event", "intent", "intent", jtext(&give, "intent"), NULL};
      ho_say(event);
    }
  }
  jv_free(&give);
  jv_free(&v);
  return 0;
}

static DWORD WINAPI ho_ask(LPVOID request) {
  jv v;
  const char *say[] = {"op", "ask", "request", (const char *)request, NULL};
  int said = ho_exchange(say, 1, &v);
  if (said && *jtext(&v, "answer")) {
    const char *event[] = {"event", "answer", "answer", jtext(&v, "answer"), NULL};
    ho_say(event);
  } else {
    const char *why = said && *jtext(&v, "error") ? jtext(&v, "error") : "handover_no_answer";
    const char *event[] = {"event", "failed", "why", why, NULL};
    ho_say(event);
  }
  jv_free(&v);
  free(request);
  return 0;
}

static DWORD WINAPI ho_done(LPVOID id) {
  jv v;
  const char *say[] = {"op", "done", "id", (const char *)id, NULL};
  (void)ho_exchange(say, 0, &v);
  jv_free(&v);
  free(id);
  return 0;
}

// The text of the argument's `key`, malloc'd; NULL none.
static char *ho_field(const char *arg, size_t len, const char *key) {
  char *text = ho_copy(arg, len), *out = NULL;
  jv v;
  ZeroMemory(&v, sizeof v);
  const char *p = text;
  if (text && jparse(&p, &v, 0) && *jtext(&v, key)) out = ho_copy(jtext(&v, key), strlen(jtext(&v, key)));
  jv_free(&v);
  free(text);
  return out;
}

// MARK: - The app's calls

int sf_handover_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_handover_name(name, name_len)) return 0;
  if (sf_speech_name_is(name, name_len, "handover.can") && sf_handover_beside(ho_me())) reply(reply_ctx, "1", 1);
  return 1;
}

int sf_handover_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_handover_name(name, name_len)) return 0;
  if (!arg) arg_len = 0;
  if (sf_handover_gives(ho_me())) {
    if (sf_speech_name_is(name, name_len, "handover.give")) ho_give(arg, arg_len);
    else if (sf_speech_name_is(name, name_len, "handover.answer")) ho_answer(arg, arg_len);
  } else if (sf_handover_beside(ho_me())) {
    char *of = NULL;
    if (sf_speech_name_is(name, name_len, "handover.take")) ho_begin(ho_take, NULL);
    else if (sf_speech_name_is(name, name_len, "handover.ask") && (of = ho_field(arg, arg_len, "request")) != NULL) ho_begin(ho_ask, of);
    else if (sf_speech_name_is(name, name_len, "handover.done") && (of = ho_field(arg, arg_len, "id")) != NULL) ho_begin(ho_done, of);
  }
  return 1;
}
