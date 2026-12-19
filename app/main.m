// Admin Helper: native macOS window (own Dock icon, Cmd-Tab) around the local Admin Helper server.
// Build: app/build.sh (in the folder where Admin Helper is installed)
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>

static NSString *const kBase = @"http://127.0.0.1:8765/";

// Flipped, so that coordinates from the page (origin top left) can be used as they are.
@interface FlipView : NSView
@end
@implementation FlipView
- (BOOL)isFlipped { return YES; }
@end

@interface AppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (strong) NSWindow *window;
@property (strong) WKWebView *web;
@property (strong) WKWebView *browser;   // the Browser window of the app: a plain web view for the open web, laid over the page
@property (strong) NSURL *failedURL;
@property BOOL errorPage;
@property NSInteger unseen;
@property BOOL loadedApp;
@end

@implementation AppDelegate

#pragma mark - server

- (NSString *)root {
    // Install folder: env ADMIN_HELPER_ROOT, else the path in ~/Library/Application Support/AdminHelper/root, else ~/Documents/AdminHelper.
    NSString *e = NSProcessInfo.processInfo.environment[@"ADMIN_HELPER_ROOT"];
    if (!e.length) {
        NSString *f = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/AdminHelper/root"];
        e = [[NSString stringWithContentsOfFile:f encoding:NSUTF8StringEncoding error:nil] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    }
    return e.length ? e : [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/AdminHelper"];
}

- (BOOL)serverUp {
    NSURL *u = [NSURL URLWithString:[kBase stringByAppendingString:@"health"]];
    NSURLRequest *r = [NSURLRequest requestWithURL:u cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:0.8];
    __block BOOL ok = NO;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [[[NSURLSession sharedSession] dataTaskWithRequest:r completionHandler:^(NSData *d, NSURLResponse *resp, NSError *e) {
        if (d) {
            NSString *s = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
            ok = [s containsString:@"admin-helper"];
        }
        dispatch_semaphore_signal(sem);
    }] resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)));
    return ok;
}

- (BOOL)launchServer {
    NSString *root = [self root];
    NSString *data = [root stringByAppendingPathComponent:@"data"];
    [[NSFileManager defaultManager] createDirectoryAtPath:data withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *log = [data stringByAppendingPathComponent:@"server.log"];
    if (![[NSFileManager defaultManager] fileExistsAtPath:log])
        [[NSFileManager defaultManager] createFileAtPath:log contents:nil attributes:nil];
    NSFileHandle *fh = [NSFileHandle fileHandleForWritingAtPath:log];
    [fh seekToEndOfFile];

    NSString *py = @"/opt/homebrew/bin/python3";
    if (![[NSFileManager defaultManager] isExecutableFileAtPath:py]) py = @"/usr/bin/python3";
    NSTask *t = [NSTask new];
    t.executableURL = [NSURL fileURLWithPath:py];
    t.arguments = @[@"-I", [root stringByAppendingPathComponent:@"server.py"]];
    t.currentDirectoryURL = [NSURL fileURLWithPath:root];
    NSMutableDictionary *env = [[[NSProcessInfo processInfo] environment] mutableCopy];
    NSString *home = NSHomeDirectory();
    env[@"PATH"] = [NSString stringWithFormat:@"%@/.local/bin:%@/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", home, root];
    t.environment = env;
    t.standardOutput = fh;
    t.standardError = fh;
    t.standardInput = [NSFileHandle fileHandleWithNullDevice];
    NSError *err = nil;
    return [t launchAndReturnError:&err];
}

- (void)startAndLoad {
    [self showMessage:@"Starting Admin Helper…" detail:nil];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BOOL up = [self serverUp];
        if (!up && [self launchServer]) {
            for (int i = 0; i < 60 && !up; i++) {
                [NSThread sleepForTimeInterval:0.15];
                up = [self serverUp];
            }
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            if (up) {
                self.loadedApp = YES;
                [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:kBase]]];
            } else {
                [self showMessage:@"Admin Helper could not start."
                           detail:@"Details are in data/server.log in the Admin Helper folder. Press ⌘R to try again."];
            }
        });
    });
}

