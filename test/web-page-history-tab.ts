import { PageHistory, type HistoryPort, type Went } from "../web/src/app/page-history.ts";

/// A tab's session history as a browser keeps it: entries of a state and an address, `go` landing later (`land`), as
/// a browser's does, and telling it (popstate) only then.
export class Tab implements HistoryPort {
  entries: { state: unknown; url: string }[];
  at = 0;
  moves: string[] = [];
  #pending: number[] = [];
  onpop: () => void = () => {};
  constructor(url: string, state: unknown = null) {
    this.entries = [{ state, url }];
  }
  state() { return this.entries[this.at]!.state; }
  here() { return this.entries[this.at]!.url; }
  push(state: unknown, to: string) {
    this.entries.length = this.at + 1;
    this.entries.push({ state, url: to });
    this.at += 1;
    this.moves.push(`push ${to}`);
  }
  replace(state: unknown, to: string) {
    this.entries[this.at] = { state, url: to };
    this.moves.push(`replace ${to}`);
  }
  go(by: number) {
    this.moves.push(`go ${by}`);
    this.#pending.push(by);
  }
  /// What was asked with `go` lands: out of the entries, nothing happens (as in a browser).
  land() {
    while (this.#pending.length > 0) this.person(this.#pending.shift()!);
  }
  /// The person's own back (-1) or forward (+1), or what `go` asked.
  person(by: number) {
    const to = this.at + by;
    if (to < 0 || to >= this.entries.length) return;
    this.at = to;
    this.onpop();
  }
  urls() { return this.entries.map((e) => e.url); }
}

export function page(tab: Tab) {
  const went: Went[] = [];
  const h = new PageHistory(tab, (w) => went.push(w), () => (tab.here() === "/" ? "" : `https://app.example${tab.here()}`));
  tab.onpop = () => h.popped();
  return { h, went };
}
