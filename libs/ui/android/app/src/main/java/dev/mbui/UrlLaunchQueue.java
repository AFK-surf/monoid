package dev.mbui;

import java.util.ArrayDeque;
import java.util.Objects;

/**
 * Pure-Java single-lock bounded FIFO worker queue for Android external URL / Custom Tab launching (no Android imports
 * so {@code UrlLaunchQueueTest} runs on any JVM).
 *
 * Keeps {@code PackageManager.queryIntentActivities}, {@code resolveActivity}, and
 * {@code DomainVerificationManager.getDomainVerificationUserState} Binder IPCs off both {@code mbui-logic} and the
 * Android main Looper.
 */
final class UrlLaunchQueue {
    static final int DEFAULT_MAX_PENDING = 64;

    interface Ops {
        /**
         * Resolves and schedules a launch on the background worker thread. Must not block on UI locks; if resolution
         * finds no handler, invokes {@link #onFailure(Runnable)} or returns {@code false}.
         */
        boolean launch(boolean customTab, String url, Runnable onFailed);

        /** Delivers {@code onFailed} (when non-null) on the caller's main thread. */
        void onFailure(Runnable onFailed);

        /** Logs an unexpected worker error without exposing sensitive URL details beyond message. */
        void logError(String msg, Throwable error);
    }

    private static final class Task {
        final boolean customTab;
        final String url;
        final Runnable onFailed;

        Task(boolean customTab, String url, Runnable onFailed) {
            this.customTab = customTab;
            this.url = url;
            this.onFailed = onFailed;
        }
    }

    private final Ops ops;
    private final int maxPending;
    private final boolean autoStart;
    private final Object lock = new Object();
    private final ArrayDeque<Task> pending = new ArrayDeque<>();
    private Thread worker;
    private boolean busy;
    private boolean closed;

    UrlLaunchQueue(Ops ops) {
        this(ops, DEFAULT_MAX_PENDING, true);
    }

    UrlLaunchQueue(Ops ops, int maxPending, boolean autoStart) {
        this.ops = Objects.requireNonNull(ops, "ops");
        this.maxPending = Math.max(1, maxPending);
        this.autoStart = autoStart;
    }

    /** Enqueues a URL or Custom Tab launch; returns false when invalid, closed, or queue is full. */
    boolean enqueue(boolean customTab, String url, Runnable onFailed) {
        if (url == null || url.isEmpty()) return false;
        synchronized (lock) {
            if (closed || pending.size() >= maxPending) return false;
            pending.addLast(new Task(customTab, url, onFailed));
            if (autoStart && worker == null) {
                worker = new Thread(this::workerLoop, "mbui-url-launch");
                worker.setDaemon(true);
                worker.start();
            }
            lock.notifyAll();
            return true;
        }
    }

    /** Runs one queued task synchronously on the current thread (for deterministic JVM tests). */
    boolean drainOne() {
        Task task;
        synchronized (lock) {
            task = pending.pollFirst();
            if (task == null) return false;
            busy = true;
        }
        try {
            runTask(task);
        } finally {
            synchronized (lock) {
                busy = false;
                lock.notifyAll();
            }
        }
        return true;
    }

    /** Waits until all currently queued and in-flight tasks finish (returns false on timeout/interrupt). */
    boolean awaitIdle(long timeoutMs) {
        long deadline = System.nanoTime() + Math.max(0L, timeoutMs) * 1_000_000L;
        synchronized (lock) {
            while (!pending.isEmpty() || busy) {
                long remNs = deadline - System.nanoTime();
                if (remNs <= 0L) return false;
                long ms = remNs / 1_000_000L;
                int ns = (int) (remNs % 1_000_000L);
                try {
                    lock.wait(ms, ns);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
            return true;
        }
    }

    /** Stops accepting new tasks and wakes the worker to exit after pending tasks finish. */
    void shutdown() {
        synchronized (lock) {
            closed = true;
            lock.notifyAll();
        }
    }

    int pendingCount() {
        synchronized (lock) {
            return pending.size();
        }
    }

    private void workerLoop() {
        for (;;) {
            Task task;
            synchronized (lock) {
                while (pending.isEmpty() && !closed) {
                    try {
                        lock.wait();
                    } catch (InterruptedException e) {
                        if (closed) return;
                    }
                }
                task = pending.pollFirst();
                if (task == null) {
                    if (closed) return;
                    continue;
                }
                busy = true;
            }
            try {
                runTask(task);
            } finally {
                synchronized (lock) {
                    busy = false;
                    lock.notifyAll();
                }
            }
        }
    }

    private void runTask(Task task) {
        boolean ok = false;
        try {
            ok = ops.launch(task.customTab, task.url, task.onFailed);
        } catch (Throwable t) {
            try {
                ops.logError("url-launch worker failed", t);
            } catch (Throwable ignored) {
            }
        }
        if (!ok && task.onFailed != null) {
            try {
                ops.onFailure(task.onFailed);
            } catch (Throwable t) {
                try {
                    ops.logError("url-launch failure callback failed", t);
                } catch (Throwable ignored) {
                }
            }
        }
    }
}
