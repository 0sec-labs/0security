# Releasing

A release is a `v<major>.<minor>.<patch>` tag on `main`. Pushing the tag runs `.github/workflows/release.yml`, which builds the Node package once on Linux, smoke-tests it, publishes the GitHub Release (the npm tarball `0security.tgz`, the pinned Foxguard binaries, `install.sh`, `checksums.txt` and its signature) with the notes from `docs/CHANGELOG.md`, (when enabled) the npm packages, and (when enabled) the `0security` Python package on PyPI. Releases ship no standalone `0` binaries: 0security needs Node.js 24, or runs from the container image. This file is the process around that tag.

## Cadence

- One minor release per week, on **Thursday**, cut from `main` by early afternoon (UTC) so a failed build can be fixed the same day. Skip a week rather than ship an empty one.
- The Git tag stays `vX.Y.Z` (tags cannot contain spaces and the installer, npm and CI pins match `v*`); the GitHub Release title is `0security vX.Y.Z`, set by the release workflow. Releases made before v0.50 keep their `vX.Y.Z` titles.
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
   git fetch --no-tags origin main
   git fetch --no-tags origin 'refs/tags/v0.48.*:refs/tags/v0.48.*'   # at least the previous release's tag; see the v0.21.0 note below
   node scripts/draft-release-notes.mjs --version 0.49.0
   node scripts/draft-release-notes.mjs --version 0.49.0 --check
   ```

   The first command prints a grouped draft from the commits since the previous tag (git only, no network; `--from <tag>` and `--to <ref>` override the range, `--out <file>` writes it). `--check` reads `docs/CHANGELOG.md` (the `[0.49.0]` section, else `[Unreleased]`), fails on a missing section or an unmarked breaking change, and lists feat/fix PRs no entry mentions (`--strict` makes those fail too).

2. On a branch, rewrite the `## [Unreleased]` entries into a `## [0.49.0] - <date>` section, using the draft to fill gaps. Leave an empty `## [Unreleased]` above it.
3. Run the bump, then add the What's new entry. The bump rewrites the version in `package.json`, `packages/cli/package.json`, `deploy/helm/zero/Chart.yaml` (`appVersion`, not the chart `version`) and the Python package (`packages/python/pyproject.toml` and `uv.lock`) and every pin in the docs and CI templates (see "The prep set"). Add the top entry (`version`, `date`, `title`, `summary`, `highlights`) to `packages/web/src/lib/releases.ts`; `packages/web/src/lib/whats-new.test.ts` requires three or four complete highlights per entry. Then run:

   ```sh
   node scripts/bump-docs-pins.mjs 0.49.0
   node scripts/check-release-notes.mjs
   node --test scripts/draft-release-notes.test.mjs scripts/release-notes.test.mjs
   ```

4. Optional but recommended: before merging, run the release workflow as a dry run from the branch (see below).
5. Open the PR (title `chore(release): prepare v0.49.0 (#NNN)`), wait for CI, merge it by hand.
6. Tag the merge commit and push the tag. This publishes.

   ```sh
   git checkout main && git pull --ff-only
   git tag -a v0.49.0 -m "v0.49.0"
   git push origin v0.49.0
   ```

7. After the Release workflow finishes, pin the CI Action to the new tag's commit and merge that follow-up (a second PR):

   ```sh
   git fetch --no-tags origin tag v0.49.0
   node scripts/bump-docs-pins.mjs --pin-action 0.49.0
   ```

   This moves `packages/cli/src/commands/ci-init-pin.ts` and the `ci init` snapshot (`packages/cli/src/commands/__tests__/__snapshots__/ci-init.test.ts.snap`) together. A release cannot name its own commit, so the pin trails the CLI version by one release, and `--check` fails when it trails by two or when the snapshot differs from the pin.

