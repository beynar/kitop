// Internal contract between the platform dispatcher (platform_core.mm) and the
// service modules (platform_*.mm). Everything here runs on the main thread.
//
// Wire format (the client side is src/platform/bus.ts):
//   request  {id, service, op, args}
//   reply    {ok:true, value} | {ok:false, error:{code, message}}
//   events   (name, data) — delivered to the Worker sink AND to every page
// Error codes: invalid_args | unknown | unsupported | unavailable | denied | internal
#pragma once
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include "platform_sessions.h"

NS_ASSUME_NONNULL_BEGIN

@interface PlatformCall : NSObject
@property(nonatomic, readonly) NSString *service;
@property(nonatomic, readonly) NSString *op;
@property(nonatomic, readonly) NSDictionary *args;
/// Native id of the window that issued the call from its page, or 0 when the
/// call came from the Worker. Window ops resolve `args.windowId` first.
@property(nonatomic, readonly) int callerWindow;
/// Resolve with a JSON-serializable value (nil -> null). Call exactly once,
/// now or later (async ops like dialogs).
- (void)ok:(nullable id)value;
- (void)fail:(NSString *)code message:(NSString *)message;
// Typed argument helpers: missing/mistyped -> fallback.
- (nullable NSString *)string:(NSString *)key;
- (double)number:(NSString *)key or:(double)fallback;
- (BOOL)boolean:(NSString *)key or:(BOOL)fallback;
- (BOOL)has:(NSString *)key;
@end

typedef void (^PlatformHandler)(PlatformCall *call);

/// Register `service.op`. Call from a module's register function.
void platform_register(NSString *service, NSString *op, PlatformHandler handler);
/// Same handler for several ops (aliases).
void platform_register_many(NSString *service, NSArray<NSString *> *ops, PlatformHandler handler);

/// Broadcast a platform event to the Worker sink and every page.
void platform_emit(NSString *name, NSDictionary *_Nullable data);
/// Same, with `target: true` only in the page of window `target` (native id), false in the others.
void platform_emit_targeted(NSString *name, NSDictionary *_Nullable data, int target);
/// To one page only, not to the server code.
void platform_deliver(int native_id, NSString *name, NSDictionary *data);
/// The page has loaded, and no other is on its way.
BOOL platform_page_ready(int native_id);
/// The window whose page should handle a user response: `preferred` if open and loaded, else the
/// key/main window, else the first loaded one. 0 when no page is loaded (cold start).
int platform_target_window(int preferred);
/// The window's document is going away (navigation started, web process died): not a target until
/// its next page reports ready.
void platform_page_unloaded(int native_id);
/// …it never came: the page is still the one there.
void platform_page_stays(int native_id);
/// …it's there, or the page is gone for good: what it was given and didn't hear goes to another, and
/// what it asked for (quit guards, cookie changes) ends.
void platform_page_replaced(int native_id);
/// Scroll over a transparent title bar: swallow it (the gesture began there)? shell_macos.mm.
bool platform_scroll_in_title_bar(NSWindow *w, NSPoint locationInWindow);
bool platform_title_bar_scroll_filter(NSWindow *w, NSPoint locationInWindow, NSEventPhase phase, NSEventPhase momentum);
/// A scroll that may be a swipe back or forward, a mouse's side button: swallow it? platform_swipe.mm.
bool platform_swipe_filter(NSWindow *w, NSPoint locationInWindow, NSEventPhase phase, NSEventPhase momentum, double dx, double dy, NSTimeInterval time);
bool platform_side_button_filter(NSWindow *w, NSPoint locationInWindow, NSInteger button, BOOL down);
void platform_swipe_page_unloaded(int native_id);

