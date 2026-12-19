// mailvault: the only program that can use the user's mail passwords.
//
// Security model (details in ../DEVELOPING.md):
//  * Passwords live in the login Keychain (service "AdminHelper Mail Vault"). Each item's access list
//    trusts only this exact build of mailvault (ad-hoc signature = its code hash). Any other program,
//    including `security`, python or a modified/rebuilt mailvault, gets a macOS Keychain prompt that only
//    the user can answer. The server address is stored inside the protected item, so it can't be redirected.
//  * `imap` is a read-only IMAP proxy: it signs in itself and forwards only read commands.
//  * `draft` saves a draft and `send` sends a mail only after the user approves that exact mail in this
//    program's own window and confirms with Touch ID or their Mac password.
//  * What is permitted at all comes from the user's permission file (kPolicyPath), which is owned by root:
//    only an admin-password prompt can change it, never a program running as the user. Without a valid file
//    the strict defaults apply: reading allowed, drafts ask, sending denied.
//
// Build: ./build.sh   (never weaken these rules to make something "work")
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>
#include <errno.h>
#include <signal.h>
#include <sys/stat.h>
#include <unistd.h>

static NSString *const kService = @"AdminHelper Mail Vault";

#pragma mark - output helpers

static void writeAll(int fd, const void *buf, size_t n) {
    const char *p = buf;
    while (n > 0) {
        ssize_t w = write(fd, p, n);
        if (w < 0) {
            if (errno == EINTR) continue;
            _exit(0);
        }
        p += w;
        n -= (size_t)w;
    }
}
static void say(NSString *s) {
    NSData *d = [s dataUsingEncoding:NSUTF8StringEncoding];
    writeAll(1, d.bytes, d.length);
}
static void complain(NSString *s) {
    NSData *d = [[s stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    writeAll(2, d.bytes, d.length);
}
static NSString *toJSON(id o) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:o options:NSJSONWritingSortedKeys error:nil];
    return d ? [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] : @"{}";
}
static void sayJSON(id o) { say([toJSON(o) stringByAppendingString:@"\n"]); }

#pragma mark - providers

// Extra providers are added at build time from local/providers.json (git-ignored; see build.sh), so a
// program that can only write files cannot point the outgoing server somewhere else without a rebuild.
#if __has_include("providers_local.h")
#include "providers_local.h"
#else
static NSString *const kLocalProvidersJSON = @"{}";
static NSString *const kLocalMailFont = @"Calibri, Arial, sans-serif";
static NSString *const kLocalFolderNamesJSON = @"{}";
#endif

static NSDictionary<NSString *, NSDictionary *> *Providers(void) {
    static NSDictionary *p;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSMutableDictionary *m = [@{
            // smtp*: outgoing server, used only by `send` (implicit TLS, or STARTTLS on 587). It comes from here,
            // never from the account record, so it can't be pointed elsewhere.
            @"gmail": @{@"label": @"Gmail", @"host": @"imap.gmail.com", @"port": @993, @"smtp": @"smtp.gmail.com", @"smtpPort": @465,
                        @"domains": @[@"gmail.com", @"googlemail.com"],
                        @"help": @"A 16-letter Google app password, not your normal password. Create it at myaccount.google.com/apppasswords while signed in to this Gmail address, not another Google account (it needs 2-Step Verification). Spaces don't matter."},
        } mutableCopy];
        id extra = [NSJSONSerialization JSONObjectWithData:[kLocalProvidersJSON dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
        if ([extra isKindOfClass:[NSDictionary class]])
            for (NSString *k in extra)
                if (![k isEqualToString:@"other"] && [extra[k] isKindOfClass:[NSDictionary class]]) m[k] = extra[k];
        p = m;
    });
    return p;
}

// Keys in the order the connect window shows them: Gmail, the local ones, then "other".
static NSArray<NSString *> *providerKeys(void) {
    NSMutableArray *k = [[Providers().allKeys sortedArrayUsingSelector:@selector(compare:)] mutableCopy];
    [k removeObject:@"gmail"];
    [k insertObject:@"gmail" atIndex:0];
    [k addObject:@"other"];
    return k;
}

static NSString *guessProvider(NSString *email) {
    NSString *d = [[email componentsSeparatedByString:@"@"].lastObject lowercaseString];
    NSDictionary *all = Providers();
    for (NSString *k in all)
        for (NSString *dom in (all[k][@"domains"] ?: @[]))
            if ([d isEqualToString:dom]) return k;
    return @"other";
}

static NSString *shortName(NSString *provider, NSString *email) {
    if (![provider isEqualToString:@"other"]) return provider;
    NSString *d = [email componentsSeparatedByString:@"@"].lastObject;
    return [[d componentsSeparatedByString:@"."].firstObject lowercaseString];
}

static BOOL validEmail(NSString *s) {
    static NSRegularExpression *re;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        re = [NSRegularExpression regularExpressionWithPattern:@"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$" options:0 error:nil];
    });
    return s.length < 255 && [re numberOfMatchesInString:s options:0 range:NSMakeRange(0, s.length)] == 1;
}

#pragma mark - keychain

static NSArray<NSDictionary *> *listAccounts(void) {
    NSDictionary *q = @{(id)kSecClass: (id)kSecClassGenericPassword, (id)kSecAttrService: kService,
                        (id)kSecMatchLimit: (id)kSecMatchLimitAll, (id)kSecReturnAttributes: @YES};
    CFTypeRef res = NULL;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)q, &res) != errSecSuccess || !res) return @[];
    NSArray *items = CFBridgingRelease(res);
    NSMutableArray *out = [NSMutableArray new];
    for (NSDictionary *it in items) {
        NSString *email = it[(id)kSecAttrAccount];
        if (![email isKindOfClass:[NSString class]]) continue;
        NSDictionary *meta = nil;
        id c = it[(id)kSecAttrComment];
        if ([c isKindOfClass:[NSString class]])
            meta = [NSJSONSerialization JSONObjectWithData:[c dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
        NSString *prov = [meta[@"provider"] isKindOfClass:[NSString class]] ? meta[@"provider"] : guessProvider(email);
        [out addObject:@{@"email": email, @"provider": prov, @"name": shortName(prov, email),
                         @"host": [meta[@"host"] isKindOfClass:[NSString class]] ? meta[@"host"] : @""}];
    }
    [out sortUsingDescriptors:@[[NSSortDescriptor sortDescriptorWithKey:@"email" ascending:YES]]];
    return out;
}

static NSString *resolveEmail(NSString *nameOrEmail) {
    for (NSDictionary *a in listAccounts())
        if ([a[@"email"] caseInsensitiveCompare:nameOrEmail] == NSOrderedSame || [a[@"name"] isEqualToString:nameOrEmail]) return a[@"email"];
    return nil;
}

// The full account record (email, host, port, user, password, name). May show a Keychain prompt to the user
// if this build is not the one the item trusts.
static NSDictionary *loadAccount(NSString *nameOrEmail, NSString **error) {
    NSString *email = resolveEmail(nameOrEmail);
    if (!email) {
        *error = [NSString stringWithFormat:@"No mail account '%@' in Mail Vault. Connect it in Admin Helper → Settings.", nameOrEmail];
        return nil;
    }
    NSDictionary *q = @{(id)kSecClass: (id)kSecClassGenericPassword, (id)kSecAttrService: kService,
                        (id)kSecAttrAccount: email, (id)kSecReturnData: @YES, (id)kSecMatchLimit: (id)kSecMatchLimitOne};
    CFTypeRef res = NULL;
    OSStatus st = SecItemCopyMatching((__bridge CFDictionaryRef)q, &res);
    if (st != errSecSuccess || !res) {
        NSString *m = CFBridgingRelease(SecCopyErrorMessageString(st, NULL));
        *error = [NSString stringWithFormat:@"Keychain refused access to %@ (%@).", email, m ?: @(st)];
        return nil;
    }
    NSData *d = CFBridgingRelease(res);
    NSDictionary *rec = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
    if (![rec isKindOfClass:[NSDictionary class]] || ![rec[@"email"] isEqual:email] ||
        ![rec[@"host"] isKindOfClass:[NSString class]] || ![rec[@"password"] isKindOfClass:[NSString class]]) {
        *error = @"The stored account record is damaged; connect the account again.";
        return nil;
    }
    return rec;
}

static BOOL saveAccount(NSDictionary *rec, NSString **error) {
    NSString *email = rec[@"email"];
    NSData *data = [NSJSONSerialization dataWithJSONObject:rec options:0 error:nil];
    NSString *meta = toJSON(@{@"provider": rec[@"provider"] ?: @"other", @"host": rec[@"host"]});
    NSString *label = [NSString stringWithFormat:@"%@ (%@)", kService, email];
    SecItemDelete((__bridge CFDictionaryRef)@{(id)kSecClass: (id)kSecClassGenericPassword, (id)kSecAttrService: kService,
                                              (id)kSecAttrAccount: email});
    SecAccessRef access = NULL;
    // trustedlist NULL = only the calling program (this exact mailvault build) may read the secret.
    OSStatus st = SecAccessCreate((__bridge CFStringRef)label, NULL, &access);
    if (st != errSecSuccess) {
        *error = [NSString stringWithFormat:@"Keychain error %d", (int)st];
        return NO;
    }
    NSDictionary *add = @{(id)kSecClass: (id)kSecClassGenericPassword, (id)kSecAttrService: kService,
                          (id)kSecAttrAccount: email, (id)kSecValueData: data, (id)kSecAttrLabel: label,
                          (id)kSecAttrComment: meta, (id)kSecAttrDescription: @"Admin Helper mail password",
                          (id)kSecAttrAccess: (__bridge id)access};
    st = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
    CFRelease(access);
    if (st != errSecSuccess) {
        *error = [NSString stringWithFormat:@"Keychain error %d", (int)st];
        return NO;
    }
    return YES;
}

static BOOL removeAccount(NSString *nameOrEmail) {
    NSString *email = resolveEmail(nameOrEmail);
    if (!email) return NO;
    return SecItemDelete((__bridge CFDictionaryRef)@{(id)kSecClass: (id)kSecClassGenericPassword,
                                                     (id)kSecAttrService: kService, (id)kSecAttrAccount: email}) == errSecSuccess;
}

#pragma mark - permissions (root-owned file)

static NSString *const kPolicyPath = @"/Library/Application Support/AdminHelper/permissions.json";

// The file and every folder above it must belong to root and be writable by nobody else; a symlink
// anywhere doesn't count. Otherwise the file is ignored and the strict defaults apply.
static BOOL lockedPath(NSString *path) {
    for (NSString *p = path; p.length > 1; p = [p stringByDeletingLastPathComponent]) {
        struct stat st;
        if (lstat(p.fileSystemRepresentation, &st) != 0) return NO;
        if (S_ISLNK(st.st_mode) || st.st_uid != 0 || (st.st_mode & (S_IWGRP | S_IWOTH))) return NO;
    }
    return YES;
}

static NSDictionary *PolicyFile(void) {   // {installed, locked, rules}
    static NSDictionary *pf;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        BOOL exists = [[NSFileManager defaultManager] fileExistsAtPath:kPolicyPath];
        BOOL locked = exists && lockedPath(kPolicyPath);
        NSDictionary *rules = @{};
        if (locked) {
            NSData *d = [NSData dataWithContentsOfFile:kPolicyPath];
            NSDictionary *j = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
            if ([j isKindOfClass:[NSDictionary class]] && [j[@"rules"] isKindOfClass:[NSDictionary class]]) rules = j[@"rules"];
        }
        pf = @{@"installed": @(exists), @"locked": @(locked), @"rules": rules};
    });
    return pf;
}

