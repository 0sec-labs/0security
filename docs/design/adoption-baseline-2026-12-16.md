# Adoption baseline, 2026-12-16

The first recorded reading of the adoption metrics for the red-team gate (#1135). On 2026-12-16 the
metrics were fixed as GitHub release downloads, npm weekly downloads and GitHub Action usage. Later
readings come from the weekly `0: Adoption metrics` workflow (`.github/workflows/adoption-metrics.yml`),
which runs the same script and uploads its JSON as an artifact; compare them with the numbers here.

Measured at 2026-12-17T00:14:59Z (01:14 CET, the end of the 2026-12-16 working day) with:

```sh
GITHUB_TOKEN=... node scripts/adoption-metrics.mjs --json adoption-metrics.json --md adoption-metrics.md
```

The run used a personal token, so code search was included. The weekly workflow uses the job's own
`GITHUB_TOKEN`; if code search refuses that token, the workflow records the error and reports the rest.

## Headline numbers

| Metric | Value |
| --- | --- |
| GitHub release downloads, all assets (59 releases, v0.13.0 to v0.49.0, cumulative) | 13,461 |
| GitHub release downloads, binaries only (`0`, `0sec`, `0security` and `foxguard` for each platform) | 8,472 |
| GitHub release downloads, `checksums.txt` (install proxy) | 4,786 |
| npm downloads, last week (2026-12-09 to 2026-12-15, all names) | 314 |
| npm downloads, last month (2026-11-16 to 2026-12-15, all names) | 1,446 |
| Action: other repositories referencing `uses: 0sec-labs/0security` in code search | 2 (12 matching files in total, 10 of them in this repository) |
| Action: dependent repositories in the dependency graph | 1 |

## Details

| npm package | Last week | Last month |
| --- | --- | --- |
| `0security` | not published | not published |
| `@0security/cli-linux-x64` | not published | not published |
| `@0security/cli-linux-arm64` | not published | not published |
| `@0security/cli-darwin-arm64` | not published | not published |
| `@0security/cli-win32-x64` | not published | not published |
| `0sec-cli` | 296 | 1,369 |
| `@0sec/zero` | 18 | 77 |

| Release (latest 10) | Published | Downloads |
| --- | --- | --- |
| v0.49.0 | 2026-12-09 | 1,785 |
| v0.48.1 | 2026-12-07 | 1,196 |
| v0.48.0 | 2026-12-03 | 1,029 |
| v0.47.0 | 2026-11-30 | 905 |
| v0.46.0 | 2026-11-26 | 910 |
| v0.45.0 | 2026-11-24 | 728 |
| v0.44.0 | 2026-11-24 | 163 |
| v0.43.0 | 2026-11-23 | 182 |
| v0.42.0 | 2026-11-23 | 69 |
| v0.41.0 | 2026-11-20 | 405 |

| Dependency graph package | Dependent repositories | Dependent packages |
| --- | --- | --- |
| 0sec-cli | 0 | 0 |
| 0sec-labs/0security | 1 | 0 |
| @0sec/zero | 0 | 0 |
| github.com/0sec-labs/pwnkit | 0 | 0 |

## How each number is measured

- **Release downloads.** The GitHub releases API (`/repos/0sec-labs/0security/releases`, every page)
  gives a `download_count` per asset. Drafts are skipped. The counts are cumulative since each release
  was published and count every download, including automated ones from CI pipelines; they are not unique
  users. `checksums.txt` is fetched once by each verified install (install script, the Action, the npm
  packaging), so it is the closest single figure to the number of installs.
- **npm downloads.** `api.npmjs.org/downloads/point/last-week/<name>` and `.../last-month/<name>` for every
  published name: `0security` and the four `@0security/cli-*` platform packages from `scripts/npm-pack.mjs`,
  the old name `0sec-cli`, and the earlier `@0sec/zero`. At the time of the baseline the `0security`
  packages were not on npm yet (publishing waits for `NPM_PUBLISH_ENABLED`), so all npm downloads come from
  the older names. Unpublished names are shown as not published, not as zero. The windows end the day before
  the run.
- **Action usage.** GitHub has no usage counter for Actions, so two public signals are recorded. Code search
  (`/search/code`, query `"uses: 0sec-labs/0security"`, needs a token) lists workflow files that reference
  the Action; this repository's own workflows and examples are excluded from the repository count. Code search
  only sees indexed default branches of public repositories. The dependents count is read from the
  dependency graph page (`github.com/0sec-labs/0security/network/dependents`, package
  `0sec-labs/0security`), which has no API, so the script parses the page and reports an error instead of a
  number if the layout changes. Private repositories are invisible to both signals.