// Windows ------------------------------------------------------------------
// Public ids follow the GPUI contract: the primary window is 0, others keep
// their native id. These helpers translate.
int platform_public_window_id(int native_id);
/// Resolves args.windowId (public id) or, if absent, the caller window, or the
/// primary window. Returns 0 if none.
int platform_resolve_window(PlatformCall *call);
NSWindow *_Nullable platform_window(int native_id);
WKWebView *_Nullable platform_webview(int native_id);
/// The window of the shell a window is about: itself, or the one a page's full-screen element came from (WebKit
/// moves the web view to a window of its own meanwhile). 0: neither. platform_webview.mm.
int platform_window_of(NSWindow *_Nullable w);
/// Where a window's page and the views over it sit, also while the page is away full screen.
NSView *_Nullable platform_page_host(int native_id);
/// An element of the page is full screen, or on its way in or out: its web view isn't in its place.
BOOL platform_webview_in_fullscreen(WKWebView *_Nullable wv);
/// Out of it, then `then`. At once when it isn't.
void platform_webview_leave_fullscreen(WKWebView *wv, void (^then)(void));
/// … whichever page of a window it's from: its own, or a view's.
void platform_window_leave_fullscreen(int native_id, void (^then)(void));
/// Its pages may use the Fullscreen API (macOS 13): windows and views, before the web view is made.
void platform_webview_allow_fullscreen(WKWebViewConfiguration *configuration);
/// The page stopped answering, and answers again (the navigation delegates).
void platform_webview_unresponsive(WKWebView *wv);
void platform_webview_pressed(WKWebView *wv); // the pointer went down in it
void platform_webview_forget(WKWebView *wv);  // it's going: nothing is asked about it any more
void platform_webview_responsive(WKWebView *wv);
/// Two fingers apart zoom the page, as in Safari (off by default).
void platform_webview_set_pinch_zoom(WKWebView *wv, BOOL enabled);
/// Traffic lights at {x, y} from the window's top-left (an NSValue point), or nil for AppKit's (platform_window.mm).
void platform_window_set_traffic_lights(NSWindow *w, WKWebView *_Nullable wv, NSValue *_Nullable at);
/// Background throttling of a web view's page (platform_webview.mm): on by default in WebKit.
void platform_webview_set_throttling(WKWebView *wv, BOOL enabled);
/// Window vibrancy (platform_window.mm): a material name, or nil to remove it. Returns an error message.
NSString *_Nullable platform_window_set_vibrancy(NSWindow *w, int nativeId, NSString *_Nullable material, NSString *_Nullable state);
NSString *_Nullable platform_window_set_glass(NSWindow *w, int nativeId, NSDictionary *_Nullable opts, BOOL *_Nullable glass);
NSArray<NSNumber *> *platform_window_ids(void); // native ids, creation order
NSString *_Nullable platform_window_label(int native_id);
BOOL platform_window_restores(int native_id); // window.create's `restore`
/// Create a window on the app origin (multi-window). opts as shell_window_create
/// plus "path" (appended to the app origin) and "label". Returns native id or <0.
int platform_create_window(NSDictionary *opts);
/// quitOnLastWindowClosed: false — show the (hidden) main window, or create it if it was closed. Native id or 0.
int platform_show_main_window(void);
/// `window: false` in desktop.config: the main window is there for the run loop, never for the user.
BOOL platform_windowless(void);
NSString *_Nullable platform_app_origin(void);
/// The first window's testChannel option (build/test-channel-policy.ts).
void platform_set_test_channel(BOOL on);
/// A build with the test channel, started with KITOP_TEST: the test channel's own ops.
BOOL platform_test_channel(void);
/// App identity from Info.plist, falling back to the shell options.
NSString *platform_app_name(void);
/// The shell's own English menu labels in the app's language for this user (platform_l10n.mm).
NSString *platform_l10n(NSString *english);
NSString *platform_app_identifier(void);
NSString *platform_app_version(void);

/// Close veto (set by window.setCloseVeto): when armed, windowShouldClose
/// emits `willClose` and refuses.
/// Runs `block` from the run loop, not from the main queue: what can end in a quit pumps a loop of its own, where
/// the main queue has to go on. (platform_app.mm)
void platform_on_run_loop(dispatch_block_t block);
void platform_set_close_veto(int native_id, BOOL armed);
BOOL platform_close_veto(int native_id);
void platform_set_closing(int native_id, BOOL closing); // the next close bypasses the veto

// Module registration (each platform_*.mm defines one) ----------------------
void platform_register_app(void);
int platform_view_owner(int nativeId);
WKWebView *_Nullable platform_view_webview(int nativeId);
int platform_view_native(NSString *ident);
BOOL platform_view_at_app(int nativeId); // its page is the app's, not another site's
int platform_view_last_owner(int nativeId); // the window it was in, even gone since; 0 if none this run
void platform_views_window_closed(int windowNative); // its views go with it
WKWebView *_Nullable platform_view_focused(NSWindow *window); // the view with the keyboard in it, if any
void platform_view_reveal(int nativeId); // asks the window's page to show it (viewReveal)
void platform_bring_to_front(int nativeId); // the window, the tab for a view (platform_notifications.mm)
void platform_app_observe_launch(void);
void platform_register_metrics(void);
void platform_register_window(void);
void platform_register_screen(void);
void platform_register_clipboard(void);
void platform_register_shell(void);
void platform_register_dialog(void);
void platform_register_theme(void);
void platform_register_menu(void);
void platform_register_system(void);
void platform_register_permissions(void);
/// Synchronous TCC status (granted | denied | notDetermined | unknown), nil if unknown here.
NSString *_Nullable platform_permission_status(NSString *name);
void platform_register_power(void);
void platform_register_secure_storage(void);
void platform_register_notifications(void);
void platform_register_deep_link(void);
void platform_register_tray(void);
void platform_register_shortcuts(void);
void platform_register_diagnostics(void);
void platform_register_capture(void);
void platform_register_view(void);
void platform_register_swipe(void);