// mail.read: allow|deny (default allow) · mail.drafts: ask|deny (default ask) · mail.send: ask|deny (default deny).
// "allow" is never valid for drafts or sending: each one needs the user's approval in this program's window.
static NSString *levelFor(NSDictionary *rules, NSString *key) {
    NSDictionary *defaults = @{@"mail.read": @"allow", @"mail.drafts": @"ask", @"mail.send": @"deny"};
    NSDictionary *valid = @{@"mail.read": @[@"allow", @"deny"], @"mail.drafts": @[@"ask", @"deny"], @"mail.send": @[@"ask", @"deny"]};
    id v = rules[key];
    if (!v) return defaults[key] ?: @"deny";
    if ([v isKindOfClass:[NSString class]] && [valid[key] containsObject:v]) return v;
    return @"deny";   // anything unexpected fails closed
}
static NSString *policyLevel(NSString *key) { return levelFor(PolicyFile()[@"rules"], key); }
static NSString *const kPolicyHint = @"the user can change this in Admin Helper → Settings → Permissions.";

#pragma mark - buffered reading

@interface Reader : NSObject
- (instancetype)initWithFill:(NSInteger (^)(uint8_t *buf, NSUInteger cap))fill;
- (NSData *)readLine:(NSUInteger)max;                        // up to and including LF; nil on EOF/too long
- (NSData *)readExact:(NSUInteger)n;                         // nil on EOF
- (BOOL)relayExact:(NSUInteger)n toFd:(int)fd;               // copy n bytes without keeping them
@end

@implementation Reader {
    NSInteger (^_fill)(uint8_t *, NSUInteger);
    NSMutableData *_buf;
    NSUInteger _pos;
}
- (instancetype)initWithFill:(NSInteger (^)(uint8_t *, NSUInteger))fill {
    if ((self = [super init])) { _fill = fill; _buf = [NSMutableData new]; }
    return self;
}
- (void)compact {
    if (_pos == _buf.length) { _buf.length = 0; _pos = 0; }
    else if (_pos > (1 << 20)) { [_buf replaceBytesInRange:NSMakeRange(0, _pos) withBytes:NULL length:0]; _pos = 0; }
}
- (BOOL)more {
    uint8_t tmp[32768];
    NSInteger n = _fill(tmp, sizeof tmp);
    if (n <= 0) return NO;
    [_buf appendBytes:tmp length:(NSUInteger)n];
    return YES;
}
- (NSData *)readLine:(NSUInteger)max {
    NSUInteger scan = _pos;
    for (;;) {
        const uint8_t *b = _buf.bytes;
        for (NSUInteger i = scan; i < _buf.length; i++) {
            if (b[i] == '\n') {
                NSData *line = [_buf subdataWithRange:NSMakeRange(_pos, i + 1 - _pos)];
                _pos = i + 1;
                [self compact];
                return line;
            }
        }
        scan = _buf.length;
        if (_buf.length - _pos > max) return nil;
        if (![self more]) return nil;
    }
}
- (NSData *)readExact:(NSUInteger)n {
    while (_buf.length - _pos < n)
        if (![self more]) return nil;
    NSData *d = [_buf subdataWithRange:NSMakeRange(_pos, n)];
    _pos += n;
    [self compact];
    return d;
}
- (BOOL)relayExact:(NSUInteger)n toFd:(int)fd {
    while (n > 0) {
        if (_buf.length == _pos && ![self more]) return NO;
        NSUInteger k = MIN(n, _buf.length - _pos);
        writeAll(fd, (const uint8_t *)_buf.bytes + _pos, k);
        _pos += k;
        n -= k;
        [self compact];
    }
    return YES;
}
@end

#pragma mark - TLS connection

@interface Conn : NSObject
@property (strong) Reader *reader;
- (BOOL)openHost:(NSString *)host port:(int)port error:(NSString **)error;
- (BOOL)openHost:(NSString *)host port:(int)port tls:(BOOL)tls error:(NSString **)error;
- (BOOL)startTLS:(NSString *)host;   // STARTTLS: switch an open plain connection to TLS
- (BOOL)writeData:(NSData *)d;
- (BOOL)writeString:(NSString *)s;
- (void)close;
@end

@implementation Conn {
    CFReadStreamRef _r;
    CFWriteStreamRef _w;
}
- (BOOL)openHost:(NSString *)host port:(int)port error:(NSString **)error {
    return [self openHost:host port:port tls:YES error:error];
}
- (BOOL)startTLS:(NSString *)host {
    // Setting these on an open stream starts the TLS handshake; the certificate is checked against host.
    return CFReadStreamSetProperty(_r, kCFStreamPropertySocketSecurityLevel, kCFStreamSocketSecurityLevelNegotiatedSSL) &&
           CFReadStreamSetProperty(_r, kCFStreamPropertySSLSettings, (__bridge CFDictionaryRef)@{(id)kCFStreamSSLPeerName: host});
}
- (BOOL)openHost:(NSString *)host port:(int)port tls:(BOOL)tls error:(NSString **)error {
    CFStreamCreatePairWithSocketToHost(NULL, (__bridge CFStringRef)host, (UInt32)port, &_r, &_w);
    if (!_r || !_w) { *error = @"could not create a connection"; return NO; }
    if (tls) {
        CFReadStreamSetProperty(_r, kCFStreamPropertySocketSecurityLevel, kCFStreamSocketSecurityLevelNegotiatedSSL);
        CFReadStreamSetProperty(_r, kCFStreamPropertySSLSettings, (__bridge CFDictionaryRef)@{(id)kCFStreamSSLPeerName: host});
    }
    if (!CFReadStreamOpen(_r) || !CFWriteStreamOpen(_w)) { *error = [NSString stringWithFormat:@"could not connect to %@", host]; return NO; }
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:25];
    while (CFReadStreamGetStatus(_r) == kCFStreamStatusOpening || CFWriteStreamGetStatus(_w) == kCFStreamStatusOpening) {
        if (deadline.timeIntervalSinceNow < 0) { *error = [NSString stringWithFormat:@"timed out connecting to %@", host]; return NO; }
        usleep(10000);
    }
    if (CFReadStreamGetStatus(_r) == kCFStreamStatusError) {
        NSError *e = CFBridgingRelease(CFReadStreamCopyError(_r));
        *error = [NSString stringWithFormat:@"could not connect to %@: %@", host, e.localizedDescription];
        return NO;
    }
    CFReadStreamRef r = _r;
    self.reader = [[Reader alloc] initWithFill:^NSInteger(uint8_t *buf, NSUInteger cap) {
        return CFReadStreamRead(r, buf, (CFIndex)cap);
    }];
    return YES;
}
- (BOOL)writeData:(NSData *)d {
    const uint8_t *p = d.bytes;
    NSUInteger n = d.length;
    while (n > 0) {
        CFIndex w = CFWriteStreamWrite(_w, p, (CFIndex)n);
        if (w <= 0) return NO;
        p += w;
        n -= (NSUInteger)w;
    }
    return YES;
}
- (BOOL)writeString:(NSString *)s { return [self writeData:[s dataUsingEncoding:NSUTF8StringEncoding]]; }
- (void)close {
    if (_r) { CFReadStreamClose(_r); CFRelease(_r); _r = NULL; }
    if (_w) { CFWriteStreamClose(_w); CFRelease(_w); _w = NULL; }
}
- (void)dealloc { [self close]; }
@end

#pragma mark - IMAP basics

static NSString *lineString(NSData *d) {
    NSString *s = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding]
               ?: [[NSString alloc] initWithData:d encoding:NSISOLatin1StringEncoding];
    return [s stringByTrimmingCharactersInSet:[NSCharacterSet newlineCharacterSet]];
}

// If the line ends with an IMAP literal marker ({n}, {n+} or ~{n} right before CRLF/LF), return n.
static long trailingLiteral(NSData *line, BOOL *nonSync, BOOL *binary) {
    const uint8_t *b = line.bytes;
    long n = (long)line.length;
    if (nonSync) *nonSync = NO;
    if (binary) *binary = NO;
    if (n >= 1 && b[n - 1] == '\n') n--;
    if (n >= 1 && b[n - 1] == '\r') n--;
    if (n < 3 || b[n - 1] != '}') return -1;
    long i = n - 2;
    BOOL plus = NO;
    if (b[i] == '+') { plus = YES; i--; }
    long end = i;
    while (i >= 0 && b[i] >= '0' && b[i] <= '9') i--;
    if (i == end || i < 0 || b[i] != '{' || end - i > 10) return -1;
    long v = 0;
    for (long k = i + 1; k <= end; k++) v = v * 10 + (b[k] - '0');
    if (nonSync) *nonSync = plus;
    if (binary && i >= 1 && b[i - 1] == '~') *binary = YES;
    return v;
}

static NSString *quoteIMAP(NSString *s) {
    NSString *e = [[s stringByReplacingOccurrencesOfString:@"\\" withString:@"\\\\"] stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""];
    return [NSString stringWithFormat:@"\"%@\"", e];
}

static BOOL plainASCII(NSString *s) {
    for (NSUInteger i = 0; i < s.length; i++) {
        unichar c = [s characterAtIndex:i];
        if (c < 0x20 || c > 0x7e) return NO;
    }
    return YES;
}

// Runs one command and collects untagged lines (with literals inlined) until the tagged reply.
static BOOL runCommand(Conn *c, NSString *tag, NSString *cmd, NSMutableArray<NSString *> *lines, NSString **status) {
    if (![c writeString:[NSString stringWithFormat:@"%@ %@\r\n", tag, cmd]]) { *status = @"connection lost"; return NO; }
    NSString *prefix = [tag stringByAppendingString:@" "];
    for (;;) {
        NSData *l = [c.reader readLine:(16 << 20)];
        if (!l) { *status = @"connection lost"; return NO; }
        NSMutableData *full = [l mutableCopy];
        long lit;
        while ((lit = trailingLiteral(full, NULL, NULL)) >= 0) {
            NSData *body = [c.reader readExact:(NSUInteger)lit];
            NSData *rest = [c.reader readLine:(16 << 20)];
            if (!body || !rest) { *status = @"connection lost"; return NO; }
            [full appendData:body];
            [full appendData:rest];
        }
        NSString *s = lineString(full);
        if ([s hasPrefix:@"+"]) {           // server wants more (e.g. AUTHENTICATE without SASL-IR): abort
            [c writeString:@"*\r\n"];
            continue;
        }
        if ([s hasPrefix:prefix]) {
            NSString *rest = [s substringFromIndex:prefix.length];
            *status = rest;
            return [rest.uppercaseString hasPrefix:@"OK"];
        }
        [lines addObject:s];
    }
}

