---
title: Signed policy bundles
description: Use a fix policy that was signed by a key you trust, and refuse tampered or replayed copies.
---

A policy bundle is a fix policy (the file `--policy` takes) in a signed envelope, so each machine can check where its policy came from. Verification is offline (Ed25519). The verified text goes through the same parser as `--policy`.

```bash
0security findings fix <id> --policy-bundle ./policy.bundle.json --policy-bundle-key-file /etc/0/policy-signer.pub
0security findings fix <id> --policy-bundle https://example.com/policy.bundle.json --policy-bundle-key-file /etc/0/policy-signer.pub
```

`--policy-bundle` cannot be combined with `--policy`. With no trusted key configured, every bundle is refused.

## Keys

Two separate options; neither falls back to the other. Repeat either for several keys.

| Option | Environment variable (comma separated) | Takes |
| --- | --- | --- |
| `--policy-bundle-key` | `ZERO_POLICY_BUNDLE_KEY` | The key as inline text: PEM, or 32 raw bytes in base64 or hex. Never opened as a path, so a bad value is an error. |
| `--policy-bundle-key-file` | `ZERO_POLICY_BUNDLE_KEY_FILE` | A file holding one key, at most 16 KiB. |

A key file must be an absolute path, not a symlink, and outside the current folder, its git working tree, and every repository the command reads (`--repo` and the repository it resolves to), checked after resolving symlinks. Otherwise a repository could plant its own key.

## Format

```json
{ "format": "0-policy-bundle/1", "version": 3, "policy": "<base64 of the policy file>", "signature": "<base64 Ed25519 signature>" }
```

The signature covers `0-policy-bundle/1`, a newline, the version, a newline, then the exact policy bytes.

## What is refused

A refused bundle is never applied or recorded.

- A signature that matches none of your keys.
- A malformed envelope: bad JSON, wrong format, a version that is not a positive integer, bad base64, a policy that is not UTF-8.
- A replay. The accepted version is stored per signing key in `~/.0/policy-bundle-state.json`. A lower version is refused, and so is the same version with different content; the same bundle again is fine. If the state file is damaged the run stops instead of resetting.
- A URL that is not https, a redirect, or an address on a private or local network.
- A bundle over 192 KiB.

See [Data flow](/data-flow/) for the single request a URL makes.

## Signing

Any Ed25519 tool works. With Node:

```js
import { sign } from "node:crypto";
const prefix = Buffer.from(`0-policy-bundle/1\n${version}\n`);
const signature = sign(null, Buffer.concat([prefix, Buffer.from(policyText)]), privateKey).toString("base64");
```

Keep the private key off the machines that verify. To push a whole policy (models, budgets, agent limits, fix policy) to CI runners, see [Central policy for runners](/central-policy/).