- (void)showMessage:(NSString *)msg detail:(NSString *)detail {
    self.loadedApp = NO;
    NSString *html = [NSString stringWithFormat:
        @"<html><head><style>body{margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,sans-serif;"
         "background:#fbfaf7;color:#6f6b63}@media(prefers-color-scheme:dark){body{background:#1c1c1a;color:#a6a39a}}"
         "div{text-align:center}b{display:block;font-size:17px;font-weight:500;margin-bottom:6px}</style></head>"
         "<body><div><b>%@</b>%@</div></body></html>", msg, detail ?: @""];
    [self.web loadHTMLString:html baseURL:nil];
}

#pragma mark - app lifecycle

- (void)applicationDidFinishLaunching:(NSNotification *)n {
    [self buildMenu];

    WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
    [cfg.userContentController addScriptMessageHandler:self name:@"native"];
    cfg.applicationNameForUserAgent = @"AdminHelperApp/1.0";
    @try { [cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"]; } @catch (NSException *e) {}

    NSRect frame = NSMakeRect(0, 0, 1180, 820);
    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                                        NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
                                                backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"Admin Helper";
    self.window.minSize = NSMakeSize(560, 420);
    self.window.delegate = self;
    self.window.releasedWhenClosed = NO;
    self.window.tabbingMode = NSWindowTabbingModeDisallowed;
    [self.window center];
    [self.window setFrameAutosaveName:@"AdminHelperMain"];

    self.web = [[WKWebView alloc] initWithFrame:frame configuration:cfg];
    self.web.navigationDelegate = self;
    self.web.UIDelegate = self;
    self.web.allowsBackForwardNavigationGestures = NO;
    self.web.allowsMagnification = YES;
    self.web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    FlipView *box = [[FlipView alloc] initWithFrame:frame];
    box.autoresizesSubviews = YES;
    self.web.frame = box.bounds;
    [box addSubview:self.web];
    self.window.contentView = box;
    [self.web addObserver:self forKeyPath:@"title" options:NSKeyValueObservingOptionNew context:nil];

    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];

    [[UNUserNotificationCenter currentNotificationCenter]
        requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
                      completionHandler:^(BOOL granted, NSError *e) {}];

    [self startAndLoad];
}

- (void)observeValueForKeyPath:(NSString *)kp ofObject:(id)o change:(NSDictionary *)c context:(void *)ctx {
    if (o == self.browser) { [self browserPush]; return; }
    if ([kp isEqualToString:@"title"]) {
        NSString *t = self.web.title;
        self.window.title = t.length ? t : @"Admin Helper";
    }
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)a { return NO; }

- (BOOL)applicationShouldHandleReopen:(NSApplication *)a hasVisibleWindows:(BOOL)flag {
    [self.window makeKeyAndOrderFront:nil];
    return YES;
}

- (void)applicationDidBecomeActive:(NSNotification *)n {
    self.unseen = 0;
    NSApp.dockTile.badgeLabel = nil;
}

- (BOOL)windowShouldClose:(NSWindow *)w {
    [w orderOut:nil];  // keep the page (and any running chat) alive; click the Dock icon to bring it back
    return NO;
}

#pragma mark - menu

- (NSMenuItem *)item:(NSString *)title action:(SEL)a key:(NSString *)k mods:(NSEventModifierFlags)m {
    NSMenuItem *i = [[NSMenuItem alloc] initWithTitle:title action:a keyEquivalent:k];
    i.keyEquivalentModifierMask = m;
    return i;
}

- (void)buildMenu {
    NSMenu *bar = [NSMenu new];
    NSEventModifierFlags cmd = NSEventModifierFlagCommand;

    NSMenuItem *appItem = [NSMenuItem new];
    NSMenu *app = [[NSMenu alloc] initWithTitle:@"Admin Helper"];
    [app addItemWithTitle:@"About Admin Helper" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app addItem:[NSMenuItem separatorItem]];
    [app addItem:[self item:@"Hide Admin Helper" action:@selector(hide:) key:@"h" mods:cmd]];
    [app addItem:[self item:@"Hide Others" action:@selector(hideOtherApplications:) key:@"h" mods:cmd | NSEventModifierFlagOption]];
    [app addItemWithTitle:@"Show All" action:@selector(unhideAllApplications:) keyEquivalent:@""];
    [app addItem:[NSMenuItem separatorItem]];
    [app addItem:[self item:@"Quit Admin Helper" action:@selector(terminate:) key:@"q" mods:cmd]];
    appItem.submenu = app;
    [bar addItem:appItem];

    NSMenuItem *editItem = [NSMenuItem new];
    NSMenu *edit = [[NSMenu alloc] initWithTitle:@"Edit"];
    [edit addItem:[self item:@"Undo" action:NSSelectorFromString(@"undo:") key:@"z" mods:cmd]];
    [edit addItem:[self item:@"Redo" action:NSSelectorFromString(@"redo:") key:@"z" mods:cmd | NSEventModifierFlagShift]];
    [edit addItem:[NSMenuItem separatorItem]];
    [edit addItem:[self item:@"Cut" action:@selector(cut:) key:@"x" mods:cmd]];
    [edit addItem:[self item:@"Copy" action:@selector(copy:) key:@"c" mods:cmd]];
    [edit addItem:[self item:@"Paste" action:@selector(paste:) key:@"v" mods:cmd]];
    [edit addItem:[self item:@"Select All" action:@selector(selectAll:) key:@"a" mods:cmd]];
    editItem.submenu = edit;
    [bar addItem:editItem];

    NSMenuItem *viewItem = [NSMenuItem new];
    NSMenu *view = [[NSMenu alloc] initWithTitle:@"View"];
    [view addItem:[self item:@"Reload" action:@selector(reloadPage:) key:@"r" mods:cmd]];
    [view addItem:[NSMenuItem separatorItem]];
    [view addItem:[self item:@"Actual Size" action:@selector(zoomReset:) key:@"0" mods:cmd]];
    [view addItem:[self item:@"Zoom In" action:@selector(zoomIn:) key:@"+" mods:cmd]];
    [view addItem:[self item:@"Zoom Out" action:@selector(zoomOut:) key:@"-" mods:cmd]];
    viewItem.submenu = view;
    [bar addItem:viewItem];

    NSMenuItem *brItem = [NSMenuItem new];
    NSMenu *br = [[NSMenu alloc] initWithTitle:@"Browser"];
    [br addItem:[self item:@"Show or Hide Browser" action:@selector(browserToggle:) key:@"b" mods:cmd]];
    [br addItem:[self item:@"Open Address" action:@selector(browserAddress:) key:@"l" mods:cmd]];
    [br addItem:[NSMenuItem separatorItem]];
    [br addItem:[self item:@"Back" action:@selector(browserBack:) key:@"[" mods:cmd]];
    [br addItem:[self item:@"Forward" action:@selector(browserForward:) key:@"]" mods:cmd]];
    [br addItem:[self item:@"Reload Page" action:@selector(browserReload:) key:@"r" mods:cmd | NSEventModifierFlagShift]];
    brItem.submenu = br;
    [bar addItem:brItem];

    NSMenuItem *winItem = [NSMenuItem new];
    NSMenu *win = [[NSMenu alloc] initWithTitle:@"Window"];
    [win addItem:[self item:@"Minimize" action:@selector(performMiniaturize:) key:@"m" mods:cmd]];
    [win addItem:[self item:@"Zoom" action:@selector(performZoom:) key:@"" mods:0]];
    [win addItem:[self item:@"Close Window" action:@selector(performClose:) key:@"w" mods:cmd]];
    winItem.submenu = win;
    [bar addItem:winItem];
    NSApp.windowsMenu = win;

    NSApp.mainMenu = bar;
}

- (void)browserCmd:(NSString *)c {
    [self.web evaluateJavaScript:[NSString stringWithFormat:@"window.AH&&AH.browser&&AH.browser.menu('%@')", c] completionHandler:nil];
}
- (void)browserToggle:(id)s { [self browserCmd:@"toggle"]; }
- (void)browserAddress:(id)s { [self browserCmd:@"address"]; }
- (void)browserBack:(id)s { [self browserCmd:@"back"]; }
- (void)browserForward:(id)s { [self browserCmd:@"forward"]; }
- (void)browserReload:(id)s { [self browserCmd:@"reload"]; }
- (void)reloadPage:(id)s { if (self.loadedApp) [self.web reload]; else [self startAndLoad]; }
- (void)zoomIn:(id)s { self.web.pageZoom = MIN(self.web.pageZoom + 0.1, 2.0); }
- (void)zoomOut:(id)s { self.web.pageZoom = MAX(self.web.pageZoom - 0.1, 0.6); }
- (void)zoomReset:(id)s { self.web.pageZoom = 1.0; }

#pragma mark - web view

- (BOOL)isLocal:(NSURL *)u {
    NSString *s = u.scheme.lowercaseString;
    if ([s isEqualToString:@"about"] || [s isEqualToString:@"data"] || [s isEqualToString:@"blob"]) return YES;
    return [u.host isEqualToString:@"127.0.0.1"] && u.port.intValue == 8765;
}

- (void)webView:(WKWebView *)w decidePolicyForNavigationAction:(WKNavigationAction *)a
    decisionHandler:(void (^)(WKNavigationActionPolicy))h {
    NSURL *u = a.request.URL;
    if (w == self.browser) {
        NSString *sc = u.scheme.lowercaseString;
        if (!u || [sc isEqualToString:@"http"] || [sc isEqualToString:@"https"] || [sc isEqualToString:@"about"] || [sc isEqualToString:@"blob"] || [sc isEqualToString:@"data"]) { h(WKNavigationActionPolicyAllow); return; }
        if ([sc isEqualToString:@"mailto"] || [sc isEqualToString:@"tel"] || [sc isEqualToString:@"facetime"]) [[NSWorkspace sharedWorkspace] openURL:u];
        h(WKNavigationActionPolicyCancel);   // file:, app schemes and the like never open from a web page
        return;
    }
    if (!u || [self isLocal:u]) { h(WKNavigationActionPolicyAllow); return; }
    [[NSWorkspace sharedWorkspace] openURL:u];  // links open in the normal browser
    h(WKNavigationActionPolicyCancel);
}

// Files the web view cannot show (downloads) go to the normal browser.
- (void)webView:(WKWebView *)w decidePolicyForNavigationResponse:(WKNavigationResponse *)r
    decisionHandler:(void (^)(WKNavigationResponsePolicy))h {
    if (w == self.browser && r.forMainFrame && !r.canShowMIMEType && r.response.URL) {
        [[NSWorkspace sharedWorkspace] openURL:r.response.URL];
        h(WKNavigationResponsePolicyCancel);
        return;
    }
    h(WKNavigationResponsePolicyAllow);
}

- (WKWebView *)webView:(WKWebView *)w createWebViewWithConfiguration:(WKWebViewConfiguration *)c
   forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f {
    if (w == self.browser) {   // new windows and target=_blank open in the same view
        NSString *sc = a.request.URL.scheme.lowercaseString;
        if ([sc isEqualToString:@"http"] || [sc isEqualToString:@"https"]) [w loadRequest:a.request];
        return nil;
    }
    if (a.request.URL) [[NSWorkspace sharedWorkspace] openURL:a.request.URL];
    return nil;
}

- (void)webView:(WKWebView *)w didFailProvisionalNavigation:(WKNavigation *)n withError:(NSError *)e {
    if (e.code == NSURLErrorCancelled) return;
    if (w == self.browser) { [self browserFailed:e]; return; }
    [self startAndLoad];  // server gone (e.g. after a reboot): start it again
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)w { [w reload]; }

- (void)webView:(WKWebView *)w didCommitNavigation:(WKNavigation *)n {
    if (w == self.web) { self.browser.hidden = YES; return; }   // the app page is reloading: it positions the browser again
    if (w == self.browser) { if (self.errorPage) self.errorPage = NO; else self.failedURL = nil; }
}

- (void)webView:(WKWebView *)w didFinishNavigation:(WKNavigation *)n {
    if (w == self.web) [self browserPush];
}
- (void)webView:(WKWebView *)w didFailNavigation:(WKNavigation *)n withError:(NSError *)e {
    if (w == self.browser && e.code != NSURLErrorCancelled) [self browserFailed:e];
}

#pragma mark - browser window

static NSString *Esc(NSString *s) {
    return [[[[s ?: @"" stringByReplacingOccurrencesOfString:@"&" withString:@"&amp;"]
        stringByReplacingOccurrencesOfString:@"<" withString:@"&lt;"]
        stringByReplacingOccurrencesOfString:@">" withString:@"&gt;"]
        stringByReplacingOccurrencesOfString:@"\"" withString:@"&quot;"];
}

- (void)browserFailed:(NSError *)e {
    NSURL *u = e.userInfo[NSURLErrorFailingURLErrorKey] ?: self.browser.URL;
    self.failedURL = u;
    self.errorPage = YES;
    NSString *html = [NSString stringWithFormat:
        @"<html><head><meta charset=utf-8><style>body{margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,sans-serif;"
         "background:#fbfaf7;color:#6f6b63;text-align:center}@media(prefers-color-scheme:dark){body{background:#1c1c1a;color:#a6a39a}}"
         "div{max-width:34em;padding:24px}b{display:block;font-size:17px;font-weight:500;margin-bottom:6px;color:inherit}"
         "small{display:block;margin-top:10px;word-break:break-all;opacity:.8}</style></head>"
         "<body><div><b>This page could not be opened</b>%@<small>%@</small></div></body></html>",
        Esc(e.localizedDescription), Esc(u.absoluteString)];
    [self.browser loadHTMLString:html baseURL:u];
}

- (WKWebView *)ensureBrowser {
    if (self.browser) return self.browser;
    WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];   // no script handlers: web pages cannot reach the app
    cfg.applicationNameForUserAgent = @"Version/17.5 Safari/605.1.15";
    WKWebView *b = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 100, 100) configuration:cfg];
    b.navigationDelegate = self;
    b.UIDelegate = self;
    b.allowsBackForwardNavigationGestures = YES;
    b.allowsMagnification = YES;
    b.hidden = YES;
    b.autoresizingMask = NSViewNotSizable;
    self.browser = b;
    [self.window.contentView addSubview:b positioned:NSWindowAbove relativeTo:self.web];
    for (NSString *k in @[@"URL", @"title", @"loading", @"canGoBack", @"canGoForward", @"estimatedProgress"])
        [b addObserver:self forKeyPath:k options:NSKeyValueObservingOptionNew context:nil];
    return b;
}

