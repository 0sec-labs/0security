---
title: Fix findings on Bitbucket
description: Create and update fix pull requests on Bitbucket Cloud or Data Center with your own git credentials and access token.
---

Cloud: set git credentials with write access and a token that can read and write pull requests.

```bash
export BITBUCKET_TOKEN=...
0security findings fix <finding> --repo ./your-clone --test "npm test"
```

Data Center: also set the HTTPS server URL, including any context path. Its hostname must match the clone's origin.

```bash
export BITBUCKET_URL=https://bitbucket.example.com/bitbucket
export BITBUCKET_TOKEN=...
```

The host comes from `origin`. Override it with `--host bitbucket-cloud` or `--host bitbucket-dc`; `--bitbucket-url` replaces `BITBUCKET_URL`. Flags: [CLI reference](/commands/).

## License

Needs the `bitbucket-native` feature of an enterprise license ([Free and paid](/server-mode/#free-and-paid)). Without it the command stops before changing anything. A key in its 30-day grace works with a warning. GitHub and local fixes are free.

## Behavior

- One pull request per fix branch and base; later runs update its description.
- Failing checks, or no checks without `--ready`, make it a draft.
- Reviewers: `--reviewer <name>` (repeat, or separate with commas) adds to the policy's `reviewers`. Data Center takes user names; Cloud takes account UUIDs in braces, such as `{0f8b6a52-...}`. They go in the create request; if Bitbucket refuses one, the pull request is opened without them and the refusal is a warning.
- `--codeowners` also asks the owners of the changed file in `CODEOWNERS` on the base branch (`.github/`, the root, `docs/` or `.bitbucket/`). Owners written `@name` or, for Cloud, `@{account-uuid}` are used; e-mail addresses and `@@group` are skipped.
- `--draft` always opens a draft. `--link-issue SEC-123` puts the key in front of the title and in the body, where Jira's Bitbucket integration finds it, and fills `{ticket}`.
- Rate limits: every Bitbucket request is paced per workspace (Cloud) or per server (Data Center), 5 requests a second by default (`ZERO_BITBUCKET_MAX_RPS`). A 429 is retried up to 5 times, waiting as long as `Retry-After` asks (at most 2 minutes) or with jittered backoff. The same applies to `sentinels bitbucket` and Code Insights uploads.
- `--no-pr` commits locally, with no credentials or push.

## Security

- The token goes only in the Authorization header, never in arguments or remote URLs.
- A different `origin` push URL, multiple push destinations and HTTP redirects are refused.
- Pushes disable git hooks, go only to the fix branch with a lease, and never merge.
