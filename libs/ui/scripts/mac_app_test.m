// src/host/mac_app.m's sleep, wake and display-link tests: display links paused across display and system sleep (never
// unpaused while displays are off, across tell_state, requestFrame and wake_after), all links across windows and the
// titlebar spring invalidated to zero before fresh ones are bound on wake or screen reconfiguration, DarkWake keeping
// links paused while displays stay off, reverse wake ordering reporting away time once, wedged display links replaced
// and drawn without timers, stale sleep flags cleared once the display is active again, and the menu bar given again
// with only its items' enabled changed set in place (whatever AppKit put into its menus), made anew for anything else,
// and a URL opened only where an app takes it, without waiting for that app to launch:
//   cc -Wall -Werror -fobjc-arc -I src/host -I "$MOON_HOME/include" scripts/mac_app_test.m
//     -framework Cocoa -framework QuartzCore -framework Metal -framework UserNotifications -framework Security -o out/mac_app_test && out/mac_app_test
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/message.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static CFTimeInterval fake_media_time = 10.0;
static uint64_t fake_mono_ns = 10000000000ull;
static BOOL fake_app_active = YES;
static BOOL fake_display_active = YES;

@interface FakeDisplayLink : NSObject
@property(nonatomic, weak) id target;
@property(nonatomic) SEL selector;
@property(nonatomic) BOOL paused;
@property(nonatomic) BOOL invalidated;
@property(nonatomic) BOOL addedToRunLoop;
@property(nonatomic) CFTimeInterval timestamp;
@property(nonatomic) CFTimeInterval targetTimestamp;
@property(nonatomic) CAFrameRateRange preferredFrameRateRange;
- (void)fire;
@end

static int live_links;
static int total_links_made;
static int min_live_links_seen;
static NSMutableArray<FakeDisplayLink *> *made_links;

@implementation FakeDisplayLink
- (instancetype)init {
  if (!(self = [super init])) return nil;
  _timestamp = fake_media_time;
  _targetTimestamp = fake_media_time + (1.0 / 60.0);
  live_links++;
  total_links_made++;
  if (!made_links) made_links = [NSMutableArray array];
  [made_links addObject:self];
  return self;
}
- (void)addToRunLoop:(NSRunLoop *)runloop forMode:(NSRunLoopMode)mode {
  (void)runloop, (void)mode;
  self.addedToRunLoop = YES;
}
- (void)invalidate {
  if (self.invalidated) return;
  self.invalidated = YES;
  live_links--;
  if (live_links < min_live_links_seen) min_live_links_seen = live_links;
}
- (void)fire {
  if (self.invalidated || self.paused || !self.target || !self.selector) return;
  self.timestamp = fake_media_time;
  self.targetTimestamp = fake_media_time + (1.0 / 60.0);
  ((void (*)(id, SEL, id))objc_msgSend)(self.target, self.selector, self);
}
@end

static id test_make_display_link(NSView *view, id target, SEL sel) {
  (void)view;
  FakeDisplayLink *l = [FakeDisplayLink new];
  l.target = target;
  l.selector = sel;
  return l;
}

#define MB_HOST_MEDIA_TIME() (fake_media_time)
#define MB_HOST_MONO_NS() (fake_mono_ns)
#define MB_MAKE_DISPLAY_LINK(view, target, sel) test_make_display_link((view), (target), (sel))
#define MB_APP_IS_ACTIVE() (fake_app_active)
#define MB_HOST_DISPLAY_ACTIVE(w) ((void)(w), fake_display_active)

// (the system's apps for a URL and its opening, never a browser or another app launched from a test)
static int url_app_asks, url_opens;
static NSURL *url_app_said;
static NSURL *url_last_opened;
static NSError *url_open_fails;
static int url_defer_open;
static void (^url_deferred_cb)(NSRunningApplication *, NSError *);
static NSURL *test_url_app(NSURL *u) {
  (void)u;
  url_app_asks++;
  return url_app_said;
}
static void test_open_url_async(NSURL *u, void (^cb)(NSRunningApplication *, NSError *)) {
  url_last_opened = u;
  url_opens++;
  if (url_defer_open) {
    url_deferred_cb = [cb copy];
    return;
  }
  cb(nil, url_open_fails);
}
#define MB_MAC_URL_APP(u) test_url_app(u)
#define MB_MAC_OPEN_URL_ASYNC(u, cb) test_open_url_async((u), (cb))

// Deterministic updater hooks for section 14 (no real processes, no NSApp terminate, isolated temp state dir).
static int32_t fake_app_ver = 0;
static NSString *fake_updater_state_dir;
static NSString *fake_updater_helper;
static NSURL *fake_updater_home;
static int updater_terminate_calls;
static BOOL updater_spawn_should_fail;
static NSMutableArray<NSDictionary *> *updater_spawn_calls;
static dispatch_semaphore_t updater_spawn_sem;
static BOOL test_updater_spawn(NSString *exe, NSArray<NSString *> *args, BOOL detached, NSString **why) {
  @synchronized(updater_spawn_calls) {
    if (!updater_spawn_calls) updater_spawn_calls = [NSMutableArray array];
    [updater_spawn_calls addObject:@{
      @"exe" : exe ?: @"",
      @"args" : args ?: @[],
      @"detached" : @(detached),
    }];
  }
  if (updater_spawn_sem) dispatch_semaphore_signal(updater_spawn_sem);
  if (updater_spawn_should_fail) {
    if (why) *why = @"simulated spawn error";
    return NO;
  }
  return YES;
}
static BOOL updater_accept_should_reject;
static BOOL test_updater_spawn_accept(NSString *exe, NSArray<NSString *> *args, NSString *acceptPath, NSString **why) {
  @synchronized(updater_spawn_calls) {
    if (!updater_spawn_calls) updater_spawn_calls = [NSMutableArray array];
    [updater_spawn_calls addObject:@{
      @"exe" : exe ?: @"",
      @"args" : args ?: @[],
      @"detached" : @(YES),
      @"acceptPath" : acceptPath ?: @"",
    }];
  }
  if (updater_spawn_sem) dispatch_semaphore_signal(updater_spawn_sem);
  if (updater_spawn_should_fail || updater_accept_should_reject) {
    if (why) *why = updater_accept_should_reject ? @"simulated preflight rejection" : @"simulated spawn error";
    return NO;
  }
  return YES;
}
#define MB_MAC_APP_VERSION() (fake_app_ver)
#define MB_MAC_UPDATER_STATE_DIR() (fake_updater_state_dir ?: NSTemporaryDirectory())
#define MB_MAC_UPDATER_HELPER() (fake_updater_helper ?: @"")
#define MB_MAC_UPDATER_HOME() (fake_updater_home ?: [NSURL fileURLWithPath:@"/Applications/Test.app"])
#define MB_MAC_UPDATER_SPAWN(exe, args, detached, why) test_updater_spawn((exe), (args), (detached), (why))
#define MB_MAC_UPDATER_SPAWN_ACCEPT(exe, args, accept_path, why) test_updater_spawn_accept((exe), (args), (accept_path), (why))
static BOOL fake_in_bundle = NO;
#define MB_MAC_IN_BUNDLE() (fake_in_bundle)
#define MB_MAC_TERMINATE() (updater_terminate_calls++)

#import "mac_app.m"
#include <unistd.h>

// Minimal runtime and renderer/views stubs for linking mac_app.m without MoonBit's runtime or a GPU swapchain.
moonbit_string_t moonbit_make_string_raw(int32_t size) {
  int32_t n = size > 0 ? size : 0;
  struct moonbit_object *obj = calloc(1, sizeof(struct moonbit_object) + (size_t)(n + 1) * sizeof(uint16_t));
  obj->rc = 1u << MOONBIT_RC_COUNT_SHIFT;
  obj->meta = (uint32_t)n;
  return (moonbit_string_t)(obj + 1);
}
moonbit_string_t moonbit_make_string(int32_t size, uint16_t value) {
  moonbit_string_t s = moonbit_make_string_raw(size);
  for (int32_t i = 0; i < size; i++) s[i] = value;
  return s;
}
moonbit_bytes_t moonbit_make_bytes(int32_t size, int value) {
  int32_t n = size > 0 ? size : 0;
  struct moonbit_object *obj = calloc(1, sizeof(struct moonbit_object) + (size_t)(n + 1));
  obj->rc = 1u << MOONBIT_RC_COUNT_SHIFT;
  obj->meta = (uint32_t)n;
  moonbit_bytes_t b = (moonbit_bytes_t)(obj + 1);
  if (n > 0) memset(b, value, (size_t)n);
  return b;
}
moonbit_string_t mb_string_from_ns(NSString *s) {
  if (!s.length) return moonbit_make_string_raw(0);
  NSUInteger len = s.length;
  moonbit_string_t out = moonbit_make_string_raw((int32_t)len);
  [s getCharacters:out range:NSMakeRange(0, len)];
  return out;
}
NSString *mb_ns_from_string(moonbit_string_t s) {
  if (!s) return @"";
  int32_t len = Moonbit_array_length(s);
  return len > 0 ? [NSString stringWithCharacters:s length:(NSUInteger)len] : @"";
}

static int active_render_wid;
static int trims_by_wid[MB_WINS];
static int presents_by_wid[MB_WINS];
static int sizes_by_wid[MB_WINS];

void mb_render_init(CAMetalLayer *layer) { (void)layer; }
void mb_render_use(int wid) {
  if (wid >= 0 && wid < MB_WINS) active_render_wid = wid;
}
void mb_render_forget(int wid) { (void)wid; }
void mb_render_set_size(double w, double h, double scale) {
  (void)w, (void)h, (void)scale;
  sizes_by_wid[active_render_wid]++;
}
void mb_render_present(const double *inst, int32_t count, double r, double g, double b) {
  (void)inst, (void)count, (void)r, (void)g, (void)b;
  presents_by_wid[active_render_wid]++;
}
void mb_render_trim(void) { trims_by_wid[active_render_wid]++; }
void mb_render_set_clear(int wid, int on) { (void)wid, (void)on; }
void mb_render_set_bands(double top, double bottom, uint32_t ground) { (void)top, (void)bottom, (void)ground; }
static int test_adaptive_settling[MB_WINS];
static int test_adaptive_steps[MB_WINS];
int mb_render_adaptive_settling_of(int wid) {
  return (wid >= 0 && wid < MB_WINS) ? test_adaptive_settling[wid] : 0;
}
int mb_render_adaptive_step(int wid) {
  if (wid < 0 || wid >= MB_WINS || !test_adaptive_settling[wid]) return 0;
  test_adaptive_steps[wid]++;
  return 1;
}
int mb_render_snapshot(const char *path) {
  (void)path;
  return 1;
}
void mb_text_set_scale(double scale) { (void)scale; }