// tell the page how the browser is doing (url, title, loading, back/forward)
- (void)browserPush {
    WKWebView *b = self.browser;
    NSURL *u = b.URL;
    NSString *us = (self.failedURL ?: u).absoluteString ?: @"";
    if ([us isEqualToString:@"about:blank"]) us = @"";
    NSDictionary *d = @{ @"url": us, @"title": (self.failedURL ? @"" : b.title) ?: @"", @"loading": @(b.loading),
                         @"back": @(b.canGoBack), @"fwd": @(b.canGoForward), @"progress": @(b.estimatedProgress) };
    NSData *j = [NSJSONSerialization dataWithJSONObject:d options:0 error:nil];
    NSString *js = [NSString stringWithFormat:@"window.AH&&AH.browser&&AH.browser.native(%@)", [[NSString alloc] initWithData:j encoding:NSUTF8StringEncoding]];
    [self.web evaluateJavaScript:js completionHandler:nil];
}

- (void)browserOp:(NSDictionary *)b {
    NSString *op = [b[@"op"] isKindOfClass:[NSString class]] ? b[@"op"] : @"";
    if ([op isEqualToString:@"state"]) { [self browserPush]; return; }
    if ([op isEqualToString:@"focusui"]) { [self.window makeFirstResponder:self.web]; return; }
    if ([op isEqualToString:@"hide"]) { self.browser.hidden = YES; return; }
    if ([op isEqualToString:@"frame"]) {
        if (!self.browser) return;
        CGFloat z = self.web.pageZoom;
        CGFloat x = [b[@"x"] doubleValue] * z, y = [b[@"y"] doubleValue] * z, w = [b[@"w"] doubleValue] * z, h = [b[@"h"] doubleValue] * z;
        self.browser.frame = NSMakeRect(x, y, MAX(w, 1), MAX(h, 1));
        self.browser.hidden = NO;
        return;
    }
    if ([op isEqualToString:@"go"]) {
        NSString *s = [b[@"url"] isKindOfClass:[NSString class]] ? b[@"url"] : @"";
        NSURL *u = [NSURL URLWithString:s];
        NSString *sc = u.scheme.lowercaseString;
        if (!u || !([sc isEqualToString:@"http"] || [sc isEqualToString:@"https"])) return;
        self.failedURL = nil;
        [[self ensureBrowser] loadRequest:[NSURLRequest requestWithURL:u]];
        return;
    }
    WKWebView *w = self.browser;
    if (!w) return;
    if ([op isEqualToString:@"back"]) [w goBack];
    else if ([op isEqualToString:@"forward"]) [w goForward];
    else if ([op isEqualToString:@"stop"]) [w stopLoading];
    else if ([op isEqualToString:@"reload"]) {
        if (self.failedURL) { NSURL *u = self.failedURL; self.failedURL = nil; [w loadRequest:[NSURLRequest requestWithURL:u]]; }
        else [w reload];
    }
    else if ([op isEqualToString:@"external"]) { NSURL *u = self.failedURL ?: w.URL; if (u) [[NSWorkspace sharedWorkspace] openURL:u]; }
    else if ([op isEqualToString:@"focus"]) { if (!w.hidden) [self.window makeFirstResponder:w]; }
}

