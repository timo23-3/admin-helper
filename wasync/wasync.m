// WhatsApp Sync: the only program that reads WhatsApp's own data folder.
//
//   WhatsApp Sync export   copy the chats the user ticked into ~/Library/Application Support/AdminHelper/whatsapp-view/
//   WhatsApp Sync pick     window to tick the chats (default when opened by hand); saving asks for the Mac password
//
// Why it exists: Claude (through bin/wa) must only see chats the user allowed. So macOS's "access data from other
// apps" permission belongs to THIS app and not to Admin Helper, the list of allowed chats is a root-owned file
// (/Library/Application Support/AdminHelper/whatsapp-allowed.json, written only through the password prompt
// below), and this app itself is installed root-owned (see build.sh), so nothing running as the user can change
// either. The view is built from an allow-list: a new database containing only the allowed chats' rows of
// the five tables bin/wa needs, plus the media files of those messages. Everything else is never copied.
#import <Cocoa/Cocoa.h>
#import <sqlite3.h>
#include <sys/stat.h>

static NSString *const POLICY_DIR = @"/Library/Application Support/AdminHelper";
static NSString *const ALLOW_PATH = @"/Library/Application Support/AdminHelper/whatsapp-allowed.json";
static const double APPLE_EPOCH = 978307200;

