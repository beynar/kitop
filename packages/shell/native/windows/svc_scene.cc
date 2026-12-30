// The app as it was on the screen, for an update that installs while nobody uses it (src/updater/scene.ts): what
// platform_scene.mm does on macOS. Taken as the app quits, given back to the next launch. That one is quiet until
// someone comes to the app: its windows don't take the keyboard, and go back among the other apps', not above them.
#include "win.hpp"

#include <dwmapi.h>
#include <shobjidl.h>

namespace sd::win {

static constexpr int kQuietMs = 30000; // what isn't open and on its page by then opens as in any launch

static json g_order_then = json::array(); // of the last run, front to back: labels of its windows, handles of the others'
static json g_rows;                       // its windows that aren't back yet; null in an ordinary launch, and once it's too late for them
static bool g_quiet = false, g_untouched = false; // nobody touched the computer since the app quit
static bool g_placing = false;            // an activation of ours
static std::set<int> g_full;              // windows to put in full screen once the app is the one in use

bool scene_quiet() { return g_quiet; }
void scene_over() { g_quiet = false; }

/// On the taskbar, or could be: not the desktop, the taskbar, a tooltip, or another desktop's.
static bool ordinary(HWND h) {
  if (!IsWindowVisible(h) || (GetWindowLongPtrW(h, GWL_EXSTYLE) & (WS_EX_TOPMOST | WS_EX_TOOLWINDOW))) return false;
  BOOL cloaked = FALSE;
  DwmGetWindowAttribute(h, 14 /*DWMWA_CLOAKED*/, &cloaked, sizeof cloaked);
  return !cloaked;
}
static bool ours(HWND h) {
  DWORD pid = 0;
  GetWindowThreadProcessId(h, &pid);
  return pid == GetCurrentProcessId();
}
static std::vector<HWND> on_screen() { // front to back
  std::vector<HWND> all;
  EnumWindows([](HWND h, LPARAM out) -> BOOL {
    if (ordinary(h) && !IsIconic(h)) reinterpret_cast<std::vector<HWND> *>(out)->push_back(h);
    return TRUE;
  }, reinterpret_cast<LPARAM>(&all));
  return all;
}

/// Which of the user's desktops a window is on ("" if Windows doesn't say).
struct Desktops {
  IVirtualDesktopManager *manager = nullptr;
  Desktops() { CoCreateInstance(CLSID_VirtualDesktopManager, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&manager)); }
  ~Desktops() { if (manager) manager->Release(); }
  std::string of(HWND h) {
    GUID id{};
    wchar_t text[64];
    if (!manager || FAILED(manager->GetWindowDesktopId(h, &id)) || id == GUID{} || !StringFromGUID2(id, text, 64)) return "";
    return utf8(text);
  }
  /// Not the one the user is at.
  bool away(HWND h) {
    BOOL here = TRUE;
    return manager && SUCCEEDED(manager->IsWindowOnCurrentVirtualDesktop(h, &here)) && !here;
  }
  void move(HWND h, const std::string &to) {
    GUID id{};
    if (!manager || to.empty() || to == of(h) || FAILED(CLSIDFromString(wide(to).c_str(), &id))) return;
    manager->MoveWindowToDesktop(h, id);
  }
};

static json scene_take() {
  std::vector<HWND> all = on_screen();
  json order = json::array(), windows = json::object();
  for (HWND h : all) {
    if (Window *w = find_window_hwnd(h)) order.push_back(w->label);
    else if (!ours(h)) order.push_back((int64_t)reinterpret_cast<intptr_t>(h));
  }
  Desktops desktops;
  for (int id : window_order()) {
    Window *w = find_window(id);
    WINDOWPLACEMENT wp{};
    wp.length = sizeof wp;
    if (!w || !GetWindowPlacement(w->hwnd, &wp)) continue;
    if (w->fullscreen || w->simpleFullscreen) wp.rcNormalPosition = w->savedRect; // where it goes back to
    const RECT &r = wp.rcNormalPosition;
    json row{{"visible", IsWindowVisible(w->hwnd) != FALSE},
             {"minimized", IsIconic(w->hwnd) != FALSE},
             {"maximized", IsZoomed(w->hwnd) || (IsIconic(w->hwnd) && (wp.flags & WPF_RESTORETOMAXIMIZED))},
             {"fullscreen", w->fullscreen || scene_full_soon(w)},
             {"frame", json::array({r.left, r.top, r.right, r.bottom})}};
    if (std::string desktop = desktops.of(w->hwnd); !desktop.empty()) row["desktop"] = desktop, row["away"] = desktops.away(w->hwnd);
    windows[w->label] = row;
  }
  // With the screen locked, none is in front: the topmost will be.
  HWND front = GetForegroundWindow();
  if (!front && !all.empty()) front = all.front();
  return json{{"front", front && ours(front)}, {"order", order}, {"windows", windows}};
}

void scene_begin(const json &scene) {
  if (!scene.is_object()) return;
  g_order_then = scene.value("order", json::array());
  g_rows = scene.value("windows", json()); // without them, its windows show as in any launch
  if (!g_order_then.is_array()) g_order_then = json::array();
  FILETIME now;
  GetSystemTimeAsFileTime(&now);
  double ms = (double)(((uint64_t)now.dwHighDateTime << 32 | now.dwLowDateTime) / 10000) - 11644473600000.0;
  LASTINPUTINFO last{sizeof last, 0};
  g_untouched = GetLastInputInfo(&last) && (double)(GetTickCount() - last.dwTime) > ms - jnum(scene, "at", 0);
  g_quiet = !(jbool(scene, "front", false) && g_untouched); // in front, and nobody moved: in front again
  after_delay(kQuietMs, [] {
    g_quiet = false;
    g_rows = nullptr;
  });
}

