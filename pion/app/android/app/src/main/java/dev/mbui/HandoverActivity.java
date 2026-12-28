package dev.mbui;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import java.util.UUID;

/**
 * still.fail asked by monoid, started for a result ({@link Handover}): the system says who started it, and anyone but
 * monoid is turned away before its request is read. It shows nothing: the app itself is brought to the front, whose core
 * asks the person, and what it answers is this activity's result. Turned or made again by the system it takes up the same
 * request by its key; made again in a new process the request is asked again, and the core goes on where it stood.
 */
public final class HandoverActivity extends Activity {
    private static final String KEY = "handover.key";
    private String key = "";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setResult(RESULT_CANCELED);
        String request = Handover.isPeer(this, getCallingPackage()) ? getIntent().getStringExtra(Handover.REQUEST) : null;
        if (request == null || request.isEmpty() || request.length() > Handover.MOST) {
            finish();
            return;
        }
        String was = state == null ? null : state.getString(KEY);
        key = was == null ? UUID.randomUUID().toString() : was;
        Handover.opened(this, key, request);
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (!key.isEmpty()) state.putString(KEY, key);
    }

    /** The app's answer: this activity's result, and its end. */
    void end(Intent said) {
        setResult(RESULT_OK, said);
        finish();
    }

    @Override
    protected void onDestroy() {
        if (!key.isEmpty()) Handover.closed(this, key, isFinishing());
        super.onDestroy();
    }
}