static NSString *waBase(void) {
    return [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Group Containers/group.net.whatsapp.WhatsApp.shared"];
}
static NSString *outDir(void) {
    return [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/AdminHelper/whatsapp-view"];
}

// The file and every folder above it belong to root, are not writable by others, and are no symlinks.
static BOOL lockedPath(NSString *path) {
    NSString *p = path;
    while (p.length > 1) {
        struct stat st;
        if (lstat(p.fileSystemRepresentation, &st) != 0) return NO;
        if (S_ISLNK(st.st_mode) || st.st_uid != 0 || (st.st_mode & (S_IWGRP | S_IWOTH))) return NO;
        p = [p stringByDeletingLastPathComponent];
    }
    return YES;
}

// Allowed chats; empty (nothing is exported) unless the file is installed, root-owned and valid.
static NSArray<NSDictionary *> *loadAllowed(void) {
    if (!lockedPath(ALLOW_PATH)) return @[];
    NSData *d = [NSData dataWithContentsOfFile:ALLOW_PATH];
    id j = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
    if (![j isKindOfClass:NSDictionary.class] || ![j[@"chats"] isKindOfClass:NSArray.class]) return @[];
    NSMutableArray *out = [NSMutableArray array];
    for (id c in j[@"chats"])
        if ([c isKindOfClass:NSDictionary.class] && [c[@"jid"] isKindOfClass:NSString.class] && [c[@"jid"] length])
            [out addObject:c];
    return out;
}

static NSString *sqlExec(sqlite3 *db, NSString *sql) {
    char *err = NULL;
    if (sqlite3_exec(db, sql.UTF8String, NULL, NULL, &err) != SQLITE_OK) {
        NSString *m = [NSString stringWithFormat:@"%s (in: %@)", err ?: "SQL error", [sql substringToIndex:MIN(sql.length, (NSUInteger)80)]];
        sqlite3_free(err);
        return m;
    }
    return nil;
}

static int sqlCount(sqlite3 *db, NSString *sql) {
    sqlite3_stmt *st = NULL; int n = 0;
    if (sqlite3_prepare_v2(db, sql.UTF8String, -1, &st, NULL) == SQLITE_OK && sqlite3_step(st) == SQLITE_ROW) n = sqlite3_column_int(st, 0);
    sqlite3_finalize(st);
    return n;
}

static NSString *col(sqlite3_stmt *st, int i) {
    const unsigned char *t = sqlite3_column_text(st, i);
    return t ? [NSString stringWithUTF8String:(const char *)t] : nil;
}

// Private copy of WhatsApp's database (and write-ahead log) in a fresh temp folder; WhatsApp's files are never modified.
static NSString *cloneDB(NSString *dir, double *mtime) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *src = [waBase() stringByAppendingPathComponent:@"ChatStorage.sqlite"];
    if (![fm isReadableFileAtPath:src])
        return @"Cannot read WhatsApp's data. Is WhatsApp for Mac installed, and did you click Allow when macOS asked?";
    for (NSString *ext in @[@"", @"-wal", @"-shm"]) {
        NSString *s = [src stringByAppendingString:ext];
        if (![fm fileExistsAtPath:s]) continue;
        NSDate *m = [fm attributesOfItemAtPath:s error:nil][NSFileModificationDate];
        if (m && mtime) *mtime = MAX(*mtime, m.timeIntervalSince1970);
        NSError *e = nil;
        if (![fm copyItemAtPath:s toPath:[dir stringByAppendingPathComponent:[@"c.sqlite" stringByAppendingString:ext]] error:&e])
            return e.localizedDescription;
    }
    return nil;
}

static NSString *newTemp(void) {
    NSString *t = [NSTemporaryDirectory() stringByAppendingPathComponent:[@"wasync-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:t withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @0700} error:nil];
    return t;
}

// Builds the allow-list-only database at newPath from the clone in db.
static NSString *buildView(sqlite3 *db, NSArray<NSDictionary *> *allowed, NSString *newPath) {
    NSString *e;
    if ((e = sqlExec(db, @"CREATE TEMP TABLE allow(jid TEXT PRIMARY KEY)"))) return e;
    sqlite3_stmt *st = NULL;
    sqlite3_prepare_v2(db, "INSERT OR IGNORE INTO allow VALUES(?)", -1, &st, NULL);
    for (NSDictionary *a in allowed) {
        sqlite3_bind_text(st, 1, [a[@"jid"] UTF8String], -1, SQLITE_TRANSIENT);
        sqlite3_step(st); sqlite3_reset(st);
    }
    sqlite3_finalize(st);
    [NSFileManager.defaultManager removeItemAtPath:newPath error:nil];
    NSString *quoted = [newPath stringByReplacingOccurrencesOfString:@"'" withString:@"''"];
    if ((e = sqlExec(db, [NSString stringWithFormat:@"ATTACH DATABASE '%@' AS o", quoted]))) return e;
    if ((e = sqlExec(db, @"BEGIN"))) return e;
    // Only these tables are copied (everything else in WhatsApp's database is left behind).
    for (NSString *t in @[@"ZWACHATSESSION", @"ZWAMESSAGE", @"ZWAMEDIAITEM", @"ZWAGROUPMEMBER", @"ZWAPROFILEPUSHNAME"]) {
        sqlite3_stmt *q = NULL; NSString *ddl = nil;
        sqlite3_prepare_v2(db, "SELECT sql FROM main.sqlite_master WHERE type='table' AND name=?", -1, &q, NULL);
        sqlite3_bind_text(q, 1, t.UTF8String, -1, SQLITE_TRANSIENT);
        if (sqlite3_step(q) == SQLITE_ROW) ddl = col(q, 0);
        sqlite3_finalize(q);
        NSRange r = ddl ? [ddl rangeOfString:@"CREATE TABLE " options:NSCaseInsensitiveSearch] : NSMakeRange(NSNotFound, 0);
        if (r.location != 0) return [NSString stringWithFormat:@"WhatsApp's database has no table %@ (the format may have changed)", t];
        ddl = [ddl stringByReplacingCharactersInRange:NSMakeRange(NSMaxRange(r), 0) withString:@"o."];
        if ((e = sqlExec(db, ddl))) return e;
    }
    NSArray *copy = @[
        @"INSERT INTO o.ZWACHATSESSION SELECT * FROM main.ZWACHATSESSION WHERE ZCONTACTJID IN (SELECT jid FROM allow)",
        @"INSERT INTO o.ZWAMESSAGE SELECT * FROM main.ZWAMESSAGE WHERE ZCHATSESSION IN (SELECT Z_PK FROM o.ZWACHATSESSION)",
        @"INSERT INTO o.ZWAMEDIAITEM SELECT * FROM main.ZWAMEDIAITEM WHERE Z_PK IN (SELECT ZMEDIAITEM FROM o.ZWAMESSAGE WHERE ZMEDIAITEM IS NOT NULL)",
        @"INSERT INTO o.ZWAGROUPMEMBER SELECT * FROM main.ZWAGROUPMEMBER WHERE ZCHATSESSION IN (SELECT Z_PK FROM o.ZWACHATSESSION)",
        @"INSERT INTO o.ZWAPROFILEPUSHNAME SELECT * FROM main.ZWAPROFILEPUSHNAME WHERE ZJID IN (SELECT ZMEMBERJID FROM o.ZWAGROUPMEMBER) OR ZJID IN (SELECT ZFROMJID FROM o.ZWAMESSAGE)",
    ];
    for (NSString *s in copy) if ((e = sqlExec(db, s))) return e;
    if ((e = sqlExec(db, @"COMMIT"))) return e;
    return sqlExec(db, @"DETACH DATABASE o");
}

static void writeStatus(NSDictionary *s) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:s options:NSJSONWritingPrettyPrinted error:nil];
    [d writeToFile:[outDir() stringByAppendingPathComponent:@"status.json"] atomically:YES];
}

// Runs one export; always writes status.json. Returns that status.
static NSDictionary *doExport(void) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *out = outDir();
    [fm createDirectoryAtPath:out withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @0700} error:nil];
    double started = NSDate.date.timeIntervalSince1970, mtime = 0;
    NSArray *allowed = loadAllowed();
    NSString *tmp = newTemp(), *err = cloneDB(tmp, &mtime);
    int nChats = 0, nMsgs = 0, nMedia = 0;
    NSString *newDb = [out stringByAppendingPathComponent:@".ChatStorage.new"];
    if (!err) {
        sqlite3 *db = NULL;
        if (sqlite3_open_v2([tmp stringByAppendingPathComponent:@"c.sqlite"].fileSystemRepresentation, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL) != SQLITE_OK) err = @"Cannot open the copy of WhatsApp's database.";
        else err = buildView(db, allowed, newDb);
        if (!err) {
            nChats = sqlCount(db, @"SELECT count(*) FROM ZWACHATSESSION WHERE ZCONTACTJID IN (SELECT jid FROM allow)");
        }
        sqlite3_close(db);
    }
    if (!err) {
        NSString *final = [out stringByAppendingPathComponent:@"ChatStorage.sqlite"];
        if (rename(newDb.fileSystemRepresentation, final.fileSystemRepresentation) != 0) err = @"Could not save the filtered database.";
        else {
            // Media of the allowed messages only; anything else in the view folder is removed.
            sqlite3 *v = NULL; NSMutableSet *keep = [NSMutableSet set];
            if (sqlite3_open_v2(final.fileSystemRepresentation, &v, SQLITE_OPEN_READONLY, NULL) == SQLITE_OK) {
                nMsgs = sqlCount(v, @"SELECT count(*) FROM ZWAMESSAGE");
                sqlite3_stmt *q = NULL;
                sqlite3_prepare_v2(v, "SELECT DISTINCT ZMEDIALOCALPATH FROM ZWAMEDIAITEM WHERE ZMEDIALOCALPATH IS NOT NULL", -1, &q, NULL);
                while (sqlite3_step(q) == SQLITE_ROW) {
                    NSString *rel = col(q, 0);
                    if (!rel.length || ![rel hasPrefix:@"Media/"] || [rel.pathComponents containsObject:@".."]) continue;
                    NSString *src = [[waBase() stringByAppendingPathComponent:@"Message"] stringByAppendingPathComponent:rel];
                    NSString *dst = [[out stringByAppendingPathComponent:@"Message"] stringByAppendingPathComponent:rel];
                    NSDictionary *sa = [fm attributesOfItemAtPath:src error:nil];
                    if (!sa || [sa[NSFileSize] unsignedLongLongValue] > 200ull * 1024 * 1024) continue;
                    [keep addObject:dst];
                    NSDictionary *da = [fm attributesOfItemAtPath:dst error:nil];
                    if (da && [da[NSFileSize] isEqual:sa[NSFileSize]]) { nMedia++; continue; }
                    [fm createDirectoryAtPath:[dst stringByDeletingLastPathComponent] withIntermediateDirectories:YES attributes:nil error:nil];
                    [fm removeItemAtPath:dst error:nil];
                    if ([fm copyItemAtPath:src toPath:dst error:nil]) nMedia++;
                }
                sqlite3_finalize(q);
            }
            sqlite3_close(v);
            NSString *mdir = [out stringByAppendingPathComponent:@"Message"];
            for (NSString *rel in [fm subpathsAtPath:mdir]) {
                NSString *p = [mdir stringByAppendingPathComponent:rel]; BOOL isDir = NO;
                if ([fm fileExistsAtPath:p isDirectory:&isDir] && !isDir && ![keep containsObject:p]) [fm removeItemAtPath:p error:nil];
            }
        }
    }
    [fm removeItemAtPath:tmp error:nil];
    [fm removeItemAtPath:newDb error:nil];
    NSMutableDictionary *s = [@{@"ok": @(err == nil), @"started": @(started), @"finished": @(NSDate.date.timeIntervalSince1970),
                                @"whatsapp_data_mtime": @(mtime), @"allowed_chats": @(allowed.count)} mutableCopy];
    if (err) s[@"error"] = err; else { s[@"chats"] = @(nChats); s[@"messages"] = @(nMsgs); s[@"media_files"] = @(nMedia); }
    writeStatus(s);
    return s;
}