NSView *mb_views_root(CGRect frame) { return [[NSView alloc] initWithFrame:NSRectFromCGRect(frame)]; }
NSView *mb_views_root_of(int wid, CGRect frame) {
  (void)wid;
  return [[NSView alloc] initWithFrame:NSRectFromCGRect(frame)];
}
void mb_views_use(int wid) { (void)wid; }
void mb_views_forget(int wid) { (void)wid; }
int mb_views_pass_through(double x, double y) {
  (void)x, (void)y;
  return 0;
}
int mb_views_point_in_page(double x, double y) {
  (void)x, (void)y;
  return 0;
}
int mb_views_page_tracking(id ta) {
  (void)ta;
  return 0;
}
int mb_views_owns_view(id view) {
  (void)view;
  return 0;
}
void mb_views_sync_hover(double x, double y, id event) {
  (void)x, (void)y, (void)event;
}
void mb_views_clear_hover(id event) { (void)event; }
void mb_views_set_window_visible(int wid, int visible) {
  (void)wid, (void)visible;
}
void mb_views_set_app_hidden(int hidden) { (void)hidden; }
const char *mb_views_touch_at(double x, double y, double *slop) {
  (void)x, (void)y, (void)slop;
  return NULL;
}
void mb_views_snap_all(void) {}
int mb_views_snapping(void) { return 0; }

// Offscreen window whose visibility, miniaturization, occlusion and key state are controlled deterministically.
@interface TestWindow : NSWindow
@property(nonatomic) BOOL testVisible;
@property(nonatomic) BOOL testMiniaturized;
@property(nonatomic) BOOL testOccluded;
@property(nonatomic) BOOL testKey;
@property(nonatomic) BOOL testFullScreen;
@property(nonatomic) int toggleFullScreenCalls;
@property(nonatomic) int orderOutCalls;
@property(nonatomic) int closeCalls;
@end

@implementation TestWindow
- (instancetype)initWithSize:(NSSize)size {
  self = [super initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
                          styleMask:NSWindowStyleMaskBorderless
                            backing:NSBackingStoreBuffered
                              defer:YES];
  if (self) {
    _testVisible = YES;
    _testKey = YES;
  }
  return self;
}
- (NSWindowStyleMask)styleMask {
  NSWindowStyleMask base = [super styleMask];
  return self.testFullScreen ? (base | NSWindowStyleMaskFullScreen) : (base & ~NSWindowStyleMaskFullScreen);
}
- (BOOL)isVisible { return self.testVisible; }
- (BOOL)isMiniaturized { return self.testMiniaturized; }
- (NSWindowOcclusionState)occlusionState {
  return self.testVisible && !self.testMiniaturized && !self.testOccluded ? NSWindowOcclusionStateVisible : 0;
}
- (BOOL)isKeyWindow { return self.testKey; }
- (CGFloat)backingScaleFactor { return 2.0; }
- (void)toggleFullScreen:(id)sender {
  (void)sender;
  self.toggleFullScreenCalls++;
}
- (void)orderOut:(id)sender {
  (void)sender;
  self.orderOutCalls++;
  self.testVisible = NO;
}
- (void)makeKeyAndOrderFront:(id)sender {
  (void)sender;
  self.testVisible = YES;
}
- (void)close {
  self.closeCalls++;
  self.testVisible = NO;
}
@end

