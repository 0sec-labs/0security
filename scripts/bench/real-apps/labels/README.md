# Draft labels for the pre-fix-commit benchmark

These files are independent DRAFT labels, produced by two model labelers per repo (A and B), not by humans:
`open-webui-A.json`, `open-webui-B.json`, `flowise-A.json`, `flowise-B.json`, with the labelers' notes in the `.notes.md`
files (the notes for open-webui A were not kept).

- They were adjudicated on 2026-12-04 (the sheet `ADJUDICATION.md`, recommendations applied by the assistant on the maintainer's delegation, not by a second human); the result is the frozen keys, see `../FROZEN.md`. A and B worked without seeing each other's output, and neither saw any scan output.
- They are NOT the key: `../open-webui.answer.json` and `../flowise.answer.json` are. The scope rule changed after the drafts
  (cap 75 per group), see the design doc, section 13.
- The keys are frozen and hashed before any scored run (`docs/design/benchmark-pre-fix-commits.md`, sections 5 and 13). Nothing here may be used to move ranges after a scan.

`node scripts/bench/real-apps/compare-labels.mjs labels/flowise-A.json labels/flowise-B.json` prints how the two drafts of a
repo agree and lists the items only one of them has.
