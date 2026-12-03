/**
 * The release of the 0security Action that `ci init` writes into a workflow, pinned by the full commit SHA of its tag.
 * `scripts/bump-docs-pins.mjs --check` verifies that `sha` is the commit `v<version>` points to; after tagging a release,
 * `node scripts/bump-docs-pins.mjs --pin-action <version>` moves both. A release cannot name its own commit,
 * so this pin trails the CLI version by at most one release. No network call reads it at run time.
 */
export const ACTION_PIN = {
  version: "0.48.0",
  sha: "0b4e6bed61427682689d9d55d59ba2bcc768c4d1",
  /** actions/checkout v7.0.1, the same pin the docs recipe uses. */
  checkoutSha: "3d3c42e5aac5ba805825da76410c181273ba90b1",
  checkoutVersion: "v7.0.1",
} as const;
