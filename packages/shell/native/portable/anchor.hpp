// Where an anchored window goes, on all three backends: the anchor parsed from the page's JSON,
// then a frame computed from what the backend knows of the screen (displays, cursor, tray item,
// the target window). Pure: the backends decide when to place again (displays changed, the
// window resized, its target moved, shown again). Coordinates: top-left origin of the primary
// display, y down, in points (macOS) or the backend's own logical pixels.
#pragma once

#include <algorithm>
#include <cmath>
#include <set>
#include <string>
#include <vector>

#include "vendor/json.hpp"

namespace sd::anchor {

using json = nlohmann::json;

struct Rect {
  double x = 0, y = 0, width = 0, height = 0;
};

struct Display {
  long long id = 0;
  Rect bounds, work;
  bool primary = false;
  bool notched = false;
  Rect notch;
};

enum class To { Notch, Display, Cursor, Tray, Window };

struct Spec {
  To to = To::Display;
  std::string at;                 // inside the display or the window: center, top, topLeft…
  std::string side = "bottom";    // beside the cursor, the tray item or the window: top, bottom, left, right
  std::string align = "center";   // along that side: start, center, end
  std::string display = "cursor"; // cursor, primary, or an id (displayId)
  long long displayId = 0;
  bool full = false;              // area: 'full', the whole display; 'work' leaves the menu bar and the Dock out
  double gap = 0, margin = 0, dx = 0, dy = 0;
  std::string fill;               // width or height: as wide or as tall as the display or the window
  bool hasWindow = false;
  long long windowId = 0;
  bool hasRect = false;
  Rect rect; // in the target window's page, CSS pixels from its top-left
  /// Re-placed each time the window shows: it follows the cursor.
  bool followsCursor() const { return to == To::Cursor || ((to == To::Display || to == To::Notch) && display == "cursor"); }
};

struct World {
  std::vector<Display> displays;
  double cursorX = 0, cursorY = 0;
  bool hasTray = false;
  Rect tray;
  bool hasTarget = false;
  Rect target; // the window's frame, or the rect in its page, on the screen
};

struct Result {
  bool ok = false;
  std::string error;
  Rect frame;
};

inline const std::set<std::string> &positions() {
  static const std::set<std::string> p{"center", "top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"};
  return p;
}

inline bool number(const json &v, double &out) {
  if (!v.is_number()) return false;
  out = v.get<double>();
  return std::isfinite(out);
}

inline bool rect_of(const json &v, Rect &r) {
  if (!v.is_object()) return false;
  for (auto &[k, _] : v.items())
    if (k != "x" && k != "y" && k != "width" && k != "height") return false;
  return number(v.value("x", json()), r.x) && number(v.value("y", json()), r.y) && number(v.value("width", json(0)), r.width) &&
         number(v.value("height", json(0)), r.height) && r.width >= 0 && r.height >= 0;
}

/// The anchor from the page: a name ('notch', 'cursor', 'tray', or a position on the display under
/// the cursor) or an object with `to`. An empty string when it's valid, otherwise what's wrong.
inline std::string parse(const json &a, Spec &s) {
  s = Spec();
  if (a.is_string()) {
    std::string name = a.get<std::string>();
    if (name == "notch") s.to = To::Notch, s.display = "notch";
    else if (name == "cursor") s.to = To::Cursor, s.align = "start";
    else if (name == "tray") s.to = To::Tray;
    else if (positions().count(name)) s.to = To::Display, s.at = name;
    else return "unknown anchor `" + name + "` (notch, cursor, tray, a position such as topRight, or { to: … })";
    return "";
  }
  if (!a.is_object()) return "an anchor is a name or an object with `to`";
  std::string to = a.value("to", json()).is_string() ? a["to"].get<std::string>() : "";
  std::set<std::string> allowed{"to", "offset"};
  if (to == "notch") s.to = To::Notch, allowed.insert("display");
  else if (to == "display") s.to = To::Display, s.at = "center", allowed.insert({"at", "display", "area", "margin", "fill"});
  else if (to == "cursor") s.to = To::Cursor, s.align = "start", allowed.insert({"side", "align", "gap", "margin"});
  else if (to == "tray") s.to = To::Tray, allowed.insert({"side", "align", "gap", "margin"});
  else if (to == "window") s.to = To::Window, s.side = "right", s.align = "start", allowed.insert({"windowId", "rect", "at", "side", "align", "gap", "margin", "fill"});
  else return "`to` is notch, display, cursor, tray or window";
  for (auto &[k, _] : a.items())
    if (!allowed.count(k)) return "`" + k + "` doesn't apply to an anchor to the " + to;
  if (a.contains("at")) {
    if (!a["at"].is_string() || !positions().count(a["at"].get<std::string>()))
      return "`at` is center, top, bottom, left, right, topLeft, topRight, bottomLeft or bottomRight";
    s.at = a["at"].get<std::string>();
  }
  if (a.contains("side")) {
    std::string v = a["side"].is_string() ? a["side"].get<std::string>() : "";
    if (v != "top" && v != "bottom" && v != "left" && v != "right") return "`side` is top, bottom, left or right";
    if (a.contains("at")) return "`at` places it inside the window, `side` beside it: one or the other";
    s.side = v;
  }
  if (a.contains("align")) {
    std::string v = a["align"].is_string() ? a["align"].get<std::string>() : "";
    if (v != "start" && v != "center" && v != "end") return "`align` is start, center or end";
    s.align = v;
  }
  if (a.contains("display")) {
    const json &d = a["display"];
    if (d.is_string() && (d == "cursor" || d == "primary")) s.display = d.get<std::string>();
    else if (d.is_number_integer()) s.display = "id", s.displayId = d.get<long long>();
    else return "`display` is 'cursor', 'primary' or a display's id";
  } else if (s.to == To::Notch) {
    s.display = "notch"; // the display with one, else the primary
  }
  if (a.contains("area")) {
    if (a["area"] != "work" && a["area"] != "full") return "`area` is 'work' or 'full'";
    s.full = a["area"] == "full";
  }
  for (auto [key, out] : {std::pair{"gap", &s.gap}, std::pair{"margin", &s.margin}})
    if (a.contains(key) && !number(a[key], *out)) return std::string("`") + key + "` is a number";
  if (a.contains("offset")) {
    const json &o = a["offset"];
    if (!o.is_object() || !number(o.value("x", json(0)), s.dx) || !number(o.value("y", json(0)), s.dy)) return "`offset` is { x, y }";
  }
  if (a.contains("fill")) {
    if (a["fill"] != "width" && a["fill"] != "height") return "`fill` is 'width' or 'height'";
    s.fill = a["fill"].get<std::string>();
    if (s.to == To::Window && a.contains("at")) return "`fill` goes with `side`, not `at`";
    if (s.to == To::Window && (s.fill == "height") != (s.side == "left" || s.side == "right"))
      return "`fill: 'height'` goes with the left or right side, `fill: 'width'` with the top or bottom";
  }
  if (a.contains("windowId")) {
    if (!a["windowId"].is_number_integer() || a["windowId"].get<long long>() < 0) return "`windowId` is a window's id";
    s.hasWindow = true, s.windowId = a["windowId"].get<long long>();
  }
  if (a.contains("rect")) {
    if (!rect_of(a["rect"], s.rect)) return "`rect` is { x, y, width, height } in the window's page";
    s.hasRect = true;
  }
  return "";
}

inline const Display *display_at(const World &w, double x, double y) {
  const Display *best = nullptr;
  double bestDistance = 0;
  for (auto &d : w.displays) {
    const Rect &b = d.bounds;
    double dx = std::max({b.x - x, 0.0, x - (b.x + b.width)}), dy = std::max({b.y - y, 0.0, y - (b.y + b.height)});
    double distance = dx * dx + dy * dy;
    if (!best || distance < bestDistance) best = &d, bestDistance = distance;
  }
  return best;
}

inline const Display *primary(const World &w) {
  for (auto &d : w.displays)
    if (d.primary) return &d;
  return w.displays.empty() ? nullptr : &w.displays.front();
}

inline const Display *chosen_display(const Spec &s, const World &w) {
  if (s.display == "id")
    for (auto &d : w.displays)
      if (d.id == s.displayId) return &d;
  if (s.display == "notch")
    for (auto &d : w.displays)
      if (d.notched) return &d;
  if (s.display == "cursor") return display_at(w, w.cursorX, w.cursorY);
  return primary(w); // 'primary', a display that's gone, no notch anywhere
}

/// x (or y) of a span `size` inside [start, start + length]: at the start, the middle or the end.
inline double inside(double start, double length, double size, char where, double margin) {
  if (where == 's') return start + margin;
  if (where == 'e') return start + length - size - margin;
  return start + (length - size) / 2;
}

inline void place_inside(const Rect &area, const std::string &at, double margin, Rect &f) {
  char h = at.find("Left") != std::string::npos || at == "left" ? 's' : at.find("Right") != std::string::npos || at == "right" ? 'e' : 'c';
  char v = at.rfind("top", 0) == 0 ? 's' : at.rfind("bottom", 0) == 0 ? 'e' : 'c';
  f.x = inside(area.x, area.width, f.width, h, margin);
  f.y = inside(area.y, area.height, f.height, v, margin);
}

/// Beside `t` on `side`, `gap` away, aligned along it.
inline Rect beside(const Rect &t, const std::string &side, const std::string &align, double gap, Rect f) {
  char a = align == "start" ? 's' : align == "end" ? 'e' : 'c';
  if (side == "bottom" || side == "top") {
    f.y = side == "bottom" ? t.y + t.height + gap : t.y - f.height - gap;
    f.x = inside(t.x, t.width, f.width, a, 0);
  } else {
    f.x = side == "right" ? t.x + t.width + gap : t.x - f.width - gap;
    f.y = inside(t.y, t.height, f.height, a, 0);
  }
  return f;
}

/// How far `f` reaches out of `area` (less `margin` on each side): 0 when it fits.
inline double overflow(const Rect &f, const Rect &area, double margin) {
  return std::max(0.0, area.x + margin - f.x) + std::max(0.0, f.x + f.width - (area.x + area.width - margin)) +
         std::max(0.0, area.y + margin - f.y) + std::max(0.0, f.y + f.height - (area.y + area.height - margin));
}

inline double clamp(double v, double lo, double hi) { return hi < lo ? lo : std::min(std::max(v, lo), hi); }

inline void keep_in(const Rect &area, double margin, Rect &f) {
  f.x = clamp(f.x, area.x + margin, area.x + area.width - f.width - margin);
  f.y = clamp(f.y, area.y + margin, area.y + area.height - f.height - margin);
}

inline std::string opposite(const std::string &v) {
  static const std::pair<const char *, const char *> pairs[] = {{"top", "bottom"}, {"bottom", "top"}, {"left", "right"}, {"right", "left"}, {"start", "end"}, {"end", "start"}};
  for (auto &[a, b] : pairs)
    if (v == a) return b;
  return v;
}

/// The frame of a window `width` × `height` anchored by `s`.
inline Result place(const Spec &s, double width, double height, const World &w) {
  Result r;
  Rect &f = r.frame;
  f.width = width, f.height = height;
  if (w.displays.empty()) return r.error = "no display", r;

  if (s.to == To::Notch) {
    const Display *d = chosen_display(s, w);
    const Rect &b = d->bounds;
    double center = d->notched ? d->notch.x + d->notch.width / 2 : b.x + b.width / 2;
    f.x = center - width / 2 + s.dx, f.y = b.y + s.dy;
    return r.ok = true, r;
  }

  if (s.to == To::Display) {
    const Display *d = chosen_display(s, w);
    Rect area = s.full ? d->bounds : d->work;
    if (s.fill == "width") f.width = std::max(0.0, area.width - 2 * s.margin);
    if (s.fill == "height") f.height = std::max(0.0, area.height - 2 * s.margin);
    place_inside(area, s.at, s.margin, f);
    f.x += s.dx, f.y += s.dy;
    keep_in(area, 0, f);
    return r.ok = true, r;
  }

  Rect target;
  if (s.to == To::Cursor) target = {w.cursorX, w.cursorY, 0, 0};
  else if (s.to == To::Tray) {
    if (!w.hasTray) return r.error = "no tray item is placed", r;
    target = w.tray;
  } else {
    if (!w.hasTarget) return r.error = "no such window", r;
    target = w.target;
  }
  const Display *d = display_at(w, target.x + target.width / 2, target.y + target.height / 2);
  Rect area = d->work;

  if (s.to == To::Window && !s.at.empty()) {
    place_inside(target, s.at, s.margin, f);
    f.x += s.dx, f.y += s.dy;
    keep_in(area, 0, f);
    return r.ok = true, r;
  }

  if (s.fill == "height") f.height = target.height;
  if (s.fill == "width") f.width = target.width;
  // Beside the target; on the other side when it doesn't fit there and fits better, and aligned
  // the other way when it runs off the screen along the side (a menu at the right edge).
  std::string side = s.side, align = s.align;
  Rect best = beside(target, side, align, s.gap, f);
  Rect flipped = beside(target, opposite(side), align, s.gap, f);
  if (overflow(best, area, s.margin) > 0 && overflow(flipped, area, s.margin) < overflow(best, area, s.margin)) best = flipped, side = opposite(side);
  if (align != "center") {
    Rect other = beside(target, side, opposite(align), s.gap, f);
    if (overflow(best, area, s.margin) > 0 && overflow(other, area, s.margin) < overflow(best, area, s.margin)) best = other;
  }
  f = best;
  f.x += s.dx, f.y += s.dy;
  keep_in(area, s.margin, f);
  return r.ok = true, r;
}

} // namespace sd::anchor
