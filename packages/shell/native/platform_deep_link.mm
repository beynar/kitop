// deepLink.register — make this app the default handler of a URL scheme.
// LaunchServices only routes a scheme to an app that is a registered bundle
// declaring it in Info.plist CFBundleURLTypes, so the op reports `unavailable`
// when unbundled or undeclared. Incoming URLs arrive as `openUrls {urls}`
// (application:openURLs:, installed by platform_core.mm).
#include "platform_internal.h"
#include "shell.h"
#include "portable/redirect.hpp"
#include <map>

// Each link goes to the server code, and to one page: the main window's. It's kept until that page says a
// listener heard it. A page that goes away first (a reload, a redirect to sign-in) leaves it to the next one.
@interface SDLink : NSObject
@property(nonatomic) int seq;
@property(nonatomic, copy) NSArray<NSString *> *urls;
@property(nonatomic) int page; // who has it, 0 while it waits
@end
@implementation SDLink
@end

static NSMutableArray<SDLink *> *g_links;
static NSMutableArray<NSArray<NSString *> *> *g_untold; // the server's thread isn't listening yet
static NSArray<NSString *> *g_initial_urls;
struct SignIn {
  int page; // it waits for the link to `redirect` with its `state`, the key. kServer: the server's code does
  std::string redirect;
  bool over; // nobody waits for it any more. It isn't for anyone else: it has the code that signs in
};
static const int kServer = -1;
static std::map<std::string, SignIn> g_expected;
static BOOL g_started = NO; // a page of the app has loaded, once

NSArray<NSString *> *platform_links_take_expected(NSArray<NSString *> *urls) {
  NSMutableArray *others = [NSMutableArray array];
  for (NSString *url in urls) {
    const SignIn *its = nullptr;
    for (auto &[state, waiting] : g_expected)
      if (sd::redirect::ends_sign_in(url.UTF8String, waiting.redirect, state)) its = &waiting;
    if (!its) {
      [others addObject:url];
      continue;
    }
    int page = its->page == kServer ? 0 : its->page;
    NSDictionary *answer = @{@"urls" : @[ url ], @"signIn" : @YES};
    if (its->over) {}
    else if (page) platform_deliver(page, @"openUrls", answer);
    else shell_emit(@{@"type" : @"platform", @"name" : @"openUrls", @"data" : answer});
    page ? platform_bring_to_front(page) : (void)platform_show_for_what_opens();
  }
  return others;
}

void platform_links_expect(int page, NSString *state, NSString *redirect) {
  std::string key = state.UTF8String;
  if (redirect.length) g_expected[key] = {page, redirect.UTF8String, false};
  else if (auto it = g_expected.find(key); it != g_expected.end() && it->second.page == page) it->second.over = true; // a page only ends its own
}

void platform_links_open(NSArray<NSString *> *urls) {
  if (!urls.count) return;
  static int seq = 0;
  // What the app was started with comes in one go, before any page.
  if (!g_started && !g_initial_urls) g_initial_urls = [urls copy];
  if (!g_links) g_links = [NSMutableArray array], g_untold = [NSMutableArray array];
  SDLink *link = [SDLink new];
  link.seq = ++seq;
  link.urls = urls;
  [g_links addObject:link];
  [g_untold addObject:urls];
  platform_links_tell_server();
  platform_links_flush();
}

void platform_links_tell_server(void) {
  while (g_untold.count && shell_has_sink()) {
    NSArray *urls = g_untold.firstObject;
    [g_untold removeObjectAtIndex:0];
    shell_emit(@{@"type" : @"platform", @"name" : @"openUrls", @"data" : @{@"urls" : urls}});
  }
}

void platform_links_flush(void) {
  int page = platform_window_ids().firstObject.intValue;
  if (!page || !platform_page_ready(page)) return;
  g_started = YES;
  for (SDLink *link in g_links) {
    if (link.page) continue;
    link.page = page;
    platform_deliver(page, @"openUrls", @{@"urls" : link.urls, @"seq" : @(link.seq)});
  }
}

