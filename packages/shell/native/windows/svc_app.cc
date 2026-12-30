// app.* — identity, paths, lifecycle, single instance, taskbar progress/badge,
// login item; deepLink.register; system.*; diagnostics.info; capabilities.describe.
// Events: quitRequested, beforeQuit, willQuit, quitCancelled, quitTimedOut, willRestart,
// secondInstance {argv, cwd}, openUrls {urls}, openFiles {paths} (argv of the first and of later instances).
#include "win.hpp"

#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <dwmapi.h>
#include <shlwapi.h>

#include <cmath>
#include <map>
#include <set>
#include <utility>

namespace sd::notif {
void bring_to_front(int native_id); // svc_notifications.cc
}

namespace sd::win {

static std::wstring known_folder(REFKNOWNFOLDERID id) {
  wchar_t *p = nullptr;
  std::wstring out;
  if (SUCCEEDED(SHGetKnownFolderPath(id, KF_FLAG_CREATE, nullptr, &p)) && p) out = p;
  if (p) CoTaskMemFree(p);
  return out;
}

static std::wstring exe_dir() {
  std::wstring exe = exe_path();
  auto slash = exe.find_last_of(L"\\/");
  return slash == std::wstring::npos ? exe : exe.substr(0, slash);
}

static std::string get_path(const std::string &name) {
  std::wstring id = wide(app_identifier());
  std::wstring roaming = known_folder(FOLDERID_RoamingAppData), local = known_folder(FOLDERID_LocalAppData);
  if (name == "home") return utf8(known_folder(FOLDERID_Profile));
  if (name == "appPath") return utf8(exe_dir());
  if (name == "exe" || name == "module") return utf8(exe_path());
  if (name == "temp") {
    wchar_t buf[MAX_PATH + 1];
    DWORD n = GetTempPathW(MAX_PATH + 1, buf);
    std::wstring t(buf, n);
    while (!t.empty() && (t.back() == L'\\' || t.back() == L'/')) t.pop_back();
    return utf8(t);
  }
  // Same layout as src/os.ts appDirs (data in %APPDATA%, cache/logs in %LOCALAPPDATA%).
  if (name == "appData") return utf8(roaming);
  if (name == "userData") return utf8(roaming + L"\\" + id);
  if (name == "logs") return utf8(local + L"\\" + id + L"\\Logs");
  if (name == "caches") return utf8(local + L"\\" + id + L"\\Cache");
  if (name == "documents") return utf8(known_folder(FOLDERID_Documents));
  if (name == "downloads") return utf8(known_folder(FOLDERID_Downloads));
  if (name == "desktop") return utf8(known_folder(FOLDERID_Desktop));
  if (name == "music") return utf8(known_folder(FOLDERID_Music));
  if (name == "pictures") return utf8(known_folder(FOLDERID_Pictures));
  if (name == "videos") return utf8(known_folder(FOLDERID_Videos));
  return "";
}

static std::vector<std::wstring> command_line_args() {
  int argc = 0;
  LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  std::vector<std::wstring> out;
  for (int i = 0; i < argc; i++) out.push_back(argv[i]);
  if (argv) LocalFree(argv);
  return out;
}

static std::wstring current_dir() {
  wchar_t buf[MAX_PATH * 2];
  DWORD n = GetCurrentDirectoryW(MAX_PATH * 2, buf);
  return std::wstring(buf, n);
}

// ---------------------------------------------------------------------------
// Opened files / URLs from argv

static std::vector<std::string> g_opened_files;

static void split_open_args(const std::vector<std::wstring> &args, json &urls, json &files) {
  for (auto &a : args) {
    if (a.empty() || a[0] == L'-' || a[0] == L'/') continue;
    std::string s = utf8(a);
    std::string scheme = url_scheme(s);
    if (scheme.size() > 1 && scheme != "file") { // "C:\..." has a one-letter "scheme"
      urls.push_back(s);
      continue;
    }
    std::wstring path = a;
    if (scheme == "file") {
      wchar_t buf[MAX_PATH * 2];
      DWORD n = MAX_PATH * 2;
      if (FAILED(PathCreateFromUrlW(a.c_str(), buf, &n, 0))) continue;
      path.assign(buf, n);
    }
    wchar_t full[MAX_PATH * 2];
    DWORD n = GetFullPathNameW(path.c_str(), MAX_PATH * 2, full, nullptr);
    if (!n || GetFileAttributesW(full) == INVALID_FILE_ATTRIBUTES) continue;
    files.push_back(utf8(full, (int)n));
  }
}

// Documents that come before a window's page is there wait for it (links: core.cc).
static json g_pending_files = json::array();
static bool g_page_ready = false;

/// Launched again, by the user or for a link: the main window in front, hidden, minimized or behind others.
static void show_app() {
  if (g_windowless) return;
  if (window_order().empty()) {
    if (show_main_window() > 0) g_page_ready = false; // made again: its page isn't there yet
  } else if (g_page_ready) { // or the app is starting: its launch shows the window
    notif::bring_to_front(window_order().front());
  }
}

/// `running`: from an instance started since. Otherwise the app's own arguments.
void handle_open_args(const std::vector<std::wstring> &args, bool running) {
  json urls = json::array(), files = json::array();
  split_open_args(args, urls, files);
  if (running) show_app();
  links::open(urls);
  for (auto &f : files) g_opened_files.push_back(f.get<std::string>());
  if (!g_page_ready) {
    for (auto &f : files) g_pending_files.push_back(f);
    return;
  }
  if (!files.empty()) emit("openFiles", json{{"paths", files}});
}

void open_launch_args() {
  if (!packaged()) return; // `bun vite dev` argv is not ours
  auto args = command_line_args();
  if (!args.empty()) args.erase(args.begin());
  if (!is_jump_task(args)) handle_open_args(args, false);
}

void flush_open_requests() {
  g_page_ready = true;
  static bool started = false;
  if (!std::exchange(started, true) && packaged()) {
    auto args = command_line_args();
    if (!args.empty()) args.erase(args.begin());
    jump_task_args(args);
  }
  if (json files = std::exchange(g_pending_files, json::array()); !files.empty()) emit("openFiles", json{{"paths", files}});
}

// ---------------------------------------------------------------------------
// Quit: every source goes through these phases, as on macOS (platform_app.mm). Each phase holds until
// the handlers subscribed when it started have answered, or 10 seconds. A cancel in the first phase
// ends it all. A page that goes away while it has to answer the first phase counts as a cancel.
//
// A session ending is asked with a message that wants an answer at once, and a guard takes its time.
// So with guards the answer to WM_QUERYENDSESSION is no, with a reason Windows shows the user while the
// vote goes on: the session carries on when the app is gone, and WM_ENDSESSION says if the user gave up on
// the wait or forced it. Once it's really ending nothing can be refused, and the phases get what time there
// is before the process is ended.

static const char *const kQuitPhases[] = {"quitRequested", "beforeQuit", "willQuit"};
static const UINT kQuitTimeout = 10000;
static const ULONGLONG kSessionEndBudget = 4000; // Windows starts calling an app hung at 5 s

struct QuitHandler {
  std::string phase;
  int owner = 0; // native id of the page, 0 = server code
  bool built_in = false; // kitop's own question, not a guard of the app
};
static std::map<std::string, QuitHandler> g_quit_handlers;
static std::map<std::string, int> g_quit_pending; // token → owner, in this phase
static std::set<std::string> g_quit_held; // asking the user in a page: no deadline
static unsigned g_quit_id = 0, g_quit_stage = 0;
static bool g_quit_active = false, g_quit_done = false;
static bool g_session_vote = false, g_session_ending = false;
static std::string g_quit_reason;

static void quit_phase();
static void take_held();

static void quit_finish(bool allow) {
  g_quit_pending.clear();
  g_quit_active = false;
  if (g_session_vote) ShutdownBlockReasonDestroy(hidden_window());
  g_session_vote = false;
  if (allow) {
    g_quit_done = true;
    SetWindowTextW(hidden_window(), L""); // no longer the one to give a launch to (acquire_single_instance)
    return request_quit();
  }
  emit("quitCancelled", json{{"requestId", g_quit_id}, {"reason", g_quit_reason}});
  take_held();
}

static void quit_advance() {
  if (!g_quit_active || !g_quit_pending.empty()) return;
  if (++g_quit_stage == sizeof kQuitPhases / sizeof *kQuitPhases) quit_finish(true);
  else quit_phase();
}

/// A question of the app's is on screen: a message, a file dialog, a page's confirm(). All are the system's dialog class.
static bool asking() {
  bool found = false;
  EnumThreadWindows(GetCurrentThreadId(), [](HWND w, LPARAM out) -> BOOL {
    wchar_t cls[16] = L"";
    GetClassNameW(w, cls, 16);
    if (!IsWindowVisible(w) || wcscmp(cls, L"#32770")) return TRUE;
    *reinterpret_cast<bool *>(out) = true;
    return FALSE;
  }, reinterpret_cast<LPARAM>(&found));
  return found;
}

/// The first phase waits for the user as long as it takes, unless it's for an update: nobody may be there.
static bool quit_waits() {
  if (g_quit_stage != 0 || g_quit_reason == "update") return false;
  for (auto &[token, owner] : g_quit_pending)
    if (g_quit_held.count(token)) return true;
  return asking();
}

static void quit_deadline(unsigned request, unsigned stage) {
  run_after(kQuitTimeout, [request, stage] {
    if (!g_quit_active || g_quit_id != request || g_quit_stage != stage) return;
    if (!g_session_ending && quit_waits()) return quit_deadline(request, stage);
    emit("quitTimedOut", json{{"requestId", request}, {"phase", kQuitPhases[stage]}, {"reason", g_quit_reason}});
    if (stage == 0 && g_quit_reason == "update") return quit_finish(false);
    g_quit_pending.clear();
    quit_advance();
  });
}

static void quit_phase() {
  std::string phase = kQuitPhases[g_quit_stage];
  g_quit_held.clear();
  json tokens = json::array();
  for (auto &[token, h] : g_quit_handlers)
    if (h.phase == phase) {
      g_quit_pending[token] = h.owner;
      tokens.push_back(token);
    }
  FILETIME ft;
  GetSystemTimeAsFileTime(&ft);
  ULARGE_INTEGER now{{ft.dwLowDateTime, ft.dwHighDateTime}};
  double deadline = (double)((now.QuadPart - 116444736000000000ULL) / 10000 + kQuitTimeout);
  emit(phase, json{{"requestId", g_quit_id}, {"reason", g_quit_reason}, {"deadline", deadline}, {"tokens", tokens}});
  unsigned request = g_quit_id, stage = g_quit_stage;
  quit_deadline(request, stage);
  // Let the initiating call's result land first. Nobody to wait for: on to the next phase.
  backend_run_on_main([request, stage] {
    if (g_quit_active && g_quit_id == request && g_quit_stage == stage) quit_advance();
  });
}

void quit_request(const std::string &reason) {
  if (g_quit_active || g_quit_done) return;
  g_quit_active = true;
  g_quit_stage = 0;
  g_quit_id++;
  g_quit_reason = reason;
  quit_phase();
}

void quit_page_unloaded(int native_id) {
  if (!native_id) return;
  menu_page_gone(native_id);
  bool voting = false;
  for (auto it = g_quit_handlers.begin(); it != g_quit_handlers.end();) {
    if (it->second.owner != native_id) {
      ++it;
      continue;
    }
    voting = g_quit_pending.erase(it->first) > 0 || voting;
    it = g_quit_handlers.erase(it);
  }
  // A disappearing document cannot consent to losing its unsaved work.
  if (g_quit_active && voting && g_quit_stage == 0 && !g_session_ending) quit_finish(false);
  else if (g_quit_active) quit_advance();
}

static std::string session_reason(LPARAM lp) {
  if (lp & ENDSESSION_CLOSEAPP) return "system"; // the Restart Manager, for an update or an installer
  return lp & ENDSESSION_LOGOFF ? "logout" : "shutdown";
}

static LRESULT query_end_session(LPARAM lp) {
  // ENDSESSION_CRITICAL: going down whatever anyone answers. With no guard there's nothing to ask: an installer takes one
  // no for a refusal, whatever the vote says after, so kitop's own question isn't one.
  if ((lp & ENDSESSION_CRITICAL) || g_quit_done) return TRUE;
  if (g_quit_active) { // past the vote: on its way out
    if (g_quit_stage > 0) return TRUE;
  } else {
    bool guarded = false;
    for (auto &[token, h] : g_quit_handlers) guarded = guarded || (h.phase == kQuitPhases[0] && !h.built_in);
    if (!guarded) return TRUE;
    quit_request(session_reason(lp));
  }
  g_session_vote = true;
  ShutdownBlockReasonCreate(hidden_window(), L"Checking for unsaved work");
  return FALSE;
}

static void end_session(bool ending, LPARAM lp) {
  if (!ending) { // called off, or the user stopped waiting: what was voted for isn't happening
    if (g_session_vote && g_quit_active && g_quit_stage == 0) quit_finish(false);
    return;
  }
  g_session_ending = true;
  if (g_session_vote) ShutdownBlockReasonDestroy(hidden_window());
  g_session_vote = false;
  quit_request(session_reason(lp));
  if (g_quit_active && g_quit_stage == 0) { // nobody can say no now
    g_quit_pending.clear();
    quit_advance();
  }
  // The process can be ended as soon as this returns.
  const ULONGLONG deadline = GetTickCount64() + kSessionEndBudget;
  bool quit = false;
  while (!g_quit_done && !quit) {
    ULONGLONG now = GetTickCount64();
    if (now >= deadline) break;
    MsgWaitForMultipleObjectsEx(0, nullptr, (DWORD)(deadline - now), QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    MSG msg;
    while (!g_quit_done && PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
      if (msg.message == WM_QUIT) { // for the real loop
        PostQuitMessage((int)msg.wParam);
        quit = true;
        break;
      }
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  }
  if (!g_quit_done && !quit) quit_finish(true);
}

static void register_quit() {
  reg("app", "subscribeQuit", [](CallPtr c) {
    std::string token = c->str("token"), phase = c->str("phase");
    bool known = false;
    for (const char *p : kQuitPhases) known = known || phase == p;
    if (token.empty() || token.size() > 128 || !known) return c->fail("invalid_args", "app.subscribeQuit: token and lifecycle phase required");
    auto it = g_quit_handlers.find(token);
    if (it != g_quit_handlers.end() && it->second.owner != c->caller) return c->fail("denied", "quit handler belongs to another context");
    g_quit_handlers[token] = QuitHandler{phase, c->caller, c->flag("builtIn")};
    c->ok();
  });
  reg("app", "unsubscribeQuit", [](CallPtr c) {
    std::string token = c->str("token");
    if (token.empty()) return c->fail("invalid_args", "app.unsubscribeQuit: token required");
    auto it = g_quit_handlers.find(token);
    if (it != g_quit_handlers.end() && it->second.owner != c->caller) return c->fail("denied", "quit handler belongs to another context");
    if (it != g_quit_handlers.end()) g_quit_handlers.erase(it);
    g_quit_pending.erase(token);
    c->ok();
    quit_advance();
  });
  reg("app", "replyQuit", [](CallPtr c) {
    std::string token = c->str("token"), decision = c->str("decision");
    if (token.empty() || (decision != "quit" && decision != "cancel" && decision != "hold")) return c->fail("invalid_args", "app.replyQuit: token and quit|cancel|hold decision required");
    auto it = g_quit_pending.find(token);
    if (!g_quit_active || c->num("requestId", -1) != g_quit_id || c->str("phase") != kQuitPhases[g_quit_stage] || it == g_quit_pending.end())
      return c->ok(); // late or duplicate, including a phase that timed out
    if (it->second != c->caller) return c->fail("denied", "quit reply belongs to another context");
    if (decision == "hold") {
      g_quit_held.insert(token);
      return c->ok();
    }
    g_quit_pending.erase(it);
    c->ok();
    if (g_quit_stage == 0 && decision == "cancel" && !g_session_ending) quit_finish(false);
    else quit_advance();
  });
  add_hidden_hook([](HWND, UINT msg, WPARAM wp, LPARAM lp, LRESULT *result) {
    if (msg == WM_QUERYENDSESSION) {
      *result = query_end_session(lp);
      return true;
    }
    if (msg == WM_ENDSESSION) {
      end_session(wp != 0, lp);
      *result = 0;
      return true;
    }
    return false;
  });
}

// What app.hide took off the screen: showAll brings back those, not what the app hid on its own.
static std::set<int> g_hidden_by_app;

void app_hide_windows() {
  for (int id : window_order())
    if (Window *w = find_window(id); w && IsWindowVisible(w->hwnd)) {
      ShowWindow(w->hwnd, SW_HIDE);
      g_hidden_by_app.insert(id);
    }
}

void app_show_hidden_windows() {
  for (int id : g_hidden_by_app)
    if (Window *w = find_window(id)) ShowWindow(w->hwnd, SW_SHOW);
  g_hidden_by_app.clear();
}

static std::vector<json> g_held; // launches that came while the app was closing, and don't ask again

/// The app was launched again. A sign-in's link goes to the page that waits for it, and nowhere else: it has the
/// code that signs in.
static void relaunched(const json &launch) {
  json all = launch.contains("argv") && launch["argv"].is_array() ? launch["argv"] : json::array(), given = json::array();
  for (size_t i = 1; i < all.size(); i++)
    if (all[i].is_string()) given.push_back(all[i]);
  json others = links::take_expected(given, [](int page) { page ? notif::bring_to_front(page) : show_app(); });
  if (others.empty() && !given.empty()) return;
  json argv = json::array();
  if (!all.empty()) argv.push_back(all[0]);
  std::vector<std::wstring> args;
  for (auto &a : others) {
    argv.push_back(a);
    args.push_back(wide(a.get<std::string>()));
  }
  if (jump_task_args(args)) return; // a click in the jump list, not a second launch
  scene_over();
  emit("secondInstance", json{{"argv", argv}, {"cwd", jstr(launch, "cwd")}});
  std::wstring cwd = wide(jstr(launch, "cwd")), prev = current_dir();
  if (!cwd.empty()) SetCurrentDirectoryW(cwd.c_str()); // resolve relative paths against the sender's cwd
  if (launch.contains("toast")) toast_activation_forwarded(launch["toast"]);
  else handle_open_args(args, true);
  SetCurrentDirectoryW(prev.c_str());
}

static void take_held() {
  for (auto &launch : std::exchange(g_held, {})) relaunched(launch);
}

// ---------------------------------------------------------------------------
// Single instance: a named mutex; later instances WM_COPYDATA their argv/cwd to the holder's hidden window (found
// by its class, and its title: the identifier, that only the holder's has). On its way out it says no: the one
// that asked takes its place, and starts with what it was given. An app made with kitop 0.1.5 or before says yes
// to everything (its window doesn't have kAnswers), and doesn't ask again (its launches have no id).

static HANDLE g_instance_mutex = nullptr;
static const ULONG_PTR kCopyDataTag = 0x53445349; // 'SDSI'
static const wchar_t *const kAnswers = L"KitopAnswers";
static const ULONGLONG kHandOver = 15000;

/// Take the single-instance mutex, or hand this process's arguments to the holder.
static bool acquire_single_instance() {
  if (g_instance_mutex) return true;
  std::wstring name = L"Local\\" + wide(app_identifier()) + L".singleInstance";
  auto take = [&] {
    HANDLE m = CreateMutexW(nullptr, TRUE, name.c_str());
    if (m && GetLastError() == ERROR_ALREADY_EXISTS) CloseHandle(m);
    else if (m) {
      g_instance_mutex = m;
      SetPropW(hidden_window(), kAnswers, reinterpret_cast<HANDLE>(1));
      SetWindowTextW(hidden_window(), wide(app_identifier()).c_str());
    }
    return g_instance_mutex != nullptr;
  };
  if (take()) return true;
  json argv = json::array();
  bool toastLaunch = false;
  for (auto &a : command_line_args()) {
    argv.push_back(utf8(a));
    toastLaunch = toastLaunch || lstrcmpiW(a.c_str(), L"-ToastActivated") == 0;
  }
  json msg{{"argv", argv}, {"cwd", utf8(current_dir())}, {"id", std::to_string(GetCurrentProcessId()) + "." + std::to_string(GetTickCount64())}};
  // Launched by the toast activator while another instance holds the lock (it hadn't
  // registered the class object yet): take the activation and hand it over.
  if (toastLaunch) {
    json t = json::parse(toast_activation_wait(5000), nullptr, false);
    if (t.is_object()) msg["toast"] = t;
  }
  std::string payload = msg.dump();
  std::wstring title = wide(app_identifier());
  // The holder may have just started, with no window yet, or be on its way out.
  for (ULONGLONG until = GetTickCount64() + kHandOver; GetTickCount64() < until; Sleep(50)) {
    if (take()) {
      if (toastLaunch) toast_activation_kept();
      return true;
    }
    HWND holder = FindWindowExW(nullptr, nullptr, kHiddenClass, title.c_str());
    if (!holder) continue;
    bool answers = GetPropW(holder, kAnswers) != nullptr;
    DWORD pid = 0;
    GetWindowThreadProcessId(holder, &pid);
    AllowSetForegroundWindow(pid); // let the holder bring its window forward
    COPYDATASTRUCT cds{kCopyDataTag, (DWORD)payload.size(), payload.data()};
    DWORD_PTR taken = 0;
    bool answered = SendMessageTimeoutW(holder, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&cds), SMTO_ABORTIFHUNG, 10000, &taken) != 0;
    if (taken) return false;
    if (!answered && !IsWindow(holder)) continue; // gone meanwhile
    if (!answers) return false;
    if (answered) until = GetTickCount64() + kHandOver; // it may be asking the user about unsaved work
  }
  fprintf(stderr, "[shell] single instance: the running app doesn't answer, and didn't get what this launch was for\n");
  return false;
}

static void request_single_instance(CallPtr c) { c->ok(json{{"acquired", acquire_single_instance()}}); }

bool claim_single_instance() { return acquire_single_instance(); }

// ---------------------------------------------------------------------------
// Taskbar (ITaskbarList3): progress (Dock progress) and overlay (Dock badge)

static ITaskbarList3 *taskbar() {
  static ITaskbarList3 *tb = nullptr;
  if (!tb && SUCCEEDED(CoCreateInstance(CLSID_TaskbarList, nullptr, CLSCTX_INPROC_SERVER, IID_ITaskbarList3, reinterpret_cast<void **>(&tb)))) {
    if (FAILED(tb->HrInit())) release(tb);
  }
  return tb;
}

static HICON badge_icon() {
  static HICON icon = nullptr;
  if (icon) return icon;
  const int s = 16;
  std::vector<uint8_t> px((size_t)s * s * 4, 0);
  for (int y = 0; y < s; y++)
    for (int x = 0; x < s; x++) {
      double dx = x + 0.5 - s / 2.0, dy = y + 0.5 - s / 2.0;
      double d = s / 2.0 - std::sqrt(dx * dx + dy * dy);
      double a = std::max(0.0, std::min(1.0, d));
      uint8_t *p = &px[((size_t)y * s + x) * 4];
      p[0] = 0x30; // straight-alpha BGRA: system red
      p[1] = 0x3b;
      p[2] = 0xff;
      p[3] = (uint8_t)(255 * a);
    }
  icon = icon_from_bgra(px, s, s);
  return icon;
}

static std::wstring run_key() { return L"Software\\Microsoft\\Windows\\CurrentVersion\\Run"; }

// What the app set, for the getters: the taskbar has no way to read these back.
static std::string g_dock_badge;
static json g_dock_progress = json{{"status", "none"}};

// What the Run value passes, to tell a launch at login from the others.
static const wchar_t LOGIN_FLAG[] = L"--launched-at-login";

// Not available (`vite dev`) is a state, not an error: settings pages work the same in dev.
static json login_item() {
  bool pkg = packaged(), registered = false, turned_off = false, launched = false;
  if (pkg) {
    std::wstring name = wide(app_name());
    registered = RegGetValueW(HKEY_CURRENT_USER, run_key().c_str(), name.c_str(), RRF_RT_REG_SZ, nullptr, nullptr, nullptr) == ERROR_SUCCESS;
    // Task Manager and Settings turn startup apps off here (an odd first byte), and only they turn them on.
    BYTE approved[12];
    DWORD size = sizeof approved;
    turned_off = RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run", name.c_str(), RRF_RT_REG_BINARY, nullptr, approved, &size) == ERROR_SUCCESS && size > 0 && (approved[0] & 1);
    for (auto &a : command_line_args()) launched = launched || a == LOGIN_FLAG;
  }
  return json{{"available", pkg}, {"enabled", registered && !turned_off}, {"requiresApproval", registered && turned_off}, {"launchedAtLogin", launched}};
}

// ---------------------------------------------------------------------------

static std::string diag_arch() { return arch_name() == "arm64" ? "aarch64" : "x86_64"; }

static std::string os_version() {
  using RtlGetVersion_t = LONG(WINAPI *)(OSVERSIONINFOW *);
  OSVERSIONINFOW v{sizeof v};
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wcast-function-type"
  if (auto fn = reinterpret_cast<RtlGetVersion_t>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion"))) fn(&v);
#pragma GCC diagnostic pop
  return std::to_string(v.dwMajorVersion) + "." + std::to_string(v.dwMinorVersion) + "." + std::to_string(v.dwBuildNumber);
}

static double uptime_seconds() {
  FILETIME created, exited, kernel, user, now;
  if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user)) return 0;
  GetSystemTimeAsFileTime(&now);
  ULARGE_INTEGER a{{created.dwLowDateTime, created.dwHighDateTime}}, b{{now.dwLowDateTime, now.dwHighDateTime}};
  return b.QuadPart > a.QuadPart ? (double)(b.QuadPart - a.QuadPart) / 1e7 : 0;
}

static std::string keyboard_layout() {
  wchar_t name[KL_NAMELENGTH];
  if (!GetKeyboardLayoutNameW(name)) return "";
  // KLID -> display name from the registry when available.
  std::wstring key = L"SYSTEM\\CurrentControlSet\\Control\\Keyboard Layouts\\" + std::wstring(name);
  wchar_t text[256];
  DWORD size = sizeof text;
  if (RegGetValueW(HKEY_LOCAL_MACHINE, key.c_str(), L"Layout Text", RRF_RT_REG_SZ, nullptr, text, &size) == ERROR_SUCCESS) return utf8(text);
  return utf8(name);
}

void register_app() {
  register_quit();
  reg("app", "whenReady", [](CallPtr c) { c->ok(true); });
  reg("app", "getInfo", [](CallPtr c) {
    c->ok(json{{"name", app_name()},
               {"version", app_version()},
               {"identifier", app_identifier()},
               {"appPath", packaged() ? json(utf8(exe_dir())) : json(nullptr)},
               {"packaged", packaged()},
               {"platform", "win32"},
               {"arch", arch_name()}});
  });
  reg("app", "getName", [](CallPtr c) { c->ok(app_name()); });
  reg("app", "getVersion", [](CallPtr c) { c->ok(app_version()); });
  reg("app", "getPath", [](CallPtr c) {
    std::string name = c->str("name");
    std::string p = name.empty() ? "" : get_path(name);
    if (p.empty()) return c->fail("invalid_args", "app.getPath: unknown name `" + name + "`");
    c->ok(p);
  });
  reg("app", "setName", [](CallPtr c) {
    std::string name = c->str("name");
    if (name.empty()) return c->fail("invalid_args", "app.setName: `name` is required");
    set_app_name(name);
    c->ok();
  });
  reg("app", "setIdentity", [](CallPtr c) {
    std::string identifier = c->str("identifier");
    if (identifier.empty()) return c->fail("invalid_args", "app.setIdentity: `identifier` is required");
    set_app_identifier(identifier);
    if (c->has("name")) set_app_name(c->str("name"));
    c->ok();
  });
  reg("app", "quit", [](CallPtr c) {
    // An update nobody is watching: not over a question the user hasn't answered.
    bool update = c->str("reason") == "update";
    if (update && asking()) return c->fail("busy", "app.quit: a dialog is open");
    c->ok();
    quit_request(update ? "update" : "api");
  });
  reg("app", "relaunch", [](CallPtr c) {
    emit("willRestart", json::object());
    // A hidden PowerShell waits for this pid to exit, then starts a fresh copy. With a console nobody
    // sees: with DETACHED_PROCESS, which has none, PowerShell exits at once without running anything.
    wchar_t sys[MAX_PATH];
    GetSystemDirectoryW(sys, MAX_PATH);
    std::wstring ps = std::wstring(sys) + L"\\WindowsPowerShell\\v1.0\\powershell.exe";
    std::wstring exe = exe_path();
    std::wstring quoted;
    for (wchar_t ch : exe) quoted += ch == L'\'' ? std::wstring(L"''") : std::wstring(1, ch);
    std::wstring cmd = L"\"" + ps + L"\" -NoProfile -NonInteractive -WindowStyle Hidden -Command \"Wait-Process -Id " +
                       std::to_wstring(GetCurrentProcessId()) + L" -ErrorAction SilentlyContinue; Start-Process -FilePath '" + quoted + L"'\"";
    STARTUPINFOW si{sizeof si};
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(nullptr, &cmd[0], nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi))
      return c->fail("internal", "app.relaunch: " + last_error_message());
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    c->ok();
    // After a crash (src/supervisor.ts): nothing is left to quit gracefully.
    if (c->flag("crashed")) ExitProcess(1);
    quit_request("api");
  });
  reg("app", "exit", [](CallPtr c) { ExitProcess((UINT)c->num("code", 0)); });
  reg("app", "hide", [](CallPtr c) {
    app_hide_windows();
    c->ok();
  });
  reg("app", "showAll", [](CallPtr c) {
    app_show_hidden_windows();
    c->ok();
  });
  reg_many("app", {"show", "activate"}, [](CallPtr c) {
    if (scene_quiet()) return c->ok();
    for (int id : window_order())
      if (Window *w = find_window(id))
        if (w->shown) ShowWindow(w->hwnd, IsIconic(w->hwnd) ? SW_RESTORE : SW_SHOW);
    if (Window *w = find_window(primary_window())) SetForegroundWindow(w->hwnd);
    c->ok();
  });
  reg("app", "addRecentDocument", [](CallPtr c) {
    std::string path = c->str("path");
    if (path.empty()) return c->fail("invalid_args", "app.addRecentDocument: `path` is required");
    std::wstring p = wide(path);
    SHAddToRecentDocs(SHARD_PATHW, p.c_str());
    c->ok();
  });
  reg("app", "clearRecentDocuments", [](CallPtr c) {
    SHAddToRecentDocs(SHARD_PATHW, nullptr);
    c->ok();
  });
  reg("app", "bounceDock", [](CallPtr c) {
    Window *w = find_window(primary_window());
    if (!w) return c->ok(false);
    FLASHWINFO fi{sizeof fi, w->hwnd, c->str("type") == "critical" ? (UINT)(FLASHW_ALL | FLASHW_TIMERNOFG) : (UINT)FLASHW_TRAY, 3, 0};
    FlashWindowEx(&fi);
    c->ok(true);
  });
  reg("app", "setDockBadge", [](CallPtr c) {
    Window *w = find_window(primary_window());
    ITaskbarList3 *tb = taskbar();
    if (!w || !tb) return c->ok(false);
    std::string text = c->str("text");
    std::wstring desc = wide(text);
    tb->SetOverlayIcon(w->hwnd, text.empty() ? nullptr : badge_icon(), desc.c_str());
    g_dock_badge = text;
    c->ok(true);
  });
  reg("app", "getDockBadge", [](CallPtr c) { c->ok(g_dock_badge.empty() ? json(nullptr) : json(g_dock_badge)); });
  reg("app", "getDockProgress", [](CallPtr c) { c->ok(g_dock_progress); });
  reg("app", "setDockProgress", [](CallPtr c) {
    Window *w = find_window(primary_window());
    ITaskbarList3 *tb = taskbar();
    if (!w || !tb) return c->fail("unavailable", "app.setDockProgress: no taskbar button");
    std::string status = c->str("status", "normal");
    g_dock_progress = status == "none" ? json{{"status", "none"}} : json{{"status", status}, {"completed", c->num("completed", 0)}, {"total", c->num("total", 1)}};
    TBPFLAG flag = status == "none" ? TBPF_NOPROGRESS
                   : status == "indeterminate" ? TBPF_INDETERMINATE
                   : status == "paused" ? TBPF_PAUSED
                   : status == "error" ? TBPF_ERROR
                                       : TBPF_NORMAL;
    tb->SetProgressState(w->hwnd, flag);
    if (flag == TBPF_NORMAL || flag == TBPF_PAUSED || flag == TBPF_ERROR) {
      double total = c->num("total", 1), done = c->num("completed", 0);
      ULONGLONG t = 10000, d = total > 0 ? (ULONGLONG)(std::max(0.0, std::min(1.0, done / total)) * 10000) : 0;
      tb->SetProgressValue(w->hwnd, d, t);
    }
    c->ok();
  });
  reg("app", "getLoginItem", [](CallPtr c) { c->ok(login_item()); });
  reg("app", "setLoginItem", [](CallPtr c) {
    if (!packaged()) return c->ok(login_item());
    bool want = c->flag("enabled", true);
    HKEY key = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, run_key().c_str(), 0, nullptr, 0, KEY_READ | KEY_WRITE, nullptr, &key, nullptr) != ERROR_SUCCESS)
      return c->fail("denied", "app.setLoginItem: cannot open the Run key");
    std::wstring name = wide(app_name());
    if (want) {
      std::wstring value = L"\"" + exe_path() + L"\" " + LOGIN_FLAG;
      RegSetValueExW(key, name.c_str(), 0, REG_SZ, reinterpret_cast<const BYTE *>(value.c_str()), (DWORD)((value.size() + 1) * sizeof(wchar_t)));
    } else {
      RegDeleteValueW(key, name.c_str());
    }
    RegCloseKey(key);
    c->ok(login_item());
  });
  reg("app", "requestSingleInstanceLock", [](CallPtr c) { request_single_instance(c); });
  reg("app", "getBundleType", [](CallPtr c) { c->ok(json{{"type", packaged() ? "app" : "binary"}}); });
  reg("app", "getOpenedFiles", [](CallPtr c) {
    json out = g_opened_files;
    g_opened_files.clear();
    c->ok(json{{"paths", out}});
  });
  reg("app", "aboutPanel", [](CallPtr c) {
    std::string text = c->str("name", app_name()) + "\nVersion " + c->str("version", app_version());
    if (c->has("copyright")) text += "\n" + c->str("copyright");
    if (c->has("credits")) text += "\n\n" + c->str("credits");
    Window *w = find_window(primary_window());
    std::wstring t = wide(text), title = wide("About " + c->str("name", app_name()));
    backend_run_on_main([t, title, w] { MessageBoxW(w ? w->hwnd : nullptr, t.c_str(), title.c_str(), MB_OK | MB_ICONINFORMATION); });
    c->ok();
  });

  // Second instances (WM_COPYDATA to the hidden window).
  add_hidden_hook([](HWND, UINT msg, WPARAM, LPARAM lp, LRESULT *result) {
    if (msg != WM_COPYDATA) return false;
    auto *cds = reinterpret_cast<COPYDATASTRUCT *>(lp);
    if (!cds || cds->dwData != kCopyDataTag) return false;
    json launch = json::parse(std::string(static_cast<const char *>(cds->lpData), cds->cbData), nullptr, false);
    bool closing = g_quit_active || g_quit_done, asksAgain = launch.is_object() && launch.contains("id");
    *result = !(closing && asksAgain);
    if (!*result || !launch.is_object()) return true;
    static std::set<std::string> taken; // one that had no answer in time asks again
    if (asksAgain && !taken.insert(jstr(launch, "id")).second) return true;
    if (closing) g_held.push_back(launch);
    else relaunched(launch);
    return true;
  });
}