static Conn *signInAs(NSDictionary *acct, NSString *user, NSString **error) {
    Conn *c = [Conn new];
    if (![c openHost:acct[@"host"] port:[acct[@"port"] intValue] ?: 993 error:error]) return nil;
    NSData *g = [c.reader readLine:65536];
    if (!g) { *error = [NSString stringWithFormat:@"no answer from %@ (network or TLS problem)", acct[@"host"]]; return nil; }
    NSString *gs = lineString(g);
    if (![gs hasPrefix:@"* OK"]) { *error = [NSString stringWithFormat:@"unexpected greeting from server: %@", gs]; return nil; }
    NSString *pw = acct[@"password"];
    NSString *cmd;
    if (plainASCII(pw) && plainASCII(user)) {
        cmd = [NSString stringWithFormat:@"LOGIN %@ %@", quoteIMAP(user), quoteIMAP(pw)];
    } else {
        NSMutableData *d = [NSMutableData dataWithLength:1];
        [d appendData:[user dataUsingEncoding:NSUTF8StringEncoding]];
        [d increaseLengthBy:1];
        [d appendData:[pw dataUsingEncoding:NSUTF8StringEncoding]];
        cmd = [@"AUTHENTICATE PLAIN " stringByAppendingString:[d base64EncodedStringWithOptions:0]];
    }
    NSString *st = nil;
    if (!runCommand(c, @"V1", cmd, [NSMutableArray new], &st)) {
        *error = [NSString stringWithFormat:@"sign-in failed: %@", st];
        return nil;
    }
    return c;
}

static Conn *signIn(NSDictionary *acct, NSString **error) {
    return signInAs(acct, acct[@"user"] ?: acct[@"email"], error);
}

// Modified UTF-7 (IMAP mailbox names) -> NSString
static NSString *mutf7Decode(NSString *s) {
    NSMutableString *out = [NSMutableString new];
    NSUInteger i = 0;
    while (i < s.length) {
        unichar c = [s characterAtIndex:i];
        if (c != '&') { [out appendFormat:@"%C", c]; i++; continue; }
        NSRange end = [s rangeOfString:@"-" options:0 range:NSMakeRange(i, s.length - i)];
        if (end.location == NSNotFound) { [out appendString:[s substringFromIndex:i]]; break; }
        NSString *b = [s substringWithRange:NSMakeRange(i + 1, end.location - i - 1)];
        if (!b.length) [out appendString:@"&"];
        else {
            NSString *t = [b stringByReplacingOccurrencesOfString:@"," withString:@"/"];
            while (t.length % 4) t = [t stringByAppendingString:@"="];
            NSData *d = [[NSData alloc] initWithBase64EncodedString:t options:0];
            NSString *u = d ? [[NSString alloc] initWithData:d encoding:NSUTF16BigEndianStringEncoding] : nil;
            [out appendString:u ?: b];
        }
        i = end.location + 1;
    }
    return out;
}

#pragma mark - read-only proxy

static NSSet *AllowedCommands(void) {
    static NSSet *s;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s = [NSSet setWithArray:@[@"CAPABILITY", @"NOOP", @"LOGOUT", @"ID", @"NAMESPACE", @"ENABLE", @"LIST", @"LSUB",
                                  @"XLIST", @"STATUS", @"EXAMINE", @"CLOSE", @"UNSELECT", @"CHECK", @"SEARCH", @"FETCH",
                                  @"SORT", @"THREAD", @"GETQUOTA", @"GETQUOTAROOT", @"GETMETADATA"]];
    });
    return s;
}
static NSSet *AllowedUIDCommands(void) {
    static NSSet *s;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ s = [NSSet setWithArray:@[@"FETCH", @"SEARCH", @"SORT", @"THREAD"]]; });
    return s;
}

// A segment (one line of a command) must end in CRLF and contain no other CR, LF or NUL: otherwise a
// server that splits on bare LF could see a second, unchecked command.
static BOOL cleanSegment(NSData *seg) {
    const uint8_t *b = seg.bytes;
    NSUInteger n = seg.length;
    if (n < 2 || b[n - 1] != '\n' || b[n - 2] != '\r') return NO;
    for (NSUInteger i = 0; i < n - 2; i++)
        if (b[i] == '\r' || b[i] == '\n' || b[i] == 0) return NO;
    return YES;
}

static NSString *checkLiteral(NSData *seg, long *lit) {
    BOOL ns = NO, bin = NO;
    *lit = trailingLiteral(seg, &ns, &bin);
    if (*lit >= 0 && (ns || bin)) return @"non-synchronizing and binary literals are not supported";
    if (*lit > (1 << 20)) return @"literal too large";
    return nil;
}

// First line of a client command. Returns nil if allowed, else the reason; *tag is set when parseable.
static NSString *checkFirstSegment(NSData *seg, NSString **tag, long *lit) {
    *tag = nil;
    *lit = -1;
    NSString *line = [[NSString alloc] initWithData:seg encoding:NSISOLatin1StringEncoding];
    NSArray *parts = [[line stringByTrimmingCharactersInSet:[NSCharacterSet newlineCharacterSet]] componentsSeparatedByString:@" "];
    NSString *t = parts.firstObject;
    static NSCharacterSet *notTag;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        notTag = [[NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789."] invertedSet];
    });
    if (t.length && t.length <= 32 && [t rangeOfCharacterFromSet:notTag].location == NSNotFound) *tag = t;
    if (!cleanSegment(seg)) return @"malformed command line";
    if (!*tag) return @"malformed tag";
    if (parts.count < 2) return @"missing command";
    NSString *cmd = [parts[1] uppercaseString];
    if ([cmd isEqualToString:@"UID"]) {
        NSString *sub = parts.count > 2 ? [parts[2] uppercaseString] : @"";
        if (![AllowedUIDCommands() containsObject:sub])
            return [NSString stringWithFormat:@"UID %@ is not allowed: Admin Helper has read-only mail access", sub];
    } else if (![AllowedCommands() containsObject:cmd]) {
        return [NSString stringWithFormat:@"%@ is not allowed: Admin Helper has read-only mail access", cmd];
    }
    return checkLiteral(seg, lit);
}

@interface ProxyState : NSObject
- (void)begin:(NSString *)tag;
- (void)serverLine:(NSString *)s;
- (BOOL)waitContinuation;   // YES = server said "+", NO = command already finished
- (void)waitDone;
@end

@implementation ProxyState {
    NSCondition *_c;
    NSString *_tag;
    BOOL _cont, _done;
}
- (instancetype)init { if ((self = [super init])) _c = [NSCondition new]; return self; }
- (void)begin:(NSString *)tag {
    [_c lock]; _tag = tag; _cont = NO; _done = NO; [_c unlock];
}
- (void)serverLine:(NSString *)s {
    [_c lock];
    if ([s hasPrefix:@"+"]) { if (_tag && !_done) _cont = YES; }
    else if (_tag && [s hasPrefix:[_tag stringByAppendingString:@" "]]) _done = YES;
    [_c broadcast];
    [_c unlock];
}
- (BOOL)waitContinuation {
    [_c lock];
    while (!_cont && !_done) [_c wait];
    BOOL r = !_done;
    _cont = NO;
    [_c unlock];
    return r;
}
- (void)waitDone {
    [_c lock];
    while (!_done) [_c wait];
    [_c unlock];
}
@end

static NSObject *OutLock;

static void serverLoop(Conn *c, ProxyState *st) {
    for (;;) {
        NSData *line = [c.reader readLine:(64 << 20)];
        if (!line) _exit(0);
        @synchronized (OutLock) {
            writeAll(1, line.bytes, line.length);
            NSData *cur = line;
            long lit;
            while ((lit = trailingLiteral(cur, NULL, NULL)) >= 0) {   // literal data is never inspected
                if (![c.reader relayExact:(NSUInteger)lit toFd:1]) _exit(0);
                cur = [c.reader readLine:(64 << 20)];
                if (!cur) _exit(0);
                writeAll(1, cur.bytes, cur.length);
            }
        }
        [st serverLine:lineString(line)];
    }
}

static void reject(NSString *tag, NSString *reason) {
    @synchronized (OutLock) {
        say(tag ? [NSString stringWithFormat:@"%@ NO Mail Vault: %@\r\n", tag, reason]
                : [NSString stringWithFormat:@"* BAD Mail Vault: %@\r\n", reason]);
    }
}

static int runProxy(NSString *account) {
    if (![policyLevel(@"mail.read") isEqualToString:@"allow"]) {
        NSString *m = [@"Reading mail is turned off. " stringByAppendingString:kPolicyHint];
        say([NSString stringWithFormat:@"* BYE Mail Vault: %@\r\n", m]);
        complain(m);
        return 5;
    }
    NSString *e = nil;
    NSDictionary *acct = loadAccount(account, &e);
    Conn *c = acct ? signIn(acct, &e) : nil;
    if (!c) {
        say([NSString stringWithFormat:@"* BYE Mail Vault: %@\r\n", e]);
        complain(e);
        return 1;
    }
    OutLock = [NSObject new];
    say([NSString stringWithFormat:@"* PREAUTH Mail Vault: signed in as %@, read-only\r\n", acct[@"email"]]);
    ProxyState *st = [ProxyState new];
    [NSThread detachNewThreadWithBlock:^{ serverLoop(c, st); }];
    Reader *in = [[Reader alloc] initWithFill:^NSInteger(uint8_t *buf, NSUInteger cap) {
        ssize_t n;
        do { n = read(0, buf, cap); } while (n < 0 && errno == EINTR);
        return n;
    }];
    for (;;) {
        NSData *seg = [in readLine:(1 << 20)];
        if (!seg) { [c writeString:@"VZ LOGOUT\r\n"]; usleep(200000); _exit(0); }
        NSString *tag = nil;
        long lit = -1;
        NSString *why = checkFirstSegment(seg, &tag, &lit);
        if (why) { reject(tag, why); continue; }
        [st begin:tag];
        if (![c writeData:seg]) _exit(0);
        BOOL finished = NO;
        while (lit >= 0) {
            if (![st waitContinuation]) { finished = YES; break; }   // server refused the command
            NSData *data = [in readExact:(NSUInteger)lit];
            if (!data || ![c writeData:data]) _exit(0);
            seg = [in readLine:(1 << 20)];
            if (!seg) _exit(0);
            if (!cleanSegment(seg) || checkLiteral(seg, &lit)) {
                [c writeString:@"\r\n"];   // end this (allowed) command here; drop the rest
                break;
            }
            if (![c writeData:seg]) _exit(0);
        }
        if (!finished) [st waitDone];
    }
}

