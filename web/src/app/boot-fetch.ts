// Minimal boot-time retry and progress-tracking fetch helpers (standard Web APIs only, shared by the app's page and worker).

export const BOOT_RETRY_DELAYS = [0, 1000, 2500, 5000] as const;
export const STALL_TIMEOUT_MS = 20_000;
export const ONLINE_WAIT_MS = 15_000;

export class BootHttpError extends Error {
  readonly status: number;
  constructor(url: string, status: number) {
    super(`${url}: ${status}`);
    this.name = "BootHttpError";
    this.status = status;
  }
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isRetryableBootError(error: unknown): boolean {
  if (error instanceof BootHttpError) return isRetryableHttpStatus(error.status);
  return true;
}

/** Keep attempt 0 exact to hit preload and Service Worker caches; bust browser negative cache on retries. */
export function retryUrl(url: string, attempt: number): string {
  if (!(attempt > 0)) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  return `${base}${base.includes("?") ? "&" : "?"}r=${attempt}${hash}`;
}

export function waitOnline(maxMs = ONLINE_WAIT_MS): Promise<void> {
  if (
    !(maxMs > 0) ||
    typeof navigator === "undefined" ||
    navigator.onLine !== false ||
    typeof globalThis.addEventListener !== "function"
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        globalThis.removeEventListener?.("online", finish);
      } catch {
        // (already removed or unsupported)
      }
      resolve();
    };
    if (Number.isFinite(maxMs)) {
      // (timer: a deadline waiting for the browser to report online again)
      timer = setTimeout(finish, maxMs);
    }
    try {
      globalThis.addEventListener("online", finish, { once: true });
    } catch {
      finish();
    }
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // (timer: backoff between boot retries)
    setTimeout(resolve, ms);
  });
}

export interface RetryBootOptions {
  delays?: readonly number[];
  onlineWaitMs?: number;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  waitForOnline?: (ms: number) => Promise<void>;
}

export async function retryBoot<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryBootOptions = {},
): Promise<T> {
  const rawDelays = opts.delays ?? BOOT_RETRY_DELAYS;
  const delays = rawDelays.length > 0 ? rawDelays : [0];
  const onlineWaitMs = opts.onlineWaitMs ?? ONLINE_WAIT_MS;
  const shouldRetry = opts.shouldRetry ?? isRetryableBootError;
  const sleep = opts.sleep ?? defaultSleep;
  const waitForOnline = opts.waitForOnline ?? waitOnline;

  let lastError: unknown;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (attempt > 0) {
      await waitForOnline(onlineWaitMs);
      const delay = delays[attempt] ?? 0;
      if (delay > 0) await sleep(delay);
    }
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === delays.length - 1 || !shouldRetry(error, attempt)) {
        throw error;
      }
    }
  }
  throw lastError;
}

/** Share one in-flight retried load across concurrent callers, clearing the cache on terminal failure so later calls can retry. */
export function createRetryableLoader<T>(
  load: (attempt: number) => Promise<T>,
  opts?: RetryBootOptions,
): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (pending !== null) return pending;
    const current = retryBoot(load, opts).catch((error: unknown) => {
      if (pending === current) pending = null;
      throw error;
    });
    pending = current;
    return current;
  };
}

export interface FetchWithProgressOptions {
  onProgress?: (loaded: number, total?: number) => void;
  stallMs?: number;
  fetch?: typeof globalThis.fetch;
  init?: RequestInit;
}

/**
 * Fetch `url` with a per-chunk stall timeout and zero-copy ReadableStream progress reporting.
 * Never calls `response.clone()`. Throws `BootHttpError` on non-2xx responses.
 */
