// What a draft's composer has to do with its history (↑ / ↓ in it: sfpages' composer_recall.mbt) where the draft is
// kept: the drafts whose field shows a message said before in place of the draft's words, and those taken to send
// with words of their own (composer.take's `text`), whose quotes and files alone are put back where it does not go.

///|
/// The drafts whose field shows a message of their chat's history in place of their words (sfpages'
/// composer_recall.mbt): what the core says of the draft's words goes into the field only as it comes back to them
/// (writing_adopt).
// kept across runs: emptied by writings_reset
pub let writing_recalled : Set[String] = Set([])

///|
/// The drafts last taken with words of their own (writing_take's `text`), till what was taken is sent or put back:
/// put back, only its quotes and files come back, after what is there, the draft's words left as they are
/// (writing_restore).
// kept across runs: emptied by writings_reset
let writing_taken_kept : Set[String] = Set([])

///|
/// `back` after `now`, those `now` has already (by `id`) left out: what was taken put back where more came meanwhile.
fn writing_joined(now : Array[Json], back : Array[Json], id : (Json) -> String) -> Array[Json] {
  let had = Set::from_array(now.map(id))
  now + back.filter(fn(x) { !had.contains(id(x)) })
}
