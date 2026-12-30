// The app as it was on the screen, for an update that installs while nobody uses it (src/updater/scene.ts): taken as
// the app quits, given back to the next launch, which stays where the app was. That launch is quiet until someone
// comes to the app: its windows don't take the keyboard, and go back among the other apps' windows, not above them.
#include <dlfcn.h>
#include <utility>

#include "platform_internal.h"
#include "platform_app_windows.h"
#include <objc/runtime.h>

// What isn't open and on its page by then opens as in any launch.
static const double kQuietSeconds = 30;

static NSArray *g_order;                     // of the last run, front to back: labels of its windows, numbers of the others'
static NSMutableDictionary<NSString *, NSDictionary *> *g_rows; // its windows that aren't back yet; nil once it's too late for them
static BOOL g_quiet = NO, g_untouched = NO;  // nobody touched the Mac since the app quit
static BOOL g_front = NO;                    // the app the user is in, also while the screen is locked
static NSMutableArray<NSNumber *> *g_full;   // windows to put in full screen once the app is the one in use
static NSMutableArray<NSNumber *> *g_withheld; // of an app that was hidden: the windows that show once it isn't any more
static NSSet<NSNumber *> *g_before_hide;     // the windows that showed when the app was hidden
static char kBeforeFull;

// ── Desktops ──────────────────────────────────────────────────────────────
// AppKit has no way to say which desktop a window is on. Looked up by name: without them, a window
// comes back on the desktop in use.
typedef CFArrayRef (*CopySpacesForWindows)(int, int, CFArrayRef);
typedef CFArrayRef (*CopyDisplaySpaces)(int);
typedef void (*MoveWindowsToSpace)(int, CFArrayRef, uint64_t);
static struct { int (*connection)(void); CopySpacesForWindows of; CopyDisplaySpaces all; MoveWindowsToSpace move; } g_spaces;

static BOOL spaces_known(void) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    g_spaces.connection = (int (*)(void))dlsym(RTLD_DEFAULT, "CGSMainConnectionID");
    g_spaces.of = (CopySpacesForWindows)dlsym(RTLD_DEFAULT, "CGSCopySpacesForWindows");
    g_spaces.all = (CopyDisplaySpaces)dlsym(RTLD_DEFAULT, "CGSCopyManagedDisplaySpaces");
    g_spaces.move = (MoveWindowsToSpace)dlsym(RTLD_DEFAULT, "CGSMoveWindowsToManagedSpace");
  });
  return g_spaces.connection && g_spaces.of && g_spaces.all && g_spaces.move;
}

/// The desktop a window is on. Nil: on several, or unknown.
static NSNumber *space_of(NSWindow *w) {
  if (!spaces_known() || w.windowNumber <= 0) return nil;
  NSArray *ids = CFBridgingRelease(g_spaces.of(g_spaces.connection(), 7, (__bridge CFArrayRef)@[ @(w.windowNumber) ]));
  return [ids isKindOfClass:NSArray.class] && ids.count == 1 && [ids[0] isKindOfClass:NSNumber.class] ? ids[0] : nil;
}

static void move_to_space(NSWindow *w, NSNumber *space) {
  if (!space || !spaces_known() || w.windowNumber <= 0 || [space_of(w) isEqual:space]) return;
  NSArray *displays = CFBridgingRelease(g_spaces.all(g_spaces.connection()));
  if (![displays isKindOfClass:NSArray.class]) return;
  for (NSDictionary *display in displays)
    for (NSDictionary *one in [display isKindOfClass:NSDictionary.class] ? display[@"Spaces"] : nil)
      if ([one[@"id64"] isEqual:space] && [one[@"type"] intValue] == 0) // a desktop, still there: not an app in full screen
        return g_spaces.move(g_spaces.connection(), (__bridge CFArrayRef)@[ @(w.windowNumber) ], space.unsignedLongLongValue);
}

// ── As the app quits ──────────────────────────────────────────────────────

static void enter_full_screens(void);

