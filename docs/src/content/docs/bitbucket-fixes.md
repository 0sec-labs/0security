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
- Reviewers: Data Center takes usernames. Cloud needs account UUIDs, which the reviewer policy rejects, so use default reviewers.
- `--no-pr` commits locally, with no credentials or push.

## Security

- The token goes only in the Authorization header, never in arguments or remote URLs.
- A different `origin` push URL, multiple push destinations and HTTP redirects are refused.
- Pushes disable git hooks, go only to the fix branch with a lease, and never merge.