// ------------------------------------------------------------------ the picker window
@interface Picker : NSObject <NSApplicationDelegate, NSTableViewDataSource, NSTableViewDelegate, NSSearchFieldDelegate>
@property NSWindow *win;
@property NSTableView *table;
@property NSTextField *info;
@property NSMutableArray<NSDictionary *> *chats, *shown;
@property NSMutableSet<NSString *> *sel;
@property NSSet<NSString *> *orig;
@property NSString *query;
@end

@implementation Picker
- (void)fail:(NSString *)msg {
    NSAlert *a = [NSAlert new]; a.messageText = @"WhatsApp Sync"; a.informativeText = msg; [a runModal];
    [NSApp terminate:nil];
}

- (NSMutableArray *)loadChats:(NSString **)err {
    NSString *tmp = newTemp(); *err = cloneDB(tmp, NULL);
    NSMutableArray *list = [NSMutableArray array];
    if (!*err) {
        sqlite3 *db = NULL; sqlite3_stmt *q = NULL;
        if (sqlite3_open_v2([tmp stringByAppendingPathComponent:@"c.sqlite"].fileSystemRepresentation, &db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) *err = @"Cannot open WhatsApp's database.";
        else if (sqlite3_prepare_v2(db, "SELECT ZCONTACTJID, ZPARTNERNAME, ZSESSIONTYPE, ZLASTMESSAGEDATE FROM ZWACHATSESSION "
                                        "WHERE coalesce(ZREMOVED,0)=0 AND ZCONTACTJID IS NOT NULL AND ZCONTACTJID NOT LIKE 'status@%' "
                                        "ORDER BY ZLASTMESSAGEDATE DESC", -1, &q, NULL) != SQLITE_OK) *err = @"WhatsApp's database has an unexpected format.";
        else while (sqlite3_step(q) == SQLITE_ROW) {
            NSString *jid = col(q, 0), *name = col(q, 1);
            if (!name.length) name = [jid componentsSeparatedByString:@"@"].firstObject;
            double last = sqlite3_column_double(q, 3);
            NSDate *d = last > 0 && last < 1e10 ? [NSDate dateWithTimeIntervalSince1970:last + APPLE_EPOCH] : nil;
            [list addObject:@{@"jid": jid, @"name": name, @"kind": sqlite3_column_int(q, 2) == 1 ? @"group" : @"person", @"last": d ?: NSNull.null}];
        }
        sqlite3_finalize(q); sqlite3_close(db);
    }
    [NSFileManager.defaultManager removeItemAtPath:tmp error:nil];
    return list;
}

- (void)applicationDidFinishLaunching:(NSNotification *)n {
    NSString *err = nil;
    self.chats = [self loadChats:&err];
    if (err) return [self fail:err];
    NSMutableSet *have = [NSMutableSet set], *orig = [NSMutableSet set];
    for (NSDictionary *c in self.chats) [have addObject:c[@"jid"]];
    for (NSDictionary *a in loadAllowed()) {
        [orig addObject:a[@"jid"]];
        if (![have containsObject:a[@"jid"]])
            [self.chats addObject:@{@"jid": a[@"jid"], @"name": a[@"name"] ?: a[@"jid"], @"kind": a[@"kind"] ?: @"?", @"last": NSNull.null}];
    }
    self.orig = orig; self.sel = [orig mutableCopy]; self.query = @"";
    [self refilter];

    NSRect f = NSMakeRect(0, 0, 680, 620);
    self.win = [[NSWindow alloc] initWithContentRect:f styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                                             backing:NSBackingStoreBuffered defer:NO];
    self.win.title = @"WhatsApp chats Claude may read";
    self.win.releasedWhenClosed = NO;
    NSView *v = self.win.contentView;
    NSTextField *intro = [NSTextField wrappingLabelWithString:@"Tick the chats that Admin Helper's Claude may read. Every other chat stays invisible to it: "
                          "it is never copied. Saving asks for your Mac password."];
    intro.frame = NSMakeRect(16, f.size.height - 56, f.size.width - 32, 40); intro.autoresizingMask = NSViewWidthSizable | NSViewMinYMargin;
    [v addSubview:intro];
    NSSearchField *sf = [[NSSearchField alloc] initWithFrame:NSMakeRect(16, f.size.height - 90, f.size.width - 32, 26)];
    sf.placeholderString = @"Search chats"; sf.delegate = self; sf.autoresizingMask = NSViewWidthSizable | NSViewMinYMargin;
    [v addSubview:sf];
    NSScrollView *sc = [[NSScrollView alloc] initWithFrame:NSMakeRect(16, 54, f.size.width - 32, f.size.height - 54 - 100)];
    sc.hasVerticalScroller = YES; sc.borderType = NSBezelBorder; sc.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.table = [[NSTableView alloc] initWithFrame:sc.bounds];
    NSArray *cols = @[@[@"on", @"", @28], @[@"name", @"Chat", @340], @[@"kind", @"Type", @70], @[@"last", @"Last message", @120]];
    for (NSArray *c in cols) {
        NSTableColumn *tc = [[NSTableColumn alloc] initWithIdentifier:c[0]];
        tc.title = c[1]; tc.width = [c[2] doubleValue];
        if ([c[0] isEqual:@"on"]) { NSButtonCell *bc = [NSButtonCell new]; bc.buttonType = NSButtonTypeSwitch; bc.title = @""; tc.dataCell = bc; }
        [self.table addTableColumn:tc];
    }
    self.table.dataSource = self; self.table.delegate = self; self.table.allowsMultipleSelection = NO;
    sc.documentView = self.table;
    [v addSubview:sc];
    self.info = [NSTextField labelWithString:@""]; self.info.frame = NSMakeRect(16, 20, 340, 20);
    self.info.autoresizingMask = NSViewMaxXMargin | NSViewMaxYMargin; [v addSubview:self.info];
    NSButton *save = [NSButton buttonWithTitle:@"Save…" target:self action:@selector(save)];
    save.frame = NSMakeRect(f.size.width - 16 - 90, 14, 90, 30); save.keyEquivalent = @"\r"; save.autoresizingMask = NSViewMinXMargin | NSViewMaxYMargin;
    NSButton *cancel = [NSButton buttonWithTitle:@"Cancel" target:NSApp action:@selector(terminate:)];
    cancel.frame = NSMakeRect(f.size.width - 16 - 90 - 100, 14, 90, 30); cancel.autoresizingMask = NSViewMinXMargin | NSViewMaxYMargin;
    [v addSubview:save]; [v addSubview:cancel];
    [self updateInfo];
    [self.win center];
    [NSApp activateIgnoringOtherApps:YES];
    [self.win makeKeyAndOrderFront:nil];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)a { return YES; }

- (void)refilter {
    NSString *q = self.query.lowercaseString;
    NSMutableArray *s = [NSMutableArray array];
    for (NSDictionary *c in self.chats)
        if (!q.length || [[c[@"name"] lowercaseString] containsString:q]) [s addObject:c];
    self.shown = s; [self.table reloadData];
}
- (void)updateInfo { self.info.stringValue = [NSString stringWithFormat:@"%lu of %lu chats ticked", (unsigned long)self.sel.count, (unsigned long)self.chats.count]; }
- (void)controlTextDidChange:(NSNotification *)n { self.query = [n.object stringValue]; [self refilter]; }

- (NSInteger)numberOfRowsInTableView:(NSTableView *)t { return self.shown.count; }
- (id)tableView:(NSTableView *)t objectValueForTableColumn:(NSTableColumn *)c row:(NSInteger)r {
    NSDictionary *d = self.shown[r]; NSString *k = c.identifier;
    if ([k isEqual:@"on"]) return @([self.sel containsObject:d[@"jid"]]);
    if ([k isEqual:@"last"]) {
        if (d[@"last"] == NSNull.null) return @"";
        NSDateFormatter *f = [NSDateFormatter new]; f.dateFormat = @"yyyy-MM-dd"; return [f stringFromDate:d[@"last"]];
    }
    return d[k];
}
- (void)tableView:(NSTableView *)t setObjectValue:(id)o forTableColumn:(NSTableColumn *)c row:(NSInteger)r {
    if (![c.identifier isEqual:@"on"]) return;
    NSString *jid = self.shown[r][@"jid"];
    if ([o boolValue]) [self.sel addObject:jid]; else [self.sel removeObject:jid];
    [self updateInfo];
}
- (BOOL)tableView:(NSTableView *)t shouldEditTableColumn:(NSTableColumn *)c row:(NSInteger)r { return [c.identifier isEqual:@"on"]; }

static NSString *asQuoted(NSString *s) {
    return [NSString stringWithFormat:@"\"%@\"", [[s stringByReplacingOccurrencesOfString:@"\\" withString:@"\\\\"] stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""]];
}

- (void)save {
    NSMutableArray *list = [NSMutableArray array], *added = [NSMutableArray array], *removed = [NSMutableArray array];
    for (NSDictionary *c in self.chats) {
        BOOL on = [self.sel containsObject:c[@"jid"]], was = [self.orig containsObject:c[@"jid"]];
        if (on) [list addObject:@{@"jid": c[@"jid"], @"name": c[@"name"], @"kind": c[@"kind"]}];
        if (on && !was) [added addObject:c[@"name"]];
        if (!on && was) [removed addObject:c[@"name"]];
    }
    if (!added.count && !removed.count) { [NSApp terminate:nil]; return; }
    NSString *iso = [NSISO8601DateFormatter stringFromDate:NSDate.date timeZone:NSTimeZone.localTimeZone formatOptions:NSISO8601DateFormatWithInternetDateTime];
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"version": @1, @"updated": iso, @"chats": list} options:NSJSONWritingPrettyPrinted error:nil];
    NSString *b64 = [json base64EncodedStringWithOptions:0];
    NSString *tmp = [POLICY_DIR stringByAppendingString:@"/.whatsapp-allowed.json.new"];
    NSString *sh = [NSString stringWithFormat:@"/bin/mkdir -p '%@' && /usr/sbin/chown root:wheel '%@' && /bin/chmod 755 '%@' && /bin/rm -f '%@' && "
                    "/bin/echo '%@' | /usr/bin/base64 -D > '%@' && /usr/sbin/chown root:wheel '%@' && /bin/chmod 644 '%@' && /bin/mv -f '%@' '%@'",
                    POLICY_DIR, POLICY_DIR, POLICY_DIR, tmp, b64, tmp, tmp, tmp, tmp, ALLOW_PATH];
    NSMutableString *prompt = [@"Admin Helper: which WhatsApp chats may Claude read?\n\n" mutableCopy];
    for (NSString *n in [added subarrayWithRange:NSMakeRange(0, MIN(added.count, 8))]) [prompt appendFormat:@"• allow %@\n", n];
    if (added.count > 8) [prompt appendFormat:@"• … and %lu more allowed\n", (unsigned long)added.count - 8];
    for (NSString *n in [removed subarrayWithRange:NSMakeRange(0, MIN(removed.count, 8))]) [prompt appendFormat:@"• stop allowing %@\n", n];
    if (removed.count > 8) [prompt appendFormat:@"• … and %lu more removed\n", (unsigned long)removed.count - 8];
    [prompt appendString:@"\nEnter your Mac password to confirm."];
    NSString *src = [NSString stringWithFormat:@"do shell script %@ with prompt %@ with administrator privileges", asQuoted(sh), asQuoted(prompt)];
    NSDictionary *errInfo = nil;
    [[[NSAppleScript alloc] initWithSource:src] executeAndReturnError:&errInfo];
    if (errInfo) {
        if ([errInfo[NSAppleScriptErrorNumber] intValue] == -128) return;   // cancelled: stay in the window
        return [self fail:[NSString stringWithFormat:@"Could not save the list: %@", errInfo[NSAppleScriptErrorMessage] ?: @"unknown error"]];
    }
    self.info.stringValue = @"Syncing…"; [self.info display];
    NSDictionary *s = doExport();
    NSAlert *a = [NSAlert new]; a.messageText = @"WhatsApp Sync";
    a.informativeText = [s[@"ok"] boolValue]
        ? [NSString stringWithFormat:@"Saved. %@ chats, %@ messages and %@ media files are now visible to Claude.", s[@"chats"], s[@"messages"], s[@"media_files"]]
        : [NSString stringWithFormat:@"The list is saved, but the sync failed: %@", s[@"error"]];
    [a runModal];
    [NSApp terminate:nil];
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        BOOL pick = argc < 2 || strcmp(argv[1], "pick") == 0;
        if (!pick && strcmp(argv[1], "export") == 0) {
            NSDictionary *s = doExport();
            return [s[@"ok"] boolValue] ? 0 : 1;
        }
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSMenu *bar = [NSMenu new]; NSMenuItem *top = [NSMenuItem new]; [bar addItem:top];
        NSMenu *edit = [[NSMenu alloc] initWithTitle:@"Edit"];
        [edit addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
        [edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
        [edit addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
        [edit addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
        [edit addItemWithTitle:@"Quit" action:@selector(terminate:) keyEquivalent:@"q"];
        top.submenu = edit; app.mainMenu = bar;
        Picker *p = [Picker new]; app.delegate = p;
        [app run];
    }
    return 0;
}
