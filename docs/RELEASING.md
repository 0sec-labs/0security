# Releasing

A release is a `v<major>.<minor>.<patch>` tag on `main`. Pushing the tag runs `.github/workflows/release.yml`, which builds and smoke-tests the native binaries, publishes the GitHub Release with the notes from `docs/CHANGELOG.md`, and (when enabled) the npm wrappers. This file is the process around that tag.

## Cadence

- One minor release per week, on **Thursday**, cut from `main` by early afternoon (UTC) so a failed build can be fixed the same day. Skip a week rather than ship an empty one.
- Each minor release has a name: the `title` of its `releases.ts` entry, a short phrase that says what the week was about ("Proof for findings, AI-security checks, and one product").
- A patch release (`x.y.Z`) is only for a fix that cannot wait for Thursday: a crash on start, a wrong scan result, a security fix, a broken install or update path. Everything else waits. Never cut more than one patch per day; if you need a second, the first one was not ready.
- Do not tag in bursts. Merge to `main` all week; the tag is the end of the week, not a by-product of each merge.

## What the changelog entry must contain

`docs/CHANGELOG.md` gets a `## [x.y.z] - YYYY-MM-DD` section, filled in by hand from the draft (below). It is the source for the GitHub Release (`scripts/release-notes.mjs` fails the release when the section is missing or empty).

- Groups: `### Added`, `### Changed`, `### Fixed`, plus `### Removed` and `### Security` where they apply. `### Docs` and `### Internal` are allowed in the file but are not published on the Release page.
- One plain-words bullet per user-visible change, saying what changes for the reader, with the PR number at the end, for example `(#1048)`. Not the commit subject.
- A `### Highlights` list of two to four bullets for a minor release.
- Every breaking change as its own bullet starting with `**BREAKING:**`, saying who is affected and what to do.

## What counts as breaking

Anything that makes a working setup stop working without the user changing it: a removed or renamed command, flag, config key or environment variable; a changed default that alters exit codes, output formats (JSON/SARIF fields) or which hosts are contacted; a stricter sandbox or egress rule; a data format that cannot be read by the previous version. Adding a field or flag is not breaking. While the version is 0.x, a breaking change ships in a minor release, never a patch, and always gets the `**BREAKING:**` bullet and a migration sentence.

## Cutting a release

Replace `0.49.0` with the version. Run from a clean checkout of up-to-date `main`.

1. See what is going out, and where the changelog lags behind the commits:

   ```sh
   git fetch --tags origin
   node scripts/draft-release-notes.mjs --version 0.49.0
   node scripts/draft-release-notes.mjs --version 0.49.0 --check
   ```

   The first command prints a grouped draft from the commits since the previous tag (git only, no network; `--from <tag>` and `--to <ref>` override the range, `--out <file>` writes it). `--check` reads `docs/CHANGELOG.md` (the `[0.49.0]` section, else `[Unreleased]`), fails on a missing section or an unmarked breaking change, and lists feat/fix PRs no entry mentions (`--strict` makes those fail too).

2. On a branch, rewrite the `## [Unreleased]` entries into a `## [0.49.0] - <date>` section, using the draft to fill gaps. Leave an empty `## [Unreleased]` above it.
3. Set `"version": "0.49.0"` in `packages/cli/package.json`, add the top entry (`version`, `date`, `title`, `summary`, `highlights`) to `packages/web/src/lib/releases.ts`, then run:

   ```sh
   node scripts/bump-docs-pins.mjs 0.49.0
   node scripts/check-release-notes.mjs
   node --test scripts/draft-release-notes.test.mjs scripts/release-notes.test.mjs
   ```

4. Optional but recommended: before merging, run the release workflow as a dry run from the branch (see below).
5. Open the PR, wait for CI, merge it by hand.
6. Tag the merge commit and push the tag. This publishes.

   ```sh
   git checkout main && git pull --ff-only
   git tag -a v0.49.0 -m "v0.49.0"
   git push origin v0.49.0
   ```

7. After the Release workflow finishes, pin the CI Action to the new tag's commit and merge that follow-up:

   ```sh
   node scripts/bump-docs-pins.mjs --pin-action 0.49.0
   ```

8. Check the GitHub Release page: notes read well, all binaries and `checksums.txt` are attached.

## The dry run

`release.yml` also runs on every push to `main` that touches the binary's inputs and nightly, and in those cases it is a dry run: it builds and smoke-tests every native binary, stages the assets and dry-packs the npm packages, and publishes nothing. To dry-run a branch by hand: Actions, "0: Release", Run workflow, pick the branch, set `tag` to the commit or tag to build and tick `dry_run`. Do this on the release PR before merging when the release changes the build, the CLI entry point or the packaging. A green dry run on the commit you are about to tag is the best evidence the tag will publish; if the nightly dry run on `main` is red, fix that before Thursday, not after tagging.

## If a release goes wrong

Do not move or delete a published tag. Fix forward with a patch release, and say what was wrong in its `### Fixed` section. If the workflow failed before publishing, fix the cause and re-run it for the same tag from the Actions page.
