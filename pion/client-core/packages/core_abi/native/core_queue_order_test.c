// The core queue's one exception to first in, first out (`core_pion.c` `queue_locked`): a chat's subscription goes
// before the other topics' subscriptions queued last before it (and the calls no chat reads, read as one), and before
// nothing else.
// 1. What a message is read as (`classify_core_msg`): a subscription, or such a call, only where its JSON says so for
//    certain.
// 2. Where each message lands, the queue built with no worker taking from it.
// 3. A worker held on a message while a page's subscriptions come: the chat's is taken first, the rest in order.

#include <assert.h>
#include <stdio.h>

#include "core_pion.c"

// ── 1. Reading a message ──

static uint8_t prio_of(const char *json, int has_bytes) {
    int has_id, has_from;
    int64_t id, from;
    return classify_core_msg(json, strlen(json), has_bytes, &has_id, &id, &has_from, &from);
}

static void test_classify(void) {
    const uint8_t B = CORE_MSG_PRIO_BARRIER, O = CORE_MSG_PRIO_OTHER_SUB, C = CORE_MSG_PRIO_CHAT_SUB;
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\",\"station\":\"w/s\",\"thread\":4}}", 0) == C);
    assert(prio_of(" {\"subscribe\" : {\"thread\":{\"a\":[1,{\"topic\":\"x\"}]},\"topic\":\"chat\"} , \"id\" : 12 } ", 0) == C);
    assert(prio_of("{\"id\":2,\"subscribe\":{\"topic\":\"chats\",\"workspace\":\"w\"}}", 0) == O);
    assert(prio_of("{\"id\":3,\"subscribe\":{\"topic\":\"chat\"},\"keyed\":true,\"have\":\"t\\\"\",\"from\":2}", 0) == C);
    // bytes beside it, nothing, not an object, cut short, said after its end
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"}}", 1) == B);
    assert(prio_of("", 0) == B);
    assert(prio_of("[{\"id\":1,\"subscribe\":{\"topic\":\"chat\"}}]", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"}}x", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},}", 0) == B);
    // a call, an unsubscribe or a cancel, wherever its key stands
    assert(prio_of("{\"id\":1,\"call\":\"client.focus\",\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"unsubscribe\":true}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"cancel\":true}", 0) == B);
    // an id that is no non-negative integer, or none
    assert(prio_of("{\"id\":1.5,\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":1e2,\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":-1,\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":\"1\",\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":99999999999999999999,\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    // a key said twice, or spelt with an escape
    assert(prio_of("{\"id\":1,\"id\":2,\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"subscribe\":{\"topic\":\"chats\"}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\",\"topic\":\"chats\"}}", 0) == B);
    assert(prio_of("{\"id\":1,\"c\\u0061ll\":\"x\",\"subscribe\":{\"topic\":\"chat\"}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"ch\\u0061t\"}}", 0) == B);
    // a topic said only inside another value, or none
    assert(prio_of("{\"id\":1,\"params\":{\"subscribe\":{\"topic\":\"chat\"}}}", 0) == B);
    assert(prio_of("{\"id\":1,\"note\":\"\\\"subscribe\\\":{\\\"topic\\\":\\\"chat\\\"}\"}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"params\":{\"topic\":\"chat\"}}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"\"}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":7}}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":\"chat\"}", 0) == B);
    // a `from` that is no id
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"from\":\"2\"}", 0) == B);
    // nested past what is read
    char deep[200];
    size_t n = 0;
    n += (size_t)snprintf(deep + n, sizeof(deep) - n, "{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"x\":");
    for (int i = 0; i < CORE_SCAN_DEPTH_MOST + 1; i++) deep[n++] = '[';
    for (int i = 0; i < CORE_SCAN_DEPTH_MOST + 1; i++) deep[n++] = ']';
    deep[n++] = '}';
    deep[n] = '\0';
    assert(prio_of(deep, 0) == B);
    // bad strings and words
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"x\":\"\\q\"}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"x\":tru}", 0) == B);
    assert(prio_of("{\"id\":1,\"subscribe\":{\"topic\":\"chat\"},\"x\":\"\\u12\"}", 0) == B);
    printf("core_queue_order_test: classify OK\n");
}

#define PREFS(id, params) "{\"id\":" #id ",\"call\":\"prefs.set\",\"params\":" params "}"