/// The ordinary windows on the screen, front to back.
static NSArray<NSDictionary *> *on_screen(void) {
  NSMutableArray *out = [NSMutableArray array];
  NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
  for (NSDictionary *w in all)
    if ([w[(id)kCGWindowLayer] intValue] == NSNormalWindowLevel) [out addObject:w];
  return out;
}
static NSInteger number_of(NSDictionary *w) { return [w[(id)kCGWindowNumber] integerValue]; }

static int window_by_number(NSInteger number) {
  for (NSNumber *id in platform_window_ids())
    if (platform_window(id.intValue).windowNumber == number) return id.intValue;
  return 0;
}

static NSDictionary *scene_take(void) {
  NSMutableArray *order = [NSMutableArray array];
  for (NSDictionary *w in on_screen()) {
    int mine = [w[(id)kCGWindowOwnerPID] intValue] == getpid() ? window_by_number(number_of(w)) : 0;
    if (mine) [order addObject:platform_window_label(mine)];
    else if ([w[(id)kCGWindowOwnerPID] intValue] != getpid()) [order addObject:@(number_of(w))];
  }
  NSMutableDictionary *windows = [NSMutableDictionary dictionary];
  for (NSNumber *id in platform_window_ids()) {
    NSWindow *w = platform_window(id.intValue);
    BOOL full = (w.styleMask & NSWindowStyleMaskFullScreen) != 0;
    NSValue *before = objc_getAssociatedObject(w, &kBeforeFull);
    BOOL shows = w.isVisible || w.isMiniaturized || [g_withheld containsObject:id] || (NSApp.hidden && [g_before_hide containsObject:id]);
    NSMutableDictionary *row = [@{
      @"visible" : @(shows && w.alphaValue > 0),
      @"minimized" : @(w.isMiniaturized),
      @"fullscreen" : @(full || platform_scene_full_soon(w)),
    } mutableCopy];
    if (!full || before) row[@"frame"] = NSStringFromRect(full ? before.rectValue : w.frame);
    if (NSNumber *space = full ? nil : space_of(w)) row[@"space"] = space;
    row[@"away"] = @(!full && w.isVisible && !w.isOnActiveSpace);
    windows[platform_window_label(id.intValue)] = row;
  }
  return @{@"front" : @(g_front), @"hidden" : @(NSApp.hidden || g_withheld), @"order" : order, @"windows" : windows};
}

// ── At the next launch ────────────────────────────────────────────────────

BOOL platform_scene_quiet(void) { return g_quiet; }
void platform_scene_over(void) { g_quiet = NO; }

