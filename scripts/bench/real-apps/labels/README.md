# Draft labels for the pre-fix-commit benchmark

These files are independent DRAFT labels, produced by two model labelers per repo (A and B), not by humans:
`open-webui-A.json`, `open-webui-B.json`, `flowise-A.json`, `flowise-B.json`, with the labelers' notes in the `.notes.md`
files (the notes for open-webui A were not kept).

- They are unadjudicated. A and B worked without seeing each other's output, and neither saw any scan output.
- They are NOT the frozen key. `../open-webui.answer.json` and `../flowise.answer.json` still have empty `items`, and the
  scope lists were not changed (several draft items sit outside them; a human decides whether to widen the scope).
- The key must be adjudicated by a human, frozen and hashed before any scored run
  (`docs/design/benchmark-pre-fix-commits.md`, sections 5 and 12.4). Nothing here may be used to move ranges after a scan.

`node scripts/bench/real-apps/compare-labels.mjs labels/flowise-A.json labels/flowise-B.json` prints how the two drafts of a
repo agree and lists the items only one of them has.
