package dev.mbui;

import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/** Run SpeechCapture on the JVM with a manual main queue. The app thread can stop dictation
 * while Android's main thread is still making the recognizer, including the fallback one. */
public final class SpeechCaptureTest {
    private static int failed;
    private static final List<String> events = new ArrayList<>();

    static void said(byte[] json) {
        events.add(new String(json, StandardCharsets.UTF_8));
    }

    private static void expect(String scenario, String... want) {
        if (!events.equals(List.of(want))) {
            System.err.println("FAIL " + scenario + ": " + events + ", expected " + List.of(want));
            failed++;
        }
        events.clear();
    }

    public static void main(String[] args) {
        SpeechCapture.start("native", "");
        SpeechRecognizer.creating = () -> SpeechCapture.stop(true);
        Host.drain();
        expect("commit during creation", "ended");
        if (!SpeechRecognizer.last.destroyed || SpeechRecognizer.last.started) throw new AssertionError("late start");

        SpeechCapture.start("native", "");
        Host.drain();
        SpeechRecognizer.last.listener.onError(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE);
        SpeechRecognizer.creating = () -> SpeechCapture.stop(true);
        Host.drain();
        expect("commit during fallback", "ended");
        if (!SpeechRecognizer.last.destroyed || SpeechRecognizer.last.started) throw new AssertionError("late fallback");

        SpeechRecognizer.onDevice = false;
        SpeechCapture.start("native", "");
        SpeechRecognizer.creating = () -> {
            SpeechCapture.stop(false);
            SpeechCapture.start("native", "");
            throw new IllegalStateException("old creation failed after restart");
        };
        Host.drain();
        expect("cancel and restart", "ended");
        SpeechCapture.stop(true);
        Host.drain();
        expect("wait for the new result");
        SpeechRecognizer.last.listener.onResults(null);
        Host.drain();
        expect("new result", "final", "ended");

        SpeechCapture.start("native", "");
        SpeechRecognizer.creating = () -> { throw new SecurityException(); };
        Host.drain();
        SpeechCapture.stop(true);
        expect("current failure clears the pending start", "error");

        // voiceCall=true uses VOICE_COMMUNICATION (7), 20 ms (320 sample) PCM frames, and echoes reqGen.
        AudioRecord.resetForVoiceCall();
        SpeechCapture.start("pcm", "", true, 20, 42L);
        try {
            if (!AudioRecord.firstRead.await(2, java.util.concurrent.TimeUnit.SECONDS)) {
                throw new AssertionError("reader thread did not invoke read()");
            }
        } catch (InterruptedException e) {
            throw new AssertionError(e);
        }
        SpeechCapture.stop(false);
        if (AudioRecord.lastSource != MediaRecorder.AudioSource.VOICE_COMMUNICATION) {
            throw new AssertionError("expected VOICE_COMMUNICATION (7), got " + AudioRecord.lastSource);
        }
        if (AudioRecord.lastReadLen != 320) {
            throw new AssertionError("expected 20ms frame (320 samples), got " + AudioRecord.lastReadLen);
        }
        expect("voiceCall pcm start and stop", "started#42", "ended#42");

        if (failed > 0) System.exit(1);
        System.out.println("SpeechCaptureTest: ok");
    }
}

class Host {
    private static final ArrayDeque<Runnable> main = new ArrayDeque<>();
    static Host mainHandler() { return new Host(); }
    void post(Runnable run) { main.add(run); }
    static void drain() { while (!main.isEmpty()) main.remove().run(); }
    static Activity activity() { return new Activity(); }
    static void log(String s) {}
}

class SpeechRecognizer {
    static final int ERROR_LANGUAGE_NOT_SUPPORTED = 12, ERROR_LANGUAGE_UNAVAILABLE = 13,
            ERROR_INSUFFICIENT_PERMISSIONS = 9, ERROR_NO_MATCH = 7, ERROR_SPEECH_TIMEOUT = 6;
    static final String RESULTS_RECOGNITION = "results";
    static boolean onDevice = true;
    static SpeechRecognizer last;
    static Runnable creating;
    RecognitionListener listener;
    boolean started, destroyed;