#pragma mark - drafts

static NSString *encodeWords(NSString *s) {
    if (plainASCII(s)) return s;
    NSMutableArray *words = [NSMutableArray new];
    __block NSMutableString *chunk = [NSMutableString new];
    void (^flush)(void) = ^{
        if (!chunk.length) return;
        NSString *b = [[chunk dataUsingEncoding:NSUTF8StringEncoding] base64EncodedStringWithOptions:0];
        [words addObject:[NSString stringWithFormat:@"=?UTF-8?B?%@?=", b]];
        chunk = [NSMutableString new];
    };
    [s enumerateSubstringsInRange:NSMakeRange(0, s.length) options:NSStringEnumerationByComposedCharacterSequences
                       usingBlock:^(NSString *ch, NSRange r, NSRange er, BOOL *stop) {
        if ([chunk stringByAppendingString:ch].UTF8String && strlen([chunk stringByAppendingString:ch].UTF8String) > 42) flush();
        [chunk appendString:ch];
    }];
    flush();
    return [words componentsJoinedByString:@"\r\n "];
}

static NSArray<NSString *> *splitAddresses(NSString *raw) {
    NSMutableArray *out = [NSMutableArray new];
    NSMutableString *cur = [NSMutableString new];
    BOOL inQuote = NO;
    int angle = 0;
    for (NSUInteger i = 0; i < raw.length; i++) {
        unichar c = [raw characterAtIndex:i];
        if (c == '"') inQuote = !inQuote;
        if (!inQuote && c == '<') angle++;
        if (!inQuote && c == '>' && angle) angle--;
        if (!inQuote && !angle && (c == ',' || c == ';')) {
            [out addObject:cur]; cur = [NSMutableString new]; continue;
        }
        [cur appendFormat:@"%C", c];
    }
    [out addObject:cur];
    NSMutableArray *clean = [NSMutableArray new];
    for (NSString *p in out) {
        NSString *t = [p stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (t.length) [clean addObject:t];
    }
    return clean;
}

static NSString *formatAddresses(NSString *raw, NSString *field, NSString **problem) {
    if ([raw rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:@"\r\n"]].location != NSNotFound) {
        *problem = [NSString stringWithFormat:@"%@ contains a line break", field];
        return nil;
    }
    NSMutableArray *out = [NSMutableArray new];
    NSRegularExpression *named = [NSRegularExpression regularExpressionWithPattern:@"^(.*?)\\s*<([^<>\\s]+)>$" options:0 error:nil];
    for (NSString *part in splitAddresses(raw)) {
        NSString *name = @"", *addr = part;
        NSTextCheckingResult *m = [named firstMatchInString:part options:0 range:NSMakeRange(0, part.length)];
        if (m) {
            name = [[part substringWithRange:[m rangeAtIndex:1]] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@" \"'"]];
            addr = [part substringWithRange:[m rangeAtIndex:2]];
        }
        if (!validEmail(addr)) { *problem = [NSString stringWithFormat:@"'%@' in %@ is not a valid email address", part, field]; return nil; }
        if (!name.length) [out addObject:addr];
        else if (plainASCII(name)) [out addObject:[NSString stringWithFormat:@"%@ <%@>", quoteIMAP(name), addr]];
        else [out addObject:[NSString stringWithFormat:@"%@ <%@>", encodeWords(name), addr]];
    }
    return [out componentsJoinedByString:@",\r\n "];
}

static NSString *msgIds(NSString *raw) {
    NSMutableArray *ok = [NSMutableArray new];
    NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:@"^<[\\x21-\\x3b\\x3d\\x3f-\\x7e]+>$" options:0 error:nil];
    for (NSString *t in [raw componentsSeparatedByCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]])
        if (t.length && t.length < 1000 && [re numberOfMatchesInString:t options:0 range:NSMakeRange(0, t.length)] == 1) [ok addObject:t];
    return [ok componentsJoinedByString:@" "];
}

static NSString *str(id v) { return [v isKindOfClass:[NSString class]] ? v : @""; }

// Builds the exact RFC 5322 message that will be saved. Returns nil and a reason if something is invalid.
static NSData *buildMessage(NSDictionary *acct, NSString *to, NSString *cc, NSString *subject, NSString *body,
                            NSString *inReplyTo, NSString *references, NSString **problem) {
    NSString *toH = formatAddresses(to, @"To", problem);
    if (!toH) return nil;
    if (!toH.length) { *problem = @"Add at least one recipient (To)."; return nil; }
    NSString *ccH = formatAddresses(cc, @"Cc", problem);
    if (!ccH) return nil;
    NSString *subj = [[subject componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]] componentsJoinedByString:@" "];
    NSString *email = acct[@"email"];
    NSString *name = str(acct[@"name"]);
    NSDateFormatter *f = [NSDateFormatter new];
    f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    f.dateFormat = @"EEE, dd MMM yyyy HH:mm:ss Z";
    NSString *domain = [email componentsSeparatedByString:@"@"].lastObject;
    NSMutableString *h = [NSMutableString new];
    [h appendFormat:@"From: %@\r\n", name.length ? [NSString stringWithFormat:@"%@ <%@>", plainASCII(name) ? quoteIMAP(name) : encodeWords(name), email] : email];
    [h appendFormat:@"To: %@\r\n", toH];
    if (ccH.length) [h appendFormat:@"Cc: %@\r\n", ccH];
    [h appendFormat:@"Subject: %@\r\n", encodeWords(subj)];
    [h appendFormat:@"Date: %@\r\n", [f stringFromDate:[NSDate date]]];
    [h appendFormat:@"Message-ID: <%@@%@>\r\n", [NSUUID UUID].UUIDString.lowercaseString, domain];
    NSString *irt = msgIds(inReplyTo), *refs = msgIds(references);
    if (irt.length) [h appendFormat:@"In-Reply-To: %@\r\n", [irt componentsSeparatedByString:@" "].firstObject];
    if (refs.length) [h appendFormat:@"References: %@\r\n", refs];
    // text/plain (exactly what the user approved) plus an HTML copy of the same text so mail apps show it in a common font
    NSString *boundary = [@"=_av_" stringByAppendingString:[[NSUUID UUID].UUIDString stringByReplacingOccurrencesOfString:@"-" withString:@""]];
    [h appendFormat:@"MIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"%@\"\r\n\r\n", boundary];
    NSString *b = [[body stringByReplacingOccurrencesOfString:@"\r\n" withString:@"\n"] stringByReplacingOccurrencesOfString:@"\r" withString:@"\n"];
    NSMutableString *esc = [b mutableCopy];
    [esc replaceOccurrencesOfString:@"&" withString:@"&amp;" options:0 range:NSMakeRange(0, esc.length)];
    [esc replaceOccurrencesOfString:@"<" withString:@"&lt;" options:0 range:NSMakeRange(0, esc.length)];
    [esc replaceOccurrencesOfString:@">" withString:@"&gt;" options:0 range:NSMakeRange(0, esc.length)];
    [esc replaceOccurrencesOfString:@"\n" withString:@"<br>\n" options:0 range:NSMakeRange(0, esc.length)];
    NSString *htmlDoc = [NSString stringWithFormat:@"<html><body><div style=\"font-family: %@; font-size: 12pt;\">%@</div></body></html>", kLocalMailFont, esc];
    NSString *plainCRLF = [b stringByReplacingOccurrencesOfString:@"\n" withString:@"\r\n"];
    NSString *htmlCRLF = [htmlDoc stringByReplacingOccurrencesOfString:@"\n" withString:@"\r\n"];
    NSDataBase64EncodingOptions o64 = NSDataBase64Encoding76CharacterLineLength | NSDataBase64EncodingEndLineWithCarriageReturn | NSDataBase64EncodingEndLineWithLineFeed;
    NSMutableString *bodyOut = [NSMutableString new];
    [bodyOut appendFormat:@"--%@\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n%@\r\n", boundary,
        [[plainCRLF dataUsingEncoding:NSUTF8StringEncoding] base64EncodedStringWithOptions:o64]];
    [bodyOut appendFormat:@"--%@\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n%@\r\n--%@--\r\n", boundary,
        [[htmlCRLF dataUsingEncoding:NSUTF8StringEncoding] base64EncodedStringWithOptions:o64], boundary];
    NSMutableData *d = [[h dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
    [d appendData:[bodyOut dataUsingEncoding:NSASCIIStringEncoding]];
    return d;
}

static NSString *findFolder(Conn *c, NSString *specialUse, NSArray *names, NSString **error) {
    NSMutableArray *lines = [NSMutableArray new];
    NSString *st = nil;
    if (!runCommand(c, @"V2", @"LIST \"\" \"*\"", lines, &st)) { *error = [@"could not list folders: " stringByAppendingString:st ?: @""]; return nil; }
    NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:@"^\\* (?:X?LIST) \\(([^)]*)\\) (?:\"(?:[^\"\\\\]|\\\\.)*\"|NIL) (.+)$" options:NSRegularExpressionCaseInsensitive error:nil];
    NSString *fallback = nil;
    for (NSString *l in lines) {
        NSTextCheckingResult *m = [re firstMatchInString:l options:0 range:NSMakeRange(0, l.length)];
        if (!m) continue;
        NSString *flags = [[l substringWithRange:[m rangeAtIndex:1]] lowercaseString];
        NSString *name = [l substringWithRange:[m rangeAtIndex:2]];
        if ([name hasPrefix:@"\""] && [name hasSuffix:@"\""] && name.length >= 2)
            name = [[[name substringWithRange:NSMakeRange(1, name.length - 2)] stringByReplacingOccurrencesOfString:@"\\\"" withString:@"\""] stringByReplacingOccurrencesOfString:@"\\\\" withString:@"\\"];
        if ([flags containsString:@"\\noselect"]) continue;
        if ([flags containsString:specialUse]) return name;
        if (!fallback && [names containsObject:mutf7Decode(name).lowercaseString]) fallback = name;
    }
    if (!fallback) *error = [NSString stringWithFormat:@"could not find the %@ folder", [specialUse substringFromIndex:1]];
    return fallback;
}

