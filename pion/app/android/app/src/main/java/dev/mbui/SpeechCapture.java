package dev.mbui;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import dev.invar.Host;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import org.json.JSONObject;

/**
 * The app's voice input on Android: the native half of sfbase's speech_input.pion, asked through
 * stillfail_speech_android.c ({@code speech.capabilities}, {@code speech.start}, {@code speech.stop}) and saying what it
 * hears on the {@code speech} channel ({@link #said}). {@code pcm}: the microphone through {@link AudioRecord} at 16 kHz
 * mono 16-bit, read on a thread of its own in 100 ms pieces, each handed on with how loud it was. {@code native}: the
 * system's own {@link SpeechRecognizer} (on the device where it can), its guesses said as {@code partial}, its last
 * words as {@code final} once stopped with a commit, then {@code ended}. The microphone runs only between a start and its
 * stop. Its permission is requested through {@link SpeechPermissionActivity} so {@code onRequestPermissionsResult}
 * settles both normal grants/denials and Android 11+ permanent denials immediately without relying on
 * {@code onActivityResumed}. Host state is read only through {@code dev.invar.Host}'s public accessors.
 */
final class SpeechCapture {
    private SpeechCapture() {}

    /** What is said on the {@code speech} channel: its JSON (UTF-8) and, for {@code pcm}, the samples beside it. */
    static native void said(byte[] json, byte[] pcm);

    private static final int RATE = 16000;
    private static final int PIECE = 1600;

    private static int generation;
    private static long askedReqGen;
    private static boolean waitingAsk;
    private static String askedMode = "";
    private static String askedLocale = "";
    private static boolean askedVoiceCall;
    private static int askedPiece = PIECE;
    private static AudioRecord recorder;
    private static SpeechRecognizer recognizer;
    private static boolean committing;
    /** The system's recognizer asked for on the main thread, not made yet: a stop meanwhile ends it there. */
    private static boolean pendingNative;
    private static SpeechPermissionActivity permissionActivity;

    private static void say(JSONObject o) {
        said(o.toString().getBytes(StandardCharsets.UTF_8), null);
    }

    private static JSONObject withGen(JSONObject o, long reqGen) throws Exception {
        if (reqGen > 0L) o.put("gen", reqGen);
        return o;
    }

    private static void sayEvent(String event, long reqGen) {
        try {
            say(withGen(new JSONObject().put("event", event), reqGen));
        } catch (Exception ignored) {
        }
    }

    private static void sayWords(String event, String text, long reqGen) {
        try {
            say(withGen(new JSONObject().put("event", event).put("text", text == null ? "" : text), reqGen));
        } catch (Exception ignored) {
        }
    }

    private static void sayError(String code, long reqGen) {
        try {
            say(withGen(new JSONObject().put("event", "error").put("code", code).put("message", ""), reqGen));
        } catch (Exception ignored) {
        }
    }

    private static void sayLevel(double level, long reqGen) {
        try {
            say(withGen(new JSONObject().put("event", "level").put("level", level), reqGen));
        } catch (Exception ignored) {
        }
    }

    /** How loud a piece's RMS (of full scale) is shown, as speech_pcm.h's {@code sf_speech_level_of}. */
    static double levelOf(double rms) {
        if (rms <= 0.0) return 0.0;
        double l = (20.0 * Math.log10(rms) + 50.0) / 40.0;
        return l < 0.0 ? 0.0 : Math.min(1.0, l);
    }

    private static boolean hasOnDeviceRecognition(Context c) {
        return Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(c);
    }

    private static boolean isOnDeviceLanguageError(int error) {
        return error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED
                || error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE;
    }

    /** {@code {"native":…,"pcm":…}}: the system's recognizer here, and a microphone. */
    static String capabilities() {
        Activity a = Host.activity();
        Context c = a != null ? a : StillfailApp.app;
        boolean mic = c != null && c.getPackageManager().hasSystemFeature(PackageManager.FEATURE_MICROPHONE);
        boolean nat = mic && (SpeechRecognizer.isRecognitionAvailable(c) || hasOnDeviceRecognition(c));
        return "{\"native\":" + nat + ",\"pcm\":" + mic + ",\"device\":true}";
    }

    static synchronized void start(String mode, String locale) {
        start(mode, locale, false, 100, 0L);
    }

    static synchronized void start(String mode, String locale, boolean voiceCall, int pieceMs) {
        start(mode, locale, voiceCall, pieceMs, 0L);
    }

