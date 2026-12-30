#pragma once
#import <Cocoa/Cocoa.h>
NS_ASSUME_NONNULL_BEGIN

// Main-thread owners for the shell's quit and window lifecycle hooks.
void platform_app_install_quit_hook(void);
void platform_app_request_quit(NSString *reason);
void platform_app_page_unloaded(int nativeId);
void platform_window_creation_options(NSDictionary *_Nullable options);
BOOL platform_window_options_valid(NSDictionary *options);
void platform_window_configure_relationship(NSWindow *window, NSDictionary *options);
void platform_window_present(NSWindow *window);
void platform_window_visibility_changed(NSWindow *window);
void platform_window_observe(int nativeId, NSWindow *window);
BOOL platform_window_last_family(NSWindow *window);
void platform_window_suspend_sheets_for_quit(void (^ready)(NSArray<NSWindow *> *sheets));
void platform_window_restore_sheets_after_quit(NSArray<NSWindow *> *sheets);

// A launch nobody asked for, after an update in the background (platform_scene.mm).
void platform_register_scene(void);
/// Before the first window: `scene`, from the run before. Nil: an ordinary launch.
void platform_scene_begin(NSDictionary *_Nullable scene);
/// Nobody has come to the app yet: no keyboard, no activation, no full screen.
BOOL platform_scene_quiet(void);
/// Someone has.
void platform_scene_over(void);
/// Brings the app to the front, unless it's quiet.
void platform_activate(void);
/// It wasn't on the screen then. `main`: there's one at every launch, whether there was one or not.
BOOL platform_scene_hides(NSString *label, BOOL main);
/// A window was made: where it was.
void platform_scene_place(int nativeId);
/// It shows. NO: as in any launch.
BOOL platform_scene_present(NSWindow *window);
/// Back among the others, without the keyboard. NO: as in any launch.
BOOL platform_scene_order(NSWindow *window);
/// YES: it will be once the app is in use.
BOOL platform_scene_full(NSWindow *window, BOOL full);
BOOL platform_scene_full_soon(NSWindow *window);
/// Keeps its frame from before a full screen.
void platform_scene_observe(NSWindow *window);
NS_ASSUME_NONNULL_END
