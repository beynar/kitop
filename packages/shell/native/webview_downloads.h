#include "platform_download_files.h"
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
// Included by platform_webview.mm: one owner for legacy webview.* and host.downloads.
//
// WebKit writes in the app's own folder, and the app moves the finished file to its destination. In ~/Downloads,
// ~/Desktop and ~/Documents, macOS asks the user before it lets WebKit write, and a refusal ended every download.
// It lets the app put a new file there without asking, and read it afterwards. For a destination on another disk, WebKit
// writes beside it, under a hidden name: this disk may have no room for the file.
@interface SDDownload : NSObject
@property(nonatomic, copy) NSString *ident;
@property(nonatomic, copy) NSString *url;
@property(nonatomic, copy) NSString *path;
@property(nonatomic, copy) NSString *partial; // where WebKit writes. Nil for a download of 0.1.6, written at `path`
@property(nonatomic) BOOL whole;              // `partial` has everything: only the move is left
@property(nonatomic) BOOL replaces;           // `path` was asked for: a file already there is replaced
@property(nonatomic, copy) NSString *explicitPath;
@property(nonatomic, copy) NSDictionary *source;
@property(nonatomic, strong) WKDownload *download;
@property(nonatomic, strong) WKWebsiteDataStore *store;
@property(nonatomic, strong) NSTimer *timer;
@property(nonatomic, strong) NSData *resumeData;
@property(nonatomic, copy) NSString *state;
@property(nonatomic, copy) NSString *filename;
@property(nonatomic, copy) NSString *mimeType;
@property(nonatomic, copy) NSString *error;
@property(nonatomic, copy) NSString *errorCode; // http, network, file or unknown
@property(nonatomic, copy) void (^destination)(NSURL *);
@property(nonatomic, copy) NSString *handlerId;
@property(nonatomic) BOOL resumed;
@property(nonatomic) int64_t checkpointBytes;
@property(nonatomic) int64_t lastBytes;
@property(nonatomic) int64_t expected;
@property(nonatomic) NSTimeInterval startedAt;
@property(nonatomic) NSTimeInterval updatedAt;
@end
@implementation SDDownload
@end
@interface SDDownloadDelegate : NSObject <WKDownloadDelegate>
@end
static NSMutableDictionary<NSString *, SDDownload *> *g_downloads;
static SDDownloadDelegate *g_download_delegate;
static NSString *g_download_handler;
static NSUserDefaults *g_download_history;

