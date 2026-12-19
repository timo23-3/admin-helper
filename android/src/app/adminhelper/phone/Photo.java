package app.adminhelper.phone;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;

import java.io.File;
import java.io.FileNotFoundException;

/** Gives the camera app one file in this app's private cache to write a photo to, so photos of letters never reach the gallery. */
public class Photo extends ContentProvider {
    static File file(Context c, String name) { return new File(new File(c.getCacheDir(), "photos"), name); }

    static Uri fresh(Context c) {
        String name = "photo-" + new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.ROOT).format(new java.util.Date()) + ".jpg";
        file(c, name).getParentFile().mkdirs();
        return new Uri.Builder().scheme("content").authority("app.adminhelper.phone.photo").appendPath(name).build();
    }

    @Override public ParcelFileDescriptor openFile(Uri u, String mode) throws FileNotFoundException {
        String name = u.getLastPathSegment();
        if (name == null || !name.matches("photo-[0-9-]+\\.jpg")) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(file(getContext(), name), ParcelFileDescriptor.parseMode(mode));
    }

    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri u) { return "image/jpeg"; }
    @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
}