static NSArray *LocalFolderNames(NSString *key) {
    id d = [NSJSONSerialization JSONObjectWithData:[kLocalFolderNamesJSON dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    id l = [d isKindOfClass:[NSDictionary class]] ? d[key] : nil;
    return [l isKindOfClass:[NSArray class]] ? l : @[];
}
static NSArray *DraftNames(void) {
    return [LocalFolderNames(@"drafts") arrayByAddingObjectsFromArray:@[@"drafts", @"[gmail]/drafts", @"[google mail]/drafts", @"inbox.drafts", @"inbox/drafts", @"draft"]];
}
static NSArray *SentNames(void) {
    return [LocalFolderNames(@"sent") arrayByAddingObjectsFromArray:@[@"sent", @"sent items", @"sent messages", @"[gmail]/sent mail", @"[google mail]/sent mail", @"inbox.sent", @"inbox/sent"]];
}

// Saves msg into the account's Drafts folder (sent == NO) or, after sending, a copy into Sent.
static BOOL appendTo(NSDictionary *acct, NSData *msg, BOOL sent, NSString **folder, NSString **error) {
    Conn *c = signIn(acct, error);
    if (!c) return NO;
    NSString *box = sent ? findFolder(c, @"\\sent", SentNames(), error) : findFolder(c, @"\\drafts", DraftNames(), error);
    if (!box) return NO;
    NSString *head = [NSString stringWithFormat:@"V3 APPEND %@ (%@) {%lu}\r\n", quoteIMAP(box), sent ? @"\\Seen" : @"\\Draft \\Seen",
                      (unsigned long)msg.length];
    if (![c writeString:head]) { *error = @"connection lost"; return NO; }
    for (;;) {
        NSData *l = [c.reader readLine:65536];
        if (!l) { *error = @"connection lost"; return NO; }
        NSString *s = lineString(l);
        if ([s hasPrefix:@"+"]) break;
        if ([s hasPrefix:@"V3 "]) { *error = [@"server refused the draft: " stringByAppendingString:[s substringFromIndex:3]]; return NO; }
    }
    NSMutableData *m = [msg mutableCopy];
    [m appendBytes:"\r\n" length:2];
    if (![c writeData:m]) { *error = @"connection lost"; return NO; }
    for (;;) {
        NSData *l = [c.reader readLine:65536];
        if (!l) { *error = @"connection lost"; return NO; }
        NSString *s = lineString(l);
        if ([s hasPrefix:@"V3 "]) {
            NSString *rest = [s substringFromIndex:3];
            if (![rest.uppercaseString hasPrefix:@"OK"]) { *error = [@"server refused the draft: " stringByAppendingString:rest]; return NO; }
            break;
        }
    }
    [c writeString:@"V4 LOGOUT\r\n"];
    *folder = mutf7Decode(box);
    return YES;
}

#pragma mark - sending (SMTP), only reached from the approval window

// Bare addresses (for the SMTP envelope) from a To/Cc field; nil and a reason if one is invalid.
static NSArray<NSString *> *bareAddresses(NSString *raw, NSString **problem) {
    NSMutableArray *out = [NSMutableArray new];
    NSRegularExpression *named = [NSRegularExpression regularExpressionWithPattern:@"^(.*?)\\s*<([^<>\\s]+)>$" options:0 error:nil];
    for (NSString *part in splitAddresses(raw)) {
        NSTextCheckingResult *m = [named firstMatchInString:part options:0 range:NSMakeRange(0, part.length)];
        NSString *addr = m ? [part substringWithRange:[m rangeAtIndex:2]] : part;
        if (!validEmail(addr)) { *problem = [NSString stringWithFormat:@"'%@' is not a valid email address", part]; return nil; }
        [out addObject:addr];
    }
    return out;
}

// SMTP "DATA": lines starting with a dot get a second one, and the message ends with CRLF.CRLF.
static NSData *dotStuffed(NSData *msg) {
    NSString *s = [[NSString alloc] initWithData:msg encoding:NSUTF8StringEncoding] ?: @"";
    NSMutableArray *lines = [[s componentsSeparatedByString:@"\r\n"] mutableCopy];
    if ([lines.lastObject length] == 0) [lines removeLastObject];
    NSMutableString *out = [NSMutableString new];
    for (NSString *l in lines) [out appendFormat:@"%@%@\r\n", [l hasPrefix:@"."] ? @"." : @"", l];
    [out appendString:@".\r\n"];
    return [out dataUsingEncoding:NSUTF8StringEncoding];
}

// One SMTP reply (possibly multi-line); returns the code, -1 on a broken connection.
static int smtpReply(Conn *c, NSString **text) {
    NSMutableArray *lines = [NSMutableArray new];
    for (;;) {
        NSData *l = [c.reader readLine:8192];
        if (!l) { *text = @"connection lost"; return -1; }
        NSString *s = lineString(l);
        [lines addObject:s];
        if (s.length < 4 || [s characterAtIndex:3] != '-') break;
    }
    *text = [lines componentsJoinedByString:@" / "];
    NSString *last = lines.lastObject;
    return last.length >= 3 ? [[last substringToIndex:3] intValue] : -1;
}
static int smtpCmd(Conn *c, NSString *cmd, NSString **text) {
    if (![c writeString:[cmd stringByAppendingString:@"\r\n"]]) { *text = @"connection lost"; return -1; }
    return smtpReply(c, text);
}

// Connects to the provider's outgoing server and greets it (TLS from the start, or STARTTLS).
static Conn *smtpConnect(NSDictionary *prov, NSString **caps, NSString **error) {
    NSString *host = prov[@"smtp"], *t = nil;
    BOOL starttls = [prov[@"starttls"] boolValue];
    Conn *c = [Conn new];
    if (![c openHost:host port:[prov[@"smtpPort"] intValue] tls:!starttls error:error]) return nil;
    if (smtpReply(c, &t) != 220) { *error = [NSString stringWithFormat:@"%@ did not greet: %@", host, t]; return nil; }
    if (smtpCmd(c, @"EHLO [127.0.0.1]", &t) != 250) { *error = [@"EHLO refused: " stringByAppendingString:t]; return nil; }
    if (starttls) {
        if (smtpCmd(c, @"STARTTLS", &t) != 220) { *error = [@"STARTTLS refused: " stringByAppendingString:t]; return nil; }
        if (![c startTLS:host]) { *error = @"could not start TLS"; return nil; }
        if (smtpCmd(c, @"EHLO [127.0.0.1]", &t) != 250) { *error = [@"EHLO after STARTTLS failed (TLS problem?): " stringByAppendingString:t]; return nil; }
    }
    *caps = t;
    return c;
}

static BOOL smtpSend(NSDictionary *acct, NSArray<NSString *> *rcpts, NSData *msg, NSString **error) {
    NSDictionary *prov = Providers()[str(acct[@"provider"])];
    if (!prov[@"smtp"]) { *error = @"Sending is not set up for this provider."; return NO; }
    if (!rcpts.count) { *error = @"No recipients."; return NO; }
    NSString *caps = nil, *t = nil;
    Conn *c = smtpConnect(prov, &caps, error);
    if (!c) return NO;
    NSData *user = [str(acct[@"user"] ?: acct[@"email"]) dataUsingEncoding:NSUTF8StringEncoding];
    NSData *pw = [str(acct[@"password"]) dataUsingEncoding:NSUTF8StringEncoding];
    NSString *authLine = @"";
    for (NSString *l in [caps componentsSeparatedByString:@" / "])
        if ([[l uppercaseString] containsString:@"AUTH "]) authLine = [l uppercaseString];
    int code;
    if ([authLine containsString:@" PLAIN"] || ![authLine containsString:@" LOGIN"]) {
        NSMutableData *d = [NSMutableData dataWithLength:1];
        [d appendData:user];
        [d increaseLengthBy:1];
        [d appendData:pw];
        code = smtpCmd(c, [@"AUTH PLAIN " stringByAppendingString:[d base64EncodedStringWithOptions:0]], &t);
    } else {   // some servers offer only LOGIN: username and password each after a 334 prompt
        code = smtpCmd(c, @"AUTH LOGIN", &t);
        if (code == 334) code = smtpCmd(c, [user base64EncodedStringWithOptions:0], &t);
        if (code == 334) code = smtpCmd(c, [pw base64EncodedStringWithOptions:0], &t);
    }
    if (code != 235) { *error = [@"The mail server refused the sign-in: " stringByAppendingString:t]; return NO; }
    if (smtpCmd(c, [NSString stringWithFormat:@"MAIL FROM:<%@>", acct[@"email"]], &t) != 250) { *error = [@"Sender refused: " stringByAppendingString:t]; return NO; }
    for (NSString *r in rcpts) {
        code = smtpCmd(c, [NSString stringWithFormat:@"RCPT TO:<%@>", r], &t);
        if (code != 250 && code != 251) { *error = [NSString stringWithFormat:@"Recipient %@ refused: %@", r, t]; smtpCmd(c, @"QUIT", &t); return NO; }
    }
    if (smtpCmd(c, @"DATA", &t) != 354) { *error = [@"The server refused the message: " stringByAppendingString:t]; return NO; }
    if (![c writeData:dotStuffed(msg)]) { *error = @"connection lost while sending"; return NO; }
    code = smtpReply(c, &t);
    if (code != 250) { *error = [@"The server did not accept the message: " stringByAppendingString:t]; return NO; }
    smtpCmd(c, @"QUIT", &t);
    return YES;
}

#pragma mark - UI helpers

static NSTextField *label(NSString *s, CGFloat size, BOOL bold, NSColor *color) {
    NSTextField *t = [NSTextField wrappingLabelWithString:s ?: @""];
    t.font = bold ? [NSFont boldSystemFontOfSize:size] : [NSFont systemFontOfSize:size];
    if (color) t.textColor = color;
    t.selectable = YES;
    return t;
}
static NSTextField *field(NSString *s, NSString *placeholder) {
    NSTextField *t = [NSTextField textFieldWithString:s ?: @""];
    t.placeholderString = placeholder;
    [t.widthAnchor constraintGreaterThanOrEqualToConstant:380].active = YES;
    return t;
}

static void installMenu(void) {
    NSMenu *bar = [NSMenu new];
    NSMenuItem *appItem = [NSMenuItem new];
    NSMenu *app = [NSMenu new];
    [app addItemWithTitle:@"Quit" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = app;
    [bar addItem:appItem];
    NSMenuItem *editItem = [NSMenuItem new];
    NSMenu *edit = [[NSMenu alloc] initWithTitle:@"Edit"];
    [edit addItemWithTitle:@"Undo" action:NSSelectorFromString(@"undo:") keyEquivalent:@"z"];
    [edit addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = edit;
    [bar addItem:editItem];
    NSApp.mainMenu = bar;
}

static NSWindow *makeWindow(NSString *title, NSStackView *content, CGFloat width) {
    NSWindow *w = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, width, 300)
                                              styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                                                backing:NSBackingStoreBuffered defer:NO];
    w.title = title;
    w.releasedWhenClosed = NO;
    content.orientation = NSUserInterfaceLayoutOrientationVertical;
    content.alignment = NSLayoutAttributeLeading;
    content.spacing = 10;
    content.edgeInsets = NSEdgeInsetsMake(18, 20, 18, 20);
    content.translatesAutoresizingMaskIntoConstraints = NO;
    NSView *root = [NSView new];
    [root addSubview:content];
    [NSLayoutConstraint activateConstraints:@[
        [content.leadingAnchor constraintEqualToAnchor:root.leadingAnchor],
        [content.trailingAnchor constraintEqualToAnchor:root.trailingAnchor],
        [content.topAnchor constraintEqualToAnchor:root.topAnchor],
        [content.bottomAnchor constraintEqualToAnchor:root.bottomAnchor],
        [root.widthAnchor constraintGreaterThanOrEqualToConstant:width],
    ]];
    w.contentView = root;
    return w;
}

static void present(NSWindow *w) {
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    installMenu();
    w.level = NSFloatingWindowLevel;
    [w center];
    [w makeKeyAndOrderFront:nil];
    [w orderFrontRegardless];
    [NSApp activateIgnoringOtherApps:YES];
}

static void renderPNG(NSWindow *w, NSString *path) {
    NSView *v = w.contentView;
    [v layoutSubtreeIfNeeded];
    NSSize fit = v.fittingSize;
    [w setContentSize:NSMakeSize(MAX(fit.width, 560), MAX(fit.height, 200))];
    [v layoutSubtreeIfNeeded];
    [v displayIfNeeded];
    NSBitmapImageRep *rep = [v bitmapImageRepForCachingDisplayInRect:v.bounds];
    [v cacheDisplayInRect:v.bounds toBitmapImageRep:rep];
    [[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:path atomically:YES];
}

#pragma mark - draft approval window

@interface DraftUI : NSObject <NSWindowDelegate>
@property (strong) NSWindow *win;
@property (strong) NSDictionary *acct, *input;
@property (strong) NSTextField *to, *cc, *subject, *status;
@property (strong) NSTextView *body;
@property (strong) NSButton *save, *cancel;
@property BOOL busy;
@property BOOL send;   // NO: save to Drafts · YES: send the mail
@end

@implementation DraftUI
- (NSWindow *)build {
    NSStackView *s = [NSStackView new];
    if (self.send) {
        [s addArrangedSubview:label(@"Admin Helper wants to SEND this email", 15, YES, NSColor.systemRedColor)];
        [s addArrangedSubview:label([NSString stringWithFormat:@"It is sent from %@ only if you click Send and confirm with Touch ID or your Mac password. Check the recipients and the text; you can edit them here first.", self.acct[@"email"]], 12, NO, NSColor.secondaryLabelColor)];
    } else {
        [s addArrangedSubview:label(@"Admin Helper wants to save this email as a draft", 15, YES, nil)];
        [s addArrangedSubview:label([NSString stringWithFormat:@"It goes into the Drafts folder of %@. Nothing is sent: you send it yourself from your mail app. You can edit it here first.", self.acct[@"email"]], 12, NO, NSColor.secondaryLabelColor)];
    }
    NSString *note = str(self.input[@"note"]);
    if (note.length) [s addArrangedSubview:label([@"Note from Admin Helper: " stringByAppendingString:[note substringToIndex:MIN(note.length, (NSUInteger)300)]], 12, NO, NSColor.secondaryLabelColor)];
    self.to = field(str(self.input[@"to"]), @"recipient@example.com");
    self.cc = field(str(self.input[@"cc"]), @"");
    self.subject = field(str(self.input[@"subject"]), @"");
    NSGridView *g = [NSGridView gridViewWithViews:@[
        @[label(@"From:", 12, NO, NSColor.secondaryLabelColor), label(self.acct[@"email"], 12, NO, nil)],
        @[label(@"To:", 12, NO, NSColor.secondaryLabelColor), self.to],
        @[label(@"Cc:", 12, NO, NSColor.secondaryLabelColor), self.cc],
        @[label(@"Subject:", 12, NO, NSColor.secondaryLabelColor), self.subject],
    ]];
    g.rowSpacing = 6;
    g.columnSpacing = 8;
    [g columnAtIndex:0].xPlacement = NSGridCellPlacementTrailing;
    for (NSInteger i = 0; i < g.numberOfRows; i++) [g rowAtIndex:i].yPlacement = NSGridCellPlacementCenter;
    [s addArrangedSubview:g];
    NSScrollView *sv = [NSScrollView new];
    sv.hasVerticalScroller = YES;
    sv.borderType = NSBezelBorder;
    NSTextView *tv = [[NSTextView alloc] initWithFrame:NSMakeRect(0, 0, 600, 300)];
    tv.minSize = NSMakeSize(0, 300);
    tv.maxSize = NSMakeSize(FLT_MAX, FLT_MAX);
    tv.verticallyResizable = YES;
    tv.horizontallyResizable = NO;
    tv.autoresizingMask = NSViewWidthSizable;
    tv.textContainer.widthTracksTextView = YES;
    tv.font = [NSFont systemFontOfSize:13];
    tv.richText = NO;
    tv.allowsUndo = YES;
    tv.textContainerInset = NSMakeSize(6, 6);
    tv.string = str(self.input[@"body"]);
    sv.documentView = tv;
    self.body = tv;
    [sv.heightAnchor constraintGreaterThanOrEqualToConstant:300].active = YES;
    [s addArrangedSubview:sv];
    [sv.widthAnchor constraintEqualToAnchor:s.widthAnchor constant:-40].active = YES;
    self.status = label(@"", 12, NO, NSColor.secondaryLabelColor);
    self.cancel = [NSButton buttonWithTitle:self.send ? @"Don't Send" : @"Don't Save" target:self action:@selector(decline:)];
    self.cancel.keyEquivalent = @"\e";
    self.save = [NSButton buttonWithTitle:self.send ? @"Send…" : @"Save to Drafts…" target:self action:@selector(approve:)];
    if (!self.send) self.save.keyEquivalent = @"\r";   // sending is never on the Return key
    NSStackView *row = [NSStackView stackViewWithViews:@[self.status, self.cancel, self.save]];
    [self.status setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationHorizontal];
    [s addArrangedSubview:row];
    [row.widthAnchor constraintEqualToAnchor:s.widthAnchor constant:-40].active = YES;
    self.win = makeWindow(self.send ? @"Mail Vault: approve sending" : @"Mail Vault: approve draft", s, 660);
    self.win.delegate = self;
    return self.win;
}
- (void)finish:(NSDictionary *)result code:(int)code {
    sayJSON(result);
    exit(code);
}
- (void)decline:(id)sender {
    if (self.busy) return;
    [self finish:@{@"status": @"declined", @"message": self.send ? @"the user chose not to send this email." : @"the user chose not to save this draft."} code:3];
}
- (BOOL)windowShouldClose:(NSWindow *)w { [self decline:nil]; return NO; }
- (void)approve:(id)sender {
    if (self.busy) return;
    NSString *problem = nil;
    NSData *msg = buildMessage(self.acct, self.to.stringValue, self.cc.stringValue, self.subject.stringValue, self.body.string,
                               str(self.input[@"in_reply_to"]), str(self.input[@"references"]), &problem);
    if (!msg) { self.status.stringValue = problem; return; }
    NSMutableArray *rcpts = [NSMutableArray new];
    if (self.send) {
        NSArray *a = bareAddresses(self.to.stringValue, &problem), *b = a ? bareAddresses(self.cc.stringValue, &problem) : nil;
        if (!a || !b) { self.status.stringValue = problem; return; }
        [rcpts addObjectsFromArray:a];
        [rcpts addObjectsFromArray:b];
    }
    LAContext *ctx = [LAContext new];
    NSError *e = nil;
    if (![ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&e]) {
        self.status.stringValue = [@"Can't confirm it's you: " stringByAppendingString:e.localizedDescription ?: @"no Touch ID or password available"];
        return;
    }
    self.busy = YES;
    self.save.enabled = self.cancel.enabled = NO;
    self.status.stringValue = @"Confirm with Touch ID or your Mac password…";
    NSString *reason = self.send ? [NSString stringWithFormat:@"SEND an email from %@ to %@", self.acct[@"email"], [rcpts componentsJoinedByString:@", "]]
                                 : [NSString stringWithFormat:@"save a draft to %@ (it will not be sent)", self.acct[@"email"]];
    [ctx evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:reason reply:^(BOOL ok, NSError *err) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!ok) {
                self.busy = NO;
                self.save.enabled = self.cancel.enabled = YES;
                self.status.stringValue = @"Not confirmed. Nothing was saved.";
                return;
            }
            self.status.stringValue = self.send ? @"Sending…" : @"Saving…";
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                NSString *folder = nil, *error = nil, *copyNote = nil;
                BOOL saved;
                if (self.send) {
                    saved = smtpSend(self.acct, rcpts, msg, &error);
                    if (saved && [str(self.acct[@"provider"]) isEqualToString:@"gmail"]) copyNote = @"Gmail keeps a copy in Sent itself";
                    else if (saved) {   // some providers don't keep a copy of mail sent this way: put one into Sent
                        NSString *f = nil, *e2 = nil;
                        copyNote = appendTo(self.acct, msg, YES, &f, &e2) ? [@"copy saved in " stringByAppendingString:f]
                                                                         : [@"sent, but no copy in Sent: " stringByAppendingString:e2 ?: @"?"];
                    }
                } else {
                    saved = appendTo(self.acct, msg, NO, &folder, &error);
                }
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (!saved) {
                        self.busy = NO;
                        self.save.enabled = self.cancel.enabled = YES;
                        self.status.stringValue = error ?: (self.send ? @"Sending failed. Nothing was sent." : @"Saving failed.");
                        return;
                    }
                    BOOL edited = ![self.to.stringValue isEqualToString:str(self.input[@"to"])] ||
                                  ![self.cc.stringValue isEqualToString:str(self.input[@"cc"])] ||
                                  ![self.subject.stringValue isEqualToString:str(self.input[@"subject"])] ||
                                  ![self.body.string isEqualToString:str(self.input[@"body"])];
                    NSMutableDictionary *r = [@{@"status": self.send ? @"sent" : @"saved", @"account": self.acct[@"email"],
                                                @"to": self.to.stringValue, @"cc": self.cc.stringValue,
                                                @"subject": self.subject.stringValue, @"edited_by_user": @(edited)} mutableCopy];
                    if (folder) r[@"folder"] = folder;
                    if (copyNote) r[@"sent_copy"] = copyNote;
                    if (edited) r[@"body"] = self.body.string;
                    [self finish:r code:0];
                });
            });
        });
    }];
}
@end

