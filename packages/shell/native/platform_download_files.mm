// Pair opaque WebKit resume data with the exact partial file it was made from.
// Reusing that checkpoint avoids corrupt offsets in data produced after a resume.
#include "platform_download_files.h"
#include <sys/clonefile.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

NSString *platform_download_prefix(NSString *path, NSString *ident) {
  return [path.stringByDeletingLastPathComponent stringByAppendingPathComponent:
      [NSString stringWithFormat:@".sd-%@.resume-prefix", ident]];
}
static NSNumber *file_size(NSString *path, NSError **error) {
  NSDictionary *attributes = [NSFileManager.defaultManager attributesOfItemAtPath:path error:error];
  if (attributes && ![attributes[NSFileType] isEqual:NSFileTypeRegular]) {
    if (error) *error = [NSError errorWithDomain:@"kitop.download" code:1 userInfo:@{NSLocalizedDescriptionKey:@"download checkpoint must be a regular file"}];
    return nil;
  }
  return attributes[NSFileSize];
}
static NSError *posix_error(int code) { return [NSError errorWithDomain:NSPOSIXErrorDomain code:code userInfo:nil]; }
// A copy under a name of ours, in the folder it's for: one rename is left. Nil when it can't be made.
static NSString *copy_beside(NSString *from, NSString *to, NSError **error) {
  NSString *temporary = [to.stringByDeletingLastPathComponent stringByAppendingPathComponent:[NSString stringWithFormat:@".sd-%@.tmp", NSUUID.UUID.UUIDString]];
  if (clonefile(from.fileSystemRepresentation, temporary.fileSystemRepresentation, 0) == 0) return temporary;
  if ([NSFileManager.defaultManager copyItemAtPath:from toPath:temporary error:error]) return temporary;
  [NSFileManager.defaultManager removeItemAtPath:temporary error:nil];
  return nil;
}
static BOOL copy_atomic(NSString *from, NSString *to, NSError **error) {
  NSString *temporary = copy_beside(from, to, error);
  if (!temporary) return NO;
  if (rename(temporary.fileSystemRepresentation, to.fileSystemRepresentation) == 0) return YES;
  if (error) *error = posix_error(errno);
  [NSFileManager.defaultManager removeItemAtPath:temporary error:nil];
  return NO;
}
BOOL platform_download_checkpoint(NSString *path, NSString *prefix, int64_t *bytes, NSError **error) {
  NSNumber *size = file_size(path, error);
  if (!size || !copy_atomic(path, prefix, error)) return NO;
  *bytes = size.longLongValue;
  return YES;
}
// Renames when nothing has that name; errno is EEXIST otherwise.
static BOOL rename_new(const char *from, const char *to) {
  if (renamex_np(from, to, RENAME_EXCL) == 0) return YES;
  if (errno != ENOTSUP && errno != EINVAL) return NO;
  // Some servers don't have it. A second name for the same file is as good, where there can be one.
  if (link(from, to) == 0) {
    unlink(from);
    return YES;
  }
  if (errno == EEXIST) return NO;
  // Else an empty file takes the name first, and the rename replaces that one.
  int file = open(to, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
  if (file < 0) return NO;
  struct stat taken, there;
  BOOL known = fstat(file, &taken) == 0;
  close(file);
  BOOL ours = known && lstat(to, &there) == 0 && there.st_ino == taken.st_ino && there.st_size == 0;
  if (!ours) {
    errno = EEXIST;
    return NO;
  }
  if (rename(from, to) == 0) return YES;
  int why = errno;
  unlink(to);
  errno = why;
  return NO;
}
// Whether what's at `path` starts with every byte of the checkpoint. `seen` is what was looked at.
static BOOL starts_as(NSString *path, NSString *prefix, int64_t bytes, struct stat *seen) {
  int there = open(path.fileSystemRepresentation, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
  if (there < 0) return NO;
  int ours = open(prefix.fileSystemRepresentation, O_RDONLY | O_CLOEXEC);
  const size_t size = 1024 * 1024;
  NSMutableData *a = [NSMutableData dataWithLength:size], *b = [NSMutableData dataWithLength:size];
  BOOL same = ours >= 0 && fstat(there, seen) == 0 && S_ISREG(seen->st_mode) && seen->st_size >= bytes;
  for (int64_t at = 0; same && at < bytes; at += size) {
    size_t want = (size_t)MIN((int64_t)size, bytes - at);
    same = pread(there, a.mutableBytes, want, at) == (ssize_t)want && pread(ours, b.mutableBytes, want, at) == (ssize_t)want &&
        memcmp(a.bytes, b.bytes, want) == 0;
  }
  close(there);
  if (ours >= 0) close(ours);
  return same;
}
BOOL platform_download_rewind(NSString *path, NSString *prefix, int64_t bytes, int64_t whole, NSString *aside, NSError **error) {
  NSNumber *size = file_size(prefix, error);
  if (!size) return NO;
  if (size.longLongValue != bytes) {
    if (error) *error = [NSError errorWithDomain:@"kitop.download" code:2 userInfo:@{NSLocalizedDescriptionKey:@"download checkpoint size changed"}];
    return NO;
  }
  NSString *copy = copy_beside(prefix, path, error);
  if (!copy) return NO;
  const char *from = copy.fileSystemRepresentation, *to = path.fileSystemRepresentation;
  struct stat seen, now;
  BOOL ok = NO;
  int why = EEXIST;
  if (lstat(to, &now) != 0) {
    ok = errno == ENOENT && rename_new(from, to);
    why = errno;
  } else if (starts_as(path, prefix, bytes, &seen) && (seen.st_size == bytes || seen.st_size < whole) &&
             // Reading it all can take a while.
             lstat(to, &now) == 0 && now.st_ino == seen.st_ino && now.st_size == seen.st_size &&
             now.st_mtimespec.tv_sec == seen.st_mtimespec.tv_sec && now.st_mtimespec.tv_nsec == seen.st_mtimespec.tv_nsec) {
    ok = seen.st_size == bytes ? rename(from, to) == 0 : rename_new(to, aside.fileSystemRepresentation) && rename_new(from, to);
    why = errno;
  }
  if (ok) return YES;
  [NSFileManager.defaultManager removeItemAtPath:copy error:nil];
  if (error) *error = why != EEXIST ? posix_error(why) : [NSError errorWithDomain:@"kitop.download" code:3 userInfo:@{NSLocalizedDescriptionKey:@"another file is at the download's path"}];
  return NO;
}

NSString *platform_download_numbered(NSString *path, int number) {
  NSString *name = path.lastPathComponent, *ext = name.pathExtension, *stem = name, *tail = number ? [NSString stringWithFormat:@" (%d)", number] : @"";
  if (ext.length && ext.length < 100) {
    stem = name.stringByDeletingPathExtension;
    tail = [tail stringByAppendingFormat:@".%@", ext];
  }
  // APFS takes 255 UTF-16 units, of the decomposed name.
  while (stem.length > 1 && [stem stringByAppendingString:tail].decomposedStringWithCanonicalMapping.length > 255)
    stem = [stem substringToIndex:[stem rangeOfComposedCharacterSequenceAtIndex:stem.length - 1].location];
  return [path.stringByDeletingLastPathComponent stringByAppendingPathComponent:[stem stringByAppendingString:tail]];
}
BOOL platform_download_place(NSString *file, NSString *path, BOOL replaces, NSError **error) {
  // Before any folder is made: when the disk is away, it would be made on this one.
  if (access(file.fileSystemRepresentation, F_OK) != 0) {
    if (error) *error = posix_error(errno);
    return NO;
  }
  if (![NSFileManager.defaultManager createDirectoryAtPath:path.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:error]) return NO;
  BOOL (^put)(NSString *) = ^BOOL(NSString *from) {
    const char *a = from.fileSystemRepresentation, *b = path.fileSystemRepresentation;
    return replaces ? rename(a, b) == 0 : rename_new(a, b);
  };
  if (put(file)) return YES;
  int why = errno;
  // The folder went to another disk during the transfer.
  if (why == EXDEV) {
    NSString *copy = copy_beside(file, path, error);
    if (!copy) return NO;
    BOOL ok = put(copy);
    why = errno;
    [NSFileManager.defaultManager removeItemAtPath:ok ? file : copy error:nil];
    if (ok) return YES;
  }
  if (error) *error = posix_error(why);
  return NO;
}
