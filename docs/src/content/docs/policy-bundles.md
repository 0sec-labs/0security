---
title: Signed policy bundles
description: Use a fix policy that was signed by a key you trust, and refuse tampered or replayed copies.
---

```bash
0security findings fix <id> --policy-bundle ./policy.bundle.json --policy-bundle-key-file /etc/0/policy-signer.pub
```

`--policy-bundle` takes a file or https URL, replaces `--policy`, and is refused without a trusted Ed25519 public key.
For an authenticated HTTPS endpoint, set `ZERO_POLICY_BUNDLE_TOKEN` in the environment to send an `Authorization: Bearer` header. Use the endpoint URL without credentials or a token in the path.

When the bundle comes from a 0security Cloud policy hub, point `0security findings fix --policy-bundle` at the pull URL with `?format=fix`, for example `https://<hub>/api/policy/pull?format=fix`. The plain `/api/policy/pull` serves the central policy format for runners configured with `ZERO_POLICY_URL`, which `--policy-bundle` does not read.

The old hub URL that carried the read token in its path, `https://<hub>/api/policy/pull/<token>`, is deprecated, because proxies and access logs store the path. Until 2027-03-31 it still works and the CLI prints a warning on every run; from 2027-03-31 00:00 UTC the CLI refuses it before sending anything, and the hub answers it with `410 Gone`. Switch to `https://<hub>/api/policy/pull?format=fix` with `ZERO_POLICY_BUNDLE_TOKEN`, then revoke the token that was in the URL and create a new one.

## Keys

Repeat either option for several keys; neither falls back to the other.

- `--policy-bundle-key` / `ZERO_POLICY_BUNDLE_KEY` (comma separated): inline PEM, or 32 raw bytes in base64 or hex. Never read as a path.
- `--policy-bundle-key-file` / `ZERO_POLICY_BUNDLE_KEY_FILE`: one key, at most 16 KiB. It must be an absolute path, not a symlink, and outside the current folder and every repository the command reads.

## Format and signing

```json
{ "format": "0-policy-bundle/1", "version": 3, "policy": "<base64 policy file>", "signature": "<base64 Ed25519>" }
```

```js
import { sign } from "node:crypto";
const prefix = Buffer.from(`0-policy-bundle/1\n${version}\n`);
const signature = sign(null, Buffer.concat([prefix, Buffer.from(policyText)]), privateKey).toString("base64");
```

Keep the private key off verifying machines.

## What is refused

- A bad signature or malformed envelope.
- A replay: versions are stored per key in `~/.0/policy-bundle-state.json`. A lower version, or the same version with different content, is refused. If the state file is unreadable the run stops; fix or remove it.
- A non-https URL, a redirect, or a private address ([Data flow](/data-flow/)).
- A bundle over 192 KiB.

For CI runners, see [Central policy](/central-policy/).