static int runCompose(NSString *account, NSString *previewPath, BOOL send) {
    if (!previewPath) {
        NSString *lvl = policyLevel(send ? @"mail.send" : @"mail.drafts");
        if (![lvl isEqualToString:@"ask"]) {   // "deny" (or anything else): refuse before touching the account
            sayJSON(@{@"status": @"denied", @"message": [NSString stringWithFormat:@"%@ is set to Deny. Nothing was %@. %@",
                                                        send ? @"Sending mail" : @"Saving drafts", send ? @"sent" : @"saved", kPolicyHint]});
            return 5;
        }
    }
    NSData *inData = previewPath ? [@"{\"to\":\"Alex Example <alex@example.com>\",\"subject\":\"Re: Meeting next week\",\"body\":\"Hi Alex,\\n\\nThanks for your message. Tuesday works for me.\\n\\nBest regards\\nSam\",\"note\":\"Reply to their email from 14 Dec\"}" dataUsingEncoding:NSUTF8StringEncoding]
                                  : [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
    NSDictionary *input = [NSJSONSerialization JSONObjectWithData:inData options:0 error:nil];
    if (![input isKindOfClass:[NSDictionary class]]) { complain(@"draft expects a JSON object on stdin"); return 2; }
    NSDictionary *acct;
    if (previewPath) acct = @{@"email": @"you@example.com", @"name": @"Your Name"};
    else {
        NSString *e = nil;
        acct = loadAccount(account, &e);
        if (!acct) { sayJSON(@{@"status": @"error", @"message": e}); return 1; }
    }
    NSString *problem = nil;
    if (!buildMessage(acct, str(input[@"to"]), str(input[@"cc"]), str(input[@"subject"]), str(input[@"body"]), @"", @"", &problem)) {
        sayJSON(@{@"status": @"error", @"message": problem});
        return 2;
    }
    [NSApplication sharedApplication];
    DraftUI *ui = [DraftUI new];
    ui.acct = acct;
    ui.input = input;
    ui.send = send;
    NSWindow *w = [ui build];
    if (previewPath) { renderPNG(w, previewPath); return 0; }
    present(w);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * 60 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (!ui.busy) [ui finish:@{@"status": @"timeout", @"message": send ? @"No answer within 15 minutes; nothing was sent." : @"No answer within 15 minutes; nothing was saved."} code:4];
    });
    [NSApp run];
    return 0;
}