    static boolean isOnDeviceRecognitionAvailable(Context ctx) { return onDevice; }
    static boolean isRecognitionAvailable(Context ctx) { return true; }
    static SpeechRecognizer createOnDeviceSpeechRecognizer(Context ctx) { return createSpeechRecognizer(ctx); }
    static SpeechRecognizer createSpeechRecognizer(Context ctx) {
        Runnable run = creating;
        creating = null;
        if (run != null) run.run();
        return last = new SpeechRecognizer();
    }
    void setRecognitionListener(RecognitionListener l) { listener = l; }
    void startListening(Intent intent) { started = true; }
    void stopListening() {}
    void cancel() {}
    void destroy() { destroyed = true; }
}

interface RecognitionListener {
    void onReadyForSpeech(Bundle b);
    void onBeginningOfSpeech();
    void onRmsChanged(float db);
    void onBufferReceived(byte[] b);
    void onEndOfSpeech();
    void onError(int e);
    void onResults(Bundle b);
    void onPartialResults(Bundle b);
    void onEvent(int type, Bundle b);
}

class JSONObject {
    private String event;
    private long gen;
    JSONObject put(String key, Object value) {
        if (key.equals("event")) event = (String) value;
        else if (key.equals("gen") && value instanceof Number) gen = ((Number) value).longValue();
        return this;
    }
    public String toString() { return gen > 0L ? event + "#" + gen : event; }
}
class Context { PackageManager getPackageManager() { return new PackageManager(); } }
class Activity extends Context {
    Context getApplicationContext() { return this; }
    int checkSelfPermission(String permission) { return PackageManager.PERMISSION_GRANTED; }
    void startActivity(Intent intent) { throw new AssertionError(); }
}
class PackageManager {
    static final int PERMISSION_GRANTED = 0;
    static final String FEATURE_MICROPHONE = "mic";
    boolean hasSystemFeature(String feature) { return true; }
}
class SpeechPermissionActivity extends Activity {
    static final String EXTRA_GEN = "gen";
    boolean isFinishing() { return false; }
    void finish() {}
}
class Manifest { static class permission { static final String RECORD_AUDIO = "audio"; } }
class StillfailApp { static Context app; }
class Build { static class VERSION { static final int SDK_INT = 36; } }
class Bundle { ArrayList<String> getStringArrayList(String key) { return null; } }
class RecognizerIntent {
    static final String ACTION_RECOGNIZE_SPEECH = "recognize", EXTRA_LANGUAGE_MODEL = "model",
            LANGUAGE_MODEL_FREE_FORM = "free", EXTRA_PARTIAL_RESULTS = "partial",
            EXTRA_PREFER_OFFLINE = "offline", EXTRA_LANGUAGE = "language";
}
class Intent {
    static final int FLAG_ACTIVITY_NO_ANIMATION = 0;
    Intent(Object... args) {}
    Intent putExtra(String key, Object value) { return this; }
    Intent addFlags(int flags) { return this; }
}
class AudioFormat { static final int CHANNEL_IN_MONO = 1, ENCODING_PCM_16BIT = 2; }
class MediaRecorder { static class AudioSource { static final int VOICE_RECOGNITION = 0, VOICE_COMMUNICATION = 7; } }
class AudioRecord {
    static final int STATE_INITIALIZED = 1, RECORDSTATE_RECORDING = 3, ERROR_DEAD_OBJECT = -6;
    static volatile int lastSource = -1, lastReadLen = -1;
    static volatile java.util.concurrent.CountDownLatch firstRead = new java.util.concurrent.CountDownLatch(1);
    private volatile boolean stopped;
    static void resetForVoiceCall() {
        lastSource = -1;
        lastReadLen = -1;
        firstRead = new java.util.concurrent.CountDownLatch(1);
    }
    AudioRecord(int... args) {
        if (args.length > 0) lastSource = args[0];
    }
    static int getMinBufferSize(int... args) { return 640; }
    int getState() { return STATE_INITIALIZED; }
    int getRecordingState() { return RECORDSTATE_RECORDING; }
    int read(short[] piece, int start, int len) {
        lastReadLen = piece.length;
        firstRead.countDown();
        while (!stopped) {
            try { Thread.sleep(5); } catch (InterruptedException e) { break; }
        }
        return 0;
    }
    void startRecording() {}
    void stop() { stopped = true; }
    void release() {}
}
