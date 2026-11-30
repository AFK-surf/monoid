package dev.mbui;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** Runs on a JVM without Android; see scripts/urlopener_test.sh. */
public final class UrlLaunchQueueTest {
    private static int failures;

    private static void expect(String name, Object actual, Object expected) {
        if (!java.util.Objects.equals(actual, expected)) {
            System.err.println("FAIL " + name + ": got " + actual + ", expected " + expected);
            failures++;
        }
    }

    public static void main(String[] args) throws Exception {
        // 1. FIFO ordering + validation + bounded capacity (synchronous manual drain).
        List<String> seen = new ArrayList<>();
        List<String> failed = new ArrayList<>();
        List<String> errors = new ArrayList<>();
        UrlLaunchQueue manual = new UrlLaunchQueue(new UrlLaunchQueue.Ops() {
            @Override
            public boolean launch(boolean customTab, String url, Runnable onFailed) {
                seen.add((customTab ? "tab:" : "url:") + url);
                if (url.contains("throw")) throw new RuntimeException("boom");
                if (url.contains("none")) return false;
                return true;
            }

            @Override
            public void onFailure(Runnable onFailed) {
                if (onFailed != null) onFailed.run();
            }

            @Override
            public void logError(String msg, Throwable error) {
                errors.add(msg + ":" + error.getMessage());
            }
        }, 3, false);

        expect("reject null url", manual.enqueue(false, null, null), false);
        expect("reject empty url", manual.enqueue(true, "", null), false);
        expect("enqueue 1", manual.enqueue(false, "https://a.example", null), true);
        expect("enqueue 2", manual.enqueue(true, "https://none.example", () -> failed.add("none")), true);
        expect("enqueue 3", manual.enqueue(true, "https://throw.example", () -> failed.add("throw")), true);
        expect("reject when full", manual.enqueue(false, "https://overflow.example", null), false);
        expect("pending count at cap", manual.pendingCount(), 3);

        expect("drain 1", manual.drainOne(), true);
        expect("drain 2", manual.drainOne(), true);
        expect("drain 3", manual.drainOne(), true);
        expect("drain empty", manual.drainOne(), false);

        expect("fifo order", seen, Arrays.asList(
                "url:https://a.example",
                "tab:https://none.example",
                "tab:https://throw.example"));
        expect("failure callbacks fired for none + throw", failed, Arrays.asList("none", "throw"));
        expect("error logged for throw", errors, Collections.singletonList("url-launch worker failed:boom"));

        // 2. Async daemon worker thread isolation, non-blocking enqueue, and survival after RuntimeException.
        CountDownLatch blockFirst = new CountDownLatch(1);
        CountDownLatch enteredFirst = new CountDownLatch(1);
        List<String> asyncSeen = Collections.synchronizedList(new ArrayList<>());
        AtomicInteger asyncFailures = new AtomicInteger();
        AtomicInteger asyncErrors = new AtomicInteger();
        String callerThread = Thread.currentThread().getName();
        List<String> workerThreads = Collections.synchronizedList(new ArrayList<>());

        UrlLaunchQueue async = new UrlLaunchQueue(new UrlLaunchQueue.Ops() {
            @Override
            public boolean launch(boolean customTab, String url, Runnable onFailed) {
                workerThreads.add(Thread.currentThread().getName());
                if ("https://slow.example".equals(url)) {
                    enteredFirst.countDown();
                    try {
                        blockFirst.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException ignored) {
                    }
                }
                asyncSeen.add((customTab ? "tab:" : "url:") + url);
                if ("https://crash.example".equals(url)) throw new IllegalStateException("binder dead");
                return !"https://missing.example".equals(url);
            }

            @Override
            public void onFailure(Runnable onFailed) {
                if (onFailed != null) onFailed.run();
            }

            @Override
            public void logError(String msg, Throwable error) {
                asyncErrors.incrementAndGet();
            }
        });

        expect("async enqueue slow", async.enqueue(false, "https://slow.example", null), true);
        expect("worker entered slow task", enteredFirst.await(5, TimeUnit.SECONDS), true);
        // Enqueueing while worker is blocked must return immediately without waiting for slow Binder IPC.
        expect("async enqueue crash while slow blocked", async.enqueue(true, "https://crash.example", asyncFailures::incrementAndGet), true);
        expect("async enqueue missing while slow blocked", async.enqueue(true, "https://missing.example", asyncFailures::incrementAndGet), true);
        expect("async enqueue after crash", async.enqueue(false, "https://after.example", null), true);
        blockFirst.countDown();
        expect("async awaitIdle", async.awaitIdle(5000), true);
        async.shutdown();
        expect("reject after shutdown", async.enqueue(false, "https://closed.example", null), false);

        expect("async fifo preserved", asyncSeen, Arrays.asList(
                "url:https://slow.example",
                "tab:https://crash.example",
                "tab:https://missing.example",
                "url:https://after.example"));
        expect("async failure count", asyncFailures.get(), 2);
        expect("async error count", asyncErrors.get(), 1);
        for (String tn : workerThreads) {
            expect("ran off caller thread", !tn.equals(callerThread), true);
            expect("worker thread name", tn, "mbui-url-launch");
        }

        if (failures != 0) throw new AssertionError(failures + " UrlLaunchQueue test(s) failed");
        System.out.println("UrlLaunchQueue tests passed");
    }
}
