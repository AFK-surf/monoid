// Shared fast-end accounting for screens whose capture can end while the source stays alive (Android devices,
// iOS Simulators, browser tabs, Farview tabs).

/// A capture that lived this long is no quick end.
export const STEADY = 30_000;
/// How many quick ends in a row of a screen's captures are met by opening the view again, before one is said with its words.
export const RESTARTS_MOST = 3;
/// Ends of one screen's captures within this of the one counted are that one (its views die together).
export const TOGETHER = 2_000;
/// How long the ends of captures are kept one by one, to be put in the order they came, whichever order they are told in:
/// none is told this long after it.
const ENDS_KEPT = 60_000;

/// One end of a screen's capture: when it ended, when its view had opened, whether it had lived STEADY, and whether it was
/// the one said with its words.
type CaptureEnd = { at: number; openedAt: number; steady: boolean; said: boolean };

/// Whether the end of a screen's capture is met by opening its view again, as the screen's views end, one after another:
/// it is, up to RESTARTS_MOST ends in a row each of a capture that did not live STEADY; one more is said with its words
/// (and the count starts over, as a person opens the view again). The ends of views that die together count once: those of
/// views opened before the first of them (`openedAt`) and within TOGETHER of it. A view opened after it (its client opened
/// it again) is an end of its own, however soon. A capture that lived STEADY starts the count over (it is no quick end).
/// What is counted is the ends in the order they came, whichever order they are told in: one told late is counted where it
/// belongs.
export class CaptureStrikes {
  /// By when they came; `#before`: how many quick ends in a row came before them.
  #ends: CaptureEnd[] = [];
  #before = 0;

  strike(at: number, openedAt: number, lived: number): boolean {
    const end: CaptureEnd = { at, openedAt, steady: lived >= STEADY, said: false };
    const before = this.#count().said;
    this.#ends = [...this.#ends, end].sort((a, b) => a.at - b.at);
    const { said, groups } = this.#count();
    // (the verdict of one of those that die together is the others')
    end.said = !end.steady && (said > before || groups.some((g) => g.includes(end) && g.some((e) => e.said)));
    this.#forget(groups);
    return !end.said;
  }

  /// The ends kept as those that came together, the quick ones in a row at their end, and how many runs of them went over.
  #count(groups = this.#groups()): { groups: CaptureEnd[][]; row: number; said: number } {
    let row = this.#before, said = 0;
    for (const group of groups) {
      if (group.some((e) => e.steady)) row = 0;
      else if (++row > RESTARTS_MOST) {
        row = 0;
        said++;
      }
    }
    return { groups, row, said };
  }

  #groups(): CaptureEnd[][] {
    const groups: CaptureEnd[][] = [];
    for (const end of this.#ends) {
      const first = groups.at(-1)?.[0];
      if (first !== undefined && end.openedAt <= first.at && end.at - first.at < TOGETHER) groups.at(-1)!.push(end);
      else groups.push([end]);
    }
    return groups;
  }

  /// Those that came ENDS_KEPT before the last one are kept as their count alone.
  #forget(groups: CaptureEnd[][]) {
    const from = this.#ends.at(-1)!.at - ENDS_KEPT;
    const old = groups.filter((g) => g[0]!.at < from);
    if (old.length === 0) return;
    this.#before = this.#count(old).row;
    this.#ends = groups.slice(old.length).flat();
  }
}
