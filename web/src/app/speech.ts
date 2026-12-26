// The app's voice input in a browser: the page's half of sfbase's speech_input.pion, asked by name through the app's
// own calls (`speech.capabilities`, `speech.start {mode, locale}`, `speech.stop {reason}`: core.ts's appCalls) and
// saying what it hears on the `speech` channel as a native host does (stillfail_host's speech_pcm.h): `pcm` (16 kHz
// mono s16le beside the JSON, 100 ms a piece, with how loud it was), `level`, `partial`, `final`, `started`,
// `ended`, `error` (`denied`, `unavailable`, `failed`). `pcm`: the microphone through getUserMedia, its samples taken
// as screen-peripherals.ts takes a remote screen's (an AudioWorklet, the processor before it where there is none) and
// made 16 kHz. `native`: the browser's own SpeechRecognition where it has one (its guesses `partial`, its last words
// `final` as it is stopped with a commit). The microphone runs only between a start and its stop. A page asks no
// station or cloud of anything here: a plugin's audio goes to the core as the app sends it.
import { PcmChunker, resample, WORKLET } from "./screen-peripherals.ts";

/// The voice input's rate and piece (as speech_pcm.h's SF_SPEECH_RATE and SF_SPEECH_PIECE).
export const SPEECH_RATE = 16_000;
export const SPEECH_PIECE = 1_600;

type Post = (channel: string, json: string, bytes?: Uint8Array) => void;

/// What the browser's SpeechRecognition is, where it has one (Chrome's and Safari's `webkit` one).
type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0?: { transcript?: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};

const recognitionOf = (): (new () => Recognition) | null => {
  const g = globalThis as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  try {
    if (typeof g.SpeechRecognition === "function") return g.SpeechRecognition as new () => Recognition;
  } catch {
    // (blocked by environment policy)
  }
  try {
    if (typeof g.webkitSpeechRecognition === "function") return g.webkitSpeechRecognition as new () => Recognition;
  } catch {
    // (blocked by environment policy)
  }
  return null;
};

const mediaDevicesOf = (): MediaDevices | undefined => {
  try {
    return typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  } catch {
    return undefined;
  }
};

const stopTracks = (stream: MediaStream | null): void => {
  if (!stream) return;
  let tracks: MediaStreamTrack[];
  try {
    tracks = stream.getTracks();
  } catch {
    return;
  }
  for (const t of tracks) {
    try {
      t.stop();
    } catch {
      // (already stopped)
    }
  }
};

const isDeniedError = (e: unknown): boolean => {
  if (typeof e !== "object" || e === null) return false;
  const name = (e as { name?: unknown }).name;
  return name === "NotAllowedError" || name === "SecurityError";
};

/// How loud a piece's RMS (of full scale) is shown, as speech_pcm.h's `sf_speech_level_of`.
export function levelOf(rms: number): number {
  if (!(rms > 0)) return 0;
  const l = (20 * Math.log10(rms) + 50) / 40;
  return Math.max(0, Math.min(1, l));
}

/// The RMS of a piece of s16le samples (of full scale).
export function rmsOf(pcm: Uint8Array): number {
  const d = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const n = Math.floor(pcm.byteLength / 2);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = d.getInt16(i * 2, true) / 32768;
    sum += s * s;
  }
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

type Open = {
  gen: number;
  stream: MediaStream | null;
  ctx: AudioContext | null;
  rec: Recognition | null;
  cleanups: (() => void)[];
  committing: boolean;
  ended: boolean;
};

/// The page's voice input: one at a time, each start a generation of its own, what an older one says after it is
/// let go of dropped.
export class SpeechInput {
  readonly #post: Post;
  #gen = 0;
  #open: Open | null = null;

  constructor(post: Post) {
    this.#post = post;
  }