void platform_activate(void) {
  if (g_quiet) return;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  [NSApp activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
}

/// Under the window that was just above it, or the next one up that's still there.
static void put_in_order(NSWindow *w, NSString *label) {
  NSArray<NSDictionary *> *now = on_screen();
  NSMutableSet *there = [NSMutableSet set];
  for (NSDictionary *x in now) [there addObject:@(number_of(x))];
  NSUInteger at = label && g_order ? [g_order indexOfObject:label] : NSNotFound;
  // Another desktop's, a new one, or not on the screen then: behind everything.
  if (at == NSNotFound) return [w orderWindow:NSWindowBelow relativeTo:0];
  for (NSUInteger i = at; i-- > 0;) {
    NSNumber *above = [g_order[i] isKindOfClass:NSNumber.class] ? g_order[i] : nil;
    if (!above)
      for (NSNumber *id in platform_window_ids())
        if ([platform_window_label(id.intValue) isEqual:g_order[i]]) above = @(platform_window(id.intValue).windowNumber);
    if (above.integerValue != w.windowNumber && [there containsObject:above]) return [w orderWindow:NSWindowBelow relativeTo:above.integerValue];
  }
  // It was above them all. Someone is at the Mac since: not over what they came for.
  if (!g_untouched)
    for (NSDictionary *x in now)
      if ([x[(id)kCGWindowOwnerPID] intValue] != getpid()) return [w orderWindow:NSWindowBelow relativeTo:number_of(x)];
  [w orderFrontRegardless];
}

/// Ordered in, a window shows, though the app is hidden: it waits, and its page with it. Not asked to NSApp: macOS
/// hides the app some time after its first window is made.
static BOOL withheld(NSWindow *w) { return g_withheld && !w.isVisible; }

BOOL platform_scene_order(NSWindow *w) {
  if (!g_quiet) return NO;
  if (withheld(w)) return YES;
  if (w.parentWindow) [w orderWindow:NSWindowAbove relativeTo:w.parentWindow.windowNumber];
  else {
    int id = window_by_number(w.windowNumber);
    put_in_order(w, id ? platform_window_label(id) : nil);
  }
  return YES;
}

BOOL platform_scene_hides(NSString *label, BOOL main) {
  return g_rows && (g_rows[label] ? ![g_rows[label][@"visible"] boolValue] : main);
}

void platform_scene_place(int id) {
  if (!g_rows) return;
  NSWindow *w = platform_window(id);
  NSDictionary *row = g_rows[platform_window_label(id)];
  NSRect frame = [row[@"frame"] isKindOfClass:NSString.class] && !platform_window_anchor(id) ? NSRectFromString(row[@"frame"]) : NSZeroRect;
  if (!NSIsEmptyRect(frame)) [w setFrame:frame display:NO];
  if (!w.isVisible && !withheld(w)) return;
  // See-through until its page is there, which is laid out and painted where it's going to be seen.
  w.alphaValue > 0 ? platform_scene_present(w) : platform_scene_order(w);
  if ([row[@"space"] isKindOfClass:NSNumber.class]) move_to_space(w, row[@"space"]);
}

BOOL platform_scene_present(NSWindow *w) {
  int id = window_by_number(w.windowNumber);
  NSString *label = id ? platform_window_label(id) : nil;
  NSDictionary *row = label ? g_rows[label] : nil;
  if (label) [g_rows removeObjectForKey:label]; // the next one by that name is the user's
  if ([row[@"minimized"] boolValue]) {
    [w orderOut:nil]; // or it would fly to the Dock from where nobody has seen it
    [w miniaturize:nil];
    return YES;
  }
  if (id && g_quiet && withheld(w)) [g_withheld addObject:@(id)];
  if ([row[@"fullscreen"] boolValue]) {
    [g_full addObject:@(id)];
    if (NSApp.active) dispatch_async(dispatch_get_main_queue(), ^{ enter_full_screens(); });
  }
  // On another desktop already: not what the user comes back to, though the app is in front.
  if (!g_quiet && [row[@"away"] boolValue] && w.isVisible) return YES;
  return platform_scene_order(w);
}

/// One at a time: AppKit drops the second of two that start together.
static void enter_full_screens(void) {
  NSNumber *id = g_full.firstObject;
  if (!id || !NSApp.active) return;
  [g_full removeObjectAtIndex:0];
  NSWindow *w = platform_window(id.intValue);
  BOOL can = w.isVisible && !w.isMiniaturized && !(w.styleMask & NSWindowStyleMaskFullScreen) && (w.collectionBehavior & NSWindowCollectionBehaviorFullScreenPrimary);
  if (can) [w toggleFullScreen:nil];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (can ? 1500 : 0) * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ enter_full_screens(); });
}

BOOL platform_scene_full(NSWindow *w, BOOL full) {
  int id = window_by_number(w.windowNumber);
  [g_full removeObject:@(id)];
  if (!g_quiet) return NO;
  if (full) [g_full addObject:@(id)];
  return YES;
}
BOOL platform_scene_full_soon(NSWindow *w) { return [g_full containsObject:@(window_by_number(w.windowNumber))]; }

/// The app isn't hidden any more: the windows it had, front one last.
static void show_withheld(void) {
  NSArray<NSNumber *> *ids = g_withheld;
  g_withheld = nil;
  NSArray *order = g_order;
  for (NSNumber *id in [ids sortedArrayUsingComparator:^(NSNumber *a, NSNumber *b) {
         return [@([order indexOfObject:platform_window_label(b.intValue) ?: @""]) compare:@([order indexOfObject:platform_window_label(a.intValue) ?: @""])];
       }])
    if (NSWindow *w = platform_window(id.intValue); w && !w.isVisible && !w.isMiniaturized && w.alphaValue > 0) platform_window_present(w);
}

