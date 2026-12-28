// What pion/tui/scripts/gen-words.mjs exports, for test/tui-words.test.ts.

export const ROOT: string;
export const LANGS: string[];
export const CATALOG_DIR: string;
export const CATALOG_FILE: string;
export const OUT: string;
export const PACKAGES: string;
export const PREFIX: string;
export function pionStr(s: string): string;
/// The five languages' catalogs: `keys` are zh's.
export function loadCatalog(root?: string): { keys: string[]; dicts: Record<string, Record<string, string | { one?: string; other: string }>> };
/// The text of `words_gen.pion`.
export function generate(root?: string): string;
/// The `"tui.ui.…"` literals of a Pion source: [key, line].
export function literalsOf(source: string): [string, number][];
/// What is wrong between the sources and the catalog.
export function keyErrors(root?: string): string[];
/// The reasons `--check` fails.
export function check(root?: string): string[];
