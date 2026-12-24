#pragma once
#import <Foundation/Foundation.h>
NSString *platform_download_prefix(NSString *path, NSString *ident);
BOOL platform_download_checkpoint(NSString *path, NSString *prefix, int64_t *bytes, NSError **error);
// Puts the checkpoint back at `path`, and refuses when something else is there. A file that starts as the checkpoint, and
// is shorter than `whole`, is what the transfer wrote after it. The user can have changed it: it's moved to `aside`, which
// must be free.
BOOL platform_download_rewind(NSString *path, NSString *prefix, int64_t bytes, int64_t whole, NSString *aside, NSError **error);
// "report.pdf" → "report (1).pdf", shortened to what a disk takes. 0 only shortens.
NSString *platform_download_numbered(NSString *path, int number);
// Moves a finished transfer to `path`. Unless it replaces, a file already there stays, and the error is EEXIST.
// `file` is still where it was after a failure.
BOOL platform_download_place(NSString *file, NSString *path, BOOL replaces, NSError **error);
