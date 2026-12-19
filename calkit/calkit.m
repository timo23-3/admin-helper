// calkit: reads the user's calendars (read-only; adding events stays in bin/cal add, which the permission gate checks) through EventKit, Apple's calendar API.
// It needs only the "Calendars" permission (asked once, shown as Admin Helper), not Full Disk Access.
// Used by bin/cal; prints JSON. Build: ./build.sh (installs ../bin/calkit).
//
//   calkit events --from EPOCH --to EPOCH      occurrences in [from, to), recurrences expanded by EventKit
//   calkit calendars
#import <Foundation/Foundation.h>
#import <EventKit/EventKit.h>

static void out(id o) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:o options:0 error:nil];
    fwrite(d.bytes, 1, d.length, stdout);
    fputc('\n', stdout);
}
static int fail(NSString *m) {
    fprintf(stderr, "%s\n", m.UTF8String);
    return 1;
}
static NSString *opt(NSArray *args, NSString *name) {
    NSUInteger i = [args indexOfObject:name];
    return (i != NSNotFound && i + 1 < args.count) ? args[i + 1] : nil;
}

static EKEventStore *storeWithAccess(NSString **err) {
    EKAuthorizationStatus st = [EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent];
    if (st == EKAuthorizationStatusFullAccess) return [EKEventStore new];
    if (st == EKAuthorizationStatusNotDetermined) {   // macOS asks the user once
        EKEventStore *s = [EKEventStore new];
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block BOOL ok = NO;
        [s requestFullAccessToEventsWithCompletion:^(BOOL granted, NSError *e) {
            ok = granted;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)300 * NSEC_PER_SEC));
        if (ok) return [EKEventStore new];
    }
    *err = @"No calendar access. The user can allow it in System Settings → Privacy & Security → Calendars → Admin Helper (Full Access).";
    return nil;
}

static NSDictionary *eventDict(EKEvent *e) {
    return @{@"title": e.title ?: @"", @"start": @(e.startDate.timeIntervalSince1970), @"end": @(e.endDate.timeIntervalSince1970),
             @"all_day": @(e.allDay), @"calendar": e.calendar.title ?: @"", @"account": e.calendar.source.title ?: @"",
             @"location": e.location ?: @"", @"notes": e.notes ?: @"", @"url": e.URL.absoluteString ?: @"",
             @"recurring": @(e.hasRecurrenceRules || e.isDetached)};
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSArray<NSString *> *args = [NSProcessInfo processInfo].arguments;
        NSString *cmd = args.count > 1 ? args[1] : @"";
        if (![@[@"events", @"calendars"] containsObject:cmd])
            return fail(@"usage: calkit events --from EPOCH --to EPOCH | calkit calendars");
        NSString *err = nil;
        EKEventStore *store = storeWithAccess(&err);
        if (!store) return fail(err);

        if ([cmd isEqualToString:@"calendars"]) {
            NSMutableArray *res = [NSMutableArray new];
            for (EKCalendar *c in [store calendarsForEntityType:EKEntityTypeEvent])
                [res addObject:@{@"title": c.title ?: @"", @"account": c.source.title ?: @"", @"writable": @(c.allowsContentModifications)}];
            out(res);
            return 0;
        }

        if ([cmd isEqualToString:@"events"]) {
            NSString *f = opt(args, @"--from"), *t = opt(args, @"--to");
            if (!f || !t) return fail(@"events needs --from and --to (seconds since 1970)");
            NSDate *from = [NSDate dateWithTimeIntervalSince1970:f.doubleValue], *to = [NSDate dateWithTimeIntervalSince1970:t.doubleValue];
            NSMutableArray *res = [NSMutableArray new];
            NSMutableSet *seen = [NSMutableSet new];
            // EventKit searches at most a few years at a time: go year by year, skipping events seen twice
            for (NSDate *a = from; [a compare:to] == NSOrderedAscending;) {
                NSDate *b = [a dateByAddingTimeInterval:365 * 86400];
                if ([b compare:to] == NSOrderedDescending) b = to;
                for (EKEvent *e in [store eventsMatchingPredicate:[store predicateForEventsWithStartDate:a endDate:b calendars:nil]]) {
                    NSString *key = [NSString stringWithFormat:@"%@|%.0f", e.calendarItemIdentifier, e.startDate.timeIntervalSince1970];
                    if ([seen containsObject:key]) continue;
                    [seen addObject:key];
                    [res addObject:eventDict(e)];
                }
                a = b;
            }
            [res sortUsingDescriptors:@[[NSSortDescriptor sortDescriptorWithKey:@"start" ascending:YES]]];
            out(res);
            return 0;
        }

        return 1;
    }
}