/// App-delegate hooks installed at runtime on webview/webview's delegate class.
/// Modules set these to observe reopen / dock menu.
extern void (^_Nullable platform_on_reopen)(BOOL hasVisibleWindows);
extern NSMenu *_Nullable (^_Nullable platform_dock_menu)(void);

/// Every registered `service.op`, for capabilities.describe.
NSArray<NSString *> *platform_registered_ops(void);

NS_ASSUME_NONNULL_END

// Glue between shell_macos.mm (windows, run loop) and platform_core.mm ------
NS_ASSUME_NONNULL_BEGIN
/// Send a raw event object to the Worker sink (shell.h event stream).
void shell_emit(NSDictionary *event);
BOOL shell_has_sink(void);
/// Called by the bridge when a page's DOMContentLoaded arrives.
void shell_on_page_ready(int native_id);
void shell_on_page_painted(int native_id);
/// Install the page bridge (WKUserScript + origin-checked message handler).
void platform_attach_webview(int native_id, WKWebView *webview);
/// Title bar style (default | hidden | hiddenInset) + the page's chrome CSS variables.
void platform_apply_title_bar_style(NSWindow *w, WKWebView *_Nullable webview, NSString *style);
/// Start a window drag from the current mouse-down (or the double-click action).
void platform_window_drag(NSWindow *_Nullable w, BOOL doubleClick);
void platform_detach_webview(int native_id);
/// Register all modules + app-delegate hooks. Idempotent; main thread.
void platform_init(void);
NS_ASSUME_NONNULL_END

// Shared helpers -------------------------------------------------------------
NS_ASSUME_NONNULL_BEGIN
/// GPUI-era coordinate convention: top-left origin of the primary screen, y down.
static inline NSRect platform_to_top_left(NSRect r) {
  CGFloat h = NSMaxY(NSScreen.screens.firstObject.frame);
  return NSMakeRect(r.origin.x, h - NSMaxY(r), r.size.width, r.size.height);
}
static inline NSRect platform_from_top_left(NSRect r) {
  CGFloat h = NSMaxY(NSScreen.screens.firstObject.frame);
  return NSMakeRect(r.origin.x, h - r.origin.y - r.size.height, r.size.width, r.size.height);
}
static inline NSDictionary *platform_rect_dict(NSRect r) {
  return @{@"x" : @(r.origin.x), @"y" : @(r.origin.y), @"width" : @(r.size.width), @"height" : @(r.size.height)};
}
/// {native}|{path}|string icon -> image (platform_tray.mm). nil + *error on failure.
NSImage *_Nullable platform_icon(id icon, NSString *context, NSString *_Nullable *_Nullable error);
/// The tray button rect (top-left convention) or nil when no tray item is placed.
NSDictionary *_Nullable platform_tray_button_rect(void);
/// MenuItemSpec[] -> NSMenu (platform_menu.mm). Items with `id` emit menuAction
/// and are registered for menu.update/get. nil + *error on invalid specs.
NSMenu *_Nullable platform_build_menu(NSArray *items, NSString *context, NSString *_Nullable *_Nullable error);
NS_ASSUME_NONNULL_END

// Popovers (platform_popover.mm) ----------------------------------------------
NS_ASSUME_NONNULL_BEGIN
/// The status item button, nil when no tray item exists (platform_tray.mm).
NSStatusBarButton *_Nullable platform_tray_button(void);
/// Bind a popover to the tray button (nil unbinds). Clicks then toggle it natively.
void platform_popover_bind_tray(NSString *_Nullable popoverId);
/// Called on every tray click; YES when a bound popover handled it.
BOOL platform_popover_tray_click(void);
/// Page-ready from the bridge for a web view that is not a window (popover ids).
void platform_popover_page_ready(int nativeId);
/// Usage descriptions from the app's config (dev mode: no Info.plist of the app's own).
void platform_set_usage_descriptions(NSDictionary *usage);
/// The Dock icon `app.setDockIcon(null)` restores (dev mode: the app's icon, not bun's).
void platform_set_default_dock_icon(NSImage *image);
/// Navigation delegate with the shell's policy (shell_macos.mm).
id<WKNavigationDelegate> shell_make_nav_delegate(int nativeId);
void platform_register_popover(void);
NS_ASSUME_NONNULL_END

