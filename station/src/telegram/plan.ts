// What one post sends, as steps, decided apart from any request so the Pion station repeats it byte for byte
// (test/fixtures/telegram-vectors.json `posts` and `mediaGroups`). The words go first, as messages; photos then go as
// albums of at most `ALBUM_FILES` files and `ALBUM_BYTES` bytes; every other file follows as a document. Where the words are
// short, a single message, and nothing asks for an answer, they go as the first photo's caption instead: one message holds
// both. A question always goes as a message (a photo's caption cannot be edited as a message's text is, where the question
// ends).
import { MAX_CAPTION } from "./markdown.ts";
import { isPhoto } from "./client.ts";

export const ALBUM_FILES = 10;
/// An album's files at most 48 MiB: its request carries the form's headers and `media` too, within the 50 MB Telegram takes.
export const ALBUM_BYTES = 48 * 1024 * 1024;

export type PlanFile = { name: string; size: number };
/// `chunk`: the words' index in the post's chunks; `file(s)`: indexes in its files; `caption`: the chunk is this step's caption.
export type Step =
  | { step: "text"; chunk: number; keyboard: boolean }
  | { step: "photo"; file: number; caption: boolean }
  | { step: "album"; files: number[]; caption: boolean }
  | { step: "document"; file: number };

/// A step as one line (what the vectors hold): `text 0 keyboard`, `photo 1 caption`, `album 0,1,2`, `document 3`.
export const describeStep = (s: Step): string => {
  switch (s.step) {
    case "text":
      return `text ${s.chunk}${s.keyboard ? " keyboard" : ""}`;
    case "photo":
      return `photo ${s.file}${s.caption ? " caption" : ""}`;
    case "album":
      return `album ${s.files.join(",")}${s.caption ? " caption" : ""}`;
    case "document":
      return `document ${s.file}`;
  }
};

/// The steps of a post of `chunks` and `files`. `asked`: the post is a question (options or text card); `keyboard`: its last
/// chunk carries one.
export function postPlan(chunks: readonly { md: string }[], files: readonly PlanFile[], asked: boolean, keyboard: boolean): Step[] {
  const photos: number[] = [];
  const documents: number[] = [];
  for (const [i, f] of files.entries()) (isPhoto(f.name, f.size) ? photos : documents).push(i);
  const merged = !asked && !keyboard && photos.length > 0 && chunks.length === 1 && chunks[0]!.md.length <= MAX_CAPTION;
  const steps: Step[] = [];
  if (!merged) for (const i of chunks.keys()) steps.push({ step: "text", chunk: i, keyboard: keyboard && i === chunks.length - 1 });
  const batches: number[][] = [];
  let bytes = 0;
  for (const i of photos) {
    const last = batches.at(-1);
    if (last === undefined || last.length >= ALBUM_FILES || bytes + files[i]!.size > ALBUM_BYTES) {
      batches.push([i]);
      bytes = 0;
    } else last.push(i);
    bytes += files[i]!.size;
  }
  for (const [n, batch] of batches.entries()) {
    const caption = merged && n === 0;
    steps.push(batch.length === 1 ? { step: "photo", file: batch[0]!, caption } : { step: "album", files: batch, caption });
  }
  for (const i of documents) steps.push({ step: "document", file: i });
  return steps;
}

/// An album's `media` field: `count` photos, each `attach://photo<i>`; the first with `caption` (as MarkdownV2 unless
/// `plain`); where `above`, every item says so (Telegram refuses an album whose items differ).
export function mediaGroupJson(count: number, caption: string | null, plain: boolean, above: boolean): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      type: "photo",
      media: `attach://photo${i}`,
      ...(i === 0 && caption !== null ? { caption, ...(plain ? {} : { parse_mode: "MarkdownV2" }) } : {}),
      ...(caption !== null && above ? { show_caption_above_media: true } : {}),
    })),
  );
}
