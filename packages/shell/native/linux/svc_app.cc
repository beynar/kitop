// app.* — identity, XDG paths, lifecycle, single instance, login item (autostart),
// About dialog. Events: quitRequested, beforeQuit, willQuit, quitCancelled, quitTimedOut,
// willRestart, secondInstance. The desktop's side (recent documents, launcher, urgency, icons,
// activation policy, metrics) is in svc_desktop.cc. hideOthers isn't registered → `unsupported`:
// X11 and Wayland leave other applications to the window manager.
#include <errno.h>
#include <fcntl.h>
#include <gio/gunixsocketaddress.h>
#include <sys/file.h>
#include <unistd.h>

#include <fstream>
#include <map>
#include <set>
#include <sstream>

#include "linux.hpp"


namespace sd::notif {
void bring_to_front(int native_id); // svc_notifications.cc
}

namespace sd {
namespace lx {

static const char *arch_name() {
#if defined(__aarch64__)
  return "arm64";
#else
  return "x64";
#endif
}

static std::string env_or(const char *k, const std::string &fallback) {
  const char *v = getenv(k);
  return v && *v == '/' ? v : fallback;
}

static std::string get_path(const std::string &name) {
  std::string home = g_get_home_dir();
  std::string data = g_get_user_data_dir();
  std::string state = env_or("XDG_STATE_HOME", home + "/.local/state");
  std::string id = app_identifier();
  // Same layout as src/os.ts appDirs (the TS runtime writes logs there).
  if (name == "home") return home;
  if (name == "appPath") return exe_dir();
  if (name == "exe" || name == "module") return exe_path();
  if (name == "temp") return g_get_tmp_dir();
  if (name == "appData") return data;
  if (name == "userData") return data + "/" + id;
  if (name == "logs") return state + "/" + id + "/logs";
  if (name == "caches") return std::string(g_get_user_cache_dir()) + "/" + id;
  if (name == "documents") return user_dir(G_USER_DIRECTORY_DOCUMENTS, "Documents");
  if (name == "downloads") return user_dir(G_USER_DIRECTORY_DOWNLOAD, "Downloads");
  if (name == "desktop") return user_dir(G_USER_DIRECTORY_DESKTOP, "Desktop");
  if (name == "music") return user_dir(G_USER_DIRECTORY_MUSIC, "Music");
  if (name == "pictures") return user_dir(G_USER_DIRECTORY_PICTURES, "Pictures");
  if (name == "videos") return user_dir(G_USER_DIRECTORY_VIDEOS, "Videos");
  return "";
}

/// What a relaunch / autostart entry should execute: the AppImage when running
/// from one, else this executable.
static std::string launch_target() {
  const char *appimage = getenv("APPIMAGE");
  return appimage && *appimage ? appimage : exe_path();
}

static json own_argv() {
  json argv = json::array();
  std::ifstream f("/proc/self/cmdline", std::ios::binary);
  std::string arg;
  while (std::getline(f, arg, '\0')) argv.push_back(arg);
  return argv;
}

// ---------------------------------------------------------------------------
// Launch arguments: `Exec=app %U` passes URLs (x-scheme-handler) and documents
// (MimeType) → openUrls {urls} / openFiles {paths}, as Apple events do on macOS.

static json g_opened_files = json::array(), g_initial_urls = json::array();
static json g_pending_files = json::array();
static bool g_page_ready = false;

static void split_args(const json &args, const std::string &cwd, json &urls, json &files) {
  for (const auto &a : args) {
    if (!a.is_string()) continue;
    std::string arg = a.get<std::string>();
    if (arg.empty() || arg[0] == '-') continue;
    gchar *scheme = g_uri_parse_scheme(arg.c_str());
    if (scheme && g_ascii_strcasecmp(scheme, "file") != 0) {
      urls.push_back(arg);
      g_free(scheme);
      continue;
    }
    g_free(scheme);
    std::string path = arg;
    if (g_ascii_strncasecmp(arg.c_str(), "file://", 7) == 0) {
      gchar *p = g_filename_from_uri(arg.c_str(), nullptr, nullptr);
      if (!p) continue;
      path = p;
      g_free(p);
    } else if (!g_path_is_absolute(arg.c_str())) {
      gchar *abs = g_build_filename(cwd.empty() ? "." : cwd.c_str(), arg.c_str(), nullptr);
      gchar *canon = g_canonicalize_filename(abs, nullptr);
      path = canon;
      g_free(abs);
      g_free(canon);
    }
    if (g_file_test(path.c_str(), G_FILE_TEST_EXISTS)) files.push_back(path);
  }
}

void set_launch_args(const json &args, const std::string &cwd) {
  split_args(args, cwd, g_initial_urls, g_opened_files);
  links::open(g_initial_urls);
  for (const auto &f : g_opened_files) g_pending_files.push_back(f);
}

/// Launched again, by the user or for a link: the main window in front, hidden, minimized or behind others.
/// While the app starts, its launch shows it.
static void show_main() {
  if (int w = primary_window(); w && g_page_ready && !g_windowless) sd::notif::bring_to_front(w);
}

void handle_open_args(const json &args, const std::string &cwd) {
  json urls = json::array(), files = json::array();
  split_args(args, cwd, urls, files);
  show_main();
  links::open(urls);
  for (const auto &f : files) g_opened_files.push_back(f);
  if (!g_page_ready) {
    for (const auto &f : files) g_pending_files.push_back(f);
    return;
  }
  if (!files.empty()) emit("openFiles", json{{"paths", files}});
}

void flush_open_requests() {
  g_page_ready = true;
  if (!g_pending_files.empty()) emit("openFiles", json{{"paths", g_pending_files}});
  g_pending_files = json::array();
}

// ---------------------------------------------------------------------------
// Single instance: flock on <caches>/instance.lock. The holder listens on a unix socket next to it; later
// instances send {argv, cwd} there → `secondInstance`, and end once it answers "ok". On its way out it doesn't:
// the one that asked takes its place, and starts with what it was given. The lock's file has the pid of a holder that
// answers: those made with kitop 0.1.5 or before don't.

static int g_lock_fd = -1;
static GSocketService *g_instance_service = nullptr;

struct Launch {
  GSocketConnection *conn;
  json argv;
  std::string cwd;
};
static std::vector<Launch> g_held; // they came while the app was closing

static bool closing();

/// The app was launched again. A sign-in's link goes to the page that waits for it, and nowhere else: it has the
/// code that signs in.
static void relaunched(const Launch &launch) {
  scene_over();
  json args = json::array(); // argv[0] is the executable; the rest may be URLs (scheme handler) or documents
  for (size_t i = 1; i < launch.argv.size(); i++) args.push_back(launch.argv[i]);
  json others = links::take_expected(args, [](int page) { page ? sd::notif::bring_to_front(page) : show_main(); });
  if (others.size() || args.empty()) {
    json argv = json::array();
    if (launch.argv.size()) argv.push_back(launch.argv[0]);
    for (const auto &a : others) argv.push_back(a);
    emit("secondInstance", json{{"argv", argv}, {"cwd", launch.cwd}});
    handle_open_args(others, launch.cwd);
  }
  g_output_stream_write_all(g_io_stream_get_output_stream(G_IO_STREAM(launch.conn)), "ok", 2, nullptr, nullptr, nullptr);
}

/// The app stays open: what came meanwhile is for it.
static void take_held() {
  for (auto &launch : std::exchange(g_held, {})) {
    relaunched(launch);
    g_object_unref(launch.conn);
  }
}

static gboolean on_instance_connection(GSocketService *, GSocketConnection *conn, GObject *, gpointer) {
  g_socket_set_timeout(g_socket_connection_get_socket(conn), 2); // a sender that hangs doesn't hang the app
  GInputStream *in = g_io_stream_get_input_stream(G_IO_STREAM(conn));
  std::string body;
  char buf[4096];
  for (int i = 0; i < 2048; i++) { // ≤8 MB, more than a command line can hold
    gssize n = g_input_stream_read(in, buf, sizeof buf, nullptr, nullptr);
    if (n <= 0) break;
    body.append(buf, (size_t)n);
  }
  json msg = json::parse(body, nullptr, false);
  if (!msg.is_object() || !msg.contains("argv") || !msg["argv"].is_array()) return FALSE;
  Launch launch{conn, msg["argv"], msg.contains("cwd") && msg["cwd"].is_string() ? msg["cwd"].get<std::string>() : ""};
  if (closing()) {
    g_object_ref(conn);
    g_held.push_back(launch);
  } else {
    relaunched(launch);
  }
  return FALSE;
}

/// Give the holder what this launch is for. True once it has taken it. `told`: the process it was given to, which
/// doesn't get it twice.
static bool hand_over(int lock, const std::string &sock, const std::string &msg, int &told) {
  GSocketClient *client = g_socket_client_new();
  GSocketAddress *addr = g_unix_socket_address_new(sock.c_str());
  GSocketConnection *conn = g_socket_client_connect(client, G_SOCKET_CONNECTABLE(addr), nullptr, nullptr);
  g_object_unref(addr);
  g_object_unref(client);
  if (!conn) return false;
  GSocket *s = g_socket_connection_get_socket(conn);
  GCredentials *peer = g_socket_get_credentials(s, nullptr);
  int pid = peer ? (int)g_credentials_get_unix_pid(peer, nullptr) : 0; // 0 too for one in another sandbox
  if (peer) g_object_unref(peer);
  bool taken = false;
  if (pid != told) {
    told = pid;
    char holder[16] = {};
    bool answers = pread(lock, holder, sizeof holder - 1, 0) > 0 && atoi(holder) == pid;
    g_socket_set_timeout(s, 60); // it may be asking the user about unsaved work
    g_output_stream_write_all(g_io_stream_get_output_stream(G_IO_STREAM(conn)), msg.data(), msg.size(), nullptr, nullptr, nullptr);
    g_socket_shutdown(s, FALSE, TRUE, nullptr);
    char answer[2];
    gsize n = 0;
    g_input_stream_read_all(g_io_stream_get_input_stream(G_IO_STREAM(conn)), answer, sizeof answer, &n, nullptr, nullptr);
    taken = n == 2 || !answers;
  }
  g_object_unref(conn);
  return taken;
}

/// Take the single-instance lock, or hand this process's arguments to the holder.
/// Returns 1 acquired, 0 held by another instance (arguments sent), -1 error.
static int acquire_single_instance() {
  if (g_lock_fd >= 0) return 1;
  std::string dir = get_path("caches");
  g_mkdir_with_parents(dir.c_str(), 0700);
  std::string lock = dir + "/instance.lock", sock = dir + "/instance.sock";
  int fd = open(lock.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (fd < 0) return -1;
  gchar *cwd = g_get_current_dir();
  std::string msg = json{{"argv", own_argv()}, {"cwd", cwd}}.dump(-1, ' ', false, json::error_handler_t::replace);
  g_free(cwd);
  int told = -1;
  // The holder may have just taken the lock and not be listening yet, or be gone in a moment.
  for (gint64 since = g_get_monotonic_time(); flock(fd, LOCK_EX | LOCK_NB) != 0; g_usleep(50 * 1000)) {
    int before = told;
    if (hand_over(fd, sock, msg, told)) {
      close(fd);
      return 0;
    }
    if (told != before) since = g_get_monotonic_time();
    if (g_get_monotonic_time() - since < 5 * G_USEC_PER_SEC) continue;
    if (told < 0) g_warning("[shell] single instance: the running app doesn't answer, and didn't get what this launch was for");
    close(fd);
    return 0;
  }
  g_lock_fd = fd;
  if (ftruncate(fd, 0) != 0 || dprintf(fd, "%d", (int)getpid()) < 0) g_warning("[shell] single instance: %s", g_strerror(errno));
  unlink(sock.c_str()); // stale socket of a crashed holder (we hold the lock now)
  g_instance_service = g_socket_service_new();
  GSocketAddress *addr = g_unix_socket_address_new(sock.c_str());
  GError *err = nullptr;
  if (!g_socket_listener_add_address(G_SOCKET_LISTENER(g_instance_service), addr, G_SOCKET_TYPE_STREAM, G_SOCKET_PROTOCOL_DEFAULT,
                                     nullptr, nullptr, &err)) {
    g_warning("[shell] single instance socket: %s", err->message);
    g_clear_error(&err);
  }
  g_object_unref(addr);
  g_signal_connect(g_instance_service, "incoming", G_CALLBACK(on_instance_connection), nullptr);
  g_socket_service_start(g_instance_service);
  return 1;
}

static void request_single_instance(CallPtr c) {
  int r = acquire_single_instance();
  if (r < 0) return c->fail("internal", "cannot open the single-instance lock");
  c->ok(json{{"acquired", r == 1}});
}

bool claim_single_instance() { return acquire_single_instance() != 0; }

// ---------------------------------------------------------------------------

// What the autostart entry passes, to tell a launch at login from the others.
static const char *const LOGIN_FLAG = "--launched-at-login";

static std::string autostart_file() { return std::string(g_get_user_config_dir()) + "/autostart/" + app_identifier() + ".desktop"; }

// Off when the user turned it off in their desktop's settings, which keep the file.
static bool autostart_enabled() {
  GKeyFile *f = g_key_file_new();
  bool on = g_key_file_load_from_file(f, autostart_file().c_str(), G_KEY_FILE_NONE, nullptr) &&
            !g_key_file_get_boolean(f, "Desktop Entry", "Hidden", nullptr) &&
            (!g_key_file_has_key(f, "Desktop Entry", "X-GNOME-Autostart-enabled", nullptr) ||
             g_key_file_get_boolean(f, "Desktop Entry", "X-GNOME-Autostart-enabled", nullptr));
  g_key_file_free(f);
  return on;
}

// Not available (`vite dev`) is a state, not an error: settings pages work the same in dev.
static json login_item() {
  bool launched = false;
  for (auto &a : own_argv()) launched = launched || a == LOGIN_FLAG;
  return json{{"available", packaged()}, {"enabled", packaged() && autostart_enabled()}, {"requiresApproval", false}, {"launchedAtLogin", packaged() && launched}};
}

static void set_login_item(CallPtr c) {
  if (!packaged()) return c->ok(login_item());
  std::string file = autostart_file();
  bool want = c->flag("enabled", true);
  if (want) {
    g_mkdir_with_parents((std::string(g_get_user_config_dir()) + "/autostart").c_str(), 0700);
    gchar *quoted = g_shell_quote(launch_target().c_str());
    std::ostringstream s;
    s << "[Desktop Entry]\nType=Application\nName=" << app_name() << "\nExec=" << quoted << " " << LOGIN_FLAG << "\nX-GNOME-Autostart-enabled=true\n";
    g_free(quoted);
    GError *err = nullptr;
    if (!g_file_set_contents(file.c_str(), s.str().c_str(), -1, &err)) {
      std::string m = err->message;
      g_clear_error(&err);
      return c->fail("internal", "app.setLoginItem: " + m);
    }
  } else {
    unlink(file.c_str());
  }
  c->ok(login_item());
}

// `notes`, `notes:` or `notes://` → `notes`; empty when it isn't a URL scheme.
static std::string url_scheme_name(std::string s) {
  if (s.size() > 3 && s.compare(s.size() - 3, 3, "://") == 0) s.resize(s.size() - 3);
  else if (!s.empty() && s.back() == ':') s.pop_back();
  gchar *low = g_ascii_strdown(s.c_str(), -1);
  s = low;
  g_free(low);
  gchar *parsed = g_uri_parse_scheme((s + ":").c_str());
  bool valid = parsed != nullptr;
  g_free(parsed);
  return valid ? s : "";
}

// deepLink.register: the scheme in the app's entry under the user's applications, and the app as its
// default in mimeapps.list (what `xdg-mime default` writes). The packaged entry isn't installed: an
// AppImage or a tar.gz runs from anywhere, so this entry points at where it runs now.
static void register_scheme(CallPtr c) {
  std::string scheme = url_scheme_name(c->str("scheme"));
  if (scheme.empty()) return c->fail("invalid_args", "deepLink.register: `" + c->str("scheme") + "` is not a valid URL scheme");
  if (!packaged()) return c->ok(json{{"scheme", scheme}, {"registered", false}});
  const char *group = "Desktop Entry";
  std::string id = app_identifier() + ".desktop", type = "x-scheme-handler/" + scheme;
  std::string dir = std::string(g_get_user_data_dir()) + "/applications", file = dir + "/" + id;
  GKeyFile *entry = g_key_file_new();
  if (!g_key_file_load_from_file(entry, file.c_str(), G_KEY_FILE_KEEP_TRANSLATIONS, nullptr) &&
      !g_key_file_load_from_file(entry, (exe_dir() + "/share/applications/" + id).c_str(), G_KEY_FILE_KEEP_TRANSLATIONS, nullptr)) {
    g_key_file_set_string(entry, group, "Type", "Application");
    g_key_file_set_string(entry, group, "Name", app_name().c_str());
  }
  gchar *quoted = g_shell_quote(launch_target().c_str());
  g_key_file_set_string(entry, group, "Exec", (std::string(quoted) + " %U").c_str());
  g_free(quoted);
  gchar *current = g_key_file_get_string(entry, group, "MimeType", nullptr);
  std::string types = current ? current : "";
  g_free(current);
  if (types.find(type + ";") == std::string::npos) types += type + ";";
  g_key_file_set_string(entry, group, "MimeType", types.c_str());

  std::string config = g_get_user_config_dir(), list = config + "/mimeapps.list";
  GKeyFile *defaults = g_key_file_new();
  g_key_file_load_from_file(defaults, list.c_str(), G_KEY_FILE_KEEP_COMMENTS, nullptr);
  g_key_file_set_string(defaults, "Default Applications", type.c_str(), id.c_str());

  g_mkdir_with_parents(dir.c_str(), 0700);
  g_mkdir_with_parents(config.c_str(), 0700);
  GError *err = nullptr;
  bool ok = g_key_file_save_to_file(entry, file.c_str(), &err) && g_key_file_save_to_file(defaults, list.c_str(), &err);
  g_key_file_free(entry);
  g_key_file_free(defaults);
  if (!ok) {
    std::string m = err ? err->message : "write failed";
    g_clear_error(&err);
    return c->fail("denied", "deepLink.register: " + m);
  }
  c->ok(json{{"scheme", scheme}, {"registered", true}});
}

// ---------------------------------------------------------------------------
// Quit: every source goes through these phases, as on macOS (platform_app.mm). Each phase holds until
// the handlers subscribed when it started have answered, or 10 seconds. A cancel in the first phase
// ends it all. A page that goes away while it has to answer the first phase counts as a cancel.

static const char *const kQuitPhases[] = {"quitRequested", "beforeQuit", "willQuit"};
static const unsigned kQuitTimeout = 10;

struct QuitHandler {
  std::string phase;
  int owner = 0; // native id of the page, 0 = server code
};
static std::map<std::string, QuitHandler> g_quit_handlers;
static std::map<std::string, int> g_quit_pending; // token → owner, in this phase
static std::set<std::string> g_quit_held; // asking the user in a page: no deadline
static unsigned g_quit_id = 0, g_quit_stage = 0;
static guint g_quit_timer = 0;
static bool g_quit_active = false, g_quit_done = false;
static std::string g_quit_reason;

static bool closing() { return g_quit_active || g_quit_done; }

static void quit_phase();

static void quit_finish(bool allow) {
  g_quit_pending.clear();
  if (g_quit_timer) g_source_remove(g_quit_timer);
  g_quit_timer = 0;
  g_quit_active = false;
  if (allow) {
    g_quit_done = true;
    return request_quit();
  }
  emit("quitCancelled", json{{"requestId", g_quit_id}, {"reason", g_quit_reason}});
  take_held();
}

static void quit_advance() {
  if (!g_quit_active || !g_quit_pending.empty()) return;
  if (++g_quit_stage == G_N_ELEMENTS(kQuitPhases)) quit_finish(true);
  else quit_phase();
}

/// A question of the app's is on screen: a message, a file chooser, a page's confirm().
static bool asking() {
  if (chooser_open()) return true;
  GList *all = gtk_window_list_toplevels();
  bool found = false;
  for (GList *l = all; l; l = l->next) found = found || (GTK_IS_DIALOG(l->data) && gtk_widget_get_mapped(GTK_WIDGET(l->data)));
  g_list_free(all);
  return found;
}

/// The first phase waits for the user as long as it takes, unless it's for an update: nobody may be there.
static bool quit_waits() {
  if (g_quit_stage != 0 || g_quit_reason == "update") return false;
  for (auto &[token, owner] : g_quit_pending)
    if (g_quit_held.count(token)) return true;
  return asking();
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
  double deadline = (double)(g_get_real_time() / 1000 + kQuitTimeout * 1000);
  emit(phase, json{{"requestId", g_quit_id}, {"reason", g_quit_reason}, {"deadline", deadline}, {"tokens", tokens}});
  if (g_quit_timer) g_source_remove(g_quit_timer);
  g_quit_timer = g_timeout_add_seconds(kQuitTimeout, [](gpointer) -> gboolean {
    if (quit_waits()) return G_SOURCE_CONTINUE;
    g_quit_timer = 0;
    emit("quitTimedOut", json{{"requestId", g_quit_id}, {"phase", kQuitPhases[g_quit_stage]}, {"reason", g_quit_reason}});
    if (g_quit_stage == 0 && g_quit_reason == "update") quit_finish(false);
    else {
      g_quit_pending.clear();
      quit_advance();
    }
    return G_SOURCE_REMOVE;
  }, nullptr);
  // Let the initiating call's result land first. Nobody to wait for: on to the next phase.
  unsigned request = g_quit_id, stage = g_quit_stage;
  auto *key = new std::pair<unsigned, unsigned>(request, stage);
  g_idle_add([](gpointer data) -> gboolean {
    auto *k = static_cast<std::pair<unsigned, unsigned> *>(data);
    if (g_quit_active && g_quit_id == k->first && g_quit_stage == k->second) quit_advance();
    delete k;
    return G_SOURCE_REMOVE;
  }, key);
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
  if (g_quit_active && voting && g_quit_stage == 0) quit_finish(false);
  else if (g_quit_active) quit_advance();
}

static void register_quit() {
  reg("app", "subscribeQuit", [](CallPtr c) {
    std::string token = c->str("token"), phase = c->str("phase");
    bool known = false;
    for (const char *p : kQuitPhases) known = known || phase == p;
    if (token.empty() || token.size() > 128 || !known) return c->fail("invalid_args", "app.subscribeQuit: token and lifecycle phase required");
    auto it = g_quit_handlers.find(token);
    if (it != g_quit_handlers.end() && it->second.owner != c->caller) return c->fail("denied", "quit handler belongs to another context");
    g_quit_handlers[token] = QuitHandler{phase, c->caller};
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
    if (g_quit_stage == 0 && decision == "cancel") quit_finish(false);
    else quit_advance();
  });
}

static std::string icon_file() {
  std::string p = exe_dir() + "/" + app_identifier() + ".png";
  return g_file_test(p.c_str(), G_FILE_TEST_EXISTS) ? p : "";
}

void register_app() {
  register_quit();
  reg("app", "whenReady", [](CallPtr c) { c->ok(true); });
  // Documents the app was opened with (launch arguments, later instances), as on macOS.
  auto opened = [](CallPtr c) { // read once, as on macOS
    json out = g_opened_files;
    g_opened_files = json::array();
    c->ok(json{{"paths", out}});
  };
  reg("app", "getOpenedFiles", opened);
  reg("webview", "getOpenedFiles", opened);
  reg("deepLink", "expect", [](CallPtr c) { // a page says it through its bridge
    if (c->str("state").empty()) return c->fail("invalid_args", "deepLink.expect: `state` is required");
    links::expect(c->caller ? c->caller : links::kServer, c->str("state"), c->str("redirect"));
    c->ok();
  });
  reg("deepLink", "getInitialUrls", [](CallPtr c) { c->ok(g_initial_urls); });
  reg_many("deepLink", {"register", "registerScheme"}, register_scheme);
  // Whether this app opens the scheme's URLs. Not an error in `vite dev`: it doesn't.
  reg("deepLink", "isDefault", [](CallPtr c) {
    std::string scheme = url_scheme_name(c->str("scheme"));
    if (scheme.empty()) return c->fail("invalid_args", "deepLink.isDefault: `" + c->str("scheme") + "` is not a valid URL scheme");
    GAppInfo *handler = g_app_info_get_default_for_uri_scheme(scheme.c_str());
    const char *id = handler ? g_app_info_get_id(handler) : nullptr;
    bool mine = packaged() && id && app_identifier() + ".desktop" == id;
    if (handler) g_object_unref(handler);
    c->ok(mine);
  });
  reg("app", "getInfo", [](CallPtr c) {
    bool pkg = packaged();
    c->ok(json{{"name", app_name()},
               {"version", app_version()},
               {"identifier", app_identifier()},
               {"appPath", pkg ? json(exe_dir()) : json(nullptr)},
               {"packaged", pkg},
               {"platform", "linux"},
               {"arch", arch_name()}});
  });
  reg("app", "getName", [](CallPtr c) { c->ok(app_name()); });
  reg("app", "getVersion", [](CallPtr c) { c->ok(app_version()); });
  reg("app", "getPath", [](CallPtr c) {
    std::string name = c->str("name"), p = name.empty() ? "" : get_path(name);
    if (p.empty()) return c->fail("invalid_args", "app.getPath: unknown name `" + name + "`");
    c->ok(p);
  });
  reg("app", "setName", [](CallPtr c) {
    std::string name = c->str("name");
    if (name.empty()) return c->fail("invalid_args", "app.setName: `name` is required");
    set_app_name_override(name);
    c->ok();
  });
  reg("app", "setIdentity", [](CallPtr c) {
    std::string id = c->str("identifier");
    if (id.empty()) return c->fail("invalid_args", "app.setIdentity: `identifier` is required");
    set_app_identifier_override(id);
    if (c->has("name")) set_app_name_override(c->str("name"));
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
    emit("willRestart");
    // A detached shell waits for this pid to exit, then starts a fresh copy.
    std::string cmd = "while kill -0 " + std::to_string(getpid()) + " 2>/dev/null; do sleep 0.1; done; \"$0\" &";
    std::string target = launch_target();
    const char *argv[] = {"/bin/sh", "-c", cmd.c_str(), target.c_str(), nullptr};
    GError *err = nullptr;
    if (!g_spawn_async(nullptr, (char **)argv, nullptr, G_SPAWN_DEFAULT, nullptr, nullptr, nullptr, &err)) {
      std::string m = err->message;
      g_clear_error(&err);
      return c->fail("internal", m);
    }
    c->ok();
    // After a crash (src/supervisor.ts): nothing is left to quit gracefully.
    if (c->flag("crashed")) _exit(1);
    quit_request("api");
  });
  reg("app", "exit", [](CallPtr c) { exit((int)c->num("code", 0)); });
  reg("app", "hide", [](CallPtr c) {
    for (int id : window_ids()) gtk_widget_hide(find_window(id)->window);
    c->ok();
  });
  reg_many("app", {"show", "activate"}, [](CallPtr c) {
    if (scene_quiet()) return c->ok();
    for (int id : window_ids()) {
      Window *w = find_window(id);
      if (!w->visible && !gtk_widget_get_visible(w->window)) continue; // never-shown hidden windows stay hidden
      gtk_widget_show(w->window);
      gtk_window_present(GTK_WINDOW(w->window));
    }
    c->ok();
  });
  // The app's own windows that app.hide took off the screen: other applications aren't its to show.
  reg("app", "showAll", [](CallPtr c) {
    for (int id : window_ids()) {
      Window *w = find_window(id);
      if (w->visible || gtk_widget_get_visible(w->window)) gtk_widget_show(w->window);
    }
    c->ok();
  });
  reg("app", "requestSingleInstanceLock", request_single_instance);
  reg("app", "getLoginItem", [](CallPtr c) { c->ok(login_item()); });
  reg("app", "setLoginItem", set_login_item);
  reg("app", "getBundleType", [](CallPtr c) { c->ok(json{{"type", packaged() ? "app" : "binary"}}); });
  reg("app", "defaultWindowIcon", [](CallPtr c) {
    std::string f = icon_file();
    gchar *data = nullptr;
    gsize len = 0;
    if (f.empty() || !g_file_get_contents(f.c_str(), &data, &len, nullptr)) return c->ok(nullptr);
    std::string b64 = base64_encode((const unsigned char *)data, len);
    g_free(data);
    c->ok(json{{"pngBase64", b64}});
  });
  reg("app", "aboutPanel", [](CallPtr c) {
    GtkWidget *d = gtk_about_dialog_new();
    GtkAboutDialog *a = GTK_ABOUT_DIALOG(d);
    gtk_about_dialog_set_program_name(a, (c->has("name") ? c->str("name") : app_name()).c_str());
    gtk_about_dialog_set_version(a, (c->has("version") ? c->str("version") : app_version()).c_str());
    if (c->has("copyright")) gtk_about_dialog_set_copyright(a, c->str("copyright").c_str());
    if (c->has("credits")) gtk_about_dialog_set_comments(a, c->str("credits").c_str());
    std::string icon = icon_file();
    if (!icon.empty())
      if (GdkPixbuf *pb = gdk_pixbuf_new_from_file_at_size(icon.c_str(), 128, 128, nullptr)) {
        gtk_about_dialog_set_logo(a, pb);
        g_object_unref(pb);
      }
    g_signal_connect(d, "response", G_CALLBACK(gtk_widget_destroy), nullptr);
    gtk_widget_show(d);
    c->ok();
  });
}

} // namespace lx
} // namespace sd