static int failed;
#define CHECK(c)                                                      \
  do {                                                                \
    if (!(c)) {                                                       \
      fprintf(stderr, "%s:%d: failed: %s\n", __FILE__, __LINE__, #c); \
      failed = 1;                                                     \
    }                                                                 \
  } while (0)

static int last_app_state = -1;
static int app_state_calls;
static void on_test_app_state(int32_t s) {
  last_app_state = s;
  app_state_calls++;
  // Match ui/app.mbt's app_state_taken, which calls h_request_frame() on every state transition (including s == 0).
  mb_host_request_frame();
}

static int frame_calls_by_wid[MB_WINS];
static double last_frame_late_by_wid[MB_WINS];
static int test_want_next_by_wid[MB_WINS];
static void on_test_frame(double w, double h, double scale, double t) {
  (void)w, (void)h, (void)scale, (void)t;
  frame_calls_by_wid[win_active]++;
  last_frame_late_by_wid[win_active] = mb_host_frame_late();
  double inst[24] = {0};
  mb_host_present(inst, 1, 0.1, 0.2, 0.3);
  if (test_want_next_by_wid[win_active] > 0) {
    test_want_next_by_wid[win_active]--;
    MBView *v = win_slots[@(win_active)].view;
    if (v) v.wantFrame = YES;
  }
}
static void on_noop_pointer(int32_t k, double x, double y, int32_t b) { (void)k, (void)x, (void)y, (void)b; }
static void on_noop_wheel(double x, double y, double dx, double dy, int32_t ph) {
  (void)x, (void)y, (void)dx, (void)dy, (void)ph;
}
static int key_calls;
static int32_t last_key_code;
static int32_t last_key_mods;
static void on_test_key(int32_t k, int32_t m) {
  last_key_code = k;
  last_key_mods = m;
  key_calls++;
}
static int32_t last_text_kind;
static int32_t last_text_a;
static int32_t last_text_b;
static NSString *last_text_str;
static void on_noop_text(int32_t k, moonbit_string_t s, int32_t a, int32_t b) {
  last_text_kind = k;
  last_text_a = a;
  last_text_b = b;
  last_text_str = mb_ns_from_string(s);
}

// Deterministic stand-in for AppKit's interpretKeyEvents: so keyDown tests do not depend on a live WindowServer
// or the machine's current input source.
enum {
  INTERPRET_NOOP = 0,
  INTERPRET_COCOA_EDIT = 1,
  INTERPRET_INSERT_TEXT = 2,
  INTERPRET_MARK_TEXT = 3,
  INTERPRET_SILENT_IME = 4,
};

@interface TestKeyView : MBView
@property(nonatomic) int interpretMode;
@end

@implementation TestKeyView
- (void)interpretKeyEvents:(NSArray<NSEvent *> *)eventArray {
  (void)eventArray;
  switch (self.interpretMode) {
    case INTERPRET_NOOP: [self doCommandBySelector:@selector(noop:)]; break;
    case INTERPRET_COCOA_EDIT: [self doCommandBySelector:@selector(moveToBeginningOfParagraph:)]; break;
    case INTERPRET_INSERT_TEXT: [self insertText:@"a" replacementRange:NSMakeRange(NSNotFound, 0)]; break;
    case INTERPRET_MARK_TEXT:
      [self setMarkedText:@"ni" selectedRange:NSMakeRange(2, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
      break;
    default: break;
  }
}
@end

static NSEvent *make_key_event(NSInteger winNum, NSString *chars, NSString *raw, NSEventModifierFlags mods,
                               unsigned short keyCode) {
  return [NSEvent keyEventWithType:NSEventTypeKeyDown
                          location:NSZeroPoint
                     modifierFlags:mods
                         timestamp:fake_media_time
                      windowNumber:winNum
                           context:nil
                        characters:chars
       charactersIgnoringModifiers:raw
                         isARepeat:NO
                           keyCode:keyCode];
}

// Read all posted "system" JSON messages to inspect {"shown":{"away":...}} notifications.
static NSMutableArray<NSDictionary *> *take_system_messages(void) {
  NSMutableArray<NSDictionary *> *out = [NSMutableArray array];
  int32_t n = mb_host_post_take();
  for (int32_t i = 0; i < n; i++) {
    NSString *ch = mb_ns_from_string(mb_host_post_next());
    if ([ch isEqualToString:@"system"]) {
      NSData *d = [mb_ns_from_string(mb_host_post_json()) dataUsingEncoding:NSUTF8StringEncoding];
      NSDictionary *json = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
      if ([json isKindOfClass:NSDictionary.class]) [out addObject:json];
    }
  }
  return out;
}

static MBWinSlot *attach_test_window(int wid, TestWindow *w) {
  NSRect r = NSMakeRect(0, 0, 800, 600);
  NSView *box = [[NSView alloc] initWithFrame:r];
  box.wantsLayer = YES;
  win_making = wid;
  MBView *v = [[MBView alloc] initWithFrame:r];
  win_making = 0;
  [box addSubview:v];
  w.contentView = box;
  MBWinSlot *slot = [MBWinSlot new];
  slot.wid = wid;
  slot.win = w;
  slot.box = box;
  slot.view = v;
  slot.a11yNodes = [NSMutableDictionary new];
  slot.a11yElements = [NSMutableDictionary new];
  slot.zoom = 1.0;
  win_slots[@(wid)] = slot;
  return slot;
}

// The menu bar as an app gives it (mb_host_menu_setup): a chat's items enabled or not, its keys, a tray of its own
static NSArray *test_menus(BOOL in_chat, NSString *find_keys, NSString *go_title, BOOL extra, BOOL tray, BOOL tray_on) {
  NSMutableArray *go = [@[
    @{@"title" : @"Previous", @"action" : @"chat.prev", @"keys" : @"Mod+Alt+Up", @"enabled" : @YES},
    @{@"separator" : @YES},
    @{@"title" : @"Latest", @"action" : @"chat.latest", @"enabled" : @(in_chat)},
    @{@"title" : @"Find", @"action" : @"chat.find", @"keys" : find_keys, @"enabled" : @(in_chat)},
  ] mutableCopy];
  if (extra) [go addObject:@{@"title" : @"More", @"action" : @"chat.more", @"enabled" : @YES}];
  NSMutableArray *menus = [@[
    @{@"title" : @"App", @"role" : @"app", @"items" : @[
      @{@"title" : @"About {app}", @"role" : @"about"}, @{@"separator" : @YES},
      @{@"title" : @"Services", @"role" : @"services"}, @{@"separator" : @YES},
      @{@"title" : @"Quit", @"role" : @"quit", @"enabled" : @(in_chat)},
    ]},
    @{@"title" : go_title, @"role" : @"actions", @"items" : go},
    @{@"title" : @"Chat", @"role" : @"actions", @"items" : @[
      @{@"title" : @"Stop", @"action" : @"chat.stop", @"enabled" : @(in_chat)},
    ]},
    @{@"title" : @"Window", @"role" : @"window", @"items" : @[
      @{@"title" : @"Minimize", @"role" : @"minimize"}, @{@"separator" : @YES},
      @{@"title" : @"Front", @"role" : @"front"},
    ]},
  ] mutableCopy];
  [menus addObject:@{@"role" : @"tray", @"macos" : @(tray), @"title" : @"T", @"items" : @[
    @{@"title" : @"Open", @"role" : @"show"}, @{@"separator" : @YES},
    @{@"title" : @"New chat", @"action" : @"chat.new", @"enabled" : @(tray_on)},
  ]}];
  return menus;
}
static void test_menu_setup(NSArray *menus) {
  NSData *d = [NSJSONSerialization dataWithJSONObject:menus options:0 error:NULL];
  mb_host_menu_setup(mb_string_from_ns([[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding]));
}
static NSMenuItem *test_menu_item(NSMenu *bar, NSInteger menu, NSInteger item) {
  return [[bar itemAtIndex:menu].submenu itemAtIndex:item];
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    app_cb = (mb_callbacks){on_test_frame, on_noop_pointer, on_noop_wheel, on_test_key, on_noop_text};
    mb_cb = (mb_callbacks){on_test_frame, win_pointer, win_wheel, win_key, win_text};
    mb_host_set_app_state(on_test_app_state);

    win_slots = [NSMutableDictionary new];
    TestWindow *w0 = [[TestWindow alloc] initWithSize:NSMakeSize(800, 600)];
    TestWindow *w1 = [[TestWindow alloc] initWithSize:NSMakeSize(640, 480)];
    MBWinSlot *s0 = attach_test_window(0, w0);
    the_box = s0.box;
    the_view = s0.view;
    MBWinSlot *s1 = attach_test_window(1, w1);

    watch_sleep();
    [[NSNotificationCenter defaultCenter] addObserverForName:NSWindowDidChangeScreenNotification
                                                      object:w0
                                                       queue:nil
                                                  usingBlock:^(NSNotification *n) {
                                                    (void)n;
                                                    screen_changed(w0);
                                                  }];
    [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidChangeScreenParametersNotification
                                                      object:nil
                                                       queue:nil
                                                  usingBlock:^(NSNotification *n) {
                                                    (void)n;
                                                    screen_changed(nil);
                                                  }];

    tell_state();
    CHECK(last_app_state == 3);
    CHECK(window_seen == 1);
    FakeDisplayLink *l0 = (FakeDisplayLink *)s0.view.link;
    FakeDisplayLink *l1 = (FakeDisplayLink *)s1.view.link;
    CHECK(l0 != nil && !l0.paused && l0.addedToRunLoop);
    CHECK(l1 != nil && !l1.paused && l1.addedToRunLoop);

    // Initial tick draws both windows cleanly and pauses idle links.
    [l0 fire];
    [l1 fire];
    CHECK(frame_calls_by_wid[0] == 1 && presents_by_wid[0] == 1);
    CHECK(frame_calls_by_wid[1] == 1 && presents_by_wid[1] == 1);
    CHECK(l0.paused && l1.paused);

    // 1. Display sleep finishes the buttons' spring, trims every window, reports state 0, and keeps all links paused across
    //    state_cb's own requestFrame, extra requestFrame calls, and wake_after expirations.
    setup_inset = 1;
    window_shown = YES;
    mb_host_window_buttons_down(12.0, 200.0);
    FakeDisplayLink *btnLink = (FakeDisplayLink *)s0.buttonsLink;
    CHECK(btnLink != nil && !btnLink.invalidated);
    CHECK(live_links == 3);

    NSNotificationCenter *ws = NSWorkspace.sharedWorkspace.notificationCenter;
    fake_display_active = NO;
    [ws postNotificationName:NSWorkspaceScreensDidSleepNotification object:NSWorkspace.sharedWorkspace];
    CHECK(screens_asleep == 1);
    CHECK(window_seen == 0);
    CHECK(last_app_state == 0);
    CHECK(btnLink.invalidated && s0.buttonsLink == nil && s0.buttonsDown == 12.0);
    CHECK(trims_by_wid[0] == 1 && trims_by_wid[1] == 1);
    // Even though on_test_app_state(0) called mb_host_request_frame(), neither link may unpause while displays are off.
    CHECK(s0.view.wantFrame && s1.view.wantFrame);
    CHECK(l0.paused && l1.paused);
    CHECK(s0.view.linkAskedAt == 0 && s1.view.linkAskedAt == 0);

    // Additional frame requests and due wake_after callbacks during display sleep keep links paused too.
    mb_host_request_frame();
    CHECK(l0.paused && l1.paused);
    mb_host_wake_after(50.0);
    CHECK(wake_for > 0);
    wake_after_due(wake_for);
    CHECK(wake_for < 0);
    CHECK(l0.paused && l1.paused);

    // Window 0 drops any accidental present while unseen; the buttons snap immediately without creating a link.
    double dummy[24] = {0};
    mb_host_present(dummy, 1, 0, 0, 0);
    CHECK(presents_by_wid[0] == 1);
    mb_host_window_buttons_down(6.0, 200.0);
    CHECK(s0.buttonsLink == nil && s0.buttonsDown == 6.0);

    // 2. Display wake invalidates ALL old links (live_links drops to 0) before creating fresh links, restores state 3,
    //    and renders frames on the new links.
    min_live_links_seen = live_links;
    fake_display_active = YES;
    fake_media_time += 5.0;
    [ws postNotificationName:NSWorkspaceScreensDidWakeNotification object:NSWorkspace.sharedWorkspace];
    CHECK(screens_asleep == 0);
    CHECK(window_seen == 1);
    CHECK(last_app_state == 3);
    CHECK(min_live_links_seen == 0);
    CHECK(l0.invalidated && l1.invalidated);
    FakeDisplayLink *woke0 = (FakeDisplayLink *)s0.view.link;
    FakeDisplayLink *woke1 = (FakeDisplayLink *)s1.view.link;
    CHECK(woke0 != nil && woke0 != l0 && !woke0.invalidated && !woke0.paused);
    CHECK(woke1 != nil && woke1 != l1 && !woke1.invalidated && !woke1.paused);
    [woke0 fire];
    [woke1 fire];
    CHECK(presents_by_wid[0] == 2 && presents_by_wid[1] == 2);
    CHECK(woke0.paused && woke1.paused);
    [take_system_messages() removeAllObjects];

    // 3. System sleep + DarkWake (DidWake while display remains inactive) reports sleep duration once, keeps
    //    screens_asleep == 1 and links paused until ScreensDidWake arrives.
    fake_display_active = NO;
    fake_mono_ns = 20000000000ull;
    [ws postNotificationName:NSWorkspaceWillSleepNotification object:NSWorkspace.sharedWorkspace];
    [ws postNotificationName:NSWorkspaceScreensDidSleepNotification object:NSWorkspace.sharedWorkspace];
    CHECK(asleep_at == 20000000000ull && screens_asleep == 1);
    CHECK(woke0.paused && woke1.paused);

    // DarkWake 15s later: display is still powered off.
    fake_mono_ns = 35000000000ull;
    [ws postNotificationName:NSWorkspaceDidWakeNotification object:NSWorkspace.sharedWorkspace];
    CHECK(asleep_at == 0 && screens_asleep == 1 && window_seen == 0);
    NSMutableArray<NSDictionary *> *msgs = take_system_messages();
    CHECK(msgs.count == 1 && fabs([msgs[0][@"shown"][@"away"] doubleValue] - 15000.0) < 0.01);
    FakeDisplayLink *dark0 = (FakeDisplayLink *)s0.view.link;
    FakeDisplayLink *dark1 = (FakeDisplayLink *)s1.view.link;
    CHECK(dark0.paused && dark1.paused);

    // User later wakes the screens: links rebind and unpause, and no second away message is emitted.
    fake_display_active = YES;
    fake_mono_ns = 40000000000ull;
    [ws postNotificationName:NSWorkspaceScreensDidWakeNotification object:NSWorkspace.sharedWorkspace];
    CHECK(screens_asleep == 0 && window_seen == 1 && last_app_state == 3);
    CHECK(take_system_messages().count == 0);
    FakeDisplayLink *afterDark0 = (FakeDisplayLink *)s0.view.link;
    FakeDisplayLink *afterDark1 = (FakeDisplayLink *)s1.view.link;
    CHECK(!afterDark0.paused && !afterDark1.paused);
    [afterDark0 fire];
    [afterDark1 fire];
    CHECK(presents_by_wid[0] == 3 && presents_by_wid[1] == 3);

    // 4. Reverse wake order (ScreensDidWake arriving 20ms before DidWake) emits shown.away once, not twice.
    fake_display_active = NO;
    fake_mono_ns = 50000000000ull;
    [ws postNotificationName:NSWorkspaceWillSleepNotification object:NSWorkspace.sharedWorkspace];
    [ws postNotificationName:NSWorkspaceScreensDidSleepNotification object:NSWorkspace.sharedWorkspace];
    fake_display_active = YES;
    fake_mono_ns = 80000000000ull;
    [ws postNotificationName:NSWorkspaceScreensDidWakeNotification object:NSWorkspace.sharedWorkspace];
    fake_mono_ns = 80020000000ull;
    [ws postNotificationName:NSWorkspaceDidWakeNotification object:NSWorkspace.sharedWorkspace];
    msgs = take_system_messages();
    CHECK(msgs.count == 1 && fabs([msgs[0][@"shown"][@"away"] doubleValue] - 30000.0) < 0.01);
    [(FakeDisplayLink *)s0.view.link fire];
    [(FakeDisplayLink *)s1.view.link fire];

    // 5. External monitor hotplug (NSApplicationDidChangeScreenParametersNotification / NSWindowDidChangeScreenNotification)
    //    drops live_links to 0 and rebinds fresh links even when displayID stays the same.
    FakeDisplayLink *prePlug0 = (FakeDisplayLink *)s0.view.link;
    FakeDisplayLink *prePlug1 = (FakeDisplayLink *)s1.view.link;
    min_live_links_seen = live_links;
    [[NSNotificationCenter defaultCenter] postNotificationName:NSApplicationDidChangeScreenParametersNotification
                                                        object:NSApp];
    CHECK(min_live_links_seen == 0);
    CHECK(prePlug0.invalidated && prePlug1.invalidated);
    FakeDisplayLink *postPlug0 = (FakeDisplayLink *)s0.view.link;
    FakeDisplayLink *postPlug1 = (FakeDisplayLink *)s1.view.link;
    CHECK(postPlug0 != prePlug0 && !postPlug0.paused);
    CHECK(postPlug1 != prePlug1 && !postPlug1.paused);
    [postPlug0 fire];
    [postPlug1 fire];
    int presents0BeforeMove = presents_by_wid[0];

    min_live_links_seen = live_links;
    [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidChangeScreenNotification object:w0];
    CHECK(min_live_links_seen == 0);
    CHECK(postPlug0.invalidated);
    FakeDisplayLink *moved0 = (FakeDisplayLink *)s0.view.link;
    CHECK(moved0 != postPlug0 && !moved0.paused);
    [moved0 fire];
    CHECK(presents_by_wid[0] == presents0BeforeMove + 1);
    [(FakeDisplayLink *)s1.view.link fire];

    // 6. Wedged CADisplayLink recovery without timers: if an unpaused link fails to tick for >250ms, the next
    //    requestFrame replaces all links and draws the waiting frame immediately.
    fake_media_time = 100.0;
    [s0.view requestFrame];
    FakeDisplayLink *wedged = (FakeDisplayLink *)s0.view.link;
    CHECK(!wedged.paused && s0.view.linkAskedAt == 100.0);
    int presentsBeforeFallback = presents_by_wid[0];
    // Never call [wedged fire]; advance past 250ms and ask for a frame again.
    fake_media_time = 100.30;
    [s0.view requestFrame];
    CHECK(wedged.invalidated);
    CHECK((FakeDisplayLink *)s0.view.link != wedged);
    CHECK(presents_by_wid[0] == presentsBeforeFallback + 1);
    CHECK(!s0.view.wantFrame && s0.view.linkAskedAt == 0);

    // Same self-healing when driven by wake_after_due instead of direct requestFrame.
    fake_media_time = 200.0;
    mb_host_wake_after(16.0);
    wake_after_due(wake_for);
    FakeDisplayLink *wedgedWake = (FakeDisplayLink *)s0.view.link;
    CHECK(!wedgedWake.paused && s0.view.linkAskedAt == 200.0);
    fake_media_time = 200.30;
    wake_for = -1;
    mb_host_wake_after(16.0);
    wake_after_due(wake_for);
    CHECK(wedgedWake.invalidated);
    CHECK(presents_by_wid[0] == presentsBeforeFallback + 2);

    // 7. Stale sleep flags (aborted sleep / missed wake notification) clear automatically on user input when the
    //    window's display is active.
    asleep_at = 90000000000ull;
    screens_asleep = 1;
    pause_all_links();
    tell_state();
    CHECK(window_seen == 0 && last_app_state == 0);
    fake_display_active = YES;
    fake_mono_ns = 95000000000ull;
    NSEvent *ev = [NSEvent keyEventWithType:NSEventTypeKeyDown
                                   location:NSZeroPoint
                              modifierFlags:0
                                  timestamp:fake_media_time
                               windowNumber:w0.windowNumber
                                    context:nil
                                 characters:@"a"
                charactersIgnoringModifiers:@"a"
                                  isARepeat:NO
                                    keyCode:0];
    [s0.view keyDown:ev];
    CHECK(key_calls == 1);
    CHECK(asleep_at == 0 && screens_asleep == 0);
    CHECK(window_seen == 1 && last_app_state == 3);
    msgs = take_system_messages();
    CHECK(msgs.count == 1 && fabs([msgs[0][@"shown"][@"away"] doubleValue] - 5000.0) < 0.01);
    int presentsBeforeKey = presents_by_wid[0];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(presents_by_wid[0] == presentsBeforeKey + 1);

    // 8. Lock-screen occlusion on wake followed by unlock (shown: 0 -> 1) rebinds fresh links at unlock too.
    //    (the lock screen covers every window: the app is seen while any of them is)
    w0.testOccluded = YES;
    w1.testOccluded = YES;
    tell_state();
    CHECK(window_seen == 0 && last_app_state == 0);
    FakeDisplayLink *whileLocked0 = (FakeDisplayLink *)s0.view.link;
    min_live_links_seen = live_links;
    w0.testOccluded = NO;
    w1.testOccluded = NO;
    tell_state();
    CHECK(min_live_links_seen == 0 && whileLocked0.invalidated);
    CHECK(window_seen == 1 && last_app_state == 3);
    FakeDisplayLink *unlocked0 = (FakeDisplayLink *)s0.view.link;
    CHECK(unlocked0 != whileLocked0 && !unlocked0.paused);
    [unlocked0 fire];
    CHECK(presents_by_wid[0] == presentsBeforeKey + 2);

    // 9. Control shortcuts (such as Control+1/2/3) reach mb_cb.key while a text field has focus,
    //    without breaking Cocoa Control editing bindings or active IME composition.
    TestKeyView *kv = [[TestKeyView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600)];
    [s0.box addSubview:kv];
    kv.imeActive = YES;
    kv.markedLen = 0;

    // 9a. Unhandled Control+1/2/3 (including non-ASCII or punctuation digit-row layouts), Control+letter, and Control+arrow
    //     fall through to mb_cb.key.
    kv.interpretMode = INTERPRET_NOOP;
    int callsBefore = key_calls;
    [kv keyDown:make_key_event(w0.windowNumber, @"1", @"1", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore + 1 && last_key_code == 1000 + '1' && last_key_mods == 2);
    [kv keyDown:make_key_event(w0.windowNumber, @"2", @"2", NSEventModifierFlagControl, 19)];
    CHECK(key_calls == callsBefore + 2 && last_key_code == 1000 + '2' && last_key_mods == 2);
    [kv keyDown:make_key_event(w0.windowNumber, @"3", @"3", NSEventModifierFlagControl, 20)];
    CHECK(key_calls == callsBefore + 3 && last_key_code == 1000 + '3' && last_key_mods == 2);
    [kv keyDown:make_key_event(w0.windowNumber, @"&", @"&", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore + 4 && last_key_code == 1000 + '1' && last_key_mods == 2);
    [kv keyDown:make_key_event(w0.windowNumber, @"\u3105", @"\u3105", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore + 5 && last_key_code == 1000 + '1' && last_key_mods == 2);
    [kv keyDown:make_key_event(w0.windowNumber, @"\x07", @"g", NSEventModifierFlagControl, 5)];
    CHECK(key_calls == callsBefore + 6 && last_key_code == 1000 + 'g' && last_key_mods == 2);
    [kv keyDown:make_key_event(w0.windowNumber, @"", @"", NSEventModifierFlagControl, 125)];
    CHECK(key_calls == callsBefore + 7 && last_key_code == 6 && last_key_mods == 2);

    // 9b. Cocoa Control editing bindings (such as Control+A) send only their text command, never a duplicate shortcut.
    kv.interpretMode = INTERPRET_COCOA_EDIT;
    callsBefore = key_calls;
    [kv keyDown:make_key_event(w0.windowNumber, @"\x01", @"a", NSEventModifierFlagControl, 0)];
    CHECK(key_calls == callsBefore + 1 && last_key_code == 24 && last_key_mods == 0);

    // 9c. Keys that insert text or start IME composition do not trigger the Control shortcut fallback.
    kv.interpretMode = INTERPRET_INSERT_TEXT;
    callsBefore = key_calls;
    [kv keyDown:make_key_event(w0.windowNumber, @"1", @"1", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore);
    kv.interpretMode = INTERPRET_MARK_TEXT;
    [kv keyDown:make_key_event(w0.windowNumber, @"1", @"1", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore && kv.markedLen == 2);

    // 9d. Active IME composition keeps Control keys even when the IME swallows them silently.
    kv.interpretMode = INTERPRET_SILENT_IME;
    [kv keyDown:make_key_event(w0.windowNumber, @"1", @"1", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore);
    kv.interpretMode = INTERPRET_NOOP;
    [kv keyDown:make_key_event(w0.windowNumber, @"1", @"1", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore);
    kv.markedLen = 0;

    // 9e. Control+Return, Control+Backspace, and plain keys without Control do not fire the fallback.
    [kv keyDown:make_key_event(w0.windowNumber, @"\r", @"\r", NSEventModifierFlagControl, 36)];
    [kv keyDown:make_key_event(w0.windowNumber, @"\x7f", @"\x7f", NSEventModifierFlagControl, 51)];
    [kv keyDown:make_key_event(w0.windowNumber, @"1", @"1", 0, 18)];
    CHECK(key_calls == callsBefore);

    // 9f. Without a focused text field, Control+1 on a punctuation digit-row layout still sends '1'.
    kv.imeActive = NO;
    [kv keyDown:make_key_event(w0.windowNumber, @"&", @"&", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore + 1 && last_key_code == 1000 + '1' && last_key_mods == 2);

    // 9g. Real MBView (not subclassed) also forwards Control+1/2/3 when imeActive is YES.
    s0.view.imeActive = YES;
    s0.view.markedLen = 0;
    callsBefore = key_calls;
    [s0.view keyDown:make_key_event(w0.windowNumber, @"1", @"1", NSEventModifierFlagControl, 18)];
    CHECK(key_calls == callsBefore + 1 && last_key_code == 1000 + '1' && last_key_mods == 2);
    [s0.view keyDown:make_key_event(w0.windowNumber, @"2", @"2", NSEventModifierFlagControl, 19)];
    CHECK(key_calls == callsBefore + 2 && last_key_code == 1000 + '2' && last_key_mods == 2);
    [s0.view keyDown:make_key_event(w0.windowNumber, @"3", @"3", NSEventModifierFlagControl, 20)];
    CHECK(key_calls == callsBefore + 3 && last_key_code == 1000 + '3' && last_key_mods == 2);
    s0.view.imeActive = NO;

    // 9h. NSTextInputClient keeps marked text, internal caret, and document substring in sync during composition
    //     (moving left/right inside Pinyin preedit, clamping NSNotFound selectedRange, partial commit + new marked
    //     text before the next frame, unmarkText, ime_let_go, and Option+Arrow while composing).
    s0.view.imeActive = YES;
    s0.view.mirror = @"ab";
    s0.view.sel = NSMakeRange(1, 0);
    [s0.view clearMarkedState];
    [s0.view setMarkedText:@"ni'hao" selectedRange:NSMakeRange(6, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    CHECK([s0.view hasMarkedText]);
    CHECK(NSEqualRanges([s0.view markedRange], NSMakeRange(1, 6)));
    CHECK(NSEqualRanges([s0.view selectedRange], NSMakeRange(7, 0)));
    CHECK(last_text_kind == 1 && [last_text_str isEqualToString:@"ni'hao"] && last_text_a == 6 && last_text_b == 0);
    NSRange actual = NSMakeRange(0, 0);
    NSAttributedString *sub = [s0.view attributedSubstringForProposedRange:NSMakeRange(0, 8) actualRange:&actual];
    CHECK([sub.string isEqualToString:@"ani'haob"] && NSEqualRanges(actual, NSMakeRange(0, 8)));
    // Left arrow inside marked text moves selectedRange inside markedRange without dropping marked text.
    [s0.view setMarkedText:@"ni'hao" selectedRange:NSMakeRange(2, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    CHECK(NSEqualRanges([s0.view markedRange], NSMakeRange(1, 6)));
    CHECK(NSEqualRanges([s0.view selectedRange], NSMakeRange(3, 0)));
    CHECK(last_text_kind == 1 && last_text_a == 2 && last_text_b == 0);
    // Out-of-bounds or NSNotFound proposed range returns nil.
    CHECK([s0.view attributedSubstringForProposedRange:NSMakeRange(NSNotFound, 1) actualRange:&actual] == nil);
    CHECK([s0.view attributedSubstringForProposedRange:NSMakeRange(99, 1) actualRange:&actual] == nil);
    // NSNotFound selectedRange clamps to marked text length instead of sending -1.
    [s0.view setMarkedText:@"ce'shi" selectedRange:NSMakeRange(NSNotFound, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    CHECK(NSEqualRanges([s0.view selectedRange], NSMakeRange(7, 0)));
    CHECK(last_text_kind == 1 && last_text_a == 6 && last_text_b == 0);
    // Synchronous partial commit followed immediately by new marked text (before mb_host_set_ime runs).
    [s0.view insertText:@"测" replacementRange:NSMakeRange(NSNotFound, 0)];
    CHECK(![s0.view hasMarkedText] && NSEqualRanges([s0.view selectedRange], NSMakeRange(2, 0)));
    [s0.view setMarkedText:@"shi" selectedRange:NSMakeRange(3, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    CHECK(NSEqualRanges([s0.view markedRange], NSMakeRange(2, 3)));
    CHECK(NSEqualRanges([s0.view selectedRange], NSMakeRange(5, 0)));
    sub = [s0.view attributedSubstringForProposedRange:NSMakeRange(0, 6) actualRange:&actual];
    CHECK([sub.string isEqualToString:@"a测shib"] && NSEqualRanges(actual, NSMakeRange(0, 6)));
    // unmarkText commits marked text into mirror and clears markedRange.
    [s0.view unmarkText];
    CHECK(![s0.view hasMarkedText] && [s0.view markedRange].location == NSNotFound);
    CHECK(NSEqualRanges([s0.view selectedRange], NSMakeRange(5, 0)));
    CHECK([s0.view.mirror isEqualToString:@"a测shib"]);
    // ime_let_go and set_ime(active=0) clear markedText and markedSel too.
    [s0.view setMarkedText:@"abc" selectedRange:NSMakeRange(2, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    mb_host_ime_let_go();
    CHECK(![s0.view hasMarkedText] && s0.view.markedText == nil && NSEqualRanges([s0.view selectedRange], NSMakeRange(5, 0)));
    [s0.view setMarkedText:@"xyz" selectedRange:NSMakeRange(1, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    mb_host_set_ime(0, 0, 0, 2, 16, mb_string_from_ns(@""), 0, 0);
    CHECK(![s0.view hasMarkedText] && s0.view.markedText == nil);
    // Option+Arrow in an empty field while composing stays in interpretKeyEvents: (does not jump to mb_cb.key).
    kv.imeActive = YES;
    kv.mirror = @"";
    kv.sel = NSMakeRange(0, 0);
    [kv setMarkedText:@"ni" selectedRange:NSMakeRange(2, 0) replacementRange:NSMakeRange(NSNotFound, 0)];
    kv.interpretMode = INTERPRET_SILENT_IME;
    callsBefore = key_calls;
    [kv keyDown:make_key_event(w0.windowNumber, @"", @"", NSEventModifierFlagOption, 123)];
    CHECK(key_calls == callsBefore);
    [kv clearMarkedState];
    kv.imeActive = NO;
    s0.view.imeActive = NO;

    // 11. frame_late continuity across adaptive glass settle, wake_for waits, dual windows, sync resize, and real lag.
    // 11a. 100 ms adaptive_settling gap followed by a new app frame reports frame_late == 0.
    fake_media_time = 300.0;
    test_adaptive_settling[0] = 1;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);
    // Link stays unpaused for adaptive settle; tick 6 times (~100 ms) without app frames.
    CHECK(!((FakeDisplayLink *)s0.view.link).paused);
    for (int i = 0; i < 6; i++) {
      fake_media_time += 1.0 / 60.0;
      [(FakeDisplayLink *)s0.view.link fire];
    }
    CHECK(test_adaptive_steps[0] >= 6);
    test_adaptive_settling[0] = 0;
    fake_media_time += 1.0 / 60.0;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);

    // 11b. wake_for timer wait followed by first frame reports frame_late == 0 and increments frame_calls_by_wid[0] by 1.
    fake_media_time = 310.0;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    int callsBeforeWake = frame_calls_by_wid[0];
    wake_for = (fake_media_time + 0.100) * 1000.0;
    ((FakeDisplayLink *)s0.view.link).paused = NO;
    fake_media_time += 0.050;
    [(FakeDisplayLink *)s0.view.link fire];  // before wake_for: returns early
    CHECK(frame_calls_by_wid[0] == callsBeforeWake);
    fake_media_time += 0.04975;              // 0.25 ms before wake_for: still returns early (avoids resident double-wake)
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(frame_calls_by_wid[0] == callsBeforeWake);
    fake_media_time += 0.01025;
    [(FakeDisplayLink *)s0.view.link fire];  // at/past wake_for: draws frame
    CHECK(frame_calls_by_wid[0] == callsBeforeWake + 1 && last_frame_late_by_wid[0] == 0.0);

    // 11c. Dual-window interleaving: window B idle/settling does not clear window A's real late frame, and window A's
    //      timestamp does not leak into window B.
    fake_media_time = 320.0;
    test_want_next_by_wid[0] = 1;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);
    // Window B draws an idle frame and runs an adaptive settle step while window A is mid-animation.
    fake_media_time += 0.010;
    test_adaptive_settling[1] = 1;
    [s1.view requestFrame];
    [(FakeDisplayLink *)s1.view.link fire];
    CHECK(last_frame_late_by_wid[1] == 0.0);
    fake_media_time += 0.010;
    [(FakeDisplayLink *)s1.view.link fire];  // settle step on window B
    test_adaptive_settling[1] = 0;
    // Window A now fires 33.33 ms after its previous frame (1 beat late over 16.67 ms period).
    fake_media_time = 320.0 + (2.0 / 60.0);
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] > 15.0 && last_frame_late_by_wid[0] < 18.0);
    // Window B draws a fresh frame right after: must NOT inherit window A's lastTick.
    fake_media_time += 0.050;
    [s1.view requestFrame];
    [(FakeDisplayLink *)s1.view.link fire];
    CHECK(last_frame_late_by_wid[1] == 0.0);

    // 11d. Synchronous resize (drawWithWindow) clears prior non-zero frame_late and starts next tick clean.
    fake_media_time = 330.0;
    test_want_next_by_wid[0] = 2;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    fake_media_time += (2.0 / 60.0);
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] > 15.0 && last_frame_late_by_wid[0] < 18.0);
    fake_media_time += 0.080;
    [s0.view drawWithWindow];
    CHECK(last_frame_late_by_wid[0] == 0.0);
    // Following tick after drawWithWindow also starts clean.
    fake_media_time += 0.050;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);

    // 11e. Two consecutive continuous frames exceeding budget by 1 beat report frame_late > 0.
    fake_media_time = 340.0;
    test_want_next_by_wid[0] = 1;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);
    fake_media_time += (2.0 / 60.0);
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] > 15.0 && last_frame_late_by_wid[0] < 18.0);

    // 11f. viewDidMoveToWindow detach + 100ms + reattach resets s0.view.lastTick without affecting s1.view.lastTick.
    fake_media_time = 350.0;
    test_want_next_by_wid[0] = 1;
    test_want_next_by_wid[1] = 1;
    [s0.view requestFrame];
    [s1.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    [(FakeDisplayLink *)s1.view.link fire];
    double s1TickBefore = s1.view.lastTick;
    CHECK(s0.view.lastTick > 0.0 && s1TickBefore > 0.0);
    [s0.view removeFromSuperview];
    CHECK(s0.view.lastTick == -1.0 && s1.view.lastTick == s1TickBefore);
    fake_media_time += 0.100;
    [s0.box addSubview:s0.view];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);
    test_want_next_by_wid[0] = 0;
    test_want_next_by_wid[1] = 0;

    // 11g. Frame ends with wantFrame=NO while adaptive_settling=1; external input re-arms wantFrame before next tick:
    //      next tick must report frame_late == 0 (chain was broken immediately at frame end).
    fake_media_time = 360.0;
    test_adaptive_settling[0] = 1;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(s0.view.lastTick == -1.0 && !((FakeDisplayLink *)s0.view.link).paused);
    fake_media_time += 0.100;
    [s0.view requestFrame];
    [(FakeDisplayLink *)s0.view.link fire];
    CHECK(last_frame_late_by_wid[0] == 0.0);
    test_adaptive_settling[0] = 0;
  }
  // 10. The menu bar given again with only its items' enabled changed (a chat opened or closed) keeps every menu and
  //     item and sets only the app's items; anything else changed (keys, words, items, the tray) makes it anew.
  @autoreleasepool {
    test_menu_setup(test_menus(NO, @"Mod+F", @"Go", NO, NO, NO));
    NSMenu *bar = NSApp.mainMenu;
    CHECK(bar != nil && bar.numberOfItems == 4);
    NSMenu *go = [bar itemAtIndex:1].submenu, *window = [bar itemAtIndex:3].submenu;
    NSMenuItem *latest = test_menu_item(bar, 1, 2), *find = test_menu_item(bar, 1, 3), *quit = test_menu_item(bar, 0, 4);
    NSMenuItem *stop = test_menu_item(bar, 2, 0);
    NSMenu *services = NSApp.servicesMenu;
    CHECK(!latest.enabled && !find.enabled && !stop.enabled && quit.enabled && test_menu_item(bar, 1, 0).enabled);
    CHECK(NSApp.windowsMenu == window && !go.autoenablesItems && [go isKindOfClass:MBShownKeysMenu.class]);
    CHECK([find.keyEquivalent isEqualToString:@"f"] && find.keyEquivalentModifierMask == NSEventModifierFlagCommand);
    CHECK(tray_item == nil);

    // (the system's list of windows after the window menu's own items)
    [window addItem:[[NSMenuItem alloc] initWithTitle:@"A window" action:@selector(makeKeyAndOrderFront:)
                                        keyEquivalent:@""]];
    test_menu_setup(test_menus(YES, @"Mod+F", @"Go", NO, NO, NO));
    CHECK(NSApp.mainMenu == bar && [bar itemAtIndex:1].submenu == go && test_menu_item(bar, 1, 2) == latest);
    CHECK(test_menu_item(bar, 1, 3) == find && test_menu_item(bar, 2, 0) == stop && NSApp.windowsMenu == window);
    CHECK(latest.enabled && find.enabled && stop.enabled && quit.enabled && NSApp.servicesMenu == services);
    CHECK(window.numberOfItems == 4);
    test_menu_setup(test_menus(NO, @"Mod+F", @"Go", NO, NO, NO));
    CHECK(NSApp.mainMenu == bar && !latest.enabled && !find.enabled && !stop.enabled && quit.enabled);

    // keys changed: made anew, with them
    test_menu_setup(test_menus(YES, @"Mod+Shift+F", @"Go", NO, NO, NO));
    NSMenu *bar2 = NSApp.mainMenu;
    CHECK(bar2 != bar && test_menu_item(bar2, 1, 3).enabled);
    CHECK(test_menu_item(bar2, 1, 3).keyEquivalentModifierMask == (NSEventModifierFlagCommand | NSEventModifierFlagShift));
    // words changed (another language), an item more: made anew
    test_menu_setup(test_menus(YES, @"Mod+Shift+F", @"前往", NO, NO, NO));
    NSMenu *bar3 = NSApp.mainMenu;
    CHECK(bar3 != bar2 && [[bar3 itemAtIndex:1].title isEqualToString:@"前往"]);
    test_menu_setup(test_menus(YES, @"Mod+Shift+F", @"前往", YES, NO, NO));
    NSMenu *bar4 = NSApp.mainMenu;
    CHECK(bar4 != bar3 && [bar4 itemAtIndex:1].submenu.numberOfItems == 5);
    // the bar put in place by someone else: made anew
    NSApp.mainMenu = [NSMenu new];
    test_menu_setup(test_menus(NO, @"Mod+Shift+F", @"前往", YES, NO, NO));
    CHECK(NSApp.mainMenu != bar4 && NSApp.mainMenu.numberOfItems == 4 && !test_menu_item(NSApp.mainMenu, 1, 2).enabled);

    // a tray of its own: its items set again in place too; it going makes the bar anew and takes the tray away
    test_menu_setup(test_menus(NO, @"Mod+F", @"Go", NO, YES, NO));
    NSMenu *bar5 = NSApp.mainMenu, *tmenu = tray_item.menu;
    CHECK(tray_item != nil && tmenu.numberOfItems == 3 && ![tmenu itemAtIndex:2].enabled);
    test_menu_setup(test_menus(YES, @"Mod+F", @"Go", NO, YES, YES));
    CHECK(NSApp.mainMenu == bar5 && tray_item.menu == tmenu && [tmenu itemAtIndex:2].enabled);
    CHECK(test_menu_item(bar5, 1, 2).enabled);
    test_menu_setup(test_menus(YES, @"Mod+F", @"Go", NO, NO, YES));
    CHECK(NSApp.mainMenu != bar5 && tray_item == nil);
  }
  // 10b. Items AppKit puts into the menus (the window menu's Close All once the app has finished launching, one before
  //      the app's own in another menu) leave the bar given again in place, the app's items found by what was made,
  //      AppKit's left as they are; an item made taken out or a menu put in another's place makes it anew.
  @autoreleasepool {
    test_menu_setup(test_menus(NO, @"Mod+Alt+F", @"Go", NO, NO, NO));
    NSMenu *bar = NSApp.mainMenu;
    NSMenu *go = [bar itemAtIndex:1].submenu, *window = [bar itemAtIndex:3].submenu;
    NSMenuItem *latest = test_menu_item(bar, 1, 2), *find = test_menu_item(bar, 1, 3), *stop = test_menu_item(bar, 2, 0);
    CHECK(!latest.enabled && !find.enabled && !stop.enabled);
    NSMenuItem *close_all = [[NSMenuItem alloc] initWithTitle:@"Close All" action:@selector(closeAll:) keyEquivalent:@""];
    close_all.enabled = NO;
    [window insertItem:close_all atIndex:1];
    NSMenuItem *sys = [[NSMenuItem alloc] initWithTitle:@"System" action:@selector(menuChosen:) keyEquivalent:@""];
    sys.enabled = YES;
    [go insertItem:sys atIndex:2];
    CHECK([go itemAtIndex:2] == sys && [go itemAtIndex:3] == latest && [window itemAtIndex:1] == close_all);
    test_menu_setup(test_menus(YES, @"Mod+Alt+F", @"Go", NO, NO, NO));
    CHECK(NSApp.mainMenu == bar && latest.enabled && find.enabled && stop.enabled);
    CHECK(sys.enabled && sys.menu == go && !close_all.enabled && close_all.menu == window);
    test_menu_setup(test_menus(NO, @"Mod+Alt+F", @"Go", NO, NO, NO));
    CHECK(NSApp.mainMenu == bar && !latest.enabled && !find.enabled && !stop.enabled);
    CHECK(sys.enabled && !close_all.enabled && go.numberOfItems == 5 && window.numberOfItems == 4);

    // an item made taken out: made anew
    [go removeItem:latest];
    test_menu_setup(test_menus(YES, @"Mod+Alt+F", @"Go", NO, NO, NO));
    NSMenu *bar2 = NSApp.mainMenu;
    CHECK(bar2 != bar && test_menu_item(bar2, 1, 2).enabled && [test_menu_item(bar2, 1, 2).title isEqualToString:@"Latest"]);
    // a menu put in another's place under the bar: made anew
    [bar2 itemAtIndex:1].submenu = [NSMenu new];
    test_menu_setup(test_menus(NO, @"Mod+Alt+F", @"Go", NO, NO, NO));
    NSMenu *bar3 = NSApp.mainMenu;
    CHECK(bar3 != bar2 && [bar3 itemAtIndex:1].submenu.numberOfItems == 4 && !test_menu_item(bar3, 1, 2).enabled);
  }
  // 12. A URL opened (mb_host_open_url): nothing for one with no scheme; a scripted run opens nothing and asks nothing;
  //     otherwise 0 where no app takes it, else handed on once without waiting, a launch that fails said on the log.
  @autoreleasepool {
    const char *keys[] = {"MBUI_SCRIPT", "MBUI_DRIVE", "MBUI_DRIVE_B64"};
    char *kept[3];
    for (int i = 0; i < 3; i++) {
      const char *v = getenv(keys[i]);
      kept[i] = v ? strdup(v) : NULL;
      unsetenv(keys[i]);
    }
    url_app_said = [NSURL fileURLWithPath:@"/Applications/Test.app"];
    CHECK(mb_host_open_url(mb_string_from_ns(@"no scheme")) == 0);
    CHECK(mb_host_open_url(mb_string_from_ns(@"")) == 0);
    CHECK(url_app_asks == 0 && url_opens == 0);
    for (int i = 0; i < 3; i++) {
      setenv(keys[i], "1", 1);
      CHECK(mb_host_open_url(mb_string_from_ns(@"https://example.com/a")) == 1);
      unsetenv(keys[i]);
    }
    CHECK(url_app_asks == 0 && url_opens == 0);

    url_app_said = nil;
    CHECK(mb_host_open_url(mb_string_from_ns(@"slack://open?team=T1")) == 0);
    CHECK(url_app_asks == 1 && url_opens == 0);
    url_app_said = [NSURL fileURLWithPath:@"/Applications/Test.app"];
    CHECK(mb_host_open_url(mb_string_from_ns(@"https://example.com/b")) == 1);
    CHECK(url_app_asks == 2 && url_opens == 1);

    // the launch failing after: 1 all the same, said on the log
    url_open_fails = [NSError errorWithDomain:NSCocoaErrorDomain code:1 userInfo:@{NSLocalizedDescriptionKey : @"no launch"}];
    int fds[2];
    CHECK(pipe(fds) == 0);
    fflush(stdout);
    int out = dup(1);
    dup2(fds[1], 1);
    int32_t opened = mb_host_open_url(mb_string_from_ns(@"https://example.com/c"));
    fflush(stdout);
    dup2(out, 1);
    close(out);
    close(fds[1]);
    char said[1024] = {0};
    ssize_t n = read(fds[0], said, sizeof said - 1);
    close(fds[0]);
    CHECK(opened == 1 && url_app_asks == 3 && url_opens == 2 && n > 0);
    CHECK(strstr(said, "open-url failed: https://example.com/c: no launch\n") != NULL);
    url_open_fails = nil;
    url_app_said = nil;
    url_last_opened = nil;

    // 12b. System Settings Notifications (mb_host_notice_state(3)):
    //      scripted runs open nothing and query nothing; normal mode skips MB_MAC_URL_APP and opens asynchronously;
    //      async launch failure logs "open-url failed:".
    int asks_before = url_app_asks;
    int opens_before = url_opens;
    for (int i = 0; i < 3; i++) {
      setenv(keys[i], "1", 1);
      CHECK(mb_host_notice_state(3) == 1);
      unsetenv(keys[i]);
    }
    CHECK(url_app_asks == asks_before && url_opens == opens_before);

    CHECK(mb_host_notice_state(3) == 1);
    CHECK(url_app_asks == asks_before);
    CHECK(url_opens == opens_before + 1);
    CHECK([url_last_opened.absoluteString isEqualToString:@"x-apple.systempreferences:com.apple.preference.notifications"]);

    // Deferred async failure: mb_host_notice_state(3) returns 1 before the callback runs; no failure is logged
    // until the deferred completion handler fires with an error.
    url_defer_open = 1;
    url_deferred_cb = nil;
    url_open_fails = [NSError errorWithDomain:NSCocoaErrorDomain code:2 userInfo:@{NSLocalizedDescriptionKey : @"prefs failed"}];
    int nfds[2];
    CHECK(pipe(nfds) == 0);
    fflush(stdout);
    int nout = dup(1);
    dup2(nfds[1], 1);
    int32_t nopened = mb_host_notice_state(3);
    fflush(stdout);
    dup2(nout, 1);
    close(nfds[1]);
    char nsaid_before[1024] = {0};
    ssize_t nn_before = read(nfds[0], nsaid_before, sizeof nsaid_before - 1);
    close(nfds[0]);
    CHECK(nopened == 1 && url_app_asks == asks_before && url_opens == opens_before + 2 && nn_before > 0);
    CHECK(url_deferred_cb != nil);
    CHECK(strstr(nsaid_before, "open-url failed:") == NULL);

    int nfds2[2];
    CHECK(pipe(nfds2) == 0);
    fflush(stdout);
    dup2(nfds2[1], 1);
    url_deferred_cb(nil, url_open_fails);
    fflush(stdout);
    dup2(nout, 1);
    close(nout);
    close(nfds2[1]);
    char nsaid_after[1024] = {0};
    ssize_t nn_after = read(nfds2[0], nsaid_after, sizeof nsaid_after - 1);
    close(nfds2[0]);
    CHECK(nn_after > 0);
    CHECK(strstr(nsaid_after, "open-url failed: x-apple.systempreferences:com.apple.preference.notifications: prefs failed\n") != NULL);
    url_defer_open = 0;
    url_deferred_cb = nil;
    url_open_fails = nil;
    url_last_opened = nil;
    for (int i = 0; i < 3; i++) {
      if (kept[i]) setenv(keys[i], kept[i], 1);
      free(kept[i]);
    }
  }
  // 13. Notification permission refresh/authorization interleaving on notice_queue():
  //     stale refresh completions must never overwrite a newer refresh or authorization result.
  @autoreleasepool {
    // Bare executable (no bundleIdentifier): uninitialized notice_allowed (-1) reports 0 (unknown).
    CHECK(!notice_system());
    notice_allowed = -1;
    notice_answered = -1;
    CHECK(mb_host_notice_state(0) == 0);

    // 13a. refresh-1 issued -> refresh-2 issued & completes with 2 (denied) -> stale refresh-1 arrives late with 1 (granted).
    __block uint64_t seq1 = 0;
    __block uint64_t seq2 = 0;
    dispatch_sync(notice_queue(), ^{
      notice_allowed = 5;
      seq1 = notice_perm_begin_refresh();
      seq2 = notice_perm_begin_refresh();
      notice_perm_finish_refresh(seq2, 2);
      notice_perm_finish_refresh(seq1, 1);
    });
    CHECK(notice_allowed == 2);
    CHECK(mb_host_notice_state(0) == 2);

    // 13b. refresh-1 issued while state is 3 (ask) -> user authorizes (granted=YES) -> stale refresh-1 arrives late with 3 (ask).
    dispatch_sync(notice_queue(), ^{
      notice_allowed = 3;
      notice_answered = -1;
      seq1 = notice_perm_begin_refresh();
      notice_perm_finish_auth(YES);
      notice_perm_finish_refresh(seq1, 3);
    });
    CHECK(notice_allowed == 1);
    CHECK(mb_host_notice_state(0) == 1);
    CHECK(mb_host_notice_state(2) == 1);
    CHECK(mb_host_notice_state(2) == -1);
  }
  // 14. Crash-safe updater delegation: startup recovery/handoff, deferred next-launch quit-time update,
  //     boot-ready gated first-frame commit-health, bundle-path & child-window guards, badBuilds filtering,
  //     staged GC, preflight accept-file handshake, and NSWorkspaceWillPowerOffNotification reset.
  @autoreleasepool {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *tmpRoot = [NSTemporaryDirectory() stringByAppendingPathComponent:
                         [NSString stringWithFormat:@"mbui-mac-updater-test-%d-%u", (int)getpid(), arc4random()]];
    CHECK([fm createDirectoryAtPath:tmpRoot withIntermediateDirectories:YES attributes:nil error:NULL]);
    NSString *stateDir = [tmpRoot stringByAppendingPathComponent:@"state"];
    NSString *srcHelper = [tmpRoot stringByAppendingPathComponent:@"fake-helper"];
    NSString *stagedApp = [tmpRoot stringByAppendingPathComponent:@"Staged.app"];
    CHECK([fm createDirectoryAtPath:stateDir withIntermediateDirectories:YES attributes:nil error:NULL]);
    CHECK([fm createDirectoryAtPath:stagedApp withIntermediateDirectories:YES attributes:nil error:NULL]);
    CHECK([@"#!/bin/sh\nexit 0\n" writeToFile:srcHelper atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    chmod(srcHelper.fileSystemRepresentation, 0755);

    fake_app_ver = 1200;
    fake_updater_state_dir = stateDir;
    fake_updater_helper = srcHelper;
    fake_updater_home = [NSURL fileURLWithPath:[tmpRoot stringByAppendingPathComponent:@"Target.app"]];
    updater_spawn_calls = [NSMutableArray array];
    updater_terminate_calls = 0;
    updater_spawn_should_fail = NO;
    updater_accept_should_reject = NO;
    system_powering_off = NO;
    system_powering_off_at = 0;
    update_applying_now = NO;
    update_app_ready = NO;
    update_health_sent = NO;
    unsetenv("MBUI_WINDOW");
    unsetenv("MBUI_WINDOW_OF");

    NSString *journalPath = [stateDir stringByAppendingPathComponent:@"state.json"];
    NSString *targetPath = fake_updater_home.path;

    // 14a. Startup check: idle/committed spawns nothing and garbage-collects orphaned `stage-*` dirs.
    NSString *stageRoot = update_stage_root(fake_updater_home);
    NSString *orphanStage = [stageRoot stringByAppendingPathComponent:@"stage-999-orphan"];
    CHECK([fm createDirectoryAtPath:orphanStage withIntermediateDirectories:YES attributes:nil error:NULL]);
    CHECK(!update_startup_check());
    CHECK(updater_spawn_calls.count == 0);
    CHECK(![fm fileExistsAtPath:orphanStage]);

    CHECK([@"{\"phase\":\"committed\",\"currentBuild\":1200,\"trialBuild\":0,\"trialPid\":0}"
           writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    CHECK(!update_startup_check());
    CHECK(updater_spawn_calls.count == 0);

    // Active watched trial for THIS process (`trialBuild == cur && trialPid == getpid()`) MUST NOT spawn recover!
    NSString *activeTrialJson = [NSString stringWithFormat:
                                 @"{\"phase\":\"trial\",\"currentBuild\":1199,\"trialBuild\":1200,\"trialPid\":%d,\"targetPath\":\"%@\"}",
                                 (int)getpid(), targetPath];
    CHECK([activeTrialJson writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    CHECK(!update_startup_check());
    CHECK(updater_spawn_calls.count == 0);

    // Interrupted `swapping`: spawns `recover --caller-pid --reopen 1 --accept-file`; exits cleanly when handoff accepted.
    [updater_spawn_calls removeAllObjects];
    updater_terminate_calls = 0;
    updater_accept_should_reject = NO;
    CHECK([@"{\"phase\":\"swapping\",\"currentBuild\":1200,\"trialBuild\":1201,\"trialPid\":0}"
           writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    CHECK(update_startup_check());
    CHECK(updater_spawn_calls.count == 1);
    CHECK(updater_terminate_calls == 1);
    NSArray<NSString *> *recArgs = updater_spawn_calls[0][@"args"];
    CHECK([recArgs[0] isEqualToString:@"recover"] && [recArgs containsObject:@"--caller-pid"] &&
          [recArgs containsObject:@"--accept-file"]);
    CHECK([updater_spawn_calls[0][@"exe"] hasPrefix:[stateDir stringByAppendingPathComponent:@"bin/updater-1200"]]);

    // When recover cleans in-place (does not signal handoff), startup continues without terminating.
    [updater_spawn_calls removeAllObjects];
    updater_terminate_calls = 0;
    updater_accept_should_reject = YES;
    CHECK(!update_startup_check());
    CHECK(updater_spawn_calls.count == 1);
    CHECK(updater_terminate_calls == 0);
    updater_accept_should_reject = NO;

    // 14b. Quit-time update writes `pending-apply.json` without touching target; next startup hands off to `apply-mac --reopen 1`.
    [updater_spawn_calls removeAllObjects];
    updater_terminate_calls = 0;
    CHECK([@"{\"phase\":\"committed\",\"currentBuild\":1200,\"trialBuild\":0,\"trialPid\":0}"
           writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    update_applying_now = NO;
    system_powering_off = NO;
    update_phase = @"ready";
    update_staged = [NSURL fileURLWithPath:stagedApp];
    update_staged_build = 1205;
    MBAppDelegate *del = [MBAppDelegate new];
    [del applicationWillTerminate:[NSNotification notificationWithName:NSApplicationWillTerminateNotification object:nil]];
    // Quit-time update MUST NOT spawn helper during quit; it persists `pending-apply.json`.
    CHECK(updater_spawn_calls.count == 0);
    CHECK([fm fileExistsAtPath:update_pending_apply_path()]);
    // Next launch consumes `pending-apply.json` and hands off to `apply-mac --reopen 1 --accept-file`.
    update_applying_now = NO;
    CHECK(update_startup_check());
    CHECK(![fm fileExistsAtPath:update_pending_apply_path()]);
    CHECK(updater_spawn_calls.count == 1);
    CHECK(updater_terminate_calls == 1);
    NSArray<NSString *> *deferArgs = updater_spawn_calls[0][@"args"];
    CHECK([deferArgs[0] isEqualToString:@"apply-mac"] && [deferArgs containsObject:@"--accept-file"]);
    NSUInteger deferReopenIdx = [deferArgs indexOfObject:@"--reopen"];
    CHECK(deferReopenIdx != NSNotFound && deferReopenIdx + 1 < deferArgs.count &&
          [deferArgs[deferReopenIdx + 1] isEqualToString:@"1"]);

    // 14c. First-frame commit-health: blocked until `mb_host_update_mark_ready()`, blocked on mismatched targetPath,
    //      blocked in child windows (`MBUI_WINDOW`), and fires once when ready + matching target.
    [updater_spawn_calls removeAllObjects];
    NSString *wrongTargetJson = @"{\"phase\":\"trial\",\"currentBuild\":1199,\"trialBuild\":1200,\"trialPid\":0,\"targetPath\":\"/Elsewhere/Other.app\"}";
    CHECK([wrongTargetJson writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    // Error page rendered (`update_app_ready == NO`) MUST NOT commit health!
    update_app_ready = NO;
    update_health_sent = NO;
    update_commit_health_once();
    CHECK(!update_health_sent && updater_spawn_calls.count == 0);

    // Even once app is ready, a copy at a different bundle path MUST NOT commit health for another target!
    mb_host_update_mark_ready();
    update_health_sent = NO;
    update_commit_health_once();
    CHECK(updater_spawn_calls.count == 0);

    // Child window (`MBUI_WINDOW=1`) MUST NOT commit health!
    CHECK([activeTrialJson writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    setenv("MBUI_WINDOW", "1", 1);
    update_health_sent = NO;
    update_commit_health_once();
    CHECK(!update_health_sent && updater_spawn_calls.count == 0);
    unsetenv("MBUI_WINDOW");

    // Normal ready window at matching targetPath commits health once with `--bundle-path` (no `--allow-cold-commit`).
    update_health_sent = NO;
    updater_spawn_sem = dispatch_semaphore_create(0);
    update_commit_health_once();
    CHECK(dispatch_semaphore_wait(updater_spawn_sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0);
    updater_spawn_sem = nil;
    CHECK(updater_spawn_calls.count == 1);
    NSArray<NSString *> *healthArgs = updater_spawn_calls[0][@"args"];
    CHECK(![updater_spawn_calls[0][@"detached"] boolValue]);
    CHECK([healthArgs[0] isEqualToString:@"commit-health"] && [healthArgs containsObject:@"--bundle-path"] &&
          ![healthArgs containsObject:@"--allow-cold-commit"]);
    // Second frame call must be a no-op.
    update_commit_health_once();
    CHECK(updater_spawn_calls.count == 1);

    // 14d. Quarantined builds in `badBuilds` are skipped quietly before download (stays idle, never redownloads).
    [updater_spawn_calls removeAllObjects];
    CHECK([@"{\"phase\":\"idle\",\"currentBuild\":1200,\"badBuilds\":[1209]}"
           writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    update_working = NO;
    update_phase = @"idle";
    update_error = @"";
    mb_host_update_fetch(mb_string_from_ns(@"https://example.invalid/app-0.1.1209-arm64-mac.zip"),
                         mb_string_from_ns(@"0"), 1024.0,
                         mb_string_from_ns(@"app-0.1.1209-arm64-mac.zip"), 0, mb_string_from_ns(@""));
    CHECK([update_phase isEqualToString:@"idle"] && !update_working && update_error.length == 0);

    // 14e. NSWorkspaceWillPowerOffNotification blocks apply/quit, and clears after timeout if shutdown was cancelled.
    [updater_spawn_calls removeAllObjects];
    update_applying_now = NO;
    update_phase = @"ready";
    update_staged = [NSURL fileURLWithPath:stagedApp];
    update_staged_build = 1206;
    [NSWorkspace.sharedWorkspace.notificationCenter postNotificationName:NSWorkspaceWillPowerOffNotification
                                                                  object:NSWorkspace.sharedWorkspace];
    CHECK(system_powering_off == YES);
    [del applicationWillTerminate:[NSNotification notificationWithName:NSApplicationWillTerminateNotification object:nil]];
    CHECK(![fm fileExistsAtPath:update_pending_apply_path()]);
    mb_host_update_apply(mb_string_from_ns(@""));
    CHECK(updater_spawn_calls.count == 0);
    // Simulate >30s elapsed after cancelled shutdown -> guard auto-clears.
    system_powering_off_at = mb_now_ms() - 31000.0;
    CHECK(!update_powering_off_now());

    // 14f. mb_host_update_apply preflight rejection keeps app open; acceptance terminates app & suppresses quit-apply.
    [updater_spawn_calls removeAllObjects];
    updater_terminate_calls = 0;
    updater_accept_should_reject = YES;
    update_applying_now = NO;
    update_phase = @"ready";
    update_staged = [NSURL fileURLWithPath:stagedApp];
    update_staged_build = 1207;
    updater_spawn_sem = dispatch_semaphore_create(0);
    mb_host_update_apply(mb_string_from_ns(@""));
    CHECK(dispatch_semaphore_wait(updater_spawn_sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0);
    updater_spawn_sem = nil;
    // Drain main queue so failure handler runs.
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
    CHECK(updater_spawn_calls.count == 1);
    CHECK(updater_terminate_calls == 0);
    CHECK(!update_applying_now && [update_phase isEqualToString:@"failed"]);

    // Now helper accepts preflight -> app terminates and subsequent quit does NOT write pending-apply.json.
    [updater_spawn_calls removeAllObjects];
    updater_terminate_calls = 0;
    updater_accept_should_reject = NO;
    update_applying_now = NO;
    update_phase = @"ready";
    update_staged = [NSURL fileURLWithPath:stagedApp];
    update_staged_build = 1208;
    updater_spawn_sem = dispatch_semaphore_create(0);
    mb_host_update_apply(mb_string_from_ns(@""));
    CHECK(dispatch_semaphore_wait(updater_spawn_sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0);
    updater_spawn_sem = nil;
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
    CHECK(updater_spawn_calls.count == 1);
    CHECK(updater_terminate_calls == 1);
    NSArray<NSString *> *applyArgs = updater_spawn_calls[0][@"args"];
    CHECK([applyArgs[0] isEqualToString:@"apply-mac"] && [applyArgs containsObject:@"--accept-file"]);
    [del applicationWillTerminate:[NSNotification notificationWithName:NSApplicationWillTerminateNotification object:nil]];
    CHECK(![fm fileExistsAtPath:update_pending_apply_path()]);

    // 14g. OS minimum version check & release filename build parser.
    CHECK(update_os_satisfies(@"12.0"));
    CHECK(!update_os_satisfies(@"99.0"));
    CHECK(update_build_from_filename(@"app-0.1.12684-arm64-mac.zip") == 12684);
    CHECK(update_build_from_filename(@"app-beta-12684-arm64-mac.zip") == 12684);
    CHECK(update_build_from_filename(@"custom.zip") == 0);

    // 14h. `update_gc_staged` refuses to follow symlinks out of the staging root.
    NSString *externalDir = [tmpRoot stringByAppendingPathComponent:@"external-precious"];
    NSString *externalFile = [externalDir stringByAppendingPathComponent:@"keep.txt"];
    CHECK([fm createDirectoryAtPath:externalDir withIntermediateDirectories:YES attributes:nil error:NULL]);
    CHECK([@"do-not-delete" writeToFile:externalFile atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    NSString *symStage = [stageRoot stringByAppendingPathComponent:@"stage-symlink-escape"];
    [fm removeItemAtPath:symStage error:NULL];
    CHECK([fm createSymbolicLinkAtPath:symStage withDestinationPath:externalDir error:NULL]);
    update_gc_staged(nil);
    CHECK([fm fileExistsAtPath:externalFile]);
    [fm removeItemAtPath:symStage error:NULL];

    // 14i. Another installation (different `targetPath`) MUST NOT consume `pending-apply.json` or GC its staged dir.
    [updater_spawn_calls removeAllObjects];
    updater_terminate_calls = 0;
    CHECK([@"{\"phase\":\"committed\",\"currentBuild\":1200,\"trialBuild\":0,\"trialPid\":0}"
           writeToFile:journalPath atomically:YES encoding:NSUTF8StringEncoding error:NULL]);
    NSString *otherStageDir = [stageRoot stringByAppendingPathComponent:@"stage-other-install"];
    NSString *otherStageApp = [otherStageDir stringByAppendingPathComponent:@"Other.app"];
    CHECK([fm createDirectoryAtPath:otherStageApp withIntermediateDirectories:YES attributes:nil error:NULL]);
    NSDictionary *otherPa = @{
      @"stagedPath" : otherStageApp,
      @"targetPath" : [tmpRoot stringByAppendingPathComponent:@"AnotherCopy.app"],
      @"build" : @1210,
      @"prevBuild" : @1200,
    };
    NSData *otherPaData = [NSJSONSerialization dataWithJSONObject:otherPa options:0 error:NULL];
    CHECK(otherPaData && [otherPaData writeToFile:update_pending_apply_path() atomically:YES]);
    update_applying_now = NO;
    CHECK(!update_startup_check());
    CHECK(updater_spawn_calls.count == 0);
    CHECK([fm fileExistsAtPath:update_pending_apply_path()]);
    CHECK([fm fileExistsAtPath:otherStageApp]);
    [fm removeItemAtPath:update_pending_apply_path() error:NULL];

    fake_app_ver = 0;
    [fm removeItemAtPath:tmpRoot error:NULL];

    // 15. Fullscreen Cmd+W (windowShouldClose:) must exit fullscreen before ordering out the primary window.
    {
      TestWindow *fw = [[TestWindow alloc] initWithSize:NSMakeSize(800, 600)];
      fw.delegate = del;
      MBWinSlot *origSlot0 = win_slots[@0];
      MBWinSlot *fs0 = [MBWinSlot new];
      fs0.wid = 0;
      fs0.win = fw;
      fs0.view = origSlot0.view;
      fs0.box = origSlot0.box;
      win_slots[@0] = fs0;
      fake_in_bundle = YES;
      put_away_at = 0;

      // 15a. Non-fullscreen Cmd+W orders out immediately and records put_away_at.
      fw.testFullScreen = NO;
      CHECK([del windowShouldClose:fw] == NO);
      CHECK(fw.toggleFullScreenCalls == 0);
      CHECK(fw.orderOutCalls == 1);
      CHECK(fw.testVisible == NO);
      CHECK(put_away_at != 0);

      // 15b. Settled fullscreen Cmd+W toggles fullscreen without calling orderOut: until DidExitFullScreen.
      bring_back();
      CHECK(put_away_at == 0);
      CHECK(fw.testVisible == YES);
      fw.testFullScreen = YES;
      fs0.fullScreenOn = YES;
      fw.orderOutCalls = 0;
      fw.toggleFullScreenCalls = 0;

      CHECK([del windowShouldClose:fw] == NO);
      CHECK(fw.orderOutCalls == 0);
      CHECK(fw.toggleFullScreenCalls == 1);
      CHECK(fs0.hideAfterFullScreenExit == YES);
      CHECK(fs0.putAwayAfterFullScreenExit == YES);
      CHECK(fs0.fullScreenExiting == YES);
      CHECK(put_away_at == 0);

      // Repeated Cmd+W during exit does not double-toggle or order out early.
      CHECK([del windowShouldClose:fw] == NO);
      CHECK(fw.orderOutCalls == 0);
      CHECK(fw.toggleFullScreenCalls == 1);

      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowWillExitFullScreenNotification object:fw];
      CHECK(fs0.fullScreenOn == NO);
      CHECK(fw.orderOutCalls == 0);

      fw.testFullScreen = NO;
      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidExitFullScreenNotification object:fw];
      CHECK(fw.orderOutCalls == 1);
      CHECK(fw.testVisible == NO);
      CHECK(fs0.hideAfterFullScreenExit == NO);
      CHECK(fs0.putAwayAfterFullScreenExit == NO);
      CHECK(fs0.fullScreenExiting == NO);
      CHECK(put_away_at != 0);

      // 15c. Cmd+W mid-enter waits for DidEnterFullScreen before dispatching toggleFullScreen:, then hides on DidExit.
      bring_back();
      fw.orderOutCalls = 0;
      fw.toggleFullScreenCalls = 0;
      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowWillEnterFullScreenNotification object:fw];
      CHECK(fs0.fullScreenEntering == YES);
      CHECK([del windowShouldClose:fw] == NO);
      CHECK(fw.orderOutCalls == 0);
      CHECK(fw.toggleFullScreenCalls == 0);

      fw.testFullScreen = YES;
      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidEnterFullScreenNotification object:fw];
      CHECK(fs0.fullScreenEntering == NO);
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, false);
      CHECK(fw.toggleFullScreenCalls == 1);
      CHECK(fw.orderOutCalls == 0);
      CHECK(fs0.fullScreenExiting == YES);

      fw.testFullScreen = NO;
      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidExitFullScreenNotification object:fw];
      CHECK(fw.orderOutCalls == 1);
      CHECK(fs0.hideAfterFullScreenExit == NO);
      CHECK(put_away_at != 0);

      // 15d. Failed enter hides immediately; failed exit cancels hide and never orders out while fullscreen.
      bring_back();
      fw.orderOutCalls = 0;
      fw.toggleFullScreenCalls = 0;
      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowWillEnterFullScreenNotification object:fw];
      CHECK([del windowShouldClose:fw] == NO);
      fw.testFullScreen = NO;
      [del windowDidFailToEnterFullScreen:fw];
      CHECK(fw.orderOutCalls == 1);
      CHECK(fs0.hideAfterFullScreenExit == NO);

      bring_back();
      fw.orderOutCalls = 0;
      fw.toggleFullScreenCalls = 0;
      fw.testFullScreen = YES;
      fs0.fullScreenOn = YES;
      CHECK([del windowShouldClose:fw] == NO);
      [del windowDidFailToExitFullScreen:fw];
      CHECK(fw.orderOutCalls == 0);
      CHECK(fs0.fullScreenOn == YES);
      CHECK(fs0.hideAfterFullScreenExit == NO);

      // 15e. bring_back() during exit cancels pending hide.
      fw.orderOutCalls = 0;
      fw.toggleFullScreenCalls = 0;
      CHECK([del windowShouldClose:fw] == NO);
      bring_back();
      CHECK(fs0.hideAfterFullScreenExit == NO);
      fw.testFullScreen = NO;
      [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidExitFullScreenNotification object:fw];
      CHECK(fw.orderOutCalls == 0);
      CHECK(fw.testVisible == YES);

      fw.delegate = nil;
      win_slots[@0] = origSlot0;
      fake_in_bundle = NO;
    }
  }
  if (!failed) printf("mac_app_test: ok\n");
  return failed;
}