#pragma mark - connect-account window

static NSArray<NSString *> *userCandidates(NSString *provider, NSString *email, NSString *custom) {
    if (custom.length) return @[custom];
    return @[email];
}

// Turns a refused sign-in into advice for the provider, keeping the server's own words.
static NSString *friendlyLoginError(NSString *provider, NSString *email, NSString *raw) {
    NSString *r = raw ?: @"Could not connect.";
    if (![r hasPrefix:@"sign-in failed: "]) return r;   // network or TLS problem: shown as is
    NSString *server = [r substringFromIndex:16];
    NSString *msg;
    if ([server.lowercaseString containsString:@"application-specific password"])
        msg = [NSString stringWithFormat:@"Google wants an app password here, not your normal password. Create one at myaccount.google.com/apppasswords while signed in to %@.", email];
    else if ([provider isEqualToString:@"gmail"])
        msg = [NSString stringWithFormat:@"Google refused this password. Use an app password created while signed in to %@ (not another Google account), with all 16 letters.", email];
    else if (Providers()[provider][@"loginHint"])
        msg = Providers()[provider][@"loginHint"];
    else
        msg = @"The server refused the username or password.";
    return [NSString stringWithFormat:@"%@\n(Server said: %@)", msg, server];
}

// Tries to sign in; on success returns the full record to store.
static NSDictionary *testAccount(NSString *provider, NSString *email, NSString *password, NSString *host, int port,
                                 NSString *user, NSString *name, NSString **error) {
    if (!validEmail(email)) { *error = @"Enter a valid email address."; return nil; }
    if ([provider isEqualToString:@"gmail"])  // Google shows app passwords in groups of four letters
        password = [[password componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceCharacterSet] componentsJoinedByString:@""];
    if (!password.length) { *error = @"Enter the password."; return nil; }
    NSDictionary *p = Providers()[provider];
    if (p) { host = p[@"host"]; port = [p[@"port"] intValue]; }
    if (!host.length) { *error = @"Enter the IMAP server."; return nil; }
    NSString *lastErr = nil;
    for (NSString *u in userCandidates(provider, email, user)) {
        NSMutableDictionary *rec = [@{@"email": email, @"provider": provider, @"host": host, @"port": @(port ?: 993),
                                      @"user": u, @"password": password, @"name": name ?: @""} mutableCopy];
        NSString *e = nil;
        Conn *c = signInAs(rec, u, &e);
        if (c) {
            [c writeString:@"V9 LOGOUT\r\n"];
            [c close];
            return rec;
        }
        lastErr = e;
    }
    *error = friendlyLoginError(provider, email, lastErr);
    return nil;
}

@interface AccountUI : NSObject <NSWindowDelegate>
@property (strong) NSWindow *win;
@property (strong) NSPopUpButton *provider;
@property (strong) NSTextField *email, *host, *port, *user, *name, *help, *status;
@property (strong) NSSecureTextField *password;
@property (strong) NSButton *connect, *cancel;
@property (strong) NSGridView *grid;
@property (strong) NSArray *keys;
@end

@implementation AccountUI
- (NSWindow *)buildProvider:(NSString *)prov email:(NSString *)email {
    NSStackView *s = [NSStackView new];
    [s addArrangedSubview:label(@"Connect a mail account", 15, YES, nil)];
    [s addArrangedSubview:label(@"Your password goes straight into your Mac's Keychain, where only Mail Vault can read it. Admin Helper reads your mail through Mail Vault but never sees the password, and it cannot send email.", 12, NO, NSColor.secondaryLabelColor)];
    self.keys = providerKeys();
    self.provider = [NSPopUpButton new];
    for (NSString *k in self.keys) [self.provider addItemWithTitle:Providers()[k][@"label"] ?: @"Other (IMAP)"];
    self.provider.target = self;
    self.provider.action = @selector(providerChanged:);
    NSUInteger idx = [self.keys indexOfObject:prov];
    [self.provider selectItemAtIndex:idx == NSNotFound ? 0 : (NSInteger)idx];
    self.email = field(email, @"you@example.com");
    self.password = [NSSecureTextField new];
    [self.password.widthAnchor constraintGreaterThanOrEqualToConstant:380].active = YES;
    self.host = field(@"", @"imap.example.com");
    self.port = field(@"993", @"");
    self.user = field(@"", @"(the email address)");
    NSString *full = NSFullUserName();
    self.name = field(full.length ? full : @"", @"Name shown on your drafts");
    NSTextField *(^k)(NSString *) = ^(NSString *t) { return label(t, 12, NO, NSColor.secondaryLabelColor); };
    self.grid = [NSGridView gridViewWithViews:@[
        @[k(@"Provider:"), self.provider],
        @[k(@"Email:"), self.email],
        @[k(@"Password:"), self.password],
        @[k(@"Your name:"), self.name],
        @[k(@"IMAP server:"), self.host],
        @[k(@"Port:"), self.port],
        @[k(@"Username:"), self.user],
    ]];
    self.grid.rowSpacing = 6;
    self.grid.columnSpacing = 8;
    [self.grid columnAtIndex:0].xPlacement = NSGridCellPlacementTrailing;
    for (NSInteger i = 0; i < self.grid.numberOfRows; i++) [self.grid rowAtIndex:i].yPlacement = NSGridCellPlacementCenter;
    [s addArrangedSubview:self.grid];
    self.help = label(@"", 12, NO, NSColor.secondaryLabelColor);
    [s addArrangedSubview:self.help];
    self.status = label(@"", 12, NO, NSColor.systemRedColor);
    self.cancel = [NSButton buttonWithTitle:@"Cancel" target:self action:@selector(cancelClicked:)];
    self.cancel.keyEquivalent = @"\e";
    self.connect = [NSButton buttonWithTitle:@"Connect" target:self action:@selector(connectClicked:)];
    self.connect.keyEquivalent = @"\r";
    [s addArrangedSubview:self.status];
    [self.status.widthAnchor constraintEqualToAnchor:s.widthAnchor constant:-40].active = YES;
    NSView *spacer = [NSView new];
    [spacer setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationHorizontal];
    NSStackView *row = [NSStackView stackViewWithViews:@[spacer, self.cancel, self.connect]];
    [s addArrangedSubview:row];
    [row.widthAnchor constraintEqualToAnchor:s.widthAnchor constant:-40].active = YES;
    [self.help.widthAnchor constraintEqualToAnchor:s.widthAnchor constant:-40].active = YES;
    self.win = makeWindow(@"Mail Vault: connect account", s, 560);
    self.win.delegate = self;
    [self providerChanged:nil];
    return self.win;
}
- (NSString *)prov { return self.keys[(NSUInteger)self.provider.indexOfSelectedItem]; }
- (void)providerChanged:(id)sender {
    NSString *p = [self prov];
    BOOL other = [p isEqualToString:@"other"];
    for (NSInteger r = 4; r <= 6; r++) [self.grid rowAtIndex:r].hidden = !other;
    self.help.stringValue = other ? @"Enter your provider's IMAP server (SSL, usually port 993)." : Providers()[p][@"help"];
    if (sender) self.email.stringValue = @"";
}
- (void)cancelClicked:(id)sender {
    sayJSON(@{@"status": @"cancelled"});
    exit(3);
}
- (BOOL)windowShouldClose:(NSWindow *)w { [self cancelClicked:nil]; return NO; }
- (void)connectClicked:(id)sender {
    NSString *prov = [self prov], *email = [self.email.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    NSString *pw = self.password.stringValue, *host = self.host.stringValue, *user = self.user.stringValue, *name = self.name.stringValue;
    int port = self.port.intValue;
    self.connect.enabled = NO;
    self.status.textColor = NSColor.secondaryLabelColor;
    self.status.stringValue = @"Signing in…";
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *e = nil;
        NSDictionary *rec = testAccount(prov, email, pw, host, port, user, name, &e);
        BOOL ok = rec && saveAccount(rec, &e);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!ok) {
                self.connect.enabled = YES;
                self.status.textColor = NSColor.systemRedColor;
                self.status.stringValue = e ?: @"Could not connect.";
                return;
            }
            sayJSON(@{@"status": @"connected", @"email": email, @"provider": prov, @"host": rec[@"host"]});
            exit(0);
        });
    });
}
@end

static int runAddAccount(NSString *provider, NSString *email, NSString *previewPath) {
    [NSApplication sharedApplication];
    AccountUI *ui = [AccountUI new];
    NSWindow *w = [ui buildProvider:provider ?: (email ? guessProvider(email) : @"gmail") email:email ?: @""];
    if (previewPath) { renderPNG(w, previewPath); return 0; }
    present(w);
    [w makeFirstResponder:email.length ? (NSResponder *)ui.password : (NSResponder *)ui.email];
    [NSApp run];
    return 0;
}

#pragma mark - self test (no network, no keychain)

