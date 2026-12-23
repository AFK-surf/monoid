# Station host end-to-end tests

## rows_parity

`rows-parity.test.ts` and `rows-parity-handover.test.ts` give a Node station and a Pion station the same events and
compare what each did (`rows-parity-compare.ts`), held to `rows-parity-baseline.json`.

- A red rows_parity belongs to the pull request that turned it red: one engine changed what it does, so the other
  follows in the same pull request, or the pull request carries a commit that shortens the baseline.
- For existing events/scenarios the baseline only shrinks: never add an entry to turn a test green. The one exception is
  a pull request that adds new events/scenarios to rows_parity itself, which may add entries strictly for those new
  scenarios (each with its reason and tier, reviewed by the cutover owners).
- Keep member routes in the side-by-side suite. A new Node route needs a paired request or a reason it cannot run
  in the fixture. PRs that edit the route definitions or member gates select rows parity directly. Pushes still
  follow the workflow's narrower path filter (#10484).
- Who holds the other engine's old behavior to be the bug takes it to the Pion station's cutover owners, and the pull
  request does not merge until they rule.
- The cutover owners keep the baseline and the comparer. When the Node station is removed, the `station-host-rows-parity`
  CI job goes with `check-station`.