- (void)webView:(WKWebView *)w runJavaScriptAlertPanelWithMessage:(NSString *)m
    initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(void))h {
    NSAlert *a = [NSAlert new];
    a.messageText = m;
    [a addButtonWithTitle:@"OK"];
    [a beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { h(); }];
}

- (void)webView:(WKWebView *)w runJavaScriptConfirmPanelWithMessage:(NSString *)m
    initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(BOOL))h {
    NSAlert *a = [NSAlert new];
    a.messageText = m;
    [a addButtonWithTitle:@"OK"];
    [a addButtonWithTitle:@"Cancel"];
    [a beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { h(r == NSAlertFirstButtonReturn); }];
}

- (void)webView:(WKWebView *)w runJavaScriptTextInputPanelWithPrompt:(NSString *)p defaultText:(NSString *)d
    initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSString *))h {
    NSAlert *a = [NSAlert new];
    a.messageText = p;
    NSTextField *tf = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 280, 24)];
    tf.stringValue = d ?: @"";
    a.accessoryView = tf;
    [a addButtonWithTitle:@"OK"];
    [a addButtonWithTitle:@"Cancel"];
    [a beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) {
        h(r == NSAlertFirstButtonReturn ? tf.stringValue : nil);
    }];
}

- (void)webView:(WKWebView *)w runOpenPanelWithParameters:(WKOpenPanelParameters *)p
    initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSArray<NSURL *> *))h {
    NSOpenPanel *o = [NSOpenPanel openPanel];
    o.allowsMultipleSelection = p.allowsMultipleSelection;
    o.canChooseFiles = YES;
    o.canChooseDirectories = NO;
    [o beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) {
        h(r == NSModalResponseOK ? o.URLs : nil);
    }];
}