// The calls a chat's subscription may pass: `inbox.keep`, and a `prefs.set` of the page's chrome and looks alone.
static void test_classify_calls(void) {
    const uint8_t B = CORE_MSG_PRIO_BARRIER, O = CORE_MSG_PRIO_OTHER_SUB;
    assert(prio_of("{\"id\":5,\"call\":\"inbox.keep\",\"params\":{\"workspace\":\"w\",\"key\":\"chat:w/s/c\"}}", 0) == O);
    assert(prio_of(" { \"params\" : {\"key\":\"k\",\"remove\":true} , \"call\" : \"inbox.keep\", \"id\" : 6 } ", 0) == O);
    assert(prio_of("{\"id\":6,\"call\":\"inbox.keep\"}", 0) == O);
    assert(prio_of(PREFS(7, "{\"sidebars\":{\"w\":{\"workspace\":\"x\"}}}"), 0) == O);
    assert(prio_of(PREFS(7, "{\"listFilter\":{\"w\":\"all\"},\"appearance\":\"dark\",\"screenFps\":60}"), 0) == O);
    assert(prio_of(PREFS(7, "{\"fill\":true,\"reader\":{\"size\":3}}"), 0) == O);
    assert(prio_of(PREFS(7, "{\"terminalZoom\":null,\"fill\":false}"), 0) == O);
    assert(prio_of("{\"params\":{\"monoidHintDismissed\":true},\"id\":7,\"call\":\"prefs.set\"}", 0) == O);
    assert(prio_of("{\"id\":7,\"call\":\"prefs.set\",\"params\":{\"badge\":\"\\u4e00\"},\"auth\":{\"ws\":\"w\"}}", 0) == O);
    for (size_t i = 0; i < CORE_PREFS_UI_KEY_COUNT; i++) {
        char m[160];
        snprintf(m, sizeof(m), "{\"id\":8,\"call\":\"prefs.set\",\"params\":{\"%s\":1}}", CORE_PREFS_UI_KEYS[i]);
        assert(prio_of(m, 0) == O);
    }
    // a key a chat reads, or one written beside what the core may act on: each alone and beside a UI key
    static const char *const held[] = {"workspace", "otherWorkspaces", "lang", "language", "device", "chatTabs",
                                       "stationUpdatesDismissed", "experimental", "failsGone", "archiveHint",
                                       "groupCollapsed", "openChat", "lastChat", "speechMode", "speechPorts",
                                       "speechConfig", "fillOff", "fillMax", "reports", "dht", "meshDscp", "keys",
                                       "folderOrder", "projectOrder", "futureKey", "Sidebars", "sidebars ", ""};
    for (size_t i = 0; i < sizeof(held) / sizeof(held[0]); i++) {
        char m[200];
        snprintf(m, sizeof(m), "{\"id\":9,\"call\":\"prefs.set\",\"params\":{\"%s\":\"x\"}}", held[i]);
        assert(prio_of(m, 0) == B);
        snprintf(m, sizeof(m), "{\"id\":9,\"call\":\"prefs.set\",\"params\":{\"sidebars\":{},\"%s\":\"x\"}}", held[i]);
        assert(prio_of(m, 0) == B);
        snprintf(m, sizeof(m), "{\"id\":9,\"call\":\"prefs.set\",\"params\":{\"%s\":\"x\",\"appearance\":\"dark\"}}", held[i]);
        assert(prio_of(m, 0) == B);
    }
    // its params none, empty, no object, `fill` alone or no bool, a key spelt with an escape or said twice
    assert(prio_of("{\"id\":9,\"call\":\"prefs.set\"}", 0) == B);
    assert(prio_of(PREFS(9, "{}"), 0) == B);
    assert(prio_of(PREFS(9, "[]"), 0) == B);
    assert(prio_of(PREFS(9, "[{\"sidebars\":{}}]"), 0) == B);
    assert(prio_of(PREFS(9, "\"sidebars\""), 0) == B);
    assert(prio_of(PREFS(9, "null"), 0) == B);
    assert(prio_of(PREFS(9, "{\"fill\":true}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"fill\":1,\"sidebars\":{}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"fill\":\"true\",\"sidebars\":{}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"fill\":true,\"fill\":false,\"sidebars\":{}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"sid\\u0065bars\":{}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"sidebars\":{},\"w\\u006frkspace\":\"x\"}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"f\\u0069ll\":true,\"sidebars\":{}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"sidebars\":{},\"sidebars\":{}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"appearance\":\"dark\",\"sidebars\":{},\"appearance\":\"light\"}"), 0) == B);
    // the call said twice, spelt with an escape, of another name, no string; its params said twice
    assert(prio_of("{\"id\":9,\"call\":\"prefs.set\",\"call\":\"prefs.set\",\"params\":{\"sidebars\":{}}}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"call\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"call\":\"client.focus\"}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"prefs\\u002eset\",\"params\":{\"sidebars\":{}}}", 0) == B);
    assert(prio_of("{\"id\":9,\"c\\u0061ll\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"prefs.get\",\"params\":{}}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.dismiss\",\"params\":{}}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"prefs.set \",\"params\":{\"sidebars\":{}}}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":7}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":[\"inbox.keep\"]}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"prefs.set\",\"params\":{\"sidebars\":{}},\"params\":{\"workspace\":\"x\"}}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"params\":{},\"params\":{}}", 0) == B);
    // bytes beside it, a subscription or `from` beside it, cancelled or let go of, no id fit to be one, cut short
    assert(prio_of(PREFS(9, "{\"sidebars\":{}}"), 1) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\"}", 1) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"subscribe\":{\"topic\":\"chats\"}}", 0) == B);
    assert(prio_of("{\"id\":9,\"subscribe\":{\"topic\":\"chat\"},\"call\":\"prefs.set\",\"params\":{\"sidebars\":{}}}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"from\":2}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"cancel\":true}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"unsubscribe\":true}", 0) == B);
    assert(prio_of("{\"call\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":-9,\"call\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":9.5,\"call\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":\"9\",\"call\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":9,\"id\":10,\"call\":\"inbox.keep\"}", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\"}x", 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\"", 0) == B);
    assert(prio_of(PREFS(9, "{\"sidebars\":{}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"sidebars\":{},}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"sidebars\" {}}"), 0) == B);
    assert(prio_of(PREFS(9, "{\"sidebars\":tru}"), 0) == B);
    assert(prio_of("{\"id\":9,\"call\":\"inbox.keep\",\"params\":{\"key\":\"\\q\"}}", 0) == B);
    // a call named only inside another value
    assert(prio_of("{\"id\":9,\"params\":{\"call\":\"inbox.keep\"}}", 0) == B);
    assert(prio_of("{\"id\":9,\"x\":{\"call\":\"prefs.set\",\"params\":{\"sidebars\":{}}}}", 0) == B);
    // a UI key's value nested past what is read
    char deep[240];
    size_t n = 0;
    n += (size_t)snprintf(deep + n, sizeof(deep) - n, "{\"id\":9,\"call\":\"prefs.set\",\"params\":{\"sidebars\":");
    for (int i = 0; i < CORE_SCAN_DEPTH_MOST; i++) deep[n++] = '[';
    for (int i = 0; i < CORE_SCAN_DEPTH_MOST; i++) deep[n++] = ']';
    deep[n++] = '}';
    deep[n++] = '}';
    deep[n] = '\0';
    assert(prio_of(deep, 0) == B);
    // what a call says is kept for the queue as a subscription's is: its id
    int has_id, has_from;
    int64_t id, from;
    const char *keep = "{\"id\":42,\"call\":\"inbox.keep\"}";
    assert(classify_core_msg(keep, strlen(keep), 0, &has_id, &id, &has_from, &from) == O);
    assert(has_id == 1 && id == 42 && has_from == 0);
    printf("core_queue_order_test: classify calls OK\n");
}

