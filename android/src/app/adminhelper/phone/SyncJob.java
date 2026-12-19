package app.adminhelper.phone;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** Hands waiting messages to the Mac while the app is closed. */
public class SyncJob extends JobService {
    @Override public boolean onStartJob(JobParameters p) {
        new Thread(() -> {
            try { Mac.sync(getApplicationContext()); } catch (Exception e) { /* the Mac is off: the next run tries again */ }
            jobFinished(p, false);
        }).start();
        return true;
    }
    @Override public boolean onStopJob(JobParameters p) { return false; }
}
