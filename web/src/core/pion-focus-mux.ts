// Multiplex each browser tab's `client.focus` window IDs onto disjoint core window IDs (>= 1) so
// multiple tabs sharing one worker never overwrite each other's `window: 0`, and closing/reloading
// a tab cleanly releases its focus windows in the core.
const MAX_U32 = 0xffff_ffff;

export class FocusWindowMux {
  private nextWindow = 0;
  private readonly byClient = new Map<number, Map<number, number>>();

  rewrite(client: number, msg: Record<string, unknown>): Record<string, unknown> {
    if (msg.call !== "client.focus") return msg;
    const rawParams = msg.params;
    if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== "object" || Array.isArray(rawParams))) {
      return msg;
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;
    const rawWin = Object.hasOwn(params, "window") ? params.window : undefined;
    if (
      rawWin !== undefined
      && rawWin !== null
      && (typeof rawWin !== "number" || !Number.isSafeInteger(rawWin) || rawWin < 0 || rawWin > MAX_U32)
    ) {
      return msg;
    }
    const rawClosed = Object.hasOwn(params, "closed") ? params.closed : undefined;
    if (rawClosed !== undefined && rawClosed !== null && typeof rawClosed !== "boolean") {
      return msg;
    }
    const localWin = typeof rawWin === "number" ? rawWin : 0;
    let coreWin: number;
    if (rawClosed === true) {
      const wins = this.byClient.get(client);
      const existing = wins?.get(localWin);
      if (existing !== undefined) {
        wins!.delete(localWin);
        if (wins!.size === 0) this.byClient.delete(client);
        coreWin = existing;
      } else {
        coreWin = ++this.nextWindow;
      }
    } else {
      let wins = this.byClient.get(client);
      if (!wins) {
        wins = new Map();
        this.byClient.set(client, wins);
      }
      const existing = wins.get(localWin);
      if (existing !== undefined) {
        coreWin = existing;
      } else {
        coreWin = ++this.nextWindow;
        wins.set(localWin, coreWin);
      }
    }
    return { ...msg, params: { ...params, window: coreWin } };
  }

  release(client: number): number[] {
    const wins = this.byClient.get(client);
    if (!wins) return [];
    this.byClient.delete(client);
    return Array.from(wins.values());
  }

  clear(): void {
    this.nextWindow = 0;
    this.byClient.clear();
  }
}