    static synchronized void start(String mode, String locale, boolean voiceCall, int pieceMs, long reqGen) {
        stopLocked(false);
        final int gen = ++generation;
        askedReqGen = reqGen;
        Activity a = Host.activity();
        if (a == null) {
            sayError("unavailable", reqGen);
            return;
        }
        askedMode = mode;
        askedLocale = locale;
        askedVoiceCall = voiceCall && !"native".equals(mode);
        int wantPiece = PIECE;
        if (pieceMs >= 10 && pieceMs <= 100) {
            wantPiece = Math.max(160, Math.min(PIECE, (RATE * pieceMs) / 1000));
        } else if (askedVoiceCall) {
            wantPiece = 320;
        }
        askedPiece = askedVoiceCall ? wantPiece : PIECE;
        if (a.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            begin(a, gen, reqGen);
            return;
        }
        waitingAsk = true;
        Host.mainHandler().post(() -> launchPermissionAsk(a, gen, reqGen));
    }

    private static void launchPermissionAsk(Activity fallback, final int gen, final long reqGen) {
        Activity target;
        synchronized (SpeechCapture.class) {
            if (gen != generation || !waitingAsk) return;
            Activity current = Host.activity();
            target = current != null ? current : fallback;
            if (target.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                waitingAsk = false;
                begin(target, gen, reqGen);
                return;
            }
        }
        try {
            target.startActivity(new Intent(target, SpeechPermissionActivity.class)
                    .putExtra(SpeechPermissionActivity.EXTRA_GEN, gen)
                    .addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION));
        } catch (Throwable t) {
            boolean emitDenied;
            synchronized (SpeechCapture.class) {
                emitDenied = gen == generation && waitingAsk;
                if (emitDenied) waitingAsk = false;
            }
            if (emitDenied) sayError("denied", reqGen);
        }
    }

    static synchronized boolean attachPermissionActivity(int gen, SpeechPermissionActivity act) {
        if (gen != generation || !waitingAsk) return false;
        permissionActivity = act;
        return true;
    }

    static synchronized void detachPermissionActivity(int gen, SpeechPermissionActivity act) {
        if (permissionActivity == act) permissionActivity = null;
    }

    static void onPermissionResult(int gen, boolean granted, SpeechPermissionActivity act) {
        boolean emitDenied = false;
        long reqGen;
        synchronized (SpeechCapture.class) {
            if (permissionActivity == act) permissionActivity = null;
            if (gen != generation || !waitingAsk) return;
            waitingAsk = false;
            reqGen = askedReqGen;
            if (granted) {
                Activity a = Host.activity();
                begin(a != null ? a : act, gen, reqGen);
                return;
            }
            emitDenied = true;
        }
        if (emitDenied) sayError("denied", reqGen);
    }

    // (under the lock) the microphone, or the system's recognizer, begun for start `gen`
    private static void begin(Activity a, int gen, long reqGen) {
        if ("native".equals(askedMode)) {
            final String locale = askedLocale;
            pendingNative = true;
            Host.mainHandler().post(() -> beginNative(a, gen, reqGen, locale, true));
        } else {
            beginPcm(gen, reqGen);
        }
    }

    private static void beginPcm(final int gen, final long reqGen) {
        final int pieceLen = askedPiece;
        final int source = askedVoiceCall ? MediaRecorder.AudioSource.VOICE_COMMUNICATION : MediaRecorder.AudioSource.VOICE_RECOGNITION;
        int least = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord created = null;
        try {
            created = new AudioRecord(source, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(least, pieceLen * 2 * 4));
            if (created.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("not initialized");
            created.startRecording();
            if (created.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IllegalStateException("not recording");
            }
        } catch (Throwable t) {
            if (created != null) {
                try { created.stop(); } catch (Throwable ignored) {}
                try { created.release(); } catch (Throwable ignored) {}
            }
            sayError(t instanceof SecurityException ? "denied" : "unavailable", reqGen);
            return;
        }
        final AudioRecord r = created;
        recorder = r;
        sayEvent("started", reqGen);
        // (the reader alone releases the recorder, as it ends: a stop only stops it, waking a read under way, so it is
        // never released while read)
        final int pieceLenFinal = pieceLen;
        Thread reader = new Thread(() -> {
            try {
                readPieces(r, gen, reqGen, pieceLenFinal);
            } catch (Throwable t) {
                failActiveRecorder(r, gen, reqGen, "failed");
            } finally {
                try { r.stop(); } catch (Throwable ignored) {}
                try { r.release(); } catch (Throwable ignored) {}
            }
        }, "stillfail-speech");
        reader.setDaemon(true);
        try {
            reader.start();
        } catch (Throwable t) {
            synchronized (SpeechCapture.class) {
                if (recorder == r) recorder = null;
            }
            try { r.stop(); } catch (Throwable ignored) {}
            try { r.release(); } catch (Throwable ignored) {}
            sayError("unavailable", reqGen);
        }
    }

    private static void failActiveRecorder(final AudioRecord r, final int gen, final long reqGen, String code) {
        boolean unexpected;
        synchronized (SpeechCapture.class) {
            unexpected = gen == generation && recorder == r;
            if (unexpected) {
                recorder = null;
                generation++;
            }
        }
        if (unexpected) sayError(code, reqGen);
    }

    // (on the reader's thread) start `gen`'s pieces read and said till it is stopped or the recorder fails
    private static void readPieces(final AudioRecord r, final int gen, final long reqGen, final int pieceLen) {
        short[] piece = new short[pieceLen];
        byte[] bytes = new byte[pieceLen * 2];
        int ms = Math.max(1, (pieceLen * 1000) / RATE);
        while (true) {
            synchronized (SpeechCapture.class) {
                if (gen != generation || recorder != r) break;
            }
            int got = 0;
            int readResult = 0;
            while (got < pieceLen) {
                int n = r.read(piece, got, pieceLen - got);
                if (n <= 0) {
                    readResult = n;
                    break;
                }
                got += n;
            }
            if (got < pieceLen) {
                failActiveRecorder(r, gen, reqGen, readResult == AudioRecord.ERROR_DEAD_OBJECT ? "unavailable" : "failed");
                break;
            }
            double sum = 0.0;
            for (int i = 0; i < pieceLen; i++) {
                short s = piece[i];
                sum += (s / 32768.0) * (s / 32768.0);
                bytes[2 * i] = (byte) (s & 0xff);
                bytes[2 * i + 1] = (byte) ((s >> 8) & 0xff);
            }
            double level = levelOf(Math.sqrt(sum / pieceLen));
            synchronized (SpeechCapture.class) {
                if (gen != generation || recorder != r) break;
            }
            String genPart = reqGen > 0L ? ",\"gen\":" + reqGen : "";
            said(("{\"event\":\"pcm\"" + genPart + ",\"rms\":" + String.format(java.util.Locale.ROOT, "%.3f", level) + ",\"ms\":" + ms + "}").getBytes(StandardCharsets.UTF_8), bytes);
        }
    }

    private static synchronized void failPendingNative(int gen, long reqGen, String code) {
        if (gen != generation || !pendingNative) return;
        pendingNative = false;
        sayError(code, reqGen);
    }

    // (on the main thread, as the recognizer asks)
    private static void beginNative(Activity a, final int gen, final long reqGen, String locale, boolean allowOnDevice) {
        synchronized (SpeechCapture.class) {
            if (gen != generation) return;
        }
        // A release on the app thread still needs an end while Android creates the recognizer.
        // Keep this start pending until the recognizer takes its place under the same lock.
        Activity current = Host.activity();
        Context ctx = current != null ? current : a.getApplicationContext();
        boolean useOnDevice = allowOnDevice && hasOnDeviceRecognition(ctx);
        boolean hasDefault = SpeechRecognizer.isRecognitionAvailable(ctx);
        SpeechRecognizer created = null;
        try {
            if (useOnDevice) {
                try {
                    created = SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx);
                } catch (Throwable t) {
                    if (!hasDefault) throw t;
                    Host.log("speech: createOnDeviceSpeechRecognizer failed, falling back to default recognizer: " + t);
                    useOnDevice = false;
                    created = SpeechRecognizer.createSpeechRecognizer(ctx);
                }
            } else {
                if (!hasDefault) {
                    failPendingNative(gen, reqGen, "unavailable");
                    return;
                }
                created = SpeechRecognizer.createSpeechRecognizer(ctx);
            }
        } catch (Throwable t) {
            failPendingNative(gen, reqGen, t instanceof SecurityException ? "denied" : "unavailable");
            return;
        }
        final SpeechRecognizer rec = created;
        final boolean onDevice = useOnDevice;
        final boolean canFallback = onDevice && hasDefault;
        rec.setRecognitionListener(new RecognitionListener() {
            private boolean mine() {
                synchronized (SpeechCapture.class) {
                    return gen == generation && recognizer == rec;
                }
            }
            @Override public void onReadyForSpeech(Bundle b) { if (mine()) sayEvent("started", reqGen); }
            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float db) { if (mine()) sayLevel(Math.max(0.0, Math.min(1.0, (db + 2.0) / 12.0)), reqGen); }
            @Override public void onBufferReceived(byte[] b) {}
            @Override public void onEndOfSpeech() {}
            @Override public void onError(int error) {
                if (!mine()) return;
                boolean done;
                boolean fallback;
                synchronized (SpeechCapture.class) {
                    done = committing;
                    fallback = !done && canFallback && isOnDeviceLanguageError(error);
                    if (fallback) {
                        recognizer = null;
                        pendingNative = true;
                    } else {
                        stopLocked(false);
                    }
                }
                if (fallback) {
                    try { rec.cancel(); } catch (Throwable ignored) {}
                    try { rec.destroy(); } catch (Throwable ignored) {}
                    Host.log("speech: on-device recognizer unavailable for locale (error=" + error + "), falling back to default recognizer");
                    Host.mainHandler().post(() -> beginNative(a, gen, reqGen, locale, false));
                    return;
                }
                if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) sayError("denied", reqGen);
                else if (done || error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) sayEvent("ended", reqGen);
                else sayError("failed", reqGen);
            }
            @Override public void onResults(Bundle b) {
                if (!mine()) return;
                sayWords("final", first(b), reqGen);
                synchronized (SpeechCapture.class) {
                    stopLocked(false);
                }
                sayEvent("ended", reqGen);
            }
            @Override public void onPartialResults(Bundle b) { if (mine()) sayWords("partial", first(b), reqGen); }
            @Override public void onEvent(int type, Bundle b) {}
        });
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        if (onDevice) intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
        if (locale != null && !locale.isEmpty()) intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale);
        synchronized (SpeechCapture.class) {
            if (gen != generation) {
                rec.destroy();
                return;
            }
            pendingNative = false;
            recognizer = rec;
            committing = false;
        }
        try {
            rec.startListening(intent);
        } catch (Throwable t) {
            boolean active;
            synchronized (SpeechCapture.class) {
                active = gen == generation && recognizer == rec;
                if (active) stopLocked(false);
            }
            if (active) sayError(t instanceof SecurityException ? "denied" : "failed", reqGen);
        }
    }

    private static String first(Bundle b) {
        ArrayList<String> got = b == null ? null : b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return got == null || got.isEmpty() ? "" : got.get(0);
    }

    static synchronized void stop(boolean commit) {
        if (recognizer != null && commit) {
            // (its last words come as the recognizer finishes: onResults, then `ended`)
            committing = true;
            final SpeechRecognizer rec = recognizer;
            Host.mainHandler().post(rec::stopListening);
            return;
        }
        boolean was = recorder != null || recognizer != null || waitingAsk || pendingNative;
        long reqGen = askedReqGen;
        stopLocked(true);
        if (was) sayEvent("ended", reqGen);
    }

    // (under the lock) whatever runs let go of; `next`: a later start's callbacks only are heard
    private static void stopLocked(boolean next) {
        if (next) generation++;
        waitingAsk = false;
        pendingNative = false;
        final SpeechPermissionActivity permAct = permissionActivity;
        permissionActivity = null;
        if (permAct != null) {
            Host.mainHandler().post(() -> {
                if (!permAct.isFinishing()) permAct.finish();
            });
        }
        final AudioRecord r = recorder;
        recorder = null;
        if (r != null) {
            // (stopped alone: its reader, woken from its read, releases it)
            Thread stopper = new Thread(() -> {
                try { r.stop(); } catch (Throwable ignored) {}
            }, "stillfail-speech-stop");
            stopper.setDaemon(true);
            stopper.start();
        }
        final SpeechRecognizer rec = recognizer;
        recognizer = null;
        committing = false;
        if (rec != null) {
            Host.mainHandler().post(() -> {
                try { rec.cancel(); } catch (Throwable ignored) {}
                try { rec.destroy(); } catch (Throwable ignored) {}
            });
        }
    }
}
