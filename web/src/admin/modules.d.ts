// What the console's build resolves itself (vite.config.ts, admin-build.ts), its types said here.

// The console's words, one language's a module (admin-build.ts `stillfail-admin-words`).
declare module "virtual:admin-words/*" {
  const words: Record<string, string | { one?: string; other: string }>;
  export default words;
}

// The core's views of the console (client/core-ts/src/views/admin.ts), as the console runs them (store.ts). Vite
// resolves the module to that file; its types are said here, so the web's stricter tsconfig checks the console against
// this and the core is checked by its own (client/core-ts/tsconfig.json).
declare module "@stillfail/core-ts/admin" {
  /** A topic of the core, its name and its fields. */
  export type Topic = { topic: string; [field: string]: unknown };
  /** A value as the core's store has it: an answer or a failure. */
  export type Value = { ok: unknown } | { err: { code?: string; status?: number | undefined; message: string } };
  /** The operator lists a view is built from (`{ topic: "admin", account, list }`). */
  export function sources(view: Topic): Topic[];
  /** A view of the console from the lists it rests on (`read`), at `nowMs` in the viewer's offset from UTC. */
  export function admin(view: Topic, read: (account: string, list: string) => Value | undefined, nowMs: number, offsetMin: number): Value | undefined;
}
