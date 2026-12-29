---
title: Fix findings on Bitbucket
description: Open and update fix pull requests on Bitbucket Cloud or Data Center.
---

Cloud requires Git write access and a pull request read/write token.

```bash
export BITBUCKET_TOKEN=...
0security findings fix <finding> --repo ./your-clone --test "npm test"
```

For Data Center, match the `origin` hostname and include any HTTPS context path.

```bash
export BITBUCKET_URL=https://bitbucket.example.com/bitbucket
export BITBUCKET_TOKEN=...
```

Override `origin` detection with [host options](/commands/).

## License

Requires [enterprise `bitbucket-native`](/server-mode/#free-and-paid). Keys in the 30-day grace period still work.

## Behavior

- Reruns update the same branch/base PR. Failed or missing checks create drafts unless `--ready` overrides missing checks.
- Add `--reviewer` with a Data Center username or Cloud UUID in braces. Invalid reviewers can leave a PR without reviewers.
- Use `--codeowners` for base-branch owners or `--no-pr` for local commits only. See [fix options](/commands/#findings-fix).

## Security

Tokens stay in authorization headers. Pushes reject redirects and alternate destinations, skip hooks and update only the fix branch. Nothing merges automatically.
