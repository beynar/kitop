// Back and forward by hand, for a page that asked for it (`webview.setNavigationGestures`, <WindowTabs>): the
// two-finger swipe and the side buttons of a mouse. The DOM has neither: a wheel event doesn't tell its
// gesture's phase, and WebKit gives every other button as the middle one.
// The page decides: it knows what's under the pointer, what scrolls there, and where its tabs can go.
//
// Events, to that page alone: swipe {gesture, phase: began|moved|ended|cancelled, x, y, delta, time} (`delta`:
// points sideways since it began, positive to the right), mouseNavigate {direction, x, y, viewId?}.
#include "platform_internal.h"
#import <objc/runtime.h>

static char kAsked; // on the window: what the ids of its page's own views start with, its tabs'
// The gesture going on: one at a time, whatever the window.
enum SwipeState { Ignored, Undecided, Sideways, Claimed };
static SwipeState g_state = Ignored;
static int g_gesture = 0;
static BOOL g_coasting = NO; // a claimed one let go: its momentum scrolls nothing
static __weak NSWindow *g_window;
static double g_dx, g_dy;
static NSPoint g_at;

static int native_id(NSWindow *window) {
  for (NSNumber *ident in platform_window_ids())
    if (platform_window(ident.intValue) == window) return ident.intValue;
  return 0;
}

/// The web view under a point of the window: its page's, or a view over it. In CSS pixels of that page.
static WKWebView *web_view_at(NSWindow *w, NSPoint local, NSPoint *at) {
  NSView *under = [w.contentView.superview ?: w.contentView hitTest:local];
  while (under && ![under isKindOfClass:WKWebView.class]) under = under.superview;
  WKWebView *wv = (WKWebView *)under;
  if (!wv) return nil;
  NSPoint p = [wv convertPoint:local fromView:nil];
  if (!wv.isFlipped) p.y = NSHeight(wv.bounds) - p.y;
  *at = NSMakePoint(p.x / wv.pageZoom, p.y / wv.pageZoom);
  return wv;
}

/// The view of one of its tabs: its id. Any other view of the window is the app's own business.
static NSString *tab_view(NSWindow *w, WKWebView *wv) {
  NSString *views = objc_getAssociatedObject(w, &kAsked), *ident = platform_lifecycle_target(wv)[@"viewId"];
  return views.length && [ident hasPrefix:views] ? ident : nil;
}

static void tell(NSString *phase, NSTimeInterval time) {
  if (NSWindow *w = g_window)
    platform_deliver(native_id(w), @"swipe", @{@"gesture" : @(g_gesture), @"phase" : phase, @"x" : @(g_at.x), @"y" : @(g_at.y), @"delta" : @(g_dx), @"time" : @(time * 1000)});
}

bool platform_swipe_filter(NSWindow *w, NSPoint local, NSEventPhase phase, NSEventPhase momentum, double dx, double dy, NSTimeInterval time) {
  if (momentum != NSEventPhaseNone) return g_coasting;
  if (phase & NSEventPhaseBegan) {
    if (g_state == Sideways || g_state == Claimed) tell(@"cancelled", time);
    g_state = Ignored;
    g_coasting = NO;
    if (!objc_getAssociatedObject(w, &kAsked) || !NSEvent.isSwipeTrackingFromScrollEventsEnabled || platform_scroll_in_title_bar(w, local)) return false;
    WKWebView *wv = web_view_at(w, local, &g_at);
    if (!wv) return false;
    if (wv.magnification > 1) return false; // zoomed in by hand: sideways moves around in the page
    if (wv != platform_webview(native_id(w))) {
      if (tab_view(w, wv)) wv.allowsBackForwardNavigationGestures = YES; // it has its own history, and WebKit's own swipe for it
      return false;
    }
    g_state = Undecided;
    g_gesture++;
    g_window = w;
    g_dx = g_dy = 0;
    tell(@"began", time);
    return false;
  }
  if (g_state == Ignored || w != g_window) return false;
  if (phase & NSEventPhaseChanged) {
    g_dx += dx;
    g_dy += dy;
    if (g_state == Undecided) {
      // As WebKit tells one: more than twice as much sideways as up or down, after 15 points.
      if (fabs(g_dy) > 4 && fabs(g_dy) >= fabs(g_dx) * 0.5) {
        g_state = Ignored;
        tell(@"cancelled", time);
      } else if (fabs(g_dx) >= 15) g_state = Sideways;
    }
    if (g_state == Sideways || g_state == Claimed) tell(@"moved", time);
    return g_state == Claimed;
  }
  if (phase & (NSEventPhaseEnded | NSEventPhaseCancelled)) {
    tell(phase & NSEventPhaseEnded ? @"ended" : @"cancelled", time);
    g_coasting = g_state == Claimed;
    g_state = Ignored;
  }
  return false; // the web view saw it begin: it sees it end
}

bool platform_side_button_filter(NSWindow *w, NSPoint local, NSInteger button, BOOL down) {
  if ((button != 3 && button != 4) || !objc_getAssociatedObject(w, &kAsked)) return false;
  NSPoint at = NSZeroPoint;
  WKWebView *wv = web_view_at(w, local, &at);
  NSString *view = wv && wv != platform_webview(native_id(w)) ? tab_view(w, wv) : nil;
  if (!view && wv != platform_webview(native_id(w))) return false;
  if (!down) return true;
  NSMutableDictionary *data = [@{@"direction" : button == 3 ? @"back" : @"forward", @"x" : @(at.x), @"y" : @(at.y)} mutableCopy];
  if (view) data[@"viewId"] = view;
  platform_deliver(native_id(w), @"mouseNavigate", data);
  return true;
}

/// Another document in the window: it asks for itself.
void platform_swipe_page_unloaded(int window) {
  NSWindow *w = platform_window(window);
  if (!w || !objc_getAssociatedObject(w, &kAsked)) return;
  objc_setAssociatedObject(w, &kAsked, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  if (g_window == w) g_state = Ignored;
}

void platform_register_swipe(void) {
  [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel
                                        handler:^NSEvent *(NSEvent *e) {
                                          if (!e.window || !e.hasPreciseScrollingDeltas) return e;
                                          return platform_swipe_filter(e.window, e.locationInWindow, e.phase, e.momentumPhase, e.scrollingDeltaX, e.scrollingDeltaY, e.timestamp) ? nil : e;
                                        }];
  [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp
                                        handler:^NSEvent *(NSEvent *e) {
                                          return e.window && platform_side_button_filter(e.window, e.locationInWindow, e.buttonNumber, e.type == NSEventTypeOtherMouseDown) ? nil : e;
                                        }];
  platform_register(@"webview", @"setNavigationGestures", ^(PlatformCall *c) {
    NSWindow *w = platform_window(platform_resolve_window(c));
    if (!w) return [c fail:@"invalid_args" message:@"webview.setNavigationGestures: no such window"];
    objc_setAssociatedObject(w, &kAsked, [c boolean:@"enabled" or:YES] ? [c string:@"views"] ?: @"" : nil, OBJC_ASSOCIATION_COPY_NONATOMIC);
    [c ok:nil];
  });
  // The page follows this one: nothing scrolls with it, nor after it. By its number: another may have begun since.
  platform_register(@"webview", @"claimSwipe", ^(PlatformCall *c) {
    BOOL going = g_state == Sideways && g_gesture == (int)[c number:@"gesture" or:0] && g_window && g_window == platform_window(platform_resolve_window(c));
    if (going) g_state = Claimed;
    [c ok:@(going)];
  });
}
