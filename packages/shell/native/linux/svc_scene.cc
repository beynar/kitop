// The app as it was on the screen, for an update that installs while nobody uses it (src/updater/scene.ts): what
// platform_scene.mm does on macOS, as far as Linux lets an app. On X11, a window manager puts a window back under the
// one it was under, and on its workspace. On Wayland an app knows neither: its windows come back in the state they
// were in, without asking for the keyboard.
#include "linux.hpp"

#include <gdk/gdkx.h>
#include <X11/Xatom.h>

#include <algorithm>
#include <set>
#include <utility>

namespace sd::lx {

static constexpr guint kQuietSeconds = 30; // what isn't open and on its page by then opens as in any launch

static json g_order_then = json::array(); // of the last run, front to back: labels of its windows, ids of the others'
static json g_rows;                       // its windows that aren't back yet; null in an ordinary launch, and once it's too late for them
static bool g_quiet = false, g_untouched = false; // nobody touched the computer since the app quit
static std::set<int> g_full;              // windows to put in full screen once the app is the one in use

static bool x11() { return GDK_IS_X11_DISPLAY(gdk_display_get_default()); }
static GdkWindow *gdk_of(Window *w) { return gtk_widget_get_window(w->window); }
static bool is(Window *w, GdkWindowState bit) { return (w->state & bit) != 0; }

/// The window manager's list, front to back.
static std::vector<XID> stacking() {
  std::vector<XID> out;
  if (!x11()) return out;
  Display *display = GDK_DISPLAY_XDISPLAY(gdk_display_get_default());
  Atom type = None;
  int format = 0;
  unsigned long count = 0, left = 0;
  unsigned char *data = nullptr;
  if (XGetWindowProperty(display, DefaultRootWindow(display), XInternAtom(display, "_NET_CLIENT_LIST_STACKING", False), 0, 4096, False, XA_WINDOW,
                         &type, &format, &count, &left, &data) == Success && data && format == 32)
    for (unsigned long i = count; i-- > 0;) out.push_back(reinterpret_cast<XID *>(data)[i]);
  if (data) XFree(data);
  return out;
}
static Window *by_xid(XID xid) {
  for (int id : window_ids())
    if (Window *w = find_window(id); w && gdk_of(w) && GDK_WINDOW_XID(gdk_of(w)) == xid) return w;
  return nullptr;
}
static Window *by_label(const json &label) {
  for (int id : window_ids())
    if (Window *w = find_window(id); w && json(w->label) == label && gdk_of(w)) return w;
  return nullptr;
}

static json scene_take() {
  json order = json::array(), windows = json::object();
  bool front = false;
  for (XID xid : stacking()) {
    if (Window *w = by_xid(xid)) order.push_back(w->label);
    else order.push_back((int64_t)xid);
  }
  for (int id : window_ids()) {
    Window *w = find_window(id);
    front = front || gtk_window_is_active(GTK_WINDOW(w->window));
    bool full = is(w, GDK_WINDOW_STATE_FULLSCREEN) || scene_full_soon(w), maximized = is(w, GDK_WINDOW_STATE_MAXIMIZED);
    json row{{"visible", gtk_widget_get_visible(w->window) != FALSE},
             {"minimized", is(w, GDK_WINDOW_STATE_ICONIFIED)},
             {"maximized", maximized},
             {"fullscreen", full}};
    if (!is(w, GDK_WINDOW_STATE_FULLSCREEN) && !maximized && !w->simpleFullscreen) {
      GdkRectangle at = frame_rect(w);
      gtk_window_get_size(GTK_WINDOW(w->window), &at.width, &at.height);
      row["frame"] = json::array({at.x, at.y, at.width, at.height});
    }
    if (x11() && gdk_of(w) && gtk_widget_get_mapped(w->window)) {
      guint32 desktop = gdk_x11_window_get_desktop(gdk_of(w));
      row["desktop"] = (int64_t)desktop;
      row["away"] = desktop != 0xffffffff && desktop != gdk_x11_screen_get_current_desktop(gtk_widget_get_screen(w->window)); // not the one the user is at
    }
    windows[w->label] = row;
  }
  return json{{"front", front}, {"order", order}, {"windows", windows}};
}

bool scene_quiet() { return g_quiet; }
void scene_over() {
  if (!g_quiet) return;
  g_quiet = false;
  for (int id : window_ids()) gtk_window_set_focus_on_map(GTK_WINDOW(find_window(id)->window), find_window(id)->focusOnShow);
}

void scene_begin(const json &scene) {
  if (!scene.is_object()) return;
  g_order_then = scene.value("order", json::array());
  g_rows = scene.value("windows", json()); // without them, its windows show as in any launch
  if (!g_order_then.is_array()) g_order_then = json::array();
  double since = scene.contains("at") && scene["at"].is_number() ? (double)g_get_real_time() / 1e6 - scene["at"].get<double>() / 1e3 : 0;
  std::string why;
  double idle = idle_seconds(why);
  g_untouched = why.empty() && idle > since;
  auto front = scene.find("front");
  g_quiet = !(front != scene.end() && front->is_boolean() && front->get<bool>() && g_untouched); // in front, and nobody moved: in front again
  g_timeout_add_seconds(kQuietSeconds, [](gpointer) -> gboolean {
    scene_over();
    g_rows = nullptr;
    return G_SOURCE_REMOVE;
  }, nullptr);
}

static bool yes(const json &row, const char *key) { return row.is_object() && row.contains(key) && row[key].is_boolean() && row[key].get<bool>(); }

bool scene_hides(const std::string &label, bool main) {
  return g_rows.is_object() && (g_rows.contains(label) ? !yes(g_rows[label], "visible") : main);
}

void scene_place(Window *w) {
  if (!g_rows.is_object() || !g_rows.contains(w->label)) return;
  GtkWindow *win = GTK_WINDOW(w->window);
  const json row = g_rows[w->label];
  if (row.contains("frame")) {
    const json &f = row["frame"];
    if (f.is_array() && f.size() == 4 && std::all_of(f.begin(), f.end(), [](const json &n) { return n.is_number(); }) && f[2] > 0 && f[3] > 0) {
      gtk_window_set_default_size(win, f[2].get<int>(), f[3].get<int>());
      gtk_window_set_position(win, GTK_WIN_POS_NONE);
      gtk_window_move(win, f[0].get<int>(), f[1].get<int>());
    }
  }
  if (yes(row, "maximized")) gtk_window_maximize(win);
}

/// Under the window that was just above it, or the next one up that's still there.
static void restack(Window *w, size_t at) {
  std::vector<XID> now = stacking();
  XID own = GDK_WINDOW_XID(gdk_of(w)), after = 0;
  for (size_t i = at; i-- > 0 && !after;) {
    XID above = 0;
    if (g_order_then[i].is_number()) above = (XID)g_order_then[i].get<int64_t>();
    else if (Window *x = by_label(g_order_then[i])) above = GDK_WINDOW_XID(gdk_of(x));
    if (above != own && std::find(now.begin(), now.end(), above) != now.end()) after = above;
  }
  // It was above them all. Someone is at the computer since: not over what they came for.
  if (!after && !g_untouched)
    for (XID xid : now)
      if (!after && !by_xid(xid)) after = xid;
  if (!after) return gdk_window_raise(gdk_of(w));
  GdkDisplay *display = gdk_window_get_display(gdk_of(w));
  gdk_x11_display_error_trap_push(display); // it may be gone by now
  XWindowChanges changes{};
  changes.sibling = after;
  changes.stack_mode = Below;
  XReconfigureWMWindow(GDK_DISPLAY_XDISPLAY(display), own, GDK_SCREEN_XNUMBER(gdk_window_get_screen(gdk_of(w))), CWSibling | CWStackMode, &changes);
  gdk_x11_display_error_trap_pop_ignored(display);
}

/// All of ours, front to back: a window manager that doesn't put one under another sends it behind everything, and
/// then they're at least in order between themselves.
static void put_in_order() {
  if (!g_quiet || !x11()) return;
  auto can = [](Window *w) { return w && gdk_of(w) && gtk_widget_get_mapped(w->window) && !w->alwaysOnTop && !gtk_window_get_transient_for(GTK_WINDOW(w->window)); };
  for (size_t at = 0; at < g_order_then.size(); at++)
    if (Window *w = by_label(g_order_then[at]); can(w)) restack(w, at);
  for (int id : window_ids())
    if (Window *w = find_window(id); can(w) && std::find(g_order_then.begin(), g_order_then.end(), json(w->label)) == g_order_then.end()) gdk_window_lower(gdk_of(w)); // a new one
}

bool scene_present(Window *w) {
  json row;
  if (g_rows.is_object() && g_rows.contains(w->label)) {
    row = g_rows[w->label];
    g_rows.erase(w->label); // the next one by that name is the user's
  }
  bool minimized = yes(row, "minimized");
  if (yes(row, "fullscreen")) {
    g_full.insert(w->id);
    if (!g_quiet) backend_run_on_main(scene_came);
  }
  // One of another desktop isn't what the user comes back to, though the app is in front.
  if (!g_quiet && !minimized && !yes(row, "away")) return false;
  GtkWindow *win = GTK_WINDOW(w->window);
  gtk_window_set_focus_on_map(win, FALSE);
  if (minimized) gtk_window_iconify(win);
  gtk_widget_show(w->window);
  if (x11() && row.contains("desktop") && row["desktop"].is_number() && gdk_of(w)) gdk_x11_window_move_to_desktop(gdk_of(w), row["desktop"].get<guint32>());
  // The window manager has taken it in by then.
  g_timeout_add(150, [](gpointer id) -> gboolean {
    put_in_order();
    if (Window *w = find_window(GPOINTER_TO_INT(id)); w && !g_quiet) gtk_window_set_focus_on_map(GTK_WINDOW(w->window), w->focusOnShow);
    return G_SOURCE_REMOVE;
  }, GINT_TO_POINTER(w->id));
  return true;
}

bool scene_show(Window *w) {
  if (!g_quiet) return false;
  w->shown = true;
  if (!gtk_widget_get_visible(w->window)) scene_present(w);
  return true;
}

bool scene_full(Window *w, bool on) {
  g_full.erase(w->id);
  if (!g_quiet) return false;
  if (on) g_full.insert(w->id);
  return true;
}
bool scene_full_soon(Window *w) { return g_full.count(w->id) > 0; }

void scene_came() {
  scene_over();
  for (int id : std::exchange(g_full, {}))
    if (Window *w = find_window(id); w && gtk_widget_get_visible(w->window) && !is(w, GDK_WINDOW_STATE_ICONIFIED)) gtk_window_fullscreen(GTK_WINDOW(w->window));
}

void register_scene() {
  reg("app", "_scene", [](CallPtr c) { c->caller ? c->fail("denied", "app._scene: only the app's server") : c->ok(scene_take()); });
}

} // namespace sd::lx