// ── 2. Where each message lands ──

static void q_open(void) {
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    g_started = 1;
    pthread_mutex_unlock(&g_lock);
}

static void q_send(const char *json, int with_bytes) {
    static const uint8_t b = 1;
    mb_core_send(json, strlen(json), with_bytes ? &b : NULL, with_bytes ? 1 : 0);
}

// The `id` a message's text says first (a barrier's is not kept by the queue).
static long long id_said(const char *json) {
    const char *at = strstr(json, "\"id\":");
    return at != NULL ? atoll(at + 5) : -1;
}

// The queue's messages in order, each said by its `id` alone ("b" where it came with bytes), then let go of.
static void q_expect(const char *want) {
    char got[512];
    size_t n = 0;
    got[0] = '\0';
    pthread_mutex_lock(&g_lock);
    int count = 0, opens = 0;
    for (core_msg_node_t *cur = g_head; cur != NULL; cur = cur->next) {
        count += 1;
        opens += cur->prio == CORE_MSG_PRIO_CHAT_SUB;
        if (cur->next == NULL) assert(g_tail == cur);
        n += (size_t)snprintf(got + n, sizeof(got) - n, "%s%s%lld", n ? "," : "", cur->has_bytes ? "b" : "",
                              (long long)id_said(cur->json));
    }
    assert(count == (int)mb_core_queued() && opens == (int)mb_core_open_waiting());
    assert(*mb_core_open_waiting_word() == opens);
    drain_queue_locked();
    assert(mb_core_queued() == 0 && mb_core_open_waiting() == 0);
    pthread_mutex_unlock(&g_lock);
    if (strcmp(got, want) != 0) {
        fprintf(stderr, "queue order: got %s, want %s\n", got, want);
        abort();
    }
}

