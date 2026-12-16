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
  if (attempt <= 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}r=${attempt}`;
}

export function waitOnline(maxMs = ONLINE_WAIT_MS): Promise<void> {
  if (typeof navigator === "undefined" || navigator.onLine !== false || typeof addEventListener !== "function") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      removeEventListener("online", finish);
      resolve();
    };
    // (timer: a deadline waiting for the browser to report online again)
    const timer = setTimeout(finish, maxMs);
    addEventListener("online", finish, { once: true });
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
  const delays = opts.delays ?? BOOT_RETRY_DELAYS;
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
  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  const disarm = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const arm = () => {
    disarm();
    if (stallMs > 0) {
      // (timer: abort stalled boot download so retryBoot can recover)
      stallTimer = setTimeout(() => {
        controller.abort(new Error(`${urlStr}: stalled after ${stallMs}ms`));
      }, stallMs);
    }
  };

  arm();
  let progressBc: BroadcastChannel | null = null;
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
  let response: Response;
  try {
    response = await fetchFn(url, { ...opts.init, signal: controller.signal });
  } catch (error) {
    disarm();
    throw error;
  } finally {
    try { progressBc?.close(); } catch {}
  }

  if (!response.ok) {
    disarm();
    void response.body?.cancel();
    throw new BootHttpError(urlStr, response.status);
  }

  const rawLength = response.headers.has("content-encoding") ? null : response.headers.get("content-length");
  const total = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;

  if (!response.body) {
    disarm();
    return response;
  }

  const reader = response.body.getReader();
  let loaded = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      arm();
      try {
        const { done, value } = await reader.read();
        if (done) {
          disarm();
          ctrl.close();
          return;
        }
        loaded += value.byteLength;
        arm();
        opts.onProgress?.(loaded, total);
        ctrl.enqueue(value);
      } catch (error) {
        disarm();
        ctrl.error(error);
      }
    },
    cancel(reason) {
      disarm();
      return reader.cancel(reason);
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
  return new Promise((resolve) => {
    let done = false;
    // (timer: deadline so optional assets like fonts never block first frame)
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, ms);
    const settled = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(settled, settled);
  });
}
