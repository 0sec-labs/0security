---
title: Signed policy bundles
description: Reject altered or replayed fix policies.
---

Use `--policy-bundle` instead of `--policy`. Supply a local file or HTTPS URL and a trusted Ed25519 public key.

```bash
0security findings fix <id> --policy-bundle ./policy.bundle.json --policy-bundle-key-file /etc/0/policy-signer.pub
```

For authenticated HTTPS requests, keep credentials out of the URL.
Set `ZERO_POLICY_BUNDLE_TOKEN` to send the token in the `Authorization: Bearer` header.

Choose the 0security Cloud policy hub URL for your command.

| Client | URL |
| --- | --- |
| `0security findings fix --policy-bundle` | `https://<hub>/api/policy/pull?format=fix` |
| Runners using `ZERO_POLICY_URL` | `/api/policy/pull` (central policy format, incompatible with `--policy-bundle`) |

:::caution[Rotate tokens embedded in URLs]
Proxies and access logs can store the token in `https://<hub>/api/policy/pull/<token>`. Switch to `https://<hub>/api/policy/pull?format=fix` with `ZERO_POLICY_BUNDLE_TOKEN`. Revoke the exposed token and create a new one.

The CLI warns on every use of the old URL until 2027-03-31 00:00 UTC. From then on, it rejects the URL before sending a request, and the hub returns `410 Gone`.
:::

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