#define SUB(id, topic) "{\"id\":" #id ",\"subscribe\":{\"topic\":\"" topic "\",\"workspace\":\"w\"}}"
#define KEEP(id) "{\"id\":" #id ",\"call\":\"inbox.keep\",\"params\":{\"workspace\":\"w\",\"key\":\"chat:w/s/c-1\"}}"
#define UI_PREFS(id) PREFS(id, "{\"listFilter\":{\"w\":\"all\"},\"sidebars\":{\"w\":true}}")

#define WINDOW(id) "{\"id\":" #id ",\"call\":\"chat.window\",\"params\":{\"station\":\"w/s\"," \
                   "\"session\":\"chat:c-1\",\"rows\":30},\"auth\":{\"conn\":1,\"authGen\":1,\"workspace\":\"w\"}}"

static void test_window_class(void) {
    assert(prio_of(WINDOW(29), 0) == CORE_MSG_PRIO_CHAT_WINDOW);
    assert(prio_of(WINDOW(29), 1) == CORE_MSG_PRIO_BARRIER);
    assert(prio_of("{\"id\":30,\"params\":{\"station\":\"w/s\",\"thread\":7,\"rows\":30},"
                   "\"auth\":{\"conn\":1,\"authGen\":1,\"workspace\":\"w\"},\"call\":\"chat.window\"}", 0)
           == CORE_MSG_PRIO_CHAT_WINDOW);
    const char *const barriers[] = {
        "{\"id\":1,\"call\":\"chat.window\"}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":null}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":[]}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"subscribe\":{\"topic\":\"chat\"}}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"from\":1}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"unsubscribe\":1}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"cancel\":1}",
        "{\"id\":1,\"call\":\"chat.window\",\"par\\u0061ms\":{}}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"params\":{}}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"id\":2}",
        "{\"id\":1,\"call\":\"chat.window\",\"params\":{},\"call\":\"chat.window\"}",
        "{\"id\":1,\"call\":\"chat.\\u0077indow\",\"params\":{}}",
        "{\"id\":-1,\"call\":\"chat.window\",\"params\":{}}",
        "{\"call\":\"chat.window\",\"params\":{}}",
    };
    for (size_t i = 0; i < sizeof(barriers) / sizeof(barriers[0]); ++i) {
        assert(prio_of(barriers[i], 0) == CORE_MSG_PRIO_BARRIER);
    }
}

static void four_opens(void) {
    q_send(SUB(1, "stations"), 0);
    q_send(WINDOW(2), 0);
    q_send(SUB(3, "chat"), 0);
    q_send(WINDOW(4), 0);
    q_send(SUB(5, "chat"), 0);
    q_send(WINDOW(6), 0);
    q_send(SUB(7, "chat"), 0);
    q_send(WINDOW(8), 0);
    q_send(SUB(9, "chat"), 0);
    assert(g_tail->msg_id == 1 && g_tail->bypass_count == CORE_SUB_BYPASS_CAP);
}