// ---------------------------------------------------------------------------
// deepLink.register: HKCU\Software\Classes\<scheme> -> this executable.

void register_deep_link() {
  reg_many("deepLink", {"register", "registerScheme"}, [](CallPtr c) {
    std::string scheme = lower(c->str("scheme"));
    if (scheme.empty() || url_scheme(scheme + ":") != scheme) return c->fail("invalid_args", "deepLink.register: `scheme` must be a URL scheme");
    if (!packaged()) return c->ok(json{{"scheme", scheme}, {"registered", false}});
    std::wstring base = L"Software\\Classes\\" + wide(scheme);
    auto set = [](const std::wstring &key, const wchar_t *name, const std::wstring &value) {
      HKEY k = nullptr;
      if (RegCreateKeyExW(HKEY_CURRENT_USER, key.c_str(), 0, nullptr, 0, KEY_WRITE, nullptr, &k, nullptr) != ERROR_SUCCESS) return false;
      RegSetValueExW(k, name, 0, REG_SZ, reinterpret_cast<const BYTE *>(value.c_str()), (DWORD)((value.size() + 1) * sizeof(wchar_t)));
      RegCloseKey(k);
      return true;
    };
    bool ok = set(base, nullptr, L"URL:" + wide(scheme)) && set(base, L"URL Protocol", L"") &&
              set(base + L"\\shell\\open\\command", nullptr, L"\"" + exe_path() + L"\" \"%1\"");
    if (!ok) return c->fail("denied", "deepLink.register: cannot write HKCU\\Software\\Classes");
    c->ok(json{{"scheme", scheme}, {"registered", true}});
  });
  // The links the app was started with: `openUrls` says them once, to the first page.
  reg("deepLink", "expect", [](CallPtr c) { // a page says it through its bridge
    if (c->str("state").empty()) return c->fail("invalid_args", "deepLink.expect: `state` is required");
    links::expect(c->caller ? c->caller : links::kServer, c->str("state"), c->str("redirect"));
    c->ok();
  });
  reg("deepLink", "getInitialUrls", [](CallPtr c) {
    json urls = json::array(), files = json::array();
    if (packaged()) {
      auto args = command_line_args();
      if (!args.empty()) args.erase(args.begin());
      split_open_args(args, urls, files);
    }
    c->ok(urls);
  });
  // Whether this app opens the scheme's URLs. Not an error in `vite dev`: it doesn't.
  reg("deepLink", "isDefault", [](CallPtr c) {
    std::string scheme = lower(c->str("scheme"));
    if (scheme.empty() || url_scheme(scheme + ":") != scheme) return c->fail("invalid_args", "deepLink.isDefault: `scheme` must be a URL scheme");
    wchar_t command[4096];
    DWORD n = 4096;
    bool mine = packaged() && SUCCEEDED(AssocQueryStringW(ASSOCF_IS_PROTOCOL, ASSOCSTR_COMMAND, wide(scheme).c_str(), L"open", command, &n)) && StrStrIW(command, exe_path().c_str());
    c->ok(mine);
  });
}

