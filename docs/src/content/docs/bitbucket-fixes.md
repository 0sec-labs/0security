---
title: Fix findings on Bitbucket
description: Create and update fix pull requests on Bitbucket Cloud or Data Center with your own git credentials and access token.
---

`0security findings fix` opens and updates fix pull requests on Bitbucket through the REST API. For Cloud, set git credentials with write access and a repository, workspace or OAuth access token that can read and write pull requests:

```bash
export BITBUCKET_TOKEN=...
0security findings fix <finding> --repo ./your-clone --test "npm test"
```

Data Center also needs the HTTPS server URL, including any context path. Its hostname must match the clone's origin:

```bash
export BITBUCKET_URL=https://bitbucket.example.com/bitbucket
export BITBUCKET_TOKEN=...
0security findings fix <finding> --repo ./your-clone --test "mvn test"
```

The host comes from `origin`; override it with `--host bitbucket-cloud` or `--host bitbucket-dc`. `--bitbucket-url` replaces `BITBUCKET_URL`. No `gh` is needed. Expected origins: Cloud `bitbucket.org/workspace/repo`; Data Center HTTPS `/scm/PROJECT/repo.git`, SSH `PROJECT/repo.git`.

## License

Bitbucket fix pull requests need the `bitbucket-native` feature of an enterprise license ([Free and paid](/server-mode/#free-and-paid)). Without a key, or past the grace, the command stops before changing anything and names the feature and <https://0.security/enterprise/>. A key in its 30-day grace works with a warning, and is rechecked before the push and before each pull request is created or updated. GitHub fixes, local fixes, Pipelines scans and Code Insights uploads are free ([Pull request checks](/ci/)).

## Behavior

- One pull request per fix branch and base; later runs update its description.
- Failing checks, or no checks without `--ready`, make it a draft. If the server does not keep draft state, the command errors; inspect that pull request.
- Data Center updates send the current PR version, so concurrent edits conflict instead of being overwritten.
- Targets the Cloud API and Data Center 9.6.
- No GitHub labels. Data Center reviewers are usernames. Cloud reviewers need account UUIDs, which the reviewer policy does not accept, so use Bitbucket's default reviewers.
- Local test results are separate from CI statuses.
- `--no-pr` commits locally with no API credentials or push.

## Security

- The token is sent only in the Authorization header, never in arguments or remote URLs. Git uses your own credentials.
- A different `origin` push URL, multiple push destinations and HTTP redirects are refused.
- Pushes disable git hooks, go only to the fix branch with a lease, and never merge.

Tests do not prove compatibility with your Bitbucket version, so try a dedicated repository before production.
