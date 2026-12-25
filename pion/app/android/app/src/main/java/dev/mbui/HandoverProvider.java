package dev.mbui;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;

/**
 * What still.fail keeps for monoid, read by monoid alone ({@link Handover}): {@code call("intent")} says what the app
 * gave, {@code call("done", id)} that request {@code id} is over. The caller is who the system says it is, looked at
 * before either; anyone else is told nothing. It reads and writes nothing else.
 */
public final class HandoverProvider extends ContentProvider {
    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Bundle call(String method, String arg, Bundle extras) {
        if (!Handover.isPeer(getContext(), getCallingPackage())) return null;
        if (Handover.INTENT.equals(method)) {
            Bundle b = new Bundle();
            b.putString(Handover.GIVE, Handover.given());
            return b;
        }
        if (Handover.DONE.equals(method)) Handover.doneHeard(arg);
        return null;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] args) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] args) {
        return 0;
    }
}