// ---------------------------------------------------------------------------
// system.*

// Windows privacy settings: desktop apps have no per-app prompt; camera,
// microphone and location are allowed or denied for desktop apps as a whole
// (CapabilityAccessManager consent store). The rest has no gate on Windows.
static std::string consent(const wchar_t *capability) {
  std::wstring base = std::wstring(L"Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\") + capability;
  auto read = [](const std::wstring &key) -> std::wstring {
    wchar_t buf[32];
    DWORD size = sizeof buf;
    if (RegGetValueW(HKEY_CURRENT_USER, key.c_str(), L"Value", RRF_RT_REG_SZ, nullptr, buf, &size) != ERROR_SUCCESS) return L"";
    return buf;
  };
  if (read(base) == L"Deny" || read(base + L"\\NonPackaged") == L"Deny") return "denied";
  return "granted";
}

static std::string permission_status(const std::string &name) {
  if (name == "camera") return consent(L"webcam");
  if (name == "microphone") return consent(L"microphone");
  if (name == "location") return consent(L"location");
  return "granted";
}

void register_system() {
  reg("system", "checkPermission", [](CallPtr c) { c->ok(json{{"status", permission_status(c->str("name"))}}); });
  reg("system", "requestPermission", [](CallPtr c) { c->ok(json{{"status", permission_status(c->str("name"))}}); });
  reg("system", "openSettings", [](CallPtr c) {
    static const std::map<std::string, const wchar_t *> kPages = {
        {"privacy-camera", L"ms-settings:privacy-webcam"}, {"privacy-microphone", L"ms-settings:privacy-microphone"},
        {"privacy-location", L"ms-settings:privacy-location"}, {"notifications", L"ms-settings:notifications"},
        {"privacy-screenCapture", L"ms-settings:privacy-graphicsCaptureProgrammatic"}, {"privacy", L"ms-settings:privacy"},
        {"loginItems", L"ms-settings:startupapps"}};
    auto it = kPages.find(c->str("pane"));
    const wchar_t *page = it == kPages.end() ? L"ms-settings:privacy" : it->second;
    bool opened = (INT_PTR)ShellExecuteW(nullptr, L"open", page, nullptr, nullptr, SW_SHOWNORMAL) > 32;
    c->ok(json{{"opened", opened}});
  });
  reg("system", "info", [](CallPtr c) {
    c->ok(json{{"os", "windows"}, {"family", "windows"}, {"arch", diag_arch()}, {"keyboardLayout", keyboard_layout()}});
  });
  reg("system", "getKeyboardLayout", [](CallPtr c) { c->ok(json{{"name", keyboard_layout()}}); });
  // The installed font families, with their styles on request (GDI's enumeration).
  reg("system", "fonts", [](CallPtr c) {
    bool styles = c->flag("styles", false);
    std::map<std::string, json> families;
    LOGFONTW lf{};
    lf.lfCharSet = DEFAULT_CHARSET;
    HDC dc = GetDC(nullptr);
    EnumFontFamiliesExW(
        dc, &lf,
        [](const LOGFONTW *f, const TEXTMETRICW *, DWORD, LPARAM param) -> int {
          auto &out = *reinterpret_cast<std::map<std::string, json> *>(param);
          if (f->lfFaceName[0] == L'@') return 1;  // vertical variants
          auto *ex = reinterpret_cast<const ENUMLOGFONTEXW *>(f);
          auto &fam = out[utf8(f->lfFaceName)];
          if (fam.is_null()) fam = json::array();
          std::string style = utf8(reinterpret_cast<const wchar_t *>(ex->elfStyle));
          for (auto &s : fam)
            if (s["name"] == style) return 1;  // one entry per style, not per script
          fam.push_back(json{{"name", style}, {"postscriptName", ""}, {"weight", f->lfWeight ? (int)f->lfWeight : 400}, {"italic", f->lfItalic != 0}});
          return 1;
        },
        reinterpret_cast<LPARAM>(&families), 0);
    ReleaseDC(nullptr, dc);
    json out = json::array();
    for (auto &[name, st] : families) out.push_back(styles ? json{{"family", name}, {"styles", st}} : json(name));
    c->ok(out);
  });
  reg("system", "getAccentColor", [](CallPtr c) {
    DWORD argb = 0;
    BOOL opaque = FALSE;
    if (FAILED(DwmGetColorizationColor(&argb, &opaque))) return c->fail("unavailable", "system.getAccentColor: DWM colorization unavailable");
    c->ok(json{{"r", ((argb >> 16) & 0xff) / 255.0}, {"g", ((argb >> 8) & 0xff) / 255.0}, {"b", (argb & 0xff) / 255.0}, {"a", 1.0}});
  });
  reg("system", "getAccessibility", [](CallPtr c) {
    BOOL anim = TRUE;
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &anim, 0);
    HIGHCONTRASTW hc{sizeof hc};
    SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof hc, &hc, 0);
    DWORD transparency = 1, size = sizeof transparency;
    RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"EnableTransparency", RRF_RT_REG_DWORD,
                 nullptr, &transparency, &size);
    // Windows has no such setting: nothing says a user asked for it. (Color filters change the screen, not apps.)
    c->ok(json{{"reduceMotion", !anim},
               {"highContrast", (hc.dwFlags & HCF_HIGHCONTRASTON) != 0},
               {"differentiateWithoutColor", false},
               {"reduceTransparency", transparency == 0}});
  });
}