void platform_links_heard(int page, int seq) {
  for (SDLink *link in [g_links copy])
    if (link.page == page && link.seq == seq) [g_links removeObject:link];
}

void platform_links_page_gone(int page) {
  for (SDLink *link in g_links)
    if (link.page == page) link.page = 0;
  for (auto &[state, waiting] : g_expected)
    if (waiting.page == page) waiting.page = 0, waiting.over = true;
}

static void on_main(dispatch_block_t block) {
  if (NSThread.isMainThread) block();
  else dispatch_async(dispatch_get_main_queue(), block);
}

static BOOL valid_scheme(NSString *s) {
  // RFC 3986: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )
  if (!s.length) return NO;
  NSCharacterSet *alpha = [NSCharacterSet characterSetWithCharactersInString:
                                              @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  NSMutableCharacterSet *rest = [alpha mutableCopy];
  [rest addCharactersInString:@"0123456789+-."];
  if (![alpha characterIsMember:[s characterAtIndex:0]]) return NO;
  return [s rangeOfCharacterFromSet:rest.invertedSet].location == NSNotFound;
}

static BOOL declared_in_info_plist(NSString *scheme) {
  id types = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleURLTypes"];
  if (![types isKindOfClass:NSArray.class]) return NO;
  for (id t in types) {
    id schemes = [t isKindOfClass:NSDictionary.class] ? t[@"CFBundleURLSchemes"] : nil;
    if (![schemes isKindOfClass:NSArray.class]) continue;
    for (id s in schemes)
      if ([s isKindOfClass:NSString.class] && [s caseInsensitiveCompare:scheme] == NSOrderedSame) return YES;
  }
  return NO;
}

static void register_scheme(PlatformCall *call) {
  NSString *scheme = [call string:@"scheme"];
  if ([scheme hasSuffix:@"://"]) scheme = [scheme substringToIndex:scheme.length - 3];
  else if ([scheme hasSuffix:@":"]) scheme = [scheme substringToIndex:scheme.length - 1];
  if (!valid_scheme(scheme))
    return [call fail:@"invalid_args"
              message:[NSString stringWithFormat:@"deepLink.register: `%@` is not a valid URL scheme", scheme ?: @""]];
  scheme = scheme.lowercaseString;
  NSBundle *bundle = NSBundle.mainBundle;
  // From `bun` (`vite dev`) no app can be set as the handler: nothing to do, not an error.
  if (!bundle.bundleIdentifier.length) return [call ok:@{@"scheme" : scheme, @"registered" : @NO}];
  if (!declared_in_info_plist(scheme))
    return [call fail:@"unavailable"
              message:[NSString stringWithFormat:@"deepLink.register: Info.plist CFBundleURLTypes does not declare "
                                                 @"`%@`; LaunchServices will not route it to this app",
                                                 scheme]];
  // Non-deprecated, asynchronous replacement of LSSetDefaultHandlerForURLScheme
  // (macOS 12+). The system may ask the user to confirm for some schemes.
  [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:bundle.bundleURL
                                     toOpenURLsWithScheme:scheme
                                        completionHandler:^(NSError *error) {
                                          on_main(^{
                                            if (!error) return [call ok:@{@"scheme" : scheme, @"registered" : @YES}];
                                            [call fail:@"unavailable"
                                                 message:[NSString stringWithFormat:@"deepLink.register `%@` failed: %@", scheme,
                                                                                    error.localizedDescription]];
                                          });
                                        }];
}

void platform_register_deep_link(void) {
  platform_register_many(@"deepLink", @[ @"register", @"registerScheme" ], ^(PlatformCall *call) { register_scheme(call); });
  platform_register(@"deepLink", @"expect", ^(PlatformCall *call) { // a page says it through its bridge
    NSString *state = [call string:@"state"];
    if (!state.length) return [call fail:@"invalid_args" message:@"deepLink.expect: `state` is required"];
    platform_links_expect(call.callerWindow ?: kServer, state, [call string:@"redirect"]);
    [call ok:nil];
  });
  platform_register(@"deepLink", @"getInitialUrls", ^(PlatformCall *call) { [call ok:g_initial_urls ?: @[]]; });
  // Whether this app opens the scheme's URLs. Not an error from `bun` (`vite dev`): it doesn't.
  platform_register(@"deepLink", @"isDefault", ^(PlatformCall *call) {
    NSString *scheme = [call string:@"scheme"];
    if (!valid_scheme(scheme))
      return [call fail:@"invalid_args"
                message:[NSString stringWithFormat:@"deepLink.isDefault: `%@` is not a valid URL scheme", scheme ?: @""]];
    NSString *mine = NSBundle.mainBundle.bundleIdentifier;
    NSURL *url = [NSURL URLWithString:[scheme.lowercaseString stringByAppendingString:@"://"]];
    NSURL *handler = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:url];
    [call ok:@(mine.length && handler && [[NSBundle bundleWithURL:handler].bundleIdentifier isEqual:mine])];
  });
}