static int selfTest(void) {
    int fails = 0;
    struct { const char *line; BOOL ok; long lit; } cases[] = {
        {"A1 CAPABILITY\r\n", YES, -1},
        {"A2 EXAMINE \"INBOX\"\r\n", YES, -1},
        {"A3 UID SEARCH SINCE 01-Dec-2026\r\n", YES, -1},
        {"A4 uid fetch 1:5 (BODY.PEEK[])\r\n", YES, -1},
        {"A5 UID SEARCH CHARSET UTF-8 TEXT {6}\r\n", YES, 6},
        {"A6 SELECT INBOX\r\n", NO, -1},
        {"A7 APPEND Drafts {12}\r\n", NO, -1},
        {"A8 UID STORE 1 +FLAGS (\\Deleted)\r\n", NO, -1},
        {"A9 UID MOVE 1 Trash\r\n", NO, -1},
        {"B1 UID EXPUNGE 1\r\n", NO, -1},
        {"B2 LOGIN a b\r\n", NO, -1},
        {"B3 NOOP\nB4 APPEND Drafts {5}\r\n", NO, -1},   // bare LF smuggling
        {"B5 NOOP\rB6 STORE\r\n", NO, -1},
        {"B7 SEARCH TEXT {5+}\r\n", NO, -1},          // non-synchronizing literal
        {"B8 FETCH 1 BINARY[] ~{5}\r\n", NO, -1},
        {"B9 IDLE\r\n", NO, -1},
        {"C1 COMPRESS DEFLATE\r\n", NO, -1},
        {"C2 FETCH 1 (BODY[])\n", NO, -1},            // no CR
        {"bad-tag FETCH 1\r\n", NO, -1},
        {"C3 LIST \"\" \"*\"\r\n", YES, -1},
    };
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        NSData *d = [NSData dataWithBytes:cases[i].line length:strlen(cases[i].line)];
        NSString *tag = nil;
        long lit = -2;
        NSString *why = checkFirstSegment(d, &tag, &lit);
        BOOL ok = why == nil;
        if (ok != cases[i].ok || (ok && lit != cases[i].lit)) {
            fails++;
            complain([NSString stringWithFormat:@"FAIL filter: %s -> %@ lit=%ld", cases[i].line, why ?: @"allowed", lit]);
        }
    }
    NSDictionary *acct = @{@"email": @"you@example.com", @"name": @"Your Name"};
    NSString *p = nil;
    if (buildMessage(acct, @"a@b.com\r\nBcc: evil@x.com", @"", @"Hi", @"x", @"", @"", &p)) { fails++; complain(@"FAIL header injection in To accepted"); }
    if (buildMessage(acct, @"not an address", @"", @"Hi", @"x", @"", @"", &p)) { fails++; complain(@"FAIL invalid address accepted"); }
    NSData *m = buildMessage(acct, @"\"Doe, Jane\" <jane@x.com>, b@y.com", @"", @"Grüße\r\nBcc: evil@x.com", @"Line 1\nLine 2",
                             @"<abc@x>", @"<a@x> <b@y> bad", &p);
    NSString *ms = m ? [[NSString alloc] initWithData:m encoding:NSUTF8StringEncoding] : @"";
    if (!m || [ms containsString:@"\r\nBcc:"] || ![ms containsString:@"=?UTF-8?B?"] || ![ms containsString:@"References: <a@x> <b@y>\r\n"] || ![ms containsString:@"multipart/alternative"] || ![ms containsString:@"text/html"]) {
        fails++;
        complain([@"FAIL message build:\n" stringByAppendingString:ms]);
    }
    if (![mutf7Decode(@"Entw&APw-rfe") isEqualToString:@"Entwürfe"]) { fails++; complain(@"FAIL mutf7"); }
    NSArray *rc = bareAddresses(@"\"Doe, Jane\" <jane@x.com>, b@y.com", &p);
    if (![rc isEqual:(@[@"jane@x.com", @"b@y.com"])]) { fails++; complain(@"FAIL bareAddresses"); }
    if (bareAddresses(@"a@b.com>\r\nRCPT TO:<evil@x.com", &p)) { fails++; complain(@"FAIL envelope injection accepted"); }
    NSString *ds = [[NSString alloc] initWithData:dotStuffed([@"A: b\r\n\r\n.x\r\n.\r\ny" dataUsingEncoding:NSUTF8StringEncoding]) encoding:NSUTF8StringEncoding];
    if (![ds isEqualToString:@"A: b\r\n\r\n..x\r\n..\r\ny\r\n.\r\n"]) { fails++; complain([@"FAIL dot-stuffing: " stringByAppendingString:ds]); }
    // permission levels: "allow" is never valid for drafts or sending; junk fails closed; missing = default
    struct { NSString *key; id val; NSString *want; } lv[] = {
        {@"mail.send", nil, @"deny"}, {@"mail.send", @"allow", @"deny"}, {@"mail.send", @"ask", @"ask"},
        {@"mail.drafts", nil, @"ask"}, {@"mail.drafts", @"allow", @"deny"}, {@"mail.drafts", @"deny", @"deny"},
        {@"mail.read", nil, @"allow"}, {@"mail.read", @"ask", @"deny"}, {@"mail.read", @YES, @"deny"}, {@"mail.read", @"deny", @"deny"},
    };
    for (size_t i = 0; i < sizeof lv / sizeof lv[0]; i++) {
        NSString *got = levelFor(lv[i].val ? @{lv[i].key: lv[i].val} : @{}, lv[i].key);
        if (![got isEqualToString:lv[i].want]) { fails++; complain([NSString stringWithFormat:@"FAIL level %@=%@ -> %@", lv[i].key, lv[i].val, got]); }
    }
    if (lockedPath(@"/tmp")) { fails++; complain(@"FAIL /tmp counted as locked"); }
    if (!lockedPath(@"/Library")) { fails++; complain(@"FAIL /Library not counted as locked"); }
    BOOL ns = NO, bin = NO;
    if (trailingLiteral([@"* 1 FETCH (BODY[] {123}\r\n" dataUsingEncoding:NSASCIIStringEncoding], &ns, &bin) != 123) { fails++; complain(@"FAIL literal"); }
    if (trailingLiteral([@"* OK \"{12}\"\r\n" dataUsingEncoding:NSASCIIStringEncoding], &ns, &bin) != -1) { fails++; complain(@"FAIL quoted literal"); }
    say(fails ? [NSString stringWithFormat:@"%d self-test failures\n", fails] : @"all self-tests passed\n");
    return fails ? 1 : 0;
}

#pragma mark - main

static NSString *opt(NSArray *args, NSString *name) {
    NSUInteger i = [args indexOfObject:name];
    return (i != NSNotFound && i + 1 < args.count) ? args[i + 1] : nil;
}

static void usage(void) {
    complain(@"usage: mailvault accounts [--json]\n"
              "       mailvault imap --account EMAIL|NAME          (read-only IMAP over stdin/stdout)\n"
              "       mailvault draft --account EMAIL|NAME < draft.json   (asks the user; saves to Drafts)\n"
              "       mailvault send --account EMAIL|NAME < mail.json     (only if Send is 'ask'; window + Touch ID)\n"
              "       mailvault policy                                     (the mail rules in force, as JSON)\n"
              "       mailvault smtp-check --provider <provider>        (connects and greets; no sign-in)\n"
              "       mailvault add-account [--provider <provider>|other] [--email EMAIL]\n"
              "       mailvault import --provider <provider> --email EMAIL [--name NAME]   (password on stdin)\n"
              "       mailvault remove --account EMAIL|NAME\n"
              "       mailvault selftest");
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);
        NSArray<NSString *> *args = [NSProcessInfo processInfo].arguments;
        NSString *cmd = args.count > 1 ? args[1] : @"";
        if ([cmd isEqualToString:@"accounts"]) {
            NSArray *a = listAccounts();
            if ([args containsObject:@"--json"]) sayJSON(a);
            else if (!a.count) say(@"No accounts in Mail Vault.\n");
            else for (NSDictionary *x in a) say([NSString stringWithFormat:@"%@: %@ (%@)\n", x[@"name"], x[@"email"], x[@"host"]]);
            return 0;
        }
        if ([cmd isEqualToString:@"imap"]) {
            NSString *acc = opt(args, @"--account");
            if (!acc) { usage(); return 2; }
            return runProxy(acc);
        }
        if ([cmd isEqualToString:@"draft"] || [cmd isEqualToString:@"send"]) {
            NSString *acc = opt(args, @"--account");
            if (!acc) { usage(); return 2; }
            return runCompose(acc, nil, [cmd isEqualToString:@"send"]);
        }
        if ([cmd isEqualToString:@"policy"]) {
            NSDictionary *pf = PolicyFile();
            sayJSON(@{@"path": kPolicyPath, @"installed": pf[@"installed"], @"locked": pf[@"locked"],
                      @"mail.read": policyLevel(@"mail.read"), @"mail.drafts": policyLevel(@"mail.drafts"), @"mail.send": policyLevel(@"mail.send")});
            return 0;
        }
        if ([cmd isEqualToString:@"smtp-check"]) {
            NSDictionary *prov = Providers()[opt(args, @"--provider") ?: @""];
            if (!prov[@"smtp"]) { complain(@"smtp-check needs --provider <provider>"); return 2; }
            NSString *caps = nil, *e = nil, *t = nil;
            Conn *c = smtpConnect(prov, &caps, &e);
            if (!c) { complain(e); return 1; }
            smtpCmd(c, @"QUIT", &t);
            say([NSString stringWithFormat:@"%@:%@ ok (TLS): %@\n", prov[@"smtp"], prov[@"smtpPort"], caps]);
            return 0;
        }
        if ([cmd isEqualToString:@"add-account"]) {
            NSString *prov = opt(args, @"--provider");
            if (prov && !Providers()[prov] && ![prov isEqualToString:@"other"]) prov = nil;
            return runAddAccount(prov, opt(args, @"--email"), nil);
        }
        if ([cmd isEqualToString:@"import"]) {
            NSString *prov = opt(args, @"--provider"), *email = opt(args, @"--email");
            if (!Providers()[prov] || !email) { complain(@"import needs --provider <provider> and --email"); return 2; }
            NSData *d = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
            NSString *pw = [[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet];
            NSString *e = nil;
            NSString *full = opt(args, @"--name") ?: NSFullUserName();
            NSDictionary *rec = testAccount(prov, email, pw, nil, 0, nil, full.length ? full : @"", &e);
            if (!rec || !saveAccount(rec, &e)) { complain(e); return 1; }
            sayJSON(@{@"status": @"connected", @"email": email, @"provider": prov, @"host": rec[@"host"]});
            return 0;
        }
        if ([cmd isEqualToString:@"remove"]) {
            NSString *acc = opt(args, @"--account");
            if (!acc) { usage(); return 2; }
            BOOL ok = removeAccount(acc);
            sayJSON(@{@"status": ok ? @"removed" : @"not found"});
            return ok ? 0 : 1;
        }
        if ([cmd isEqualToString:@"selftest"]) return selfTest();
        if ([cmd isEqualToString:@"ui-preview"] && args.count > 3) {   // renders a window to PNG, shows nothing
            if ([args[2] isEqualToString:@"draft"] || [args[2] isEqualToString:@"send"]) return runCompose(nil, args[3], [args[2] isEqualToString:@"send"]);
            return runAddAccount(@"gmail", @"you@example.com", args[3]);
        }
        usage();
        return 2;
    }
}
