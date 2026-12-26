// The accounts signed in on the sign-in page since, handed to the app's core (its `migrate`) before the app asks who
// is signed in (src/app/core.ts). They stay where the sign-in page left them (login/handed.ts `handedOn`) until the
// core answers that it kept them, so a worker that fails or ends first leaves them for the next worker or page; and
// the page's wait for the answer ends with the worker, never outlasting it.
import { type Handed, handedOn, kept } from "../login/handed.ts";

/** The id of the call that hands the accounts over: past any of the app's. */
export const HANDOVER = 2 ** 31;

export class Handover {
  #handing: Handed[] = [];
  #waiting: (() => void) | null = null;

  /**
   * Hands what the sign-in page left to a worker just started (`post` its `postMessage`): resolved once its core
   * answered or the worker is gone, at once when there is nothing to hand.
   */
  start(post: (message: unknown) => void): Promise<void> {
    this.#end();
    let list: Handed[] | null = null;
    try {
      list = handedOn();
    } catch {
      return Promise.resolve();
    }
    if (!list?.length) return Promise.resolve();
    this.#handing = [...list];
    return new Promise<void>((done) => {
      this.#waiting = done;
      try {
        post({ id: HANDOVER, call: "migrate", params: { accounts: [...this.#handing] } });
      } catch {
        if (this.#waiting === done) this.#end();
      }
    });
  }

  /**
   * The core this page's worker talked to is another now (another tab's worker took it over, or the page came back
   * from the browser's back/forward cache, having let go of it): what was asked of the one before is lost, so the
   * accounts still waiting are handed again (`post` the worker's `postMessage`). Nothing where none wait.
   */
  rejoin(post: (message: unknown) => void): void {
    const waiting = this.#waiting;
    if (waiting === null) return;
    try {
      post({ id: HANDOVER, call: "migrate", params: { accounts: [...this.#handing] } });
    } catch {
      if (this.#waiting === waiting) this.#end();
    }
  }

  /** The core's answer to HANDOVER: kept unless it is an error. */
  answered(error: boolean): void {
    if (this.#waiting === null) return;
    const handing = this.#handing;
    this.#end();
    if (!error) {
      try {
        kept(handing);
      } catch {
        // The core already accepted these accounts; keep the handover settled.
      }
    }
  }

  /** The worker failed or ended before answering: the accounts stay for the next one. */
  gone(): void {
    this.#end();
  }

  #end(): void {
    const done = this.#waiting;
    this.#waiting = null;
    this.#handing = [];
    done?.();
  }
}