bool scene_hides(const std::string &label, bool main) {
  return g_rows.is_object() && (g_rows.contains(label) ? !jbool(g_rows[label], "visible", true) : main);
}

void scene_place(Window *w) {
  if (!g_rows.is_object() || !g_rows.contains(w->label)) return;
  const json &row = g_rows[w->label], &f = row.contains("frame") ? row["frame"] : json();
  if (!f.is_array() || f.size() != 4 || !std::all_of(f.begin(), f.end(), [](const json &n) { return n.is_number(); })) return;
  WINDOWPLACEMENT wp{};
  wp.length = sizeof wp;
  if (!GetWindowPlacement(w->hwnd, &wp)) return;
  wp.showCmd = SW_HIDE;
  wp.rcNormalPosition = RECT{f[0].get<LONG>(), f[1].get<LONG>(), f[2].get<LONG>(), f[3].get<LONG>()};
  if (!MonitorFromRect(&wp.rcNormalPosition, MONITOR_DEFAULTTONULL)) return;
  SetWindowPlacement(w->hwnd, &wp);
  w->startMaximized = jbool(row, "maximized", false);
}

bool scene_order(Window *w) {
  if (!g_quiet) return false;
  if (!IsWindowVisible(w->hwnd) || IsIconic(w->hwnd) || GetWindow(w->hwnd, GW_OWNER) || (GetWindowLongPtrW(w->hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST)) return true;
  std::vector<HWND> now = on_screen();
  size_t at = 0;
  while (at < g_order_then.size() && g_order_then[at] != json(w->label)) at++;
  HWND after = HWND_BOTTOM; // a new one, another desktop's, or it wasn't on the screen: behind everything
  if (at < g_order_then.size()) {
    // Under the window that was just above it, or the next one up that's still there.
    after = nullptr;
    for (size_t i = at; i-- > 0 && !after;) {
      HWND above = nullptr;
      if (g_order_then[i].is_number()) above = reinterpret_cast<HWND>((intptr_t)g_order_then[i].get<int64_t>());
      else
        for (int id : window_order())
          if (Window *x = find_window(id); x && json(x->label) == g_order_then[i]) above = x->hwnd;
      if (above != w->hwnd && std::find(now.begin(), now.end(), above) != now.end()) after = above;
    }
    // It was above them all. Someone is at the computer since: not over what they came for.
    if (!after && !g_untouched)
      for (HWND h : now)
        if (!after && !ours(h)) after = h;
    if (!after) after = HWND_TOP;
  }
  SetWindowPos(w->hwnd, after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
  return true;
}

/// There's no way to maximize a window without making it the active one: the keyboard goes back at once.
static void maximize_behind(HWND h) {
  HWND front = GetForegroundWindow();
  g_placing = true;
  ShowWindow(h, SW_SHOWMAXIMIZED);
  if (front && front != h && GetForegroundWindow() == h) SetForegroundWindow(front);
  g_placing = false;
}

bool scene_maximize(Window *w) {
  if (!g_quiet) return false;
  if (!IsWindowVisible(w->hwnd)) w->startMaximized = true; // it will be when it shows
  else if (!IsZoomed(w->hwnd)) maximize_behind(w->hwnd), scene_order(w);
  return true;
}

bool scene_present(Window *w) {
  json row;
  if (g_rows.is_object() && g_rows.contains(w->label)) {
    row = g_rows[w->label];
    g_rows.erase(w->label); // the next one by that name is the user's
  }
  std::string desktop = jstr(row, "desktop");
  bool minimized = jbool(row, "minimized", false);
  if (jbool(row, "fullscreen", false)) {
    g_full.insert(w->id);
    if (!g_quiet) after_delay(0, scene_came);
  }
  // One of another desktop isn't what the user comes back to, though the app is in front.
  if (!g_quiet && !minimized && !jbool(row, "away", false)) return false;
  if (minimized) {
    WINDOWPLACEMENT wp{};
    wp.length = sizeof wp;
    if (GetWindowPlacement(w->hwnd, &wp)) {
      wp.showCmd = SW_SHOWMINNOACTIVE;
      if (w->startMaximized) wp.flags |= WPF_RESTORETOMAXIMIZED;
      SetWindowPlacement(w->hwnd, &wp);
    }
  } else if (w->startMaximized) maximize_behind(w->hwnd);
  else ShowWindow(w->hwnd, SW_SHOWNOACTIVATE);
  w->startMaximized = false;
  if (!desktop.empty()) Desktops().move(w->hwnd, desktop);
  scene_order(w);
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
  if (g_placing) return;
  g_quiet = false;
  for (int id : std::exchange(g_full, {}))
    if (Window *w = find_window(id); w && IsWindowVisible(w->hwnd) && !IsIconic(w->hwnd)) set_fullscreen(w, true);
}

void register_scene() {
  reg("app", "_scene", [](CallPtr c) { c->caller ? c->fail("denied", "app._scene: only the app's server") : c->ok(scene_take()); });
}

} // namespace sd::win