export async function fetchWithProgress(
  url: string | URL,
  opts: FetchWithProgressOptions = {},
): Promise<Response> {
  const stallMs = opts.stallMs ?? STALL_TIMEOUT_MS;
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const urlStr = typeof url === "string" ? url : url.href;
  const controller = new AbortController();
  const callerSignal = opts.init?.signal ?? undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let streamDone = false;

  const disarm = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const cleanup = () => {
    disarm();
    callerSignal?.removeEventListener("abort", onCallerAbort);
  };
  const abortWith = (reason: unknown) => {
    cleanup();
    if (!controller.signal.aborted) controller.abort(reason);
    if (!streamDone && streamCtrl !== null) {
      streamDone = true;
      streamCtrl.error(reason);
      void reader?.cancel(reason).catch(() => undefined);
    }
  };
  const onCallerAbort = () => {
    abortWith(callerSignal?.reason ?? new Error(`${urlStr}: aborted`));
  };
  const arm = () => {
    disarm();
    if (Number.isFinite(stallMs) && stallMs > 0 && !streamDone && !controller.signal.aborted) {
      // (timer: abort stalled boot download so retryBoot can recover)
      stallTimer = setTimeout(() => {
        abortWith(new Error(`${urlStr}: stalled after ${stallMs}ms`));
      }, stallMs);
    }
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason ?? new Error(`${urlStr}: aborted`));
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  arm();
  let progressBc: BroadcastChannel | null = null;
  if (!controller.signal.aborted) {
    try {
      const targetUrl = new URL(urlStr, globalThis.location?.href ?? "https://local.invalid");
      if (!targetUrl.searchParams.has("r") && typeof BroadcastChannel === "function") {
        let lastSwLoaded = 0;
        progressBc = new BroadcastChannel("stillfail-boot-progress");
        progressBc.onmessage = (event: MessageEvent) => {
          const data = event.data as { url?: unknown; loaded?: unknown } | null;
          if (data && data.url === targetUrl.href && typeof data.loaded === "number" && data.loaded > lastSwLoaded) {
            lastSwLoaded = data.loaded;
            arm();
          }
        };
      }
    } catch {
      progressBc = null;
    }
  }
  let response: Response;
  try {
    response = await fetchFn(url, { ...opts.init, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    try { progressBc?.close(); } catch {}
  }

  if (controller.signal.aborted) {
    const reason = controller.signal.reason ?? new Error(`${urlStr}: aborted`);
    cleanup();
    void response.body?.cancel(reason).catch(() => undefined);
    throw reason;
  }

  if (!response.ok) {
    cleanup();
    void response.body?.cancel().catch(() => undefined);
    throw new BootHttpError(urlStr, response.status);
  }

  const rawLength = response.headers.has("content-encoding") ? null : response.headers.get("content-length");
  const total = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;

  if (!response.body) {
    cleanup();
    return response;
  }

  try {
    reader = response.body.getReader();
  } catch (error) {
    cleanup();
    throw error;
  }
  const bodyReader = reader;
  let loaded = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      streamCtrl = ctrl;
      arm();
    },
    async pull(ctrl) {
      if (streamDone || controller.signal.aborted) return;
      arm();
      try {
        const { done, value } = await bodyReader.read();
        if (streamDone) return;
        if (done) {
          streamDone = true;
          cleanup();
          ctrl.close();
          return;
        }
        loaded += value.byteLength;
        arm();
        opts.onProgress?.(loaded, total);
        if (streamDone) return;
        ctrl.enqueue(value);
      } catch (error) {
        if (streamDone) return;
        streamDone = true;
        cleanup();
        void bodyReader.cancel(error).catch(() => undefined);
        ctrl.error(error);
      }
    },
    cancel(reason) {
      streamDone = true;
      cleanup();
      if (!controller.signal.aborted) controller.abort(reason);
      return bodyReader.cancel(reason);
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Wait up to `ms` for `promise` to settle; returns true if settled in time, false on timeout. */
export function waitBounded(promise: Promise<unknown>, ms: number): Promise<boolean> {
  if (ms === Number.POSITIVE_INFINITY) {
    return promise.then(() => true, () => true);
  }
  const budget = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return new Promise((resolve) => {
    let done = false;
    // (timer: deadline so optional assets like fonts never block first frame)
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, budget);
    const settled = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(settled, settled);
  });
}
