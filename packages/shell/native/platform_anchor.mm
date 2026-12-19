// Anchors: a window kept at a place on the screen. portable/anchor.hpp parses the anchor and
// computes the frame; this file tells it what the screen looks like and when to place again —
// displays changed, the window resized (it grows from its anchor), its target window or the tray
// item moved, the window shows again (the cursor may be elsewhere). A drag by the user, and
// setPosition / setBounds / center / positionTo, let the anchor go.
#include "platform_internal.h"
#include "portable/anchor.hpp"
#include <map>

using sd::anchor::Display;
using sd::anchor::json;
using sd::anchor::Result;
using sd::anchor::Spec;
using sd::anchor::To;
using sd::anchor::World;
using ARect = sd::anchor::Rect;

namespace {
struct Anchored {
  Spec spec;
  id original;
};
std::map<int, Anchored> g_anchored; // by native window id
int g_placing = 0;                  // a frame we set: not the user's

json to_json(id value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:@[ value ?: NSNull.null ] options:0 error:nil];
  if (!data) return json();
  json list = json::parse(std::string((const char *)data.bytes, data.length), nullptr, false);
  return list.is_array() && !list.empty() ? list[0] : json();
}

ARect top_left(NSRect r) {
  NSRect t = platform_to_top_left(r);
  return {t.origin.x, t.origin.y, t.size.width, t.size.height};
}

NSWindow *target_window(int id, const Spec &s) {
  NSWindow *w = platform_window(id);
  NSWindow *target = nil;
  if (s.hasWindow) {
    int native = s.windowId == 0 ? platform_window_ids().firstObject.intValue : (int)s.windowId;
    target = platform_window(native);
  } else {
    target = w.parentWindow ?: w.sheetParent ?: platform_window(platform_window_ids().firstObject.intValue);
  }
  return target == w ? nil : target;
}

World world_for(int id, const Spec &s) {
  World world;
  NSScreen *first = NSScreen.screens.firstObject;
  for (NSScreen *screen in NSScreen.screens) {
    Display d;
    d.id = [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
    d.bounds = top_left(screen.frame);
    d.work = top_left(screen.visibleFrame);
    d.primary = screen == first;
    NSRect notch;
    if (platform_screen_notch(screen, &notch)) d.notched = true, d.notch = top_left(notch);
    world.displays.push_back(d);
  }
  NSPoint mouse = NSEvent.mouseLocation;
  NSRect cursor = platform_to_top_left(NSMakeRect(mouse.x, mouse.y, 0, 0));
  world.cursorX = cursor.origin.x, world.cursorY = cursor.origin.y;
  if (s.to == To::Tray)
    if (NSDictionary *t = platform_tray_button_rect()) {
      world.hasTray = true;
      world.tray = {[t[@"x"] doubleValue], [t[@"y"] doubleValue], [t[@"width"] doubleValue], [t[@"height"] doubleValue]};
    }
  if (s.to == To::Window)
    if (NSWindow *target = target_window(id, s)) {
      world.hasTarget = true;
      if (s.hasRect) {
        // The rect is in the page: from the top-left of the target's content.
        ARect content = top_left([target contentRectForFrameRect:target.frame]);
        world.target = {content.x + s.rect.x, content.y + s.rect.y, s.rect.width, s.rect.height};
      } else {
        world.target = top_left(target.frame);
      }
    }
  return world;
}

NSString *place(int id) {
  auto it = g_anchored.find(id);
  NSWindow *w = platform_window(id);
  if (it == g_anchored.end() || !w) return nil;
  const Spec &s = it->second.spec;
  Result r = sd::anchor::place(s, w.frame.size.width, w.frame.size.height, world_for(id, s));
  if (!r.ok) return [NSString stringWithUTF8String:r.error.c_str()];
  NSRect frame = platform_from_top_left(NSMakeRect(r.frame.x, r.frame.y, r.frame.width, r.frame.height));
  if (!NSEqualRects(frame, w.frame)) {
    g_placing++;
    [w setFrame:frame display:YES];
    g_placing--;
  }
  return nil;
}

int anchored_id(NSWindow *w) {
  for (auto &[id, _] : g_anchored)
    if (platform_window(id) == w) return id;
  return 0;
}

// Every anchored window that follows `moved`: anchored to it, or to the tray item it holds.
void place_followers(NSWindow *moved) {
  std::vector<int> ids;
  for (auto &[id, a] : g_anchored) {
    if (a.spec.to == To::Window && target_window(id, a.spec) == moved) ids.push_back(id);
    else if (a.spec.to == To::Tray && platform_tray_button().window == moved) ids.push_back(id);
  }
  for (int id : ids) place(id);
}

void observe() {
  static bool observing = false;
  if (observing) return;
  observing = true;
  NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
  [nc addObserverForName:NSApplicationDidChangeScreenParametersNotification object:nil queue:nil usingBlock:^(NSNotification *) {
    std::vector<int> ids;
    for (auto &[id, _] : g_anchored) ids.push_back(id);
    for (int id : ids) place(id);
  }];
  [nc addObserverForName:NSWindowDidResizeNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
    NSWindow *w = n.object;
    // Resized: it grows from its anchor. Not while the user drags its edge: once they let go.
    if (int id = anchored_id(w); id && !g_placing && !w.inLiveResize) place(id);
    place_followers(w);
  }];
  [nc addObserverForName:NSWindowDidEndLiveResizeNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
    if (int id = anchored_id(n.object)) place(id);
  }];
  [nc addObserverForName:NSWindowDidMoveNotification object:nil queue:nil usingBlock:^(NSNotification *n) { place_followers(n.object); }];
  // The user drags it away: it stays where they put it.
  [nc addObserverForName:NSWindowWillMoveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
    NSWindow *w = n.object;
    NSEvent *e = NSApp.currentEvent;
    if (g_placing || e.window != w || (e.type != NSEventTypeLeftMouseDown && e.type != NSEventTypeLeftMouseDragged)) return;
    if (int id = anchored_id(w)) g_anchored.erase(id);
  }];
  [nc addObserverForName:NSWindowWillCloseNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
    if (int id = anchored_id(n.object)) g_anchored.erase(id);
  }];
}
} // namespace