// ---------------------------------------------------------------------------
// diagnostics.info / capabilities.describe

void register_diagnostics() {
  reg("diagnostics", "info", [](CallPtr c) {
    c->ok(json{{"pid", (int)GetCurrentProcessId()},
               {"uptimeSeconds", uptime_seconds()},
               {"os", "windows"},
               {"family", "windows"},
               {"arch", diag_arch()},
               {"renderer", "webview2"},
               {"rendererVersion", webview2_version()},
               {"osVersion", os_version()}});
  });
  // Truth table from the live registry: registered ops are "implemented",
  // except those that need the packaged app ("unavailable" under `bun`).
  reg("capabilities", "describe", [](CallPtr c) {
    json services = json::object();
    for (auto &key : registered_ops()) {
      auto dot = key.find('.');
      if (dot == std::string::npos) continue;
      std::string service = key.substr(0, dot), op = key.substr(dot + 1);
      std::string status = "implemented";
      if (!packaged() && ((service == "deepLink" && op != "isDefault" && op != "getInitialUrls") || key == "app.setLoginItem" || key == "menu.setDockMenu")) status = "unavailable";
      if (service == "power" && (op == "getThermalState" || op == "thermalState")) status = "unavailable"; // no machine answers: svc_desktop.cc
      services[service][op] = status;
    }
    c->ok(json{{"platform", "windows"}, {"arch", diag_arch()}, {"services", services}});
  });
}

} // namespace sd::win