8. Check the GitHub Release page: notes read well, and `0security.tgz`, the four `foxguard-*` files, `install.sh`, the CI helpers, `checksums.txt` and `checksums.txt.sigstore.json` are attached.

## Foxguard: a pinned release from its own repository

Foxguard lives in [0sec-labs/foxguard](https://github.com/0sec-labs/foxguard); this repository builds no Rust. `deploy/foxguard.pin` names one of its releases (`tag foxguard-vX.Y.Z`) and the SHA-256 of each binary the release uses: `foxguard-darwin-arm64`, `foxguard-linux-x64`, `foxguard-linux-arm64` and `foxguard-windows-x64.exe`. `scripts/fetch-foxguard.sh` downloads a binary and checks it against the pin; the release build also checks the binaries' build-provenance attestations (`gh attestation verify --repo 0sec-labs/foxguard`, signed by that repository's `foxguard-release.yml`). CI, the Docker images and the release all read the same pin. While it has no tag, the Docker builds and the release build fail with a message naming `deploy/foxguard.pin`, and CI warns and fails the tests that run Foxguard.

To move to a new Foxguard: take the tag and its `checksums.txt` from the Foxguard release page, rewrite the `tag` and the four `sha256` lines of `deploy/foxguard.pin`, and merge that in a PR. `bash scripts/fetch-foxguard.sh --status` prints the pinned tag.

## npm packages

`npm-publish` in `release.yml` publishes, for stable `x.y.z` releases only, the exact `0security.tgz` from the GitHub Release (after verifying `checksums.txt` and its signature), the alias `0sec-cli`, and one package per Foxguard platform: `@0security/foxguard-linux-x64`, `@0security/foxguard-linux-arm64`, `@0security/foxguard-darwin-arm64` and `@0security/foxguard-win32-x64`, built from the pinned binaries. `0security` lists them as optional dependencies limited by `os` and `cpu`, so npm installs only the matching one; no package has an install script. It uses npm trusted publishing (OIDC, no token) in the `npm-publish` environment and stays off until the repository variable `NPM_PUBLISH_ENABLED` is `true`.

One-time setup: on npmjs.com, add a trusted publisher (GitHub Actions, owner `0sec-labs`, repository `0security`, workflow `release.yml`, environment `npm-publish`) to each of the six packages. A package that does not exist yet is created by its first publish from an account in the `@0security` scope, after which the trusted publisher can be added. Then set `NPM_PUBLISH_ENABLED` = `true`.

## The prep set

The release commit changes exactly these, and `node scripts/bump-docs-pins.mjs --check` (part of `pnpm docs:check`; `check-release-notes.mjs` runs the same pin check) fails while any of them lags:

| What | Changed by |
| --- | --- |
| `package.json` and `packages/cli/package.json` `version`; `deploy/helm/zero/Chart.yaml` `appVersion`; `packages/python/pyproject.toml` `version` and its `0security` entry in `packages/python/uv.lock` | `bump-docs-pins.mjs <version>` |
| Image tags and `ZERO_IMAGE_TAG`; the Action `uses: ...@v<version>` and its `version:` input (with or without a `# Pin the CLI` comment); `releases/download/v<version>`; `git clone --branch v<version>`; `VERSION` in the CI templates; the Jenkins library `Jenkinsfile`; `deploy/ci/packaging/README.md`; the image tag list in `server-mode.md`; the `for example` version in `ci.md` | `bump-docs-pins.mjs <version>` |
| Pinned SHA-256 digests of `install.sh` and the `deploy/ci/scripts` helpers in the templates and docs | `bump-docs-pins.mjs <version>` (`--check` compares them with the file at the pinned tag) |
| `## [x.y.z] - date` in `docs/CHANGELOG.md` | by hand |
| The top entry in `packages/web/src/lib/releases.ts` | by hand |
| `ci-init-pin.ts` and the `ci init` snapshot | `bump-docs-pins.mjs --pin-action <version>`, in a second PR after the tag exists |

A pin is found by shape, not by file. Historical sentences ("failed on v0.47.0") match no shape and stay. A version written in a new shape that no rule knows is not caught: when you add a new pin to a doc, add a rule to `RULES` in `scripts/bump-docs-pins.mjs` with a test in `scripts/bump-docs-pins.test.mjs`. Do not hand-edit a pin the script can move.

## The Python package on PyPI

`packages/python` (distribution `0security`, import `zerosecurity`) is published by two jobs of `release.yml`. `pypi-build` runs on every release run, dry runs included: it fails when `pyproject.toml` differs from `package.json` (or, for a real release, from the tag), builds the sdist and wheel with `uv build`, and installs and imports the wheel in a fresh venv. `pypi-publish` uploads those files after the GitHub Release with PyPI Trusted Publishing (OIDC, no API token) in the `pypi` environment. It stays off until the repository variable `PYPI_PUBLISH_ENABLED` is `true`; while it is off, `pypi-build` still runs and its notice says how to enable publishing. As for npm, only stable `x.y.z` releases are published: a prerelease tag builds the package and skips the upload with a notice. A rerun skips files already on PyPI. A version on PyPI can never be replaced; to pull a bad one, yank it on pypi.org and fix forward.

One-time setup to turn publishing on:

1. On pypi.org (Account settings, Publishing, "Add a new pending publisher", GitHub tab), add a pending trusted publisher: PyPI project name `0security`, owner `0sec-labs`, repository `0security`, workflow name `release.yml`, environment `pypi`. The first publish creates the project; then add the other maintainers on pypi.org.
2. Set the repository variable (Settings, Secrets and variables, Actions, Variables): `PYPI_PUBLISH_ENABLED` = `true`. The next stable release publishes.
3. Optional: GitHub creates the `pypi` environment on first use; to gate it, create it first in the repository settings, limit it to `v*` tags and add required reviewers.

## Shipping a patch from an older release (hotfix path)

Use this when `main` already carries something that must not ship in the patch (a breaking change, an unfinished feature), as v0.48.1 did: a fix cut from the v0.48.0 tag while `main` was heading for 0.49.0. If `main` is releasable, cut the patch from `main` with the normal steps instead. Replace `0.48.1`, `0.48.0` and `<fix-sha>` below.

1. Branch `release/0.48.x` at the tag commit and push it. It is one long-lived branch per minor.

   ```sh
   git fetch --no-tags origin tag v0.48.0
   git switch -c release/0.48.x v0.48.0
   git push -u origin release/0.48.x
   ```

   Fetch the one tag by name (not `git fetch --tags`, see the v0.21.0 note below). `0: Main` runs on every branch push, so the branch gets a run of its own.

2. Prepare the release on a prep branch off it, with the fix cherry-picked first:

   ```sh
   git switch -c chore/release-0.48.1 release/0.48.x
   git fetch --no-tags origin main
   git cherry-pick -x <fix-sha>             # the squash commit of the fix on main; one per fix, oldest first
   node scripts/bump-docs-pins.mjs 0.48.1
   ```

   Then by hand: the `## [0.48.1] - <date>` section in `docs/CHANGELOG.md` (only fixes that are in the branch) and the top entry in `packages/web/src/lib/releases.ts` with three or four highlights. Run `node scripts/check-release-notes.mjs`, `node scripts/bump-docs-pins.mjs --check` and the tests of the files the fix touched. If a cherry-pick conflicts, resolve it on the prep branch and say so in the PR; do not pull in unrelated commits to avoid the conflict.

3. Open the PR into the release branch and merge it when green:

   ```sh
   gh pr create --base release/0.48.x --title "chore(release): prepare v0.48.1"
   gh pr checks
   ```

4. Dry-run the release workflow on the merge commit. For a dry run the `tag` input accepts a commit as well as a tag:

   ```sh
   git fetch --no-tags origin release/0.48.x
   SHA=$(git rev-parse origin/release/0.48.x)
   gh workflow run release.yml --ref release/0.48.x -f tag=$SHA -f dry_run=true
   gh run list --workflow release.yml --limit 3
   ```

   `--ref` picks the workflow file that runs (the one on the release branch); `tag` picks what is built. A real (non-dry) dispatch needs a `v<semver>` tag name for `tag`: the main gate rejects anything else.

5. Tag the merge commit by its sha and push the tag. This publishes.

   ```sh
   git tag -a v0.48.1 $SHA -m "v0.48.1"
   git push origin v0.48.1
   ```

   Tagging by sha tags exactly what was dry-run, whatever is checked out.

6. Wait for the gates (next section), then check the Release page. If a newer minor is already released, make sure the patch is not the "Latest" release: `install.sh` downloads from `releases/latest`, and the workflow creates the release without a `--latest` flag, so GitHub's default rule applies (the most recently created). Check with `gh release list --limit 3`; fix with `gh release edit v0.48.1 --latest=false` and `gh release edit <newest> --latest`. The Docker `:latest` tag moves only for the highest version and needs no fix.

7. Second PR, into `main`: `git fetch --no-tags origin tag v0.48.1 && node scripts/bump-docs-pins.mjs --pin-action 0.48.1` (also into `release/0.48.x` if another patch is planned). Port the `[0.48.1]` changelog section and the `releases.ts` entry to `main` below the newest release, so the next release page and What's new list do not lose it. Do not copy the version bumps to `main`.

## What the gates wait for and what can fail

Pushing the tag starts two workflows on the tag's commit:

- `0: Main` (`main.yml`) runs in full. A tag run skips nothing: every group runs, including the docker server smoke that a branch run skips when no Docker file changed.
- `0: Release` (`release.yml`) builds and smoke-tests the npm package. Its `main-gate` job polls once a minute, for up to 120 minutes, for a completed successful `0: Main` push run for that exact commit on that tag. A green run of `main`, or of the release branch, does not count. The publish job needs both `build` and `main-gate`.

| Failure | Meaning | Fix |
| --- | --- | --- |
| `main-gate`: "Main finished without success" | a job in the tag's `0: Main` run failed | find the failing job. A flake: re-run the failed jobs of that `0: Main` run, then re-run the failed `0: Release` run. A real failure: fix forward (see "Roll back"); the tag stays. |
| `main-gate`: "timed out waiting" | `0: Main` queued or ran past 120 minutes | re-run `0: Release` once `0: Main` has concluded |
| `main-gate`: "is not a release tag" | a non-dry manual dispatch with a commit or branch as `tag` | dispatch with the `v<semver>` tag name |
| `build`: "no Foxguard release is pinned" | `deploy/foxguard.pin` has no tag | fill in the pin (see "Foxguard"), merge, cut the next patch |
| a build or smoke job | the package does not install or run | the dry run should have caught it; fix forward |
| release notes step | no or empty `## [x.y.z]` section in `docs/CHANGELOG.md` at the tag | the tag cannot change: cut the next patch |
| `gh release create --verify-tag` | the tag is not on the remote | push the tag |

Image publishing (`docker-publish.yml`) is chained from a green `0: Main` on the tag and also checks that the tag matches `packages/cli/package.json`.

## `git fetch --tags` fails with "would clobber existing tag v0.21.0"

Git refuses to replace a local tag with a different remote value. Only `v0.21.0` is affected; the other tags are still fetched, and the command prints one rejected line and exits non-zero. Scripts that must not fail (the steps above, `bump-docs-pins.mjs`) fetch the tag they need by name with `--no-tags`.

What differs (checked on 7 Dec 2026):

```sh
git ls-remote --tags origin v0.21.0 'v0.21.0^{}'
# remote: lightweight tag -> c8cef2d63b4a  "fix: align runtime lock with public zero package" (20 Sep, 19:32 -0700)
git cat-file -t v0.21.0 && git rev-parse 'v0.21.0^{}'
# local: annotated tag -> eb20e0f869df  "chore(release): prepare 0sec 0.21.0 (#99)" (19 Sep, 22:15 -0700)
```

The local tag is annotated (message "0sec 0.21.0: managed enrollment and per-run credit setup") and points at the release-prep commit. The remote tag is lightweight and points at a later commit on `main`. The GitHub Release for `v0.21.0` was published at 2026-09-20 05:23 UTC, before that later commit existed, so it was built from the commit the local tag names, and the remote tag was moved or re-created afterwards. Both commits are on `main`.

Do not delete or force-push a tag to "fix" this: others may have fetched either value. Safe workarounds, none of which touch the remote:

```sh
git fetch --no-tags origin main                 # no tags
git fetch --no-tags origin tag v0.48.0          # one tag by name
git fetch --tags origin || true                 # every other tag; expect only the v0.21.0 line
# Not this: git fetch origin '+refs/tags/*:refs/tags/*'   (it overwrites local tags with the remote's)
```

To make your own local `v0.21.0` match the remote, which is local only: `git tag -d v0.21.0 && git fetch --no-tags origin tag v0.21.0`. Whether the published remote tag should point at the release commit again is a maintainer decision for the release owner.

## Roll back or yank a release

Never delete or move a tag. Take the least step that stops the harm:

1. Publishing failed part-way: fix the cause and re-run the failed `0: Release` run for the same tag. Assets upload with `--clobber`, so a re-run is safe.
2. A published release is bad: stop installers from picking it up, then fix forward.
   - `gh release edit v0.49.0 --prerelease` removes it from "Latest" (`install.sh` then installs the newest non-prerelease). Add a line to its notes saying what is wrong and which version to use (`gh release edit v0.49.0 --notes-file <file>`).
   - Docker: `:latest` and `:X.Y` move only when a release publishes, and no workflow moves them back to an older version. Retagging in ghcr is a manual maintainer action; until the fix ships, tell users to pin `:<previous version>`.
   - npm, when `NPM_PUBLISH_ENABLED` is on: `npm deprecate 0security@0.49.0 "<reason>; use 0.48.1"`. Never reuse a version number.
   - PyPI: yank `0security` 0.49.0 on pypi.org (Manage project, Releases) with the reason. A yanked version is still installable when pinned exactly.
3. Fix forward with the next patch, naming the fix in its `### Fixed` section. Deleting the GitHub Release is the last resort: it removes the notes and the assets people may be downloading.
4. If a pin moved to the bad release (`--pin-action`), move it back in a PR: `node scripts/bump-docs-pins.mjs --pin-action <good version>`.

## The dry run

`release.yml` also runs on every push to `main` that touches the package's inputs and nightly, and in those cases it is a dry run: it builds the bundle, packs and smoke-tests the npm packages, installs the staged assets with `install.sh`, and publishes nothing. To dry-run a branch by hand: Actions, "0: Release", Run workflow, pick the branch, set `tag` to the commit or tag to build (a commit is accepted for a dry run) and tick `dry_run`. From the CLI: `gh workflow run release.yml --ref <branch> -f tag=<sha> -f dry_run=true`. Do this on the release PR before merging when the release changes the build, the CLI entry point or the packaging. A green dry run on the commit you are about to tag is the best evidence the tag will publish; if the nightly dry run on `main` is red, fix that before Thursday, not after tagging.

For changes to the Pi runtime or its provider routes, use the [Pi release checks](decisions/pi-migration.md#run-the-release-checks) to verify the packaged defensive workflows and record the tested revision.

## If a release goes wrong

Do not move or delete a published tag. Fix forward with a patch release, and say what was wrong in its `### Fixed` section. If the workflow failed before publishing, fix the cause and re-run it for the same tag from the Actions page.