  #say(o: Record<string, unknown>, bytes?: Uint8Array): void {
    this.#post("speech", JSON.stringify(o), bytes);
  }

  /// `speech.capabilities`.
  capabilities(): string {
    const md = mediaDevicesOf();
    let pcm = false;
    try {
      pcm = typeof md?.getUserMedia === "function";
    } catch {
      pcm = false;
    }
    // (the web's core runs no plugin on this device: `device` false)
    return JSON.stringify({ native: recognitionOf() !== null, pcm, device: false });
  }

  /// `speech.start` / `speech.stop`, by name; whether it was one of them.
  tell(name: string, arg: string): boolean {
    if (name !== "speech.start" && name !== "speech.stop") return false;
    let a: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(arg);
      if (parsed !== null && typeof parsed === "object") a = parsed as Record<string, unknown>;
    } catch {
      // (said wrong: as nothing said)
    }
    if (name === "speech.start") this.#start(a.mode === "native" ? "native" : "pcm", typeof a.locale === "string" ? a.locale : "");
    else this.#stop(a.reason === "commit");
    return true;
  }

  #start(mode: "native" | "pcm", locale: string): void {
    this.#letGo();
    const open: Open = { gen: ++this.#gen, stream: null, ctx: null, rec: null, cleanups: [], committing: false, ended: false };
    this.#open = open;
    if (mode === "native") this.#native(open, locale);
    else this.#pcm(open);
  }

  #mine(open: Open): boolean {
    return this.#open === open && !open.ended;
  }

  #end(open: Open, said: Record<string, unknown>): void {
    if (!this.#mine(open)) return;
    open.ended = true;
    this.#letGo();
    this.#say(said);
  }

  #pcm(open: Open): void {
    const md = mediaDevicesOf();
    if (!md?.getUserMedia) return this.#end(open, { event: "error", code: "unavailable", message: "" });
    const chunker = new PcmChunker((pcm) => {
      if (this.#mine(open)) this.#say({ event: "pcm", rms: levelOf(rmsOf(pcm)), ms: (pcm.byteLength / 2 / SPEECH_RATE) * 1000 }, pcm);
    }, SPEECH_PIECE);
    let request: Promise<MediaStream>;
    try {
      request = md.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e: unknown) {
      this.#end(open, { event: "error", code: isDeniedError(e) ? "denied" : "unavailable", message: "" });
      return;
    }
    void Promise.resolve(request)
      .then(async (stream) => {
        if (!this.#mine(open)) return stopTracks(stream);
        open.stream = stream;
        const ctx = new AudioContext();
        open.ctx = ctx;
        const source = ctx.createMediaStreamSource(stream);
        open.cleanups.push(() => {
          (source as { disconnect?: () => void }).disconnect?.();
        });
        const take = (samples: Float32Array) => {
          if (this.#mine(open)) chunker.push(resample(samples, ctx.sampleRate, SPEECH_RATE));
        };
        try {
          if (!ctx.audioWorklet) throw new Error("no worklet");
          const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
          try {
            await ctx.audioWorklet.addModule(url);
          } finally {
            URL.revokeObjectURL(url);
          }
          if (!this.#mine(open)) return;
          const node = new AudioWorkletNode(ctx, "sf-mic", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
          node.port.onmessage = (e: MessageEvent) => take(e.data as Float32Array);
          open.cleanups.push(() => {
            node.port.onmessage = null;
            (node as { disconnect?: () => void }).disconnect?.();
          });
          source.connect(node).connect(ctx.destination);
        } catch {
          if (!this.#mine(open)) return;
          const node = ctx.createScriptProcessor(1024, 1, 1);
          node.onaudioprocess = (e) => take(e.inputBuffer.getChannelData(0).slice());
          open.cleanups.push(() => {
            node.onaudioprocess = null;
            (node as { disconnect?: () => void }).disconnect?.();
          });
          source.connect(node).connect(ctx.destination);
        }
        // (a context made outside a gesture's turn may begin suspended, hearing nothing till resumed)
        if (ctx.state === "suspended") await ctx.resume();
        if (this.#mine(open)) this.#say({ event: "started" });
      })
      .catch((e: unknown) => {
        this.#end(open, { event: "error", code: isDeniedError(e) ? "denied" : "unavailable", message: "" });
      });
  }

  #native(open: Open, locale: string): void {
    const Rec = recognitionOf();
    if (Rec === null) return this.#end(open, { event: "error", code: "unavailable", message: "" });
    let rec: Recognition;
    try {
      rec = new Rec();
    } catch {
      return this.#end(open, { event: "error", code: "unavailable", message: "" });
    }
    open.rec = rec;
    rec.continuous = true;
    rec.interimResults = true;
    if (locale !== "") rec.lang = locale;
    let fin = "";
    rec.onstart = () => {
      if (this.#mine(open)) this.#say({ event: "started" });
    };
    rec.onresult = (e) => {
      if (!this.#mine(open)) return;
      // (made whole of every result each time: Safari's webkitSpeechRecognition may say its `resultIndex` from 0
      // again, and what was final would be added twice)
      let done = "";
      let guess = "";
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        const transcript = r?.[0]?.transcript ?? "";
        if (r?.isFinal) done += transcript;
        else guess += transcript;
      }
      // A final clears the whole preview in speech_heard. If only a prefix settled, let ended
      // take the complete preview, just as it does when all the words are still a guess.
      fin = guess === "" ? done : "";
      this.#say({ event: "partial", text: done + guess });
    };
    rec.onerror = (e) => {
      if (!this.#mine(open)) return;
      if (e.error === "no-speech" || e.error === "aborted") return;
      this.#end(open, { event: "error", code: e.error === "not-allowed" || e.error === "service-not-allowed" ? "denied" : "failed", message: "" });
    };
    rec.onend = () => {
      if (!this.#mine(open)) return;
      // (its last words: what it settled, said once as it ends; then nothing more of it)
      if (open.committing && fin !== "") this.#say({ event: "final", text: fin });
      this.#end(open, { event: "ended" });
    };
    try {
      rec.start();
    } catch {
      this.#end(open, { event: "error", code: "unavailable", message: "" });
    }
  }

  #stop(commit: boolean): void {
    const open = this.#open;
    if (open === null || open.ended) return;
    if (open.rec !== null && commit) {
      open.committing = true;
      try {
        open.rec.stop();
        return;
      } catch {
        // (not started yet or already ended: finish now so voice input does not wedge)
      }
    }
    this.#end(open, { event: "ended" });
  }

  /// Whatever runs let go of at once: its tracks stopped, its context closed, its recognizer aborted.
  #letGo(): void {
    const open = this.#open;
    this.#open = null;
    if (open === null) return;
    for (const cleanup of open.cleanups) {
      try {
        cleanup();
      } catch {
        // (already disconnected)
      }
    }
    open.cleanups.length = 0;
    stopTracks(open.stream);
    try {
      void open.ctx?.close()?.catch(() => undefined);
    } catch {
      // (already closed)
    }
    if (open.rec !== null) {
      open.rec.onstart = null;
      open.rec.onresult = null;
      open.rec.onerror = null;
      open.rec.onend = null;
      try {
        open.rec.abort();
      } catch {
        // (already ended)
      }
    }
  }
}