// Web view features (platform_webview.mm) -------------------------------------
NS_ASSUME_NONNULL_BEGIN
/// Set the process policy before WKWebView initialization. All constructors must call this.
void platform_webview_prepare_configuration(WKWebViewConfiguration *configuration, NSString *_Nullable session = nil);
/// Called once for every web view the shell creates (windows and popovers),
/// right after creation: UI delegate, drop handling, downloads, menus…
void platform_webview_configure(int nativeId, WKWebView *webview);
void platform_register_webview(void);
/// Navigation-delegate glue (ShellNavDelegate): download non-displayable /
/// Content-Disposition: attachment responses, and adopt the resulting WKDownload.
WKNavigationResponsePolicy platform_webview_response_policy(WKNavigationResponse *response);
void platform_webview_download_started(int nativeId, WKDownload *download);
/// File URLs from application:openURLs: (documents opened with the app).
/// `page`: a window's page can hear of them. If not, they wait for one (getOpenedFiles).
void platform_webview_open_files(NSArray<NSURL *> *files, BOOL page);
/// Whether a window's page of the app has loaded, once: what the app was opened with before that waits for it.
BOOL platform_webview_page_ready(void);
/// The app's window is made again: the same wait, for its page.
void platform_webview_wait_for_page(void);
/// Links → `openUrls` (platform_deep_link.mm). Main thread.
void platform_links_open(NSArray<NSString *> *urls);
/// Those of a sign-in go to the page that waits for it, whose window comes to the front, or to nobody when it's over.
/// Returns the others.
NSArray<NSString *> *platform_links_take_expected(NSArray<NSString *> *urls);
/// No redirect: that sign-in is over.
void platform_links_expect(int page, NSString *state, NSString *_Nullable redirect);
void platform_links_heard(int page, int seq);
void platform_links_page_gone(int page);
/// Its page is gone, and its <WindowTabs> with it. platform_menu.mm.
void platform_menu_page_gone(int native_id);
/// The main window in front. NO when no page can hear yet of what was opened (platform_core.mm).
BOOL platform_show_for_what_opens(void);
/// To the page, and to the server code: what waits for them.
void platform_links_flush(void);
void platform_links_tell_server(void);

// Always on top at a level: `floating` (default, under the menu bar), `statusBar` (over it, as status
// items), `popUpMenu` or `screenSaver`. Levels over the menu bar also show over full-screen apps.
// Off: back to normal. Returns an error message for an unknown level.
NSString *_Nullable platform_window_set_top_level(NSWindow *_Nullable w, BOOL on, id _Nullable level);

// Close a window as its close button would, the close veto and quit rules included, also when it
// has none (frameless, or setClosable(false)), where performClose: would only beep.
void platform_window_perform_close(NSWindow *w);

// A window created `transparent`: its page never draws a background, whatever the materials do.
void platform_window_mark_transparent(NSWindow *w);

// The page renders at the display's rate (120 Hz on ProMotion) instead of near 60 fps. NO when this
// WebKit can't.
BOOL platform_webview_set_display_frame_rate(WKWebView *wv, BOOL on);

// Anchors (platform_anchor.mm, portable/anchor.hpp): a window kept at a place on the screen — the
// notch, a display, the cursor, the tray item, another window — placed again when the displays
// change, when it resizes, when its target moves and when it shows. Dragging it, or setPosition,
// setBounds, center and positionTo, let it go.
NSString *_Nullable platform_anchor_check(id _Nullable anchor); // nil when valid
BOOL platform_anchor_is_notch(id _Nullable anchor);
NSString *_Nullable platform_window_set_anchor(int nativeId, id _Nullable anchor); // nil/NSNull clears; an error message, or nil
void platform_window_clear_anchor(int nativeId);
id _Nullable platform_window_anchor(int nativeId); // as given, for getInfo; nil without one
void platform_window_anchor_will_show(int nativeId);
// The notch of a display, in AppKit coordinates; NO without one.
BOOL platform_screen_notch(NSScreen *s, NSRect *_Nullable rect);
NS_ASSUME_NONNULL_END
