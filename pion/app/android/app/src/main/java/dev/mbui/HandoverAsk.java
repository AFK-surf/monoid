package dev.mbui;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.os.Bundle;

/**
 * monoid asking still.fail ({@link Handover}): starts still.fail's {@link HandoverActivity} for a result, by its exact
 * package once that app was looked at, and says what came back. It shows nothing. Gone without a result (the person came
 * back to monoid by its icon) is put away by them, and asking again is answered from where still.fail stands.
 */
public final class HandoverAsk extends Activity {
    private static final String ASKED = "handover.asked";
    private boolean told;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null && state.getBoolean(ASKED)) return;
        String who = HandoverPeers.beside(getPackageName());
        String request = getIntent().getStringExtra(Handover.REQUEST);
        if (request == null || !Handover.isPeer(this, who)) {
            fail("handover_no_answer");
            return;
        }
        try {
            startActivityForResult(new Intent().setClassName(who, HandoverActivity.class.getName())
                    .putExtra(Handover.REQUEST, request).addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION), 1);
        } catch (ActivityNotFoundException | SecurityException e) {
            fail("handover_no_answer");
        }
    }

    private void fail(String why) {
        if (!told) {
            told = true;
            Handover.failed(why);
        }
        finish();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean(ASKED, true);
    }

    @Override
    protected void onActivityResult(int request, int code, Intent data) {
        super.onActivityResult(request, code, data);
        String answer = code == RESULT_OK && data != null ? data.getStringExtra(Handover.ANSWER) : null;
        if (answer != null && !answer.isEmpty() && answer.length() <= Handover.MOST) {
            told = true;
            Handover.answerCame(answer);
            finish();
            return;
        }
        String why = data == null ? null : data.getStringExtra(Handover.ERROR);
        fail(why == null || why.isEmpty() ? "user_cancelled" : why);
    }

    @Override
    protected void onDestroy() {
        if (isFinishing() && !told) {
            told = true;
            Handover.failed("user_cancelled");
        }
        super.onDestroy();
    }
}