// ---------------------------------------------------------------------------
// moveToApplications: this process leaves before its first window, and the copy in Applications has to get the
// link or the documents it was opened with. The system only gives them to an app that finishes launching.

@interface SDDeparture : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSMutableArray<NSString *> *urls;
@property(nonatomic) BOOL launched, forSomething;
@property(nonatomic) BOOL coming; // a Universal Link announced, and not there yet
@end
@implementation SDDeparture
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
  for (NSURL *url in urls) [self.urls addObject:url.absoluteString];
}
- (BOOL)application:(NSApplication *)app willContinueUserActivityWithType:(NSString *)type {
  return self.coming = [type isEqualToString:NSUserActivityTypeBrowsingWeb];
}
- (void)application:(NSApplication *)app didFailToContinueUserActivityWithType:(NSString *)type error:(NSError *)error {
  self.coming = NO;
}
- (BOOL)application:(NSApplication *)app continueUserActivity:(NSUserActivity *)activity restorationHandler:(void (^)(NSArray<id<NSUserActivityRestoring>> *))handler {
  self.coming = NO;
  if (![activity.activityType isEqualToString:NSUserActivityTypeBrowsingWeb] || !activity.webpageURL) return NO;
  [self.urls addObject:activity.webpageURL.absoluteString];
  return YES;
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  self.launched = YES;
  NSNumber *plain = notification.userInfo[NSApplicationLaunchIsDefaultLaunchKey];
  self.forSomething = plain && !plain.boolValue;
}
@end

char *shell_opened_with(int timeout_ms) {
  static SDDeparture *departure; // NSApp doesn't keep its delegate
  departure = [SDDeparture new];
  departure.urls = [NSMutableArray array];
  NSApplication *app = NSApplication.sharedApplication;
  app.delegate = departure;
  const NSTimeInterval timeout = timeout_ms / 1000.0, together = 0.1; // several can come one by one
  NSTimeInterval started = NSProcessInfo.processInfo.systemUptime, last = 0;
  NSUInteger seen = 0;
  [app finishLaunching];
  for (;;) {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (departure.urls.count > seen) seen = departure.urls.count, last = now;
    if (departure.coming) {
      if (now - started > 5 * timeout) break;
    } else if (seen) {
      if (now - last > together) break;
    } else if (now - started > timeout || (departure.launched && !departure.forSomething)) {
      break; // opened for nothing in particular, as almost always: it's known as soon as the app has launched
    }
    @autoreleasepool {
      NSDate *next = [NSDate dateWithTimeIntervalSinceNow:0.05];
      if (NSEvent *event = [app nextEventMatchingMask:NSEventMaskAny untilDate:next inMode:NSDefaultRunLoopMode dequeue:YES]) [app sendEvent:event];
    }
  }
  NSData *json = [NSJSONSerialization dataWithJSONObject:departure.urls options:0 error:nil];
  return strndup((const char *)json.bytes, json.length);
}