void platform_scene_observe(NSWindow *w) {
  NSWindow *__weak weak = w;
  [NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillEnterFullScreenNotification object:w queue:nil usingBlock:^(NSNotification *) {
    if (NSWindow *x = weak) objc_setAssociatedObject(x, &kBeforeFull, [NSValue valueWithRect:x.frame], OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }];
}

void platform_scene_begin(NSDictionary *scene) {
  if (![scene isKindOfClass:NSDictionary.class]) return;
  g_order = [scene[@"order"] isKindOfClass:NSArray.class] ? scene[@"order"] : @[];
  // Without them, its windows show as in any launch.
  g_rows = [scene[@"windows"] isKindOfClass:NSDictionary.class] ? [NSMutableDictionary dictionary] : nil;
  if (g_rows)
    [scene[@"windows"] enumerateKeysAndObjectsUsingBlock:^(NSString *label, id row, BOOL *) { if ([row isKindOfClass:NSDictionary.class]) g_rows[label] = row; }];
  g_full = [NSMutableArray array];
  if ([scene[@"hidden"] boolValue]) {
    g_withheld = [NSMutableArray array];
    dispatch_async(dispatch_get_main_queue(), ^{ if (g_withheld && !NSApp.hidden) [NSApp hide:nil]; });
  }
  double since = [scene[@"at"] isKindOfClass:NSNumber.class] ? NSDate.date.timeIntervalSince1970 - [scene[@"at"] doubleValue] / 1000 : 0;
  g_untouched = CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateCombinedSessionState, kCGAnyInputEventType) > since;
  // In front, and nobody moved: it's in front again. The helper says so to macOS, with how it opens the app
  // (src/updater/helper.ts): an app opened in the background isn't let in front by its own asking.
  g_quiet = !([scene[@"front"] boolValue] && g_untouched);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kQuietSeconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    platform_scene_over();
    g_rows = nil;
  });
}

void platform_register_scene(void) {
  NSNotificationCenter *nc = NSNotificationCenter.defaultCenter, *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
  g_front = NSApp.active;
  [nc addObserverForName:NSApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:^(NSNotification *) {
    g_front = YES;
    platform_scene_over();
    if (g_withheld) show_withheld();
    if (g_full.count) dispatch_async(dispatch_get_main_queue(), ^{ enter_full_screens(); });
  }];
  [workspace addObserverForName:NSWorkspaceDidActivateApplicationNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
    NSRunningApplication *app = n.userInfo[NSWorkspaceApplicationKey];
    // The screen locks: the user left with this one in front, and finds it there.
    if ([@[ @"com.apple.loginwindow", @"com.apple.ScreenSaver.Engine" ] containsObject:app.bundleIdentifier ?: @""]) return;
    g_front = app.processIdentifier == getpid();
  }];
  [nc addObserverForName:NSApplicationDidUnhideNotification object:nil queue:nil usingBlock:^(NSNotification *) {
    static BOOL shown = NO;
    if (g_withheld && !std::exchange(shown, YES)) {
      // macOS itself, as the run loop starts: it shows the app it was asked to open hidden. Someone who comes to it makes
      // it the active one too, right after.
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ if (g_withheld) [NSApp hide:nil]; });
      return;
    }
    platform_scene_over();
    if (g_withheld) show_withheld();
  }];
  [nc addObserverForName:NSApplicationWillHideNotification object:nil queue:nil usingBlock:^(NSNotification *) {
    NSMutableSet *ids = [NSMutableSet set];
    for (NSNumber *id in platform_window_ids()) if (platform_window(id.intValue).isVisible) [ids addObject:id];
    g_before_hide = ids;
  }];
  platform_register(@"app", @"_scene", ^(PlatformCall *c) {
    c.callerWindow ? [c fail:@"denied" message:@"app._scene: only the app's server"] : [c ok:scene_take()];
  });
}
