/**
 * The release of the 0security Action that `ci init` writes into a workflow, pinned by the full commit SHA of its tag.
 * `scripts/bump-docs-pins.mjs --check` verifies that `sha` is the commit `v<version>` points to; after tagging a release,
 * `node scripts/bump-docs-pins.mjs --pin-action <version>` moves both. A release cannot name its own commit,
 * so this pin trails the CLI version by at most one release. No network call reads it at run time.
 */
export const ACTION_PIN = {
  version: "0.47.0",
  sha: "b41da3b1d6586a229b822adb616ca79928af9161",
  /** actions/checkout v7.0.1, the same pin the docs recipe uses. */
  checkoutSha: "3d3c42e5aac5ba805825da76410c181273ba90b1",
  checkoutVersion: "v7.0.1",
} as const;