static BOOL download_can_resume(SDDownload *d) {
  return (d.whole || (d.resumeData.length > 0 && d.expected >= 0)) && [@[@"paused", @"canceled", @"interrupted"] containsObject:d.state];
}
static int64_t download_bytes(SDDownload *d) {
  NSProgress *p = d.download.progress;
  int64_t bytes = p.completedUnitCount;
  return MAX(d.lastBytes, bytes);
}
static BOOL download_active(SDDownload *d) {
  return [@[@"requested", @"downloading", @"pausing", @"finishing"] containsObject:d.state];
}
static NSString *download_file(SDDownload *d) { return d.partial ?: d.path; }
// The same for "Report.pdf" and "report.pdf", which are one file on most disks.
static NSString *folded(NSString *name) { return [name.decomposedStringWithCanonicalMapping stringByFoldingWithOptions:NSCaseInsensitiveSearch locale:nil]; }
static NSString *download_path_key(NSString *path) {
  NSString *full = [NSURL fileURLWithPath:path].path.stringByStandardizingPath;
  full = [full.stringByDeletingLastPathComponent.stringByResolvingSymlinksInPath stringByAppendingPathComponent:full.lastPathComponent];
  return folded(full);
}
// Whether another transfer is going there. `later` counts those that would replace what they find once they resume.
static BOOL download_path_busy(NSString *path, SDDownload *except, BOOL later) {
  NSString *key = download_path_key(path), *name = folded(path.lastPathComponent);
  for (SDDownload *other in g_downloads.allValues)
    if (other != except && other.path && (download_active(other) || (later && other.replaces && download_can_resume(other))) &&
        // The names first: finding a folder can wait for a server that no longer answers.
        [folded(other.path.lastPathComponent) isEqual:name] && [download_path_key(other.path) isEqual:key]) return YES;
  return NO;
}
static NSDictionary *with_source(SDDownload *d, NSDictionary *extra) {
  NSMutableDictionary *m = [NSMutableDictionary dictionaryWithDictionary:d.source ?: @{}];
  m[@"id"] = d.ident;
  m[@"url"] = d.url;
  if (d.path) m[@"path"] = d.path;
  [m addEntriesFromDictionary:extra];
  return m;
}
static NSDictionary *download_snapshot(SDDownload *d) {
  NSMutableDictionary *m = [with_source(d, @{
    @"state" : d.state, @"suggestedFilename" : d.filename ?: @"", @"mimeType" : d.mimeType ?: NSNull.null,
    @"receivedBytes" : @(d.lastBytes), @"totalBytes" : @(d.expected),
    @"fraction" : @([d.state isEqual:@"completed"] ? 1 : d.expected > 0 ? MIN(1.0, (double)d.lastBytes / d.expected) : -1),
    @"canResume" : @(download_can_resume(d)), @"startedAt" : @(d.startedAt * 1000), @"updatedAt" : @(d.updatedAt * 1000)
  }) mutableCopy];
  if (d.resumeData.length) {
    m[@"resumeData"] = d.ident; // opaque reference; request credentials stay native
    m[@"resumeBytes"] = @(d.checkpointBytes);
  }
  if (d.error) m[@"error"] = d.error;
  if (d.errorCode) m[@"errorCode"] = d.errorCode;
  return m;
}
static void save_downloads(void) {
  NSMutableArray *items = [NSMutableArray array];
  for (SDDownload *d in g_downloads.allValues) {
    NSMutableDictionary *item = [download_snapshot(d) mutableCopy];
    if (d.resumeData.length) item[@"resumeData"] = [d.resumeData base64EncodedStringWithOptions:0];
    if (d.partial) item[@"partialPath"] = d.partial;
    if (d.replaces) item[@"replaces"] = @YES;
    if (d.whole) item[@"whole"] = @YES;
    [items addObject:item];
  }
  NSData *data = [NSJSONSerialization dataWithJSONObject:items options:0 error:nil];
  if (data) { [g_download_history setObject:data forKey:@"history"]; [g_download_history synchronize]; }
}
static void download_changed(SDDownload *d) {
  d.updatedAt = NSDate.date.timeIntervalSince1970;
  save_downloads();
  platform_emit(@"downloadChanged", download_snapshot(d));
}
static NSString *partials_dir(void) {
  NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
  return [[support stringByAppendingPathComponent:platform_app_identifier()] stringByAppendingPathComponent:@"kitop-downloads"];
}
// A file of ours on another disk that isn't found: the disk can be unplugged, even with another of the same name at its
// place. So it's never given up on before its 30 days.
static BOOL on_other_disk(NSString *partial) { return ![partial.stringByDeletingLastPathComponent isEqual:partials_dir()]; }
static NSString *const kNotOnDisk = @"what was downloaded isn't found on its disk: is it the one that's connected?";
// Nil when `why` says what's wrong.
static NSString *partial_path(SDDownload *d, NSString *folder, NSString **why) {
  NSString *dir = partials_dir();
  struct stat ours, theirs;
  NSError *error = nil;
  if (![NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:&error]) *why = error.localizedDescription ?: @"the app's folder takes no file";
  else if (stat(dir.fileSystemRepresentation, &ours) != 0 || stat(folder.fileSystemRepresentation, &theirs) != 0) *why = @(strerror(errno));
  else return ours.st_dev == theirs.st_dev ? [dir stringByAppendingPathComponent:d.ident] : [folder stringByAppendingPathComponent:[NSString stringWithFormat:@".sd-%@.partial", d.ident]];
  return nil;
}
// What a crash left, and the checkpoints nothing resumes from. Only files with a name of ours: the app may have its own
// in that folder. A day old at least: another instance may be writing.
static void sweep_partials(void) {
  NSMutableSet *kept = [NSMutableSet set];
  NSMutableArray *elsewhere = [NSMutableArray array]; // on other disks, only what the history says is there
  NSString *dir = partials_dir();
  for (SDDownload *d in g_downloads.allValues) {
    if (!d.partial) continue;
    NSString *prefix = platform_download_prefix(d.partial, d.ident);
    BOOL here = [d.partial.stringByDeletingLastPathComponent isEqual:dir];
    if (d.whole) [kept addObject:d.partial.lastPathComponent];
    else if (!here) [elsewhere addObject:d.partial];
    if (d.resumeData.length) [kept addObject:prefix.lastPathComponent];
    else if (!here) [elsewhere addObject:prefix];
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSFileManager *fm = NSFileManager.defaultManager;
    NSPredicate *ours = [NSPredicate predicateWithFormat:@"SELF MATCHES %@", @"dl-[0-9A-F-]{36}|\\.sd-dl-[0-9A-F-]{36}\\.resume-prefix|\\.sd-[0-9A-F-]{36}\\.tmp"];
    for (NSString *name in [fm contentsOfDirectoryAtPath:dir error:nil])
      if (![kept containsObject:name] && [ours evaluateWithObject:name]) [elsewhere addObject:[dir stringByAppendingPathComponent:name]];
    for (NSString *path in elsewhere) {
      NSDictionary *there = [fm attributesOfItemAtPath:path error:nil];
      if ([there.fileType isEqual:NSFileTypeRegular] && -there.fileModificationDate.timeIntervalSinceNow > 24 * 3600) [fm removeItemAtPath:path error:nil];
    }
  });
}
static void ensure_downloads(void) {
  if (g_downloads) return;
  g_downloads = [NSMutableDictionary dictionary];
  g_download_delegate = [SDDownloadDelegate new];
  g_download_history = [[NSUserDefaults alloc] initWithSuiteName:[platform_app_identifier() stringByAppendingString:@".downloads"]];
  NSData *data = [g_download_history dataForKey:@"history"];
  id items = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  if (![items isKindOfClass:NSArray.class]) return;
  for (NSDictionary *m in items) {
    if (![m isKindOfClass:NSDictionary.class] || ![m[@"id"] isKindOfClass:NSString.class] || ![m[@"url"] isKindOfClass:NSString.class]) continue;
    SDDownload *d = [SDDownload new];
    d.ident = m[@"id"]; d.url = m[@"url"]; d.path = m[@"path"];
    d.filename = m[@"suggestedFilename"]; d.mimeType = [m[@"mimeType"] isKindOfClass:NSString.class] ? m[@"mimeType"] : nil;
    d.state = m[@"state"] ?: @"interrupted";
    if (download_active(d)) d.state = @"interrupted";
    d.resumeData = [[NSData alloc] initWithBase64EncodedString:m[@"resumeData"] ?: @"" options:0];
    d.lastBytes = [m[@"receivedBytes"] longLongValue]; d.expected = [m[@"totalBytes"] longLongValue];
    d.checkpointBytes = [m[@"resumeBytes"] longLongValue];
    d.startedAt = [m[@"startedAt"] doubleValue] / 1000; d.updatedAt = [m[@"updatedAt"] doubleValue] / 1000; d.error = m[@"error"];
    d.errorCode = [m[@"errorCode"] isKindOfClass:NSString.class] ? m[@"errorCode"] : nil;
    d.partial = [m[@"partialPath"] isKindOfClass:NSString.class] ? m[@"partialPath"] : nil; d.replaces = [m[@"replaces"] boolValue];
    d.whole = d.partial && [m[@"whole"] boolValue];
    // Out of the user's sight, so not for ever.
    if (d.partial && NSDate.date.timeIntervalSince1970 - d.updatedAt > 30 * 24 * 3600) { d.resumeData = nil; d.whole = NO; }
    if ([d.state isEqual:@"paused"] && (d.expected < 0 || !d.resumeData.length)) d.state = @"interrupted";
    NSMutableDictionary *source = [NSMutableDictionary dictionary];
    for (NSString *key in @[@"windowId", @"popoverId", @"viewId"]) if (m[key]) source[key] = m[key];
    d.source = source; g_downloads[d.ident] = d;
  }
  sweep_partials();
}
static SDDownload *record_for(WKDownload *download) {
  for (SDDownload *d in g_downloads.allValues) if (d.download == download) return d;
  return nil;
}
static NSString *download_dir(void) {
  return g_download_dir ?: NSSearchPathForDirectoriesInDomains(NSDownloadsDirectory, NSUserDomainMask, YES).firstObject
      ?: [NSHomeDirectory() stringByAppendingPathComponent:@"Downloads"];
}
static NSString *download_name(SDDownload *d) {
  NSString *name = [d.filename.lastPathComponent stringByReplacingOccurrencesOfString:@":" withString:@"-"];
  return !name.length || [name hasPrefix:@"."] ? [@"download" stringByAppendingString:name ?: @""] : name;
}
// No link is followed: a broken one has the name too.
static NSString *unique_path(NSString *dir, NSString *name) {
  NSString *first = [dir stringByAppendingPathComponent:name], *candidate = platform_download_numbered(first, 0);
  for (int i = 1; [NSFileManager.defaultManager attributesOfItemAtPath:candidate error:nil] || download_path_busy(candidate, nil, YES); i++)
    candidate = platform_download_numbered(first, i);
  return candidate;
}
static void stop_download(SDDownload *d) {
  [d.timer invalidate]; d.timer = nil;
  d.download = nil;
  if (!d.resumeData.length || d.expected < 0) d.store = nil;
}
static void track_download(SDDownload *d) {
  d.state = @"downloading";
  download_changed(d);
  SDDownload *__weak weak = d;
  d.timer = [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
    SDDownload *x = weak;
    if (!x.download) return [timer invalidate];
    NSProgress *p = x.download.progress;
    int64_t bytes = download_bytes(x);
    if (bytes <= x.lastBytes) return;
    x.lastBytes = bytes;
    if (p.totalUnitCount > 0) x.expected = MAX(x.expected, p.totalUnitCount);
    x.updatedAt = NSDate.date.timeIntervalSince1970;
    NSDictionary *snapshot = download_snapshot(x);
    platform_emit(@"downloadProgress", snapshot);
    platform_emit(@"downloadChanged", snapshot);
  }];
}
static void end_download(SDDownload *d, NSString *error, NSString *code) {
  d.state = error ? @"interrupted" : @"completed";
  d.error = error; d.errorCode = error ? code : nil;
  download_changed(d);
  if (error) platform_emit(@"downloadFailed", with_source(d, @{@"error": error, @"errorCode": code, @"canceled": @NO, @"canResume": @(download_can_resume(d))}));
  else platform_emit(@"downloadFinished", with_source(d, @{@"bytes": @(d.lastBytes)}));
}
static void refuse_download(SDDownload *d, void (^completion)(NSURL *), NSString *code, NSString *why) {
  d.state = @"interrupted"; // WebKit's own failure, which follows, is ignored
  completion(nil); stop_download(d);
  end_download(d, why, code);
}
// NSURLSession has the file's errors next to the network's.
static NSString *download_error_code(NSError *error) {
  NSError *under = error.userInfo[NSUnderlyingErrorKey];
  if ([error.domain isEqual:NSPOSIXErrorDomain] || [error.domain isEqual:NSCocoaErrorDomain]) return @"file";
  if (![error.domain isEqual:NSURLErrorDomain]) return @"unknown";
  if (error.code <= NSURLErrorCannotCreateFile && error.code >= NSURLErrorDownloadDecodingFailedToComplete) return @"file";
  return [under.domain isEqual:NSPOSIXErrorDomain] && (under.code == ENOSPC || under.code == EDQUOT) ? @"file" : @"network";
}
// What would stop the file at the end of the transfer, as far as it can be known before. The user is only asked about
// their folder here, to replace a file of theirs.
static NSString *cannot_place(NSString *path) {
  if (access(path.stringByDeletingLastPathComponent.fileSystemRepresentation, W_OK) != 0 && (errno == EACCES || errno == EROFS)) return @(strerror(errno));
  struct stat there;
  if (lstat(path.fileSystemRepresentation, &there) != 0) return errno == ENOENT ? nil : @(strerror(errno));
  if (there.st_flags & (UF_IMMUTABLE | SF_IMMUTABLE)) return @"the file to replace is locked";
  int file = open(path.fileSystemRepresentation, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (file < 0 && errno == EPERM) return @"macOS doesn't let the app replace this file";
  if (file >= 0) close(file);
  return nil;
}
// The file is whole: moves it to its place. When another took its name meanwhile, the next one that's free, for this
// download and for the others under way. If it can't be moved, the app keeps it, and a resume tries again.
static void place_download(SDDownload *d, void (^then)(void)) {
  NSString *partial = d.partial, *path = d.path;
  BOOL replaces = d.replaces;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSError *error = nil;
    BOOL ok = platform_download_place(partial, path, replaces, &error);
    BOOL missing = !ok && access(partial.fileSystemRepresentation, F_OK) != 0 && errno == ENOENT;
    BOOL away = missing && on_other_disk(partial), gone = missing && !away;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (!ok && !missing && !replaces && [error.domain isEqual:NSPOSIXErrorDomain] && error.code == EEXIST) {
        d.path = unique_path(path.stringByDeletingLastPathComponent, download_name(d));
        return place_download(d, then);
      }
      if (ok || gone) { d.partial = nil; d.whole = NO; }
      end_download(d, ok ? nil : away ? kNotOnDisk : error.localizedDescription ?: @"the file can't be moved to its place", @"file");
      if (then) then();
    });
  });
}
static void choose_destination(SDDownload *d, id decision) {
  void (^completion)(NSURL *) = d.destination;
  if (!completion) return;
  d.destination = nil;
  if ([decision isEqual:@"cancel"]) {
    d.state = @"canceled";
    completion(nil);
    stop_download(d); download_changed(d);
    platform_emit(@"downloadFailed", with_source(d, @{@"error": @"canceled before saving", @"canceled": @YES}));
    return;
  }
  NSString *requested = [decision isKindOfClass:NSDictionary.class] ? decision[@"path"] : d.explicitPath;
  NSString *path = requested.stringByExpandingTildeInPath ?: unique_path(download_dir(), download_name(d));
  NSError *error = nil;
  NSFileManager *fm = NSFileManager.defaultManager;
  if (download_path_busy(path, d, NO)) return refuse_download(d, completion, @"file", @"download destination is in use by another transfer");
  BOOL directory = NO;
  if ([fm fileExistsAtPath:path isDirectory:&directory] && directory) return refuse_download(d, completion, @"file", @"download destination is a directory");
  NSString *folder = path.stringByDeletingLastPathComponent;
  if (![fm createDirectoryAtPath:folder withIntermediateDirectories:YES attributes:nil error:&error])
    return refuse_download(d, completion, @"file", error.localizedDescription ?: @"destination unavailable");
  NSString *why = nil, *partial = partial_path(d, folder, &why);
  if (partial) why = cannot_place(path);
  if (why) return refuse_download(d, completion, @"file", why);
  d.path = path; d.partial = partial; d.replaces = requested != nil;
  track_download(d);
  platform_emit(@"downloadStarted", download_snapshot(d));
  completion([NSURL fileURLWithPath:download_file(d)]);
}
@implementation SDDownloadDelegate
- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
    suggestedFilename:(NSString *)suggestedFilename completionHandler:(void (^)(NSURL *))completionHandler {
  SDDownload *d = record_for(download);
  if (!d) return completionHandler(nil);
  d.filename = suggestedFilename ?: @""; d.mimeType = response.MIMEType;
  d.expected = response.expectedContentLength >= 0 ? response.expectedContentLength : -1;
  // WebKit would save the error page as the file.
  NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
  if (status >= 400) return refuse_download(d, completionHandler, @"http", [NSString stringWithFormat:@"the server answered %ld", (long)status]);
  d.destination = completionHandler;
  if (!g_download_handler) return choose_destination(d, @"default");
  d.handlerId = g_download_handler;
  download_changed(d);
  platform_emit(@"downloadRequested", with_source(d, @{@"handlerId": d.handlerId, @"suggestedFilename": d.filename,
      @"mimeType": d.mimeType ?: NSNull.null, @"size": @(d.expected)}));
  // A lost page/handler must never silently authorize a destination.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (d.destination) choose_destination(d, @"cancel");
  });
}
- (void)downloadDidFinish:(WKDownload *)download {
  SDDownload *d = record_for(download);
  if (!d) return;
  d.state = @"finishing";
  stop_download(d); download_changed(d);
  NSString *file = download_file(d), *prefix = platform_download_prefix(file, d.ident), *partial = d.partial;
  BOOL resumed = d.resumed; int64_t expected = d.expected;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSError *error = nil;
    NSNumber *size = [NSFileManager.defaultManager attributesOfItemAtPath:file error:&error][NSFileSize];
    BOOL whole = size && (!resumed || size.longLongValue == expected);
    if (whole) [NSFileManager.defaultManager removeItemAtPath:prefix error:nil];
    else if (partial) [NSFileManager.defaultManager removeItemAtPath:partial error:nil];
    dispatch_async(dispatch_get_main_queue(), ^{
      if (size) d.lastBytes = size.longLongValue;
      if (!whole) return end_download(d, error.localizedDescription ?: @"resumed file size does not match its expected length", size ? @"network" : @"file");
      d.resumeData = nil; d.store = nil;
      if (!partial) return end_download(d, nil, nil);
      d.whole = YES; save_downloads(); // a crash from here on loses nothing
      place_download(d, nil);
    });
  });
}
- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData {
  SDDownload *d = record_for(download);
  if (!d || [@[@"pausing", @"finishing", @"interrupted"] containsObject:d.state]) return;
  void (^destination)(NSURL *) = d.destination;
  d.destination = nil;
  if (destination) destination(nil);
  d.lastBytes = download_bytes(d);
  d.state = @"pausing"; d.error = error.localizedDescription ?: @"download failed";
  BOOL canceled = [error.domain isEqual:NSURLErrorDomain] && error.code == NSURLErrorCancelled;
  d.errorCode = canceled ? nil : download_error_code(error);
  NSString *path = download_file(d), *prefix = path ? platform_download_prefix(path, d.ident) : nil, *partial = d.partial;
  NSData *checkpoint = d.resumeData;
  int64_t savedBytes = d.checkpointBytes;
  BOOL capture = resumeData.length && d.expected >= 0 && path;
  WKWebsiteDataStore *store = d.store;
  stop_download(d); download_changed(d);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSError *fileError = nil;
    int64_t checkpointBytes = savedBytes;
    BOOL captured = (checkpoint.length && d.expected >= 0) || (capture && platform_download_checkpoint(path, prefix, &checkpointBytes, &fileError));
    if (partial) [NSFileManager.defaultManager removeItemAtPath:partial error:nil]; // the checkpoint is enough
    dispatch_async(dispatch_get_main_queue(), ^{
      d.resumeData = checkpoint ?: (captured || d.expected < 0 ? resumeData : nil);
      d.checkpointBytes = checkpointBytes; d.state = @"interrupted";
      d.store = captured ? store : nil;
      if (fileError) d.error = [NSString stringWithFormat:@"%@; checkpoint: %@", d.error, fileError.localizedDescription];
      download_changed(d);
      NSMutableDictionary *failed = [@{@"error": d.error, @"canceled": @(canceled)} mutableCopy];
      if (d.errorCode) failed[@"errorCode"] = d.errorCode;
      platform_emit(@"downloadFailed", with_source(d, failed));
    });
  });
}
@end
static SDDownload *adopt_download(WKDownload *download, NSDictionary *source, NSString *explicitPath) {
  ensure_downloads();
  SDDownload *d = [SDDownload new];
  d.ident = [@"dl-" stringByAppendingString:NSUUID.UUID.UUIDString];
  d.url = download.originalRequest.URL.absoluteString ?: @""; d.source = source ?: @{};
  d.download = download; d.store = download.webView.configuration.websiteDataStore; d.explicitPath = explicitPath;
  d.state = @"requested"; d.expected = -1; d.startedAt = NSDate.date.timeIntervalSince1970;
  g_downloads[d.ident] = d; download.delegate = g_download_delegate;
  download_changed(d);
  return d;
}
static void cancel_download(PlatformCall *c, BOOL pause) {
  SDDownload *d = g_downloads[[c string:@"id"] ?: @""];
  if (!d) return [c fail:@"invalid_args" message:@"unknown download id"];
  if (!d.download || [d.state isEqual:@"pausing"]) return [c fail:@"unavailable" message:@"download is not transferring"];
  if (d.destination) {
    choose_destination(d, @"cancel");
    return [c ok:pause || [c boolean:@"snapshot" or:NO] ? download_snapshot(d) : nil];
  }
  d.lastBytes = download_bytes(d);
  d.state = @"pausing"; download_changed(d);
  BOOL snapshot = pause || [c boolean:@"snapshot" or:NO];
  if (!snapshot) [c ok:nil]; // preserve the legacy cancelDownload acknowledgement
  [d.download cancel:^(NSData *resumeData) {
    dispatch_async(dispatch_get_main_queue(), ^{
      d.lastBytes = download_bytes(d);
      NSString *path = download_file(d), *prefix = path ? platform_download_prefix(path, d.ident) : nil, *partial = d.partial;
      NSData *checkpoint = d.resumeData;
      int64_t savedBytes = d.checkpointBytes;
      WKWebsiteDataStore *store = d.store;
      BOOL capture = resumeData.length && d.expected >= 0 && path;
      stop_download(d);
      dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSError *fileError = nil;
        int64_t checkpointBytes = savedBytes;
        BOOL captured = checkpoint.length && d.expected >= 0;
        if (!captured && capture) captured = platform_download_checkpoint(path, prefix, &checkpointBytes, &fileError);
        if (partial) [NSFileManager.defaultManager removeItemAtPath:partial error:nil]; // the checkpoint is enough
        dispatch_async(dispatch_get_main_queue(), ^{
          d.resumeData = checkpoint ?: (captured || d.expected < 0 ? resumeData : nil);
          d.checkpointBytes = checkpointBytes;
          d.store = captured ? store : nil;
          BOOL resumable = captured;
          d.state = pause ? (resumable ? @"paused" : @"interrupted") : @"canceled";
          d.error = captured ? nil : fileError ? fileError.localizedDescription : !resumeData.length ? @"WebKit supplied no resume data" : d.expected < 0 ? @"unknown-length transfers cannot safely resume" : nil;
          download_changed(d);
          platform_emit(@"downloadFailed", with_source(d, @{@"error": d.error ?: (pause ? @"paused" : @"canceled"), @"canceled": @YES, @"canResume": @(resumable)}));
          if (snapshot) [c ok:download_snapshot(d)];
        });
      });
    });
  }];
}
static void register_download_controls(void) {
  ensure_downloads();
  platform_register(@"webview", @"setDownloadHandler", ^(PlatformCall *c) {
    NSString *ident = [c string:@"handlerId"];
    if (!ident.length) return [c fail:@"invalid_args" message:@"handlerId required"];
    for (SDDownload *d in g_downloads.allValues) if (d.destination) choose_destination(d, @"cancel");
    g_download_handler = ident; [c ok:nil];
  });
  platform_register(@"webview", @"clearDownloadHandler", ^(PlatformCall *c) {
    if ([g_download_handler isEqual:[c string:@"handlerId"]]) {
      g_download_handler = nil;
      for (SDDownload *d in g_downloads.allValues) if (d.destination) choose_destination(d, @"cancel");
    }
    [c ok:nil];
  });
  platform_register(@"webview", @"decideDownload", ^(PlatformCall *c) {
    SDDownload *d = g_downloads[[c string:@"id"] ?: @""];
    if (!d.destination || ![d.handlerId isEqual:[c string:@"handlerId"]]) return [c fail:@"unavailable" message:@"download request expired"];
    id decision = c.args[@"decision"];
    BOOL valid = [decision isEqual:@"default"] || [decision isEqual:@"cancel"];
    if ([decision isKindOfClass:NSDictionary.class]) valid = [decision[@"path"] isKindOfClass:NSString.class] && [decision[@"path"] stringByExpandingTildeInPath].isAbsolutePath;
    if (!valid) { choose_destination(d, @"cancel"); return [c fail:@"invalid_args" message:@"decision must be default, cancel or an absolute path"] ; }
    choose_destination(d, decision); [c ok:nil];
  });
  platform_register(@"webview", @"pauseDownload", ^(PlatformCall *c) { cancel_download(c, YES); });
  platform_register(@"webview", @"cancelDownload", ^(PlatformCall *c) { cancel_download(c, NO); });
  platform_register(@"webview", @"getDownload", ^(PlatformCall *c) {
    SDDownload *d = g_downloads[[c string:@"id"] ?: @""]; [c ok:d ? download_snapshot(d) : NSNull.null];
  });
  platform_register(@"webview", @"listDownloads", ^(PlatformCall *c) {
    NSMutableArray *items = [NSMutableArray array];
    for (SDDownload *d in g_downloads.allValues) [items addObject:download_snapshot(d)];
    [items sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) { return [b[@"startedAt"] compare:a[@"startedAt"]]; }];
    [c ok:items];
  });
}
