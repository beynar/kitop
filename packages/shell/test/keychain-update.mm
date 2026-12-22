// secureStorage as an app runs it, alone in a command: keychain-update <op> <service> <account> [password].
// Built twice and signed by test/keychain-update.sh. Prints the value, `null` or the error's code.
#include "../native/platform_secure_storage.mm"

static NSMutableDictionary<NSString *, PlatformHandler> *handlers;
void platform_register(NSString *service, NSString *op, PlatformHandler handler) {
  handlers = handlers ?: [NSMutableDictionary new];
  handlers[op] = handler;
}

@implementation PlatformCall
- (instancetype)initWith:(NSDictionary *)args {
  if ((self = [super init])) _args = args;
  return self;
}
- (void)ok:(id)value {
  puts([value isKindOfClass:NSString.class] ? [value UTF8String] : "null");
  exit(0);
}
- (void)fail:(NSString *)code message:(NSString *)message {
  puts(code.UTF8String);
  fprintf(stderr, "%s\n", message.UTF8String);
  exit(0);
}
- (NSString *)string:(NSString *)key { return self.args[key]; }
- (double)number:(NSString *)key or:(double)fallback { return fallback; }
- (BOOL)boolean:(NSString *)key or:(BOOL)fallback { return fallback; }
- (BOOL)has:(NSString *)key { return self.args[key] != nil; }
@end

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 3) return 2;
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    SecKeychainSetUserInteractionAllowed(false); // a test: the keychain never asks the user
    platform_register_secure_storage();
    NSMutableDictionary *args = [@{@"service" : @(argv[2])} mutableCopy];
    if (argc > 3) args[@"account"] = @(argv[3]);
    if (argc > 4) args[@"password"] = @(argv[4]);
    PlatformHandler handler = handlers[@(argv[1])];
    if (!handler) return 2;
    handler([[PlatformCall alloc] initWith:args]);
    [NSRunLoop.mainRunLoop run];
  }
  return 1;
}
