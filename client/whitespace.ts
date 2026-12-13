/// Rust's `split_whitespace`.
export const splitWhitespace = (s: string) => s.split(/\p{White_Space}+/u).filter((w) => w !== "");
