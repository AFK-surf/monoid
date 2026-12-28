package dev.mbui;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;

/**
 * Translucent permission trampoline for {@link SpeechCapture}: requests {@link Manifest.permission#RECORD_AUDIO}
 * directly and forwards {@link #onRequestPermissionsResult} back to {@link SpeechCapture}, avoiding reliance on
 * {@code MainActivity}'s {@code onActivityResumed} (which Android 11+ skips when permission is permanently denied).
 */
public final class SpeechPermissionActivity extends Activity {
    static final String EXTRA_GEN = "speech.gen";
    private static final String STATE_ASKED = "speech.asked";
    private static final int ASK = 0x7231;

    private int gen = -1;
    private boolean settled;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        gen = getIntent().getIntExtra(EXTRA_GEN, -1);
        if (!SpeechCapture.attachPermissionActivity(gen, this)) {
            settled = true;
            finish();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            settle(true);
            return;
        }
        if (state != null && state.getBoolean(STATE_ASKED)) return;
        try {
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, ASK);
        } catch (Throwable t) {
            settle(false);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean(STATE_ASKED, true);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != ASK) return;
        boolean granted = (grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED)
                || checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        settle(granted);
    }

    private void settle(boolean granted) {
        if (settled) return;
        settled = true;
        SpeechCapture.onPermissionResult(gen, granted, this);
        finish();
    }

    @Override
    protected void onDestroy() {
        if (isFinishing() && !settled) {
            settled = true;
            SpeechCapture.onPermissionResult(gen, false, this);
        } else {
            SpeechCapture.detachPermissionActivity(gen, this);
        }
        super.onDestroy();
    }
}