NSString *platform_anchor_check(id anchor) {
  if (!anchor || anchor == NSNull.null) return nil;
  Spec s;
  std::string e = sd::anchor::parse(to_json(anchor), s);
  return e.empty() ? nil : [NSString stringWithUTF8String:e.c_str()];
}

BOOL platform_anchor_is_notch(id anchor) {
  Spec s;
  return anchor && anchor != NSNull.null && sd::anchor::parse(to_json(anchor), s).empty() && s.to == To::Notch;
}

NSString *platform_window_set_anchor(int native, id anchor) {
  if (!anchor || anchor == NSNull.null) {
    g_anchored.erase(native);
    return nil;
  }
  Spec s;
  std::string e = sd::anchor::parse(to_json(anchor), s);
  if (!e.empty()) return [NSString stringWithUTF8String:e.c_str()];
  if (s.to == To::Window && !s.hasWindow && !target_window(native, s)) return @"no window to anchor to (give windowId)";
  if (s.to == To::Window && s.hasWindow && platform_window(s.windowId == 0 ? platform_window_ids().firstObject.intValue : (int)s.windowId) == platform_window(native))
    return @"a window can't be anchored to itself";
  if (s.to == To::Window && s.hasWindow && !target_window(native, s)) return @"no such window";
  // No anchor that ends up following itself: a window anchored to one anchored to it.
  if (s.to == To::Window) {
    NSWindow *t = target_window(native, s);
    for (int steps = 0; t && steps < 64; steps++) {
      if (t == platform_window(native)) return @"the windows would be anchored to each other";
      auto it = g_anchored.find(anchored_id(t));
      t = it != g_anchored.end() && it->second.spec.to == To::Window ? target_window(it->first, it->second.spec) : nil;
    }
  }
  Anchored previous;
  bool had = g_anchored.count(native);
  if (had) previous = g_anchored[native];
  g_anchored[native] = {s, [anchor copy]};
  observe();
  if (NSString *error = place(native)) {
    if (had) g_anchored[native] = previous;
    else g_anchored.erase(native);
    return error;
  }
  return nil;
}

void platform_window_clear_anchor(int id) { g_anchored.erase(id); }

id platform_window_anchor(int id) {
  auto it = g_anchored.find(id);
  return it == g_anchored.end() ? nil : it->second.original;
}

void platform_window_anchor_will_show(int id) { place(id); }
