// A plain library with nothing in it, for tests of what is not its: every email has its own, none asked for or written.
import type { PlainStore } from "../src/vault/plain.ts";

export const noPlain = {
  accounts: {
    now: (_ws: string, _sub: string, email: string) => email.toLowerCase(),
    libraryOf: (_ws: string, _sub: string, email: string) => email.toLowerCase(),
    holds: () => true,
    check: () => {},
    write: (_ws: string, _library: string, _sub: string, write: () => unknown) => write(),
    read: async (_ws: string, _sub: string, library: () => string, read: (name: string) => unknown) => read(library()),
    account: () => null,
    creator: () => "",
    whose: () => ({ is: "unsaid", subs: [] }),
    seenBy: () => () => [],
    emailsOf: () => [],
    noteRequest: () => {},
    onMoved: () => () => {},
  },
} as unknown as PlainStore;