// messages from the page: {type: 'notify', title, body}
- (void)userContentController:(WKUserContentController *)uc didReceiveScriptMessage:(WKScriptMessage *)msg {
    if (![msg.body isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *b = msg.body;
    if ([b[@"type"] isEqualToString:@"browser"]) { [self browserOp:b]; return; }
    if ([b[@"type"] isEqualToString:@"notify"]) {
        if (NSApp.isActive && self.window.isVisible) return;
        self.unseen += 1;
        NSApp.dockTile.badgeLabel = [NSString stringWithFormat:@"%ld", (long)self.unseen];
        [NSApp requestUserAttention:NSInformationalRequest];
        UNMutableNotificationContent *c = [UNMutableNotificationContent new];
        c.title = [b[@"title"] isKindOfClass:[NSString class]] ? b[@"title"] : @"Admin Helper";
        c.body = [b[@"body"] isKindOfClass:[NSString class]] ? b[@"body"] : @"";
        c.sound = [UNNotificationSound defaultSound];
        UNNotificationRequest *r = [UNNotificationRequest requestWithIdentifier:[[NSUUID UUID] UUIDString] content:c trigger:nil];
        [[UNUserNotificationCenter currentNotificationCenter] addNotificationRequest:r withCompletionHandler:nil];
    }
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        app.activationPolicy = NSApplicationActivationPolicyRegular;
        AppDelegate *d = [AppDelegate new];
        app.delegate = d;
        [app run];
    }
    return 0;
}