static void test_window_order(void) {
    q_send(SUB(1, "stations"), 0);
    q_send(SUB(2, "chatJobs"), 0);
    q_send(WINDOW(3), 0);
    q_send(SUB(4, "chat"), 0);
    assert(g_head->next->next->bypass_count == 1 && g_tail->bypass_count == 1);
    q_expect("3,4,1,2");

    q_send(SUB(1, "stations"), 0);
    q_send(UI_PREFS(2), 0);
    q_send(KEEP(3), 0);
    q_send(WINDOW(4), 0);
    q_send(SUB(5, "chat"), 0);
    q_expect("4,5,1,2,3");

    q_send(SUB(1, "stations"), 0);
    core_msg_node_t *stations = g_tail;
    q_send(WINDOW(2), 0);
    q_send(SUB(3, "chat"), 0);
    q_send(SUB(4, "chatJobs"), 0);
    q_send(WINDOW(5), 0);
    q_send(SUB(6, "chat"), 0);
    assert(stations->bypass_count == 2 && g_tail->bypass_count == 1);
    q_expect("2,3,5,6,1,4");

    four_opens();
    q_send(WINDOW(10), 0);
    q_send(SUB(11, "chat"), 0);
    q_expect("2,3,4,5,6,7,8,9,1,10,11");
    four_opens();
    q_send(SUB(10, "chatJobs"), 0);
    q_send(WINDOW(11), 0);
    q_send(SUB(12, "chat"), 0);
    assert(g_tail->bypass_count == 1);
    q_expect("2,3,4,5,6,7,8,9,1,11,12,10");

    q_send(SUB(1, "stations"), 0);
    q_send(WINDOW(2), 0);
    assert(g_head->bypass_count == 0);
    q_expect("1,2");
    q_send(WINDOW(1), 0);
    q_send(SUB(2, "stations"), 0);
    q_send(SUB(3, "chat"), 0);
    q_expect("1,3,2");
    q_send(WINDOW(1), 0);
    q_send(WINDOW(2), 0);
    q_send(SUB(3, "chat"), 0);
    q_expect("1,2,3");
    q_send(SUB(1, "stations"), 0);
    q_send(WINDOW(2), 0);
    q_send("{\"id\":3,\"unsubscribe\":7}", 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("1,2,3,4");

    // Either member's id or keyed dependency can keep the pair in place.
    q_send(SUB(2, "stations"), 0);
    q_send(WINDOW(2), 0);
    q_send(SUB(3, "chat"), 0);
    q_expect("2,2,3");
    q_send("{\"id\":1,\"subscribe\":{\"topic\":\"stations\"},\"keyed\":true,\"from\":2}", 0);
    q_send(WINDOW(2), 0);
    q_send(SUB(3, "chat"), 0);
    q_expect("1,2,3");
    q_send(SUB(1, "stations"), 0);
    q_send(WINDOW(2), 0);
    q_send(SUB(2, "chat"), 0);
    q_expect("1,2,2");
    q_send(SUB(1, "stations"), 0);
    q_send(WINDOW(2), 0);
    q_send("{\"id\":3,\"subscribe\":{\"topic\":\"chat\"},\"keyed\":true,\"from\":2}", 0);
    q_expect("1,2,3");
    q_send(SUB(1, "stations"), 0);
    q_send(WINDOW(2), 0);
    q_send("{\"id\":3,\"subscribe\":{\"topic\":\"chat\"},\"keyed\":true,\"from\":1}", 0);
    q_expect("1,2,3");
}

static void test_order(void) {
    q_open();
    test_window_order();
    // a burst as a workspace mounts: the chat first, the rest as they came
    q_send(SUB(1, "stations"), 0);
    q_send(SUB(2, "chats"), 0);
    q_send(SUB(3, "longJobs"), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("4,1,2,3");
    // nothing passed: alone, or after another chat's
    q_send(SUB(4, "chat"), 0);
    q_expect("4");
    q_send(SUB(4, "chat"), 0);
    q_send(SUB(5, "chat"), 0);
    q_expect("4,5");
    // a call, an unsubscribe, bytes: never passed, what is after them passed
    q_send("{\"id\":10,\"call\":\"client.focus\",\"params\":{}}", 0);
    q_send(SUB(2, "chats"), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("10,4,2");
    q_send(SUB(2, "chats"), 0);
    q_send("{\"id\":11,\"unsubscribe\":true}", 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("2,11,4");
    q_send(SUB(2, "chats"), 0);
    q_send(SUB(12, "chats"), 1);
    q_send(SUB(4, "chat"), 0);
    q_expect("2,b12,4");
    // what this bridge cannot read: kept in place, and all before it
    q_send(SUB(2, "chats"), 0);
    q_send("{\"id\":13,\"subscribe\":{\"topic\":\"chats\"}", 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("2,13,4");
    // the same id, or one a keyed subscription names
    q_send("{\"id\":7,\"subscribe\":{\"topic\":\"chats\"}}", 0);
    q_send("{\"id\":7,\"subscribe\":{\"topic\":\"chat\"}}", 0);
    q_expect("7,7");
    q_send(SUB(2, "chats"), 0);
    q_send(SUB(3, "chats"), 0);
    q_send("{\"id\":8,\"subscribe\":{\"topic\":\"chat\"},\"keyed\":true,\"from\":2}", 0);
    q_expect("2,8,3");
    // two chats opened keep their order, both before the others
    q_send(SUB(1, "chats"), 0);
    q_send(SUB(2, "chat"), 0);
    q_send(SUB(3, "longJobs"), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("2,4,1,3");
    // passed over at most CORE_SUB_BYPASS_CAP times: the fifth chat waits behind it
    q_send(SUB(1, "chats"), 0);
    q_send(SUB(21, "chat"), 0);
    q_send(SUB(22, "chat"), 0);
    q_send(SUB(23, "chat"), 0);
    q_send(SUB(24, "chat"), 0);
    q_send(SUB(25, "chat"), 0);
    q_expect("21,22,23,24,1,25");
    // only those after the last held one are passed, each counted
    q_send(SUB(1, "stations"), 0);
    q_send(SUB(2, "chat"), 0);
    q_send(SUB(3, "chats"), 0);
    q_send(SUB(4, "chat"), 0);
    pthread_mutex_lock(&g_lock);
    assert(g_head->msg_id == 2 && g_head->next->msg_id == 4);
    assert(g_head->next->next->msg_id == 1 && g_head->next->next->bypass_count == 2);
    assert(g_tail->msg_id == 3 && g_tail->bypass_count == 1);
    pthread_mutex_unlock(&g_lock);
    q_expect("2,4,1,3");
    // a call no chat reads is passed as a subscription is, all of them kept in the order they came
    q_send(SUB(1, "chats"), 0);
    q_send(UI_PREFS(2), 0);
    q_send(KEEP(3), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("4,1,2,3");
    q_send(KEEP(1), 0);
    q_send(UI_PREFS(2), 0);
    q_send(KEEP(3), 0);
    q_send(SUB(5, "workspaceMarks"), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("4,1,2,3,5");
    // a prefs.set a chat may read, or any other call: never passed, what is after it passed
    q_send(SUB(1, "chats"), 0);
    q_send(PREFS(2, "{\"workspace\":\"w2\"}"), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("1,2,4");
    q_send(UI_PREFS(1), 0);
    q_send(PREFS(2, "{\"sidebars\":{},\"chatTabs\":{}}"), 0);
    q_send(KEEP(3), 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("1,2,4,3");
    q_send(UI_PREFS(2), 0);
    q_send("{\"id\":3,\"call\":\"prefs.get\",\"params\":{}}", 0);
    q_send(SUB(4, "chat"), 0);
    q_expect("2,3,4");
    q_send(KEEP(2), 1);
    q_send(SUB(4, "chat"), 0);
    q_expect("b2,4");
    // its id, or one a keyed subscription names
    q_send(KEEP(7), 0);
    q_send("{\"id\":7,\"subscribe\":{\"topic\":\"chat\"}}", 0);
    q_expect("7,7");
    q_send(UI_PREFS(2), 0);
    q_send("{\"id\":8,\"subscribe\":{\"topic\":\"chat\"},\"keyed\":true,\"from\":2}", 0);
    q_expect("2,8");
    // passed over at most CORE_SUB_BYPASS_CAP times, as a subscription is
    q_send(UI_PREFS(1), 0);
    q_send(KEEP(2), 0);
    q_send(SUB(21, "chat"), 0);
    q_send(SUB(22, "chat"), 0);
    q_send(SUB(23, "chat"), 0);
    q_send(SUB(24, "chat"), 0);
    q_send(SUB(25, "chat"), 0);
    q_expect("21,22,23,24,1,2,25");
    pthread_mutex_lock(&g_lock);
    g_started = 0;
    pthread_mutex_unlock(&g_lock);
    printf("core_queue_order_test: order OK\n");
}

// ── 3. A held worker ──

typedef struct order_state {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int held;
    int release;
    int sent;
    char order[256];
    size_t n;
} order_state_t;

static order_state_t g_os = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, 0, 0, 0, {0}, 0};

static void os_start(const char *d, const char *o, int b, void *u) {
    (void)d;
    (void)o;
    (void)b;
    (void)u;
}

static void os_send(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *u) {
    (void)bytes;
    (void)blen;
    (void)u;
    (void)len;
    long long id = id_said(json);
    pthread_mutex_lock(&g_os.mu);
    if (g_os.sent == 0) {
        g_os.held = 1;
        pthread_cond_broadcast(&g_os.cv);
        while (!g_os.release) pthread_cond_wait(&g_os.cv, &g_os.mu);
    } else {
        g_os.n += (size_t)snprintf(g_os.order + g_os.n, sizeof(g_os.order) - g_os.n, "%s%lld", g_os.n ? "," : "",
                                   id);
    }
    g_os.sent += 1;
    pthread_cond_broadcast(&g_os.cv);
    pthread_mutex_unlock(&g_os.mu);
}

static void os_stop(void *u) {
    (void)u;
}

static void os_message(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
    (void)json;
    (void)len;
    (void)bytes;
    (void)blen;
    (void)ctx;
}

// A worker held on `held` while `msgs` come: the order it takes them in is `want`.
static void run_worker(const char *held, const char *const *msgs, int n, const char *want) {
    pthread_mutex_lock(&g_os.mu);
    g_os.held = g_os.release = g_os.sent = 0;
    g_os.n = 0;
    g_os.order[0] = '\0';
    pthread_mutex_unlock(&g_os.mu);
    mb_core_driver_t drv = {os_start, os_send, os_stop, NULL, NULL, NULL};
    mb_core_register_driver(&drv);
    mb_core_start("/tmp/pion-core-order-test", "https://app.still.fail", 0, os_message, NULL);
    q_send(held, 0);
    pthread_mutex_lock(&g_os.mu);
    while (!g_os.held) pthread_cond_wait(&g_os.cv, &g_os.mu);
    pthread_mutex_unlock(&g_os.mu);
    for (int i = 0; i < n; i++) q_send(msgs[i], 0);
    pthread_mutex_lock(&g_os.mu);
    g_os.release = 1;
    pthread_cond_broadcast(&g_os.cv);
    while (g_os.sent < n + 1) pthread_cond_wait(&g_os.cv, &g_os.mu);
    pthread_mutex_unlock(&g_os.mu);
    mb_core_stop();
    mb_core_register_driver(NULL);
    if (strcmp(g_os.order, want) != 0) {
        fprintf(stderr, "worker order: got %s, want %s\n", g_os.order, want);
        abort();
    }
    printf("core_queue_order_test: worker OK (%s)\n", g_os.order);
}

static void test_worker(void) {
    const char *const open_chat[] = {SUB(1, "stations"), SUB(2, "chatJobs"), WINDOW(3), SUB(4, "chat")};
    run_worker("{\"id\":100,\"call\":\"client.focus\"}", open_chat, 4, "3,4,1,2");
    const char *const page[] = {SUB(1, "stations"), SUB(2, "chats"), "{\"id\":3,\"call\":\"prefs.set\"}",
                                SUB(4, "longJobs"), SUB(5, "chat")};
    run_worker("{\"id\":100,\"call\":\"client.focus\"}", page, 5, "1,2,3,5,4");
    // a chat tapped as the page keeps where it is: the chat's first, the rest in the order they came
    const char *const tap[] = {SUB(1, "chats"), SUB(2, "workspaceMarks"), UI_PREFS(3), KEEP(4), SUB(5, "chat")};
    run_worker("{\"id\":100,\"call\":\"client.focus\"}", tap, 5, "5,1,2,3,4");
    // a workspace moved: the chat waits behind it
    const char *const moved[] = {SUB(1, "chats"), PREFS(3, "{\"workspace\":\"w2\"}"), KEEP(4), SUB(5, "chat")};
    run_worker("{\"id\":100,\"call\":\"client.focus\"}", moved, 4, "1,3,5,4");
}

int main(void) {
    test_classify();
    test_classify_calls();
    test_window_class();
    test_order();
    test_worker();
    return 0;
}
